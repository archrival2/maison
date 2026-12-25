// Snapshots are checked out with the line endings they were committed with, whatever the machine's git
// config says (Git for Windows defaults to core.autocrlf=true), unless the repo's own .gitattributes asks
// otherwise; a workspace written under the old policy gets its files rewritten once (build outputs kept); git runs
// with core.longpaths, and deep paths are removed through the \\?\ form on Windows.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeRepo, tmpDir, rmQuiet } from "../helpers.mjs";
import { Workspaces } from "../../packages/worker/dist/workspace.js";
import { GIT_SAFE_ENV, longPath } from "../../packages/worker/dist/git.js";

const FILES = {
  "lf.txt": "one\ntwo\n",
  "crlf-committed.txt": "uno\r\ndos\r\n",
  "forced-crlf.txt": "a\nb\n",
  ".gitattributes": "forced-crlf.txt text eol=crlf\ncrlf-committed.txt -text\n",
  ".gitignore": "bin/\n",
};

/** A machine whose git config converts line endings, like Git for Windows by default. */
function autocrlfMachine() {
  const dir = tmpDir("bm-gitcfg-");
  const cfg = path.join(dir, "gitconfig");
  fs.writeFileSync(cfg, "[core]\n\tautocrlf = true\n");
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = cfg;
  return () => {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
    rmQuiet(dir);
  };
}

function setup() {
  const repo = makeRepo(FILES);
  const root = tmpDir("bm-ws-");
  const bare = path.join(root, "app.git");
  const r = spawnSync("git", ["clone", "-q", "--bare", repo.dir, bare], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return { repo, root, bare, ws: new Workspaces(path.join(root, "ws"), () => 2) };
}

const read = (dir, f) => fs.readFileSync(path.join(dir, f), "utf8");

test("checkouts keep committed line endings despite autocrlf=true; .gitattributes still applies", async () => {
  const { repo, root, bare, ws } = setup();
  const restore = autocrlfMachine();
  try {
    const lease = await ws.acquire(bare, "app", repo.head(), { log: () => {} });
    assert.ok(lease, "a workspace");
    assert.equal(read(lease.dir, "lf.txt"), "one\ntwo\n", "LF as committed, not CRLF");
    assert.equal(read(lease.dir, "crlf-committed.txt"), "uno\r\ndos\r\n", "CRLF as committed");
    assert.equal(read(lease.dir, "forced-crlf.txt"), "a\r\nb\r\n", "the repo's eol=crlf is honoured");
    lease.release(false);
  } finally {
    restore();
    rmQuiet(root);
  }
});

test("a workspace checked out under the old policy gets its files rewritten once; build outputs stay", async () => {
  const { repo, root, bare, ws } = setup();
  try {
    // Made as the old worker did on Windows: autocrlf=true, and a state file without the policy marker.
    const dir = path.join(root, "ws", "app", "0");
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const r = spawnSync("git", ["-c", "core.autocrlf=true", "--git-dir", bare, "worktree", "add", "-q", "--detach", "-f", dir, repo.head()], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(dir, "lf.txt"), "one\r\ntwo\r\n", "the old checkout really is CRLF");
    fs.writeFileSync(`${dir}.json`, JSON.stringify({ lastUsed: Date.now() }));
    fs.mkdirSync(path.join(dir, "bin"));
    fs.writeFileSync(path.join(dir, "bin", "out.dll"), "built");
    const logs = [];
    const lease = await ws.acquire(bare, "app", repo.head(), { log: (s) => logs.push(s) });
    assert.equal(lease.kind, "warm");
    assert.equal(read(dir, "lf.txt"), "one\ntwo\n");
    assert.equal(read(dir, "forced-crlf.txt"), "a\r\nb\r\n");
    assert.equal(read(dir, "bin/out.dll"), "built", "ignored build outputs are kept");
    assert.ok(logs.some((l) => /files rewritten once with line endings as committed/.test(l)), logs.join("\n"));
    lease.release(false);
    // Only once.
    logs.length = 0;
    const again = await ws.acquire(bare, "app", repo.head(), { log: (s) => logs.push(s) });
    assert.ok(!logs.some((l) => /rewritten/.test(l)), logs.join("\n"));
    again.release(false);
  } finally {
    rmQuiet(root);
  }
});

test("git runs with core.longpaths; deep paths go through \\\\?\\ on Windows only", () => {
  const cfg = {};
  for (let i = 0; i < Number(GIT_SAFE_ENV.GIT_CONFIG_COUNT); i++) cfg[GIT_SAFE_ENV[`GIT_CONFIG_KEY_${i}`]] = GIT_SAFE_ENV[`GIT_CONFIG_VALUE_${i}`];
  assert.deepEqual(cfg, { "safe.directory": "*", "core.autocrlf": "false", "core.longpaths": "true" });
  const deep = "D:\\maison-data\\worker\\jobs\\j-0123456789\\src\\" + "very-long-directory-name\\".repeat(10);
  assert.equal(longPath(deep, "win32"), `\\\\?\\${deep.slice(0, -1)}`);
  assert.equal(longPath(`\\\\nas\\share\\${"x".repeat(250)}`, "win32"), `\\\\?\\UNC\\nas\\share\\${"x".repeat(250)}`);
  assert.equal(longPath(`\\\\?\\${deep}`, "win32"), `\\\\?\\${deep}`, "already in that form");
  assert.equal(longPath("D:\\short", "win32"), "D:\\short");
  assert.equal(longPath("/" + "a/".repeat(200), "linux"), "/" + "a/".repeat(200));
});
