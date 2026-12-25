// The one-version aliases from the buildmesh -> Maison rename are gone. What stays is the one-time move
// of old git refs (refs/buildmesh/* -> refs/maison/*), kept like a database migration until 1.0.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { makeRepo, shellJob, startCoordinator, startRealWorker, tmpDir, waitFor, waitJobs, cliPush, rmQuiet, ROOT } from "../helpers.mjs";

test("no buildmesh name remains in code paths (env names, CLI alias, mDNS type, data folders, database file, refs, headers)", () => {
  const r = spawnSync("git", ["-C", ROOT, "grep", "-n", "-i", "-I", "--untracked", "buildmesh", "--", "packages/*/src", "packages/*/package.json", "packages/coordinator/static", "bin"], { encoding: "utf8" });
  const lines = r.stdout.split("\n").filter(Boolean).filter((l) => !l.startsWith("packages/shared/src/legacy.ts:"));
  assert.deepEqual(lines, [], "only the ref migration (shared/src/legacy.ts) may name it");
  assert.ok(!fs.existsSync(path.join(ROOT, "bin/buildmesh")) && !fs.existsSync(path.join(ROOT, "bin/buildmesh.cmd")));
});

test("the coordinator's store and a worker's warm clone written before the rename get their refs moved to refs/maison/", async () => {
  const home = tmpDir("bm-co-");
  let co = await startCoordinator({ home });
  const repo = makeRepo();
  try {
    const p = await cliPush(co.url, repo.dir);
    const store = path.join(home, "repos", `${p.repoName}.git`);
    const g = (dir, ...a) => execFileSync("git", ["--git-dir", dir, ...a], { encoding: "utf8" }).trim();
    // Make it look like a store from before the rename.
    g(store, "update-ref", `refs/buildmesh/h/${p.headSha}`, p.headSha);
    g(store, "update-ref", "-d", `refs/maison/h/${p.headSha}`);
    await co.c.store.migrateLegacyRefs();
    assert.equal(g(store, "for-each-ref", "--format=%(refname)"), `refs/maison/h/${p.headSha}`);
    await co.c.store.migrateLegacyRefs(); // nothing left to move
    // A worker's warm clone with old refs: they move on first use, and its haves come from them.
    const wHome = tmpDir("bm-w-");
    const bare = path.join(wHome, "worker", "repos", `${p.repoName}.git`);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", bare]);
    g(bare, "fetch", "-q", store, `+refs/maison/h/${p.headSha}:refs/buildmesh/h/${p.headSha}`);
    fs.writeFileSync(path.join(repo.dir, "more.txt"), "x");
    const p2 = await cliPush(co.url, repo.dir);
    const w = startRealWorker(co.url, { workerId: "w-old", env: { MAISON_HOME: wHome } });
    try {
      await waitFor(() => co.c.workers.get("w-old")?.status === "online", { timeoutMs: 30_000, what: "worker online" });
      const id = co.c.submitJob(shellJob({ kind: "bundle", bundleId: p2.bundleId, headSha: p2.headSha }, `node -e "process.stdout.write(require('fs').readFileSync('more.txt'))"`, { repoName: p2.repoName })).id;
      const [j] = await waitJobs(co.c, [id], 30_000);
      assert.equal(j.status, "passed", co.c.getLogs(id, 0, 100).lines.join("\n"));
      const refs = g(bare, "for-each-ref", "--format=%(refname)").split("\n");
      assert.ok(refs.includes(`refs/maison/h/${p.headSha}`) && refs.includes(`refs/maison/h/${p2.headSha}`), refs.join(" "));
      assert.ok(!refs.some((r) => r.startsWith("refs/buildmesh/")), refs.join(" "));
    } finally {
      await w.stop();
      rmQuiet(wHome);
    }
  } finally {
    await co.close();
  }
});
