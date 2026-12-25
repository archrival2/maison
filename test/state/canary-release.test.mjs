// scripts/canary-deploy.sh with a release on the coordinator. It takes the commit from `maison update list`,
// runs each plan line with {release} filled in, needs "OK: maison <commit>" and a passing smoke job from each machine,
// and stops at the first that fails, before touching the next. `maison` is a stand-in on PATH; the lock is real.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, tmpDir, rmQuiet } from "../helpers.mjs";

test("canary-deploy.sh deploys a coordinator release machine by machine and stops at the first failure", { skip: process.platform === "win32" }, (t) => {
  const base = tmpDir("bm-canary-");
  t.after(() => rmQuiet(base));
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  const releases = { releases: [{ id: "0.9.0-abcdef1", version: "0.9.0", commit: "abcdef1234", tag: "v0.9.0", complete: true, archives: [] }] };
  fs.writeFileSync(
    path.join(bin, "maison"),
    `#!/bin/sh\necho "maison $*" >> "${base}/calls"\ncase "$1 $2" in\n  "update list") echo '${JSON.stringify(releases)}' ;;\n  "run .") echo "passed: node --version on $4" ;;\n  "version --coordinator") echo "coordinator 0.9.0 abcdef1" ;;\nesac\n`,
  );
  fs.chmodSync(path.join(bin, "maison"), 0o755);
  const marker = path.join(base, "w3-touched");
  const plan = path.join(base, "plan.txt");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, MAISON_DEPLOY_LOCK: path.join(base, "lock") };
  const run = () => spawnSync("bash", [path.join(ROOT, "scripts", "canary-deploy.sh"), "v0.9.0", plan], { env, encoding: "utf8" });

  fs.writeFileSync(plan, `# the coordinator first\ncoordinator|echo "to {release}"; echo "OK: coordinator abcdef1 running"\nw1|echo "OK: maison abcdef1 running"\n`);
  let r = run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /release v0\.9\.0 on the coordinator: commit abcdef1/);
  assert.match(r.stdout, /DEPLOYED v0\.9\.0 \(abcdef1\) to 2 machine\(s\)/);
  assert.match(fs.readFileSync(path.join(base, "calls"), "utf8"), /maison run \. --worker w1 --type shell/);
  assert.ok(!fs.existsSync(path.join(base, "lock")), "the lock is released");

  fs.writeFileSync(plan, `w1|echo "OK: maison abcdef1 running"\nw2|echo "OK: maison 1111111 running"\nw3|touch "${marker}"; echo "OK: maison abcdef1 running"\n`);
  r = run();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /STOPPED: updating w2 failed \(exit 0, want commit abcdef1\)/);
  assert.ok(!fs.existsSync(marker), "the machine after it is not touched");

  fs.mkdirSync(path.join(base, "lock"));
  fs.writeFileSync(path.join(base, "lock", "owner"), "someone else");
  r = run();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /deploy lock held: someone else/);
});
