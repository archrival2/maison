// Bundle bookkeeping. Cold workers must get any pushed commit, however many pushes came before,
// without downloading every bundle ever pushed; pushing an ancestor must not re-upload history.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cliPush, makeRepo, rmQuiet, startCoordinator, tmpDir } from "../helpers.mjs";
// MAISON_TEST_PUSHES=600 (npm run test:slow) is the full-size version of the cold-worker test.
const PUSHES = Number(process.env.MAISON_TEST_PUSHES ?? 80);
import { ensureSource } from "../../packages/worker/dist/git.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Run `maison push --json` (async: the coordinator runs in this process and must keep answering). */

/** Upload like `maison push` does: delta against up to 20 recent heads the client has. */
async function rawPush(url, repo, g, head) {
  const { heads } = await (await fetch(`${url}/api/repos/${repo}/heads`)).json();
  const basis = [...new Set(heads.map((h) => h.sha))].slice(0, 20);
  g("update-ref", "refs/maison/push", head);
  const file = path.join(g.dir, ".git", "push.bundle");
  g("bundle", "create", "-q", file, "refs/maison/push", ...basis.map((b) => `^${b}`));
  const q = new URLSearchParams({ repo, head, basis: basis.join(",") });
  const send = () => fetch(`${url}/api/bundles?${q}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: fs.readFileSync(file) });
  // Between two slow pushes (git on a loaded Windows machine) the client can reuse a keep-alive socket the server
  // has just closed: ECONNRESET before anything was sent. Once more on a new socket.
  const res = await send().catch((e) => (e.cause?.code === "ECONNRESET" ? send() : Promise.reject(e)));
  const text = await res.text();
  assert.equal(res.status, 201, text);
  return JSON.parse(text).bundleId;
}

test(`cold worker can check out the latest of ${PUSHES} delta pushes, with a single download`, async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const g = (...a) => repo.git(...a);
  g.dir = repo.dir;
  try {
    let last;
    for (let i = 0; i < PUSHES; i++) {
      fs.writeFileSync(path.join(repo.dir, "n.txt"), String(i));
      g("add", "n.txt");
      g("commit", "-qm", `c${i}`);
      last = { id: await rawPush(co.url, "big", g, repo.head()), sha: repo.head() };
    }
    const reposDir = tmpDir("bm-cold-");
    const lines = [];
    const src = await ensureSource(reposDir, "big", { kind: "bundle", bundleId: last.id, headSha: last.sha }, { baseUrl: co.url }, (l) => lines.push(l));
    assert.equal(src.sha, last.sha);
    const downloads = lines.filter((l) => /^(fetching bundle|downloaded)/.test(l));
    assert.equal(downloads.length, 1, lines.join("\n"));
    rmQuiet(reposDir);
  } finally {
    await co.close();
  }
});

test("warm worker only downloads what it is missing", async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "big.bin": crypto.randomBytes(200_000).toString("base64") });
  try {
    const a = await cliPush(co.url, repo.dir);
    const reposDir = tmpDir("bm-warm-");
    await ensureSource(reposDir, "r", { kind: "bundle", bundleId: a.bundleId, headSha: a.headSha }, { baseUrl: co.url }, () => {});
    fs.writeFileSync(path.join(repo.dir, "small.txt"), "change");
    const b = await cliPush(co.url, repo.dir); // uncommitted change -> snapshot commit on top
    const lines = [];
    await ensureSource(reposDir, "r", { kind: "bundle", bundleId: b.bundleId, headSha: b.headSha }, { baseUrl: co.url }, (l) => lines.push(l));
    const dl = lines.find((l) => /^(fetching bundle|downloaded)/.test(l));
    const kib = Number(dl?.match(/([\d.]+) KiB/)?.[1]);
    assert.ok(kib < 10, `delta download should be tiny, got: ${dl}`);
    rmQuiet(reposDir);
  } finally {
    await co.close();
  }
});

test("a push sends an edit made in the second of the last commit, and leaves HEAD, the index and the status alone", async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "v.txt": "value = 1\n" });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    // Written, committed and edited in one second, the same size and in place; pushed in a later one.
    const v = path.join(repo.dir, "v.txt");
    await sleep(1010 - (Date.now() % 1000));
    fs.writeFileSync(v, "value = 2\n");
    repo.git("commit", "-qam", "two");
    fs.writeFileSync(v, "value = 3\n");
    const inOneSecond = Math.floor(fs.statSync(v).mtimeMs / 1000) === Math.floor(fs.statSync(path.join(repo.dir, ".git", "index")).mtimeMs / 1000);
    await sleep(1100);
    const index = fs.readFileSync(path.join(repo.dir, ".git", "index"));
    const head = repo.head();
    const r = await cliPush(co.url, repo.dir);
    assert.equal(r.dirty, true, `the edit is missing (commit and edit in one second: ${inOneSecond})`);
    assert.equal(spawnSync("git", ["show", `${r.headSha}:v.txt`], { cwd: repo.dir, encoding: "utf8" }).stdout, "value = 3\n");
    assert.equal(repo.head(), head);
    assert.ok(index.equals(fs.readFileSync(path.join(repo.dir, ".git", "index"))), "the index is untouched");
    assert.match(spawnSync("git", ["status", "--porcelain"], { cwd: repo.dir, encoding: "utf8" }).stdout, /^ M v\.txt$/m);
  } finally {
    await co.close();
  }
});

test("pushing an ancestor of an earlier push does not re-upload history", async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "big.bin": crypto.randomBytes(300_000).toString("base64") });
  try {
    fs.writeFileSync(path.join(repo.dir, "dirty.txt"), "wip");
    const s1 = await cliPush(co.url, repo.dir); // snapshot S1 = HEAD + wip; HEAD itself never pushed
    assert.equal(s1.reused, false);
    fs.rmSync(path.join(repo.dir, "dirty.txt"));
    const h = await cliPush(co.url, repo.dir); // clean HEAD: an ancestor of S1, already on the coordinator
    assert.equal(h.headSha, repo.head());
    assert.ok(h.size < 1000, `re-uploaded ${h.size} bytes`);
  } finally {
    await co.close();
  }
});

test("uploaded bundle files are not kept once ingested; upload whose head is not in the bundle is refused", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  try {
    await cliPush(co.url, repo.dir);
    const files = fs.readdirSync(path.join(co.home, "bundles")).filter((f) => f.endsWith(".bundle"));
    assert.deepEqual(files, []);
    // Mislabelled upload: bundle of HEAD, claimed head is something else.
    const g = (...a) => repo.git(...a);
    g("update-ref", "refs/maison/push", "HEAD");
    const file = path.join(repo.dir, ".git", "x.bundle");
    g("bundle", "create", "-q", file, "refs/maison/push");
    const q = new URLSearchParams({ repo: "r2", head: "b".repeat(40) });
    const res = await fetch(`${co.url}/api/bundles?${q}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: fs.readFileSync(file) });
    assert.equal(res.status, 400, await res.text());
  } finally {
    await co.close();
  }
});

