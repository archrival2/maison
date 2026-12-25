// Found live: the coordinator's startup gc read the heads to keep, then a push landed, then gc
// dropped the new head's ref and pruned the commit; the push's database row stayed, so every later push of that
// commit was "reused" and failed on the worker ("commit ... is no longer on the coordinator").
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpDir, makeRepo } from "../helpers.mjs";
import { RepoStore } from "../../packages/coordinator/dist/store.js";

test("store gc never drops a head pinned lately, and reads what to keep inside the repo's lock", async () => {
  const store = new RepoStore(tmpDir("bm-store-"));
  await store.ensure("r");
  const src = makeRepo({ "a.txt": "1\n" });
  const one = src.head();
  src.git("commit", "-q", "--allow-empty", "-m", "two");
  const two = src.head();
  execFileSync("git", ["--git-dir", store.dir("r"), "fetch", "-q", src.dir, "main"]);
  // An old head nobody keeps: dropped.
  execFileSync("git", ["--git-dir", store.dir("r"), "update-ref", RepoStore.headRef(one), one]);
  // A head just pinned (a push whose row isn't written yet, or after gc read its list): kept.
  await store.pin("r", two);
  const r = await store.gc("r", () => new Set());
  assert.equal(r.removed, 1);
  assert.equal(await store.has("r", two), true, "the fresh push survives gc");
  assert.equal(await store.has("r", one), true, "an ancestor of a kept head stays as an object");
  const refs = execFileSync("git", ["--git-dir", store.dir("r"), "for-each-ref", "--format=%(refname)"], { encoding: "utf8" });
  assert.match(refs, new RegExp(two));
  assert.doesNotMatch(refs, new RegExp(`h/${one}`));

  // The keep-list is read when the repo's turn comes: a row added after gc was asked for is honoured.
  let rows = new Set();
  const store2 = new RepoStore(tmpDir("bm-store-"));
  await store2.ensure("r");
  execFileSync("git", ["--git-dir", store2.dir("r"), "fetch", "-q", src.dir, "main"]);
  execFileSync("git", ["--git-dir", store2.dir("r"), "update-ref", RepoStore.headRef(two), two]);
  const blocker = store2.withLock("r", async () => (rows = new Set([two])));
  const g = store2.gc("r", () => rows);
  await blocker;
  assert.equal((await g).removed, 0);
  assert.equal(await store2.has("r", two), true);
});

test("a pushed head whose commit the store lost is pushed again, not reused", async () => {
  const { startCoordinator, cliPush } = await import("../helpers.mjs");
  const co = await startCoordinator();
  const repo = makeRepo({ "a.txt": "1\n" });
  try {
    const first = await cliPush(co.url, repo.dir);
    assert.equal(first.reused, false);
    assert.equal((await cliPush(co.url, repo.dir)).reused, true, "an unchanged push is reused");
    // Lose it: as the startup gc race did.
    const name = first.repoName;
    const dir = co.c.store.dir(name);
    execFileSync("git", ["--git-dir", dir, "update-ref", "-d", RepoStore.headRef(first.headSha)]);
    execFileSync("git", ["--git-dir", dir, "gc", "-q", "--prune=now"]);
    assert.equal(await co.c.store.has(name, first.headSha), false);
    const again = await cliPush(co.url, repo.dir);
    assert.equal(again.reused, false, "uploaded again");
    assert.equal(await co.c.store.has(name, first.headSha), true);
  } finally {
    await co.close();
  }
});
