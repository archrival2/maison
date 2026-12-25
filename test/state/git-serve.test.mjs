// The coordinator serves the project's bare repo read-only over HTTP, so workers update with a plain git fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

// Async: the coordinator runs in this process, so a synchronous git against it would deadlock.
const gitAsync = async (...a) => (await promisify(execFile)("git", a, { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout.trim();
import { makeRepo, startCoordinator, tmpDir } from "../helpers.mjs";

test("git clone over /git/<name>.git works and gets new commits; nothing outside the repo is served", async () => {
  const src = makeRepo({ "a.txt": "one" });
  const bare = path.join(tmpDir("bm-bare-"), "proj.git");
  execFileSync("git", ["clone", "-q", "--bare", src.dir, bare]);
  const co = await startCoordinator({ cfg: { gitRepos: { "proj.git": bare } } });
  try {
    const dest = path.join(tmpDir("bm-clone-"), "c");
    await gitAsync("clone", "-q", `${co.url}/git/proj.git`, dest);
    assert.equal(execFileSync("git", ["-C", dest, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), src.head());
    // A new commit pushed to the bare repo is visible to the next fetch (server info is refreshed on demand).
    src.git("commit", "-q", "--allow-empty", "-m", "two");
    execFileSync("git", ["-C", src.dir, "push", "-q", bare, "HEAD:refs/heads/main"]);
    await gitAsync("-C", dest, "fetch", "-q", "--tags", "origin");
    assert.equal(execFileSync("git", ["-C", dest, "rev-parse", "origin/main"], { encoding: "utf8" }).trim(), src.head());
    for (const bad of ["/git/proj.git/config", "/git/proj.git/../../etc/passwd", "/git/proj.git/hooks/pre-commit.sample", "/git/other.git/HEAD"]) {
      const r = await fetch(co.url + bad);
      assert.equal(r.status, 404, bad);
    }
    assert.equal((await fetch(`${co.url}/git/proj.git/HEAD`, { method: "POST" })).status, 404);
  } finally {
    await co.close();
  }
});