test("garbage collection drops expired pushes, keeps ones queued jobs need", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  try {
    const a = await cliPush(co.url, repo.dir);
    fs.writeFileSync(path.join(repo.dir, "x"), "1");
    const b = await cliPush(co.url, repo.dir);
    co.c.submitJob({ repoName: b.repoName, source: { kind: "bundle", bundleId: b.bundleId, headSha: b.headSha }, type: "shell", action: "run", command: "true" });
    await co.c.gcBundles({ maxAgeMs: 0 });
    assert.equal(co.c.getBundle(a.bundleId), undefined, "expired push should be gone");
    assert.ok(co.c.getBundle(b.bundleId), "push used by a queued job must stay");
    const res = await fetch(`${co.url}/api/bundles/${b.bundleId}/fetch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ haves: [] }) });
    assert.equal(res.status, 200);
  } finally {
    await co.close();
  }
});

test("identical content pushed under two repo names gets one entry per repo (dedupe works in each)", async () => {
  const co = await startCoordinator();
  const a = makeRepo({ "same.txt": "identical\n" });
  const b = makeRepo({ "same.txt": "identical\n" });
  b.git("commit", "--amend", "-q", "--no-edit", "--date=2000-01-01T00:00:00Z"); a.git("commit", "--amend", "-q", "--no-edit", "--date=2000-01-01T00:00:00Z");
  try {
    const pa = await cliPush(co.url, a.dir, "--repo", "alpha");
    const pb = await cliPush(co.url, b.dir, "--repo", "beta");
    assert.equal(co.c.getBundle(pa.bundleId).repo_name, "alpha");
    assert.equal(co.c.getBundle(pb.bundleId).repo_name, "beta");
    const pb2 = await cliPush(co.url, b.dir, "--repo", "beta");
    assert.equal(pb2.reused, true);
    assert.equal(pb2.bundleId, pb.bundleId);
  } finally {
    await co.close();
  }
});
