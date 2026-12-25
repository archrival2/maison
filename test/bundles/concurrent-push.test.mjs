// Concurrent `maison push` in one repository (e.g. two worktrees) must not corrupt each other.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeRepo, startCoordinator, tmpDir, rmQuiet } from "../helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function push(url, dir) {
  const home = tmpDir("bm-cli-");
  const p = spawn(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "push", "--json", "--repo", "conc"], { cwd: dir, env: { ...process.env, MAISON_URL: url, MAISON_HOME: home } });
  let out = "", err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  return new Promise((r) => p.on("close", (code) => (rmQuiet(home), r({ code, out, err }))));
}

test("simultaneous pushes from two worktrees of one repo all succeed with the right heads", async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "a.txt": "base\n" });
  const wt = path.join(tmpDir("bm-wt-"), "second");
  repo.git("worktree", "add", "-q", "--detach", wt);
  try {
    for (let round = 0; round < 8; round++) {
      fs.writeFileSync(path.join(repo.dir, "a.txt"), `main ${round}\n`);
      fs.writeFileSync(path.join(wt, "a.txt"), `second ${round}\n`);
      const rs = await Promise.all([push(co.url, repo.dir), push(co.url, wt), push(co.url, repo.dir), push(co.url, wt)]);
      for (const r of rs) assert.equal(r.code, 0, `round ${round}: ${r.err}`);
      const heads = rs.map((r) => JSON.parse(r.out.trim().split("\n").at(-1)).headSha);
      assert.equal(heads[0], heads[2]);
      assert.equal(heads[1], heads[3]);
      assert.notEqual(heads[0], heads[1]);
      for (const h of heads) assert.ok(await co.c.store.has("conc", h), `head ${h} missing in round ${round}`);
    }
    assert.deepEqual(repo.git("for-each-ref", "refs/maison/"), "", "temporary push refs must be cleaned up");
  } finally {
    await co.close();
  }
});
