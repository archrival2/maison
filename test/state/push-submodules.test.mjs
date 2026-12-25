import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { addWorktree, ensureSource, PUSHED } from "../../packages/worker/dist/git.js";
import fs from "node:fs";
import path from "node:path";
import { cliPush, git, makeRepo, rmQuiet, startCoordinator, tmpDir } from "../helpers.mjs";

test("a push stops at a checked-out submodule, which would arrive empty, and names it; one that isn't checked out is no matter", async () => {
  const { push } = await import("../../packages/shared/dist/index.js");
  const dir = tmpDir("bm-sub-");
  const asked = [];
  const api = async (method, p) => (asked.push(p), { ok: false, status: 599, error: "asked" });
  try {
    git(dir, "init", "-q");
    fs.writeFileSync(path.join(dir, ".gitmodules"), '[submodule "my lib"]\n\tpath = vendor/my lib\n\turl = ../lib\n[submodule "docs"]\n\tpath = docs\n\turl = ../docs\n');
    fs.mkdirSync(path.join(dir, "docs"));
    await assert.rejects(push(dir, api), /asked/, "neither is checked out: it goes on to the coordinator");
    asked.length = 0;
    git(dir, "init", "-q", path.join(dir, "vendor", "my lib"));
    await assert.rejects(push(dir, api), /doesn't send git submodules, so vendor\/my lib would arrive empty/);
    assert.deepEqual(asked, [], "nothing was sent");
  } finally {
    rmQuiet(dir);
  }
});

test("a push stops at a git project inside this one, unless .gitignore has it", async () => {
  const { push } = await import("../../packages/shared/dist/index.js");
  const dir = tmpDir("bm-inner-");
  const api = async () => ({ ok: false, status: 599, error: "asked" });
  try {
    git(dir, "init", "-q");
    const inner = path.join(dir, "lib");
    git(dir, "init", "-q", inner);
    fs.writeFileSync(path.join(inner, "a.txt"), "a");
    git(inner, "add", "-A");
    git(inner, "commit", "-qm", "a");
    await assert.rejects(push(dir, api), /lib is a git project of its own and would arrive empty.*add it to \.gitignore/);
    fs.writeFileSync(path.join(dir, ".gitignore"), "lib/\n");
    await assert.rejects(push(dir, api), /asked/, "it goes on to the coordinator");
  } finally {
    rmQuiet(dir);
  }
});

test("Git LFS files go with their content; when that is too much for one upload, the push says which are placeholders", async () => {
  const { push, uncommittedDiff } = await import("../../packages/shared/dist/index.js");
  const dir = tmpDir("bm-lfs-");
  const out = tmpDir("bm-lfs-out-");
  // Without the machine's own git-lfs (Git for Windows brings one).
  const was = { ...process.env };
  fs.writeFileSync(path.join(out, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(out, "gitconfig") });
  let sent;
  const api = async (method, p, body, raw) => {
    if (p.endsWith("/heads")) return { ok: true, status: 200, data: { heads: [] } };
    if (!p.startsWith("/api/bundles")) return { ok: false, status: 404, error: "no" };
    sent = raw;
    return { ok: true, status: 200, data: { bundleId: "b" } };
  };
  /** What a job finds: the snapshot, checked out where git-lfs isn't installed. */
  const arrived = (n) => {
    fs.writeFileSync(path.join(out, `${n}.bundle`), sent);
    git(out, "init", "-q", String(n));
    const at = path.join(out, String(n));
    git(at, "fetch", "-q", path.join(out, `${n}.bundle`), "+refs/*:refs/x/*");
    git(at, "checkout", "-q", git(at, "for-each-ref", "--format=%(objectname)", "refs/x").trim().split("\n")[0]);
    return (f) => fs.readFileSync(path.join(at, f));
  };
  try {
    git(dir, "init", "-q");
    // As git-lfs does: the content becomes a placeholder on the way into git.
    fs.writeFileSync(path.join(out, "clean.mjs"), `let n = 0; for await (const c of process.stdin) n += c.length; console.log("version https://git-lfs.github.com/spec/v1\\nsize " + n);`);
    git(dir, "config", "filter.lfs.clean", `node "${path.join(out, "clean.mjs").replace(/\\/g, "/")}"`);
    const model = crypto.randomBytes(300_000);
    const placeholder = "version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 5\n";
    fs.mkdirSync(path.join(dir, "art work"));
    fs.writeFileSync(path.join(dir, ".gitattributes"), "*.bin filter=lfs -text\n");
    fs.writeFileSync(path.join(dir, "art work/é.bin"), model);
    fs.writeFileSync(path.join(dir, "never-fetched.bin"), placeholder);
    fs.writeFileSync(path.join(dir, "code.txt"), "code\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "a");

    const all = await push(dir, api);
    let job = arrived(1);
    assert.ok(job("art work/é.bin").equals(model), "the content, not the placeholder");
    assert.match(job("never-fetched.bin").toString(), /^version https:\/\/git-lfs/);
    assert.deepEqual([all.note, all.dirty], [undefined, false]);
    assert.equal((await push(dir, api)).headSha, all.headSha, "the same snapshot again");
    assert.equal(uncommittedDiff(dir), "");
    assert.equal(git(dir, "status", "--porcelain"), "", "the user's own index is as it was");

    // Too big alone, and too big with the rest of the upload.
    for (const [n, max] of [[2, 200_000], [3, 400_000]]) {
      if (n === 3) fs.writeFileSync(path.join(dir, "more.dat"), crypto.randomBytes(200_000));
      const r = await push(dir, api, { maxBytes: max });
      job = arrived(n);
      assert.match(r.note, /only placeholders for 1 Git LFS file, .*: art work\/é\.bin$/);
      assert.match(job("art work/é.bin").toString(), /^version https:\/\/git-lfs/);
    }
  } finally {
    for (const k of ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"]) was[k] === undefined ? delete process.env[k] : (process.env[k] = was[k]);
    rmQuiet(dir);
    rmQuiet(out);
  }
});

test("a machine with Git LFS checks out a push with a file it can't download, and sees no change in one that came", async () => {
  const dir = tmpDir("bm-lfs-worker-");
  const was = { ...process.env };
  const tool = path.join(dir, "lfs.mjs").replaceAll("\\", "/");
  // The stand-in for git-lfs: no download works, and what is written back is a placeholder.
  fs.writeFileSync(tool, `let b = []; for await (const c of process.stdin) b.push(c); b = Buffer.concat(b);
if (process.argv[2] === "clean") process.stdout.write("version https://git-lfs.github.com/spec/v1\\n"); else { process.stdout.write(process.env.LFS_WORKS && b.includes("git-lfs") ? "came" : b); process.exit(b.includes("git-lfs") && !process.env.LFS_WORKS ? 2 : 0); }`);
  const repo = makeRepo({ ".gitattributes": "*.bin filter=lfs -text\n", "gone.bin": `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 9\n`, "here.bin": "the content" });
  const co = await startCoordinator();
  try {
    const sent = await cliPush(co.url, repo.dir);
    fs.writeFileSync(path.join(dir, "gitconfig"), `[filter "lfs"]\n\tsmudge = node ${tool} smudge\n\tclean = node ${tool} clean\n\trequired = true\n`);
    Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig") });
    const { bare, sha } = await ensureSource(path.join(dir, "repos"), sent.repoName, { kind: "bundle", bundleId: sent.bundleId, headSha: sent.headSha }, { baseUrl: co.url }, () => {});
    const work = path.join(dir, "work");
    await addWorktree(bare, work, sha, undefined, PUSHED);
    assert.match(fs.readFileSync(path.join(work, "gone.bin"), "utf8"), /^version/);
    assert.equal(fs.readFileSync(path.join(work, "here.bin"), "utf8"), "the content");
    assert.equal(execFileSync("git", ["diff", "--stat", "HEAD"], { cwd: work, encoding: "utf8" }), "");
    // Where the download works, it is still made.
    process.env.LFS_WORKS = "1";
    await addWorktree(bare, `${work}2`, sha, undefined, PUSHED);
    assert.equal(fs.readFileSync(path.join(`${work}2`, "gone.bin"), "utf8"), "came");
  } finally {
    delete process.env.LFS_WORKS;
    for (const k of ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"]) was[k] === undefined ? delete process.env[k] : (process.env[k] = was[k]);
    await co.close();
    for (const d of [dir, repo.dir]) rmQuiet(d);
  }
});
