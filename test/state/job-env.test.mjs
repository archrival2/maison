// A job's env can't reach past its sandbox. bwrap is started by its full path (a PATH pointing at the checkout
// can't put a fake one in its place), and variables that load code into the shell or the sandbox's program before it
// closes (LD_PRELOAD, BASH_ENV, ...) or that are Maison's own are refused at submit and dropped by the worker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startCoordinator, makeRepo, cliPush } from "../helpers.mjs";
import { unsafeEnvNames } from "../../packages/shared/dist/index.js";
import { wrapCommand, bwrapPath } from "../../packages/worker/dist/sandbox.js";
import { jobEnv } from "../../packages/worker/dist/runner.js";
import { tmpDir, rmQuiet } from "../helpers.mjs";

test("which names a job's env may not set", () => {
  assert.deepEqual(unsafeEnvNames({ LD_PRELOAD: "x", ld_library_path: "x", DYLD_INSERT_LIBRARIES: "x", BASH_ENV: "x", ENV: "x", "BASH_FUNC_ls%%": "x", SHELLOPTS: "x", IFS: "x", MAISON_URL: "x", BUILDMESH_X: "x", "A=B": "x", "": "x" }).length, 12);
  assert.deepEqual(unsafeEnvNames({ PATH: "/opt/bin:/usr/bin", NODE_ENV: "test", CI: "1", MY_FLAG: "on", _X1: "y" }), []);
});

test("submit refuses them, saying which; the worker drops them if an older coordinator didn't", async () => {
  const co = await startCoordinator();
  try {
    const { bundleId } = await cliPush(co.url, makeRepo().dir);
    const post = (env) => fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId, type: "shell", action: "run", command: "true", sandbox: true, env }) });
    const bad = await post({ PATH: ".:/usr/bin:/bin", LD_PRELOAD: "./evil.so", BASH_ENV: "./evil.sh" });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /^env can't set LD_PRELOAD, BASH_ENV: variables that load code/);
    assert.equal((await post({ PATH: "/opt/x/bin:/usr/bin", MY_FLAG: "1" })).status, 201);
  } finally {
    await co.close();
  }
  const env = jobEnv("/tmp/cache", { jobId: "j-1", type: "shell", action: "run", env: { LD_PRELOAD: "./evil.so", MAISON_TOKEN: "x", MY_FLAG: "1" } }, {});
  assert.equal(env.LD_PRELOAD, undefined);
  assert.equal(env.MAISON_TOKEN, undefined);
  assert.equal(env.MY_FLAG, "1");
});

test("bwrap is started by its full path, never looked up in the job's PATH", () => {
  const scratch = tmpDir("bm-sbx-");
  try {
    const w = wrapCommand("bwrap", "npm test", { scratch, writable: [scratch], readable: [], hidden: [] });
    assert.ok(bwrapPath().startsWith("/"), bwrapPath());
    assert.match(w.cmd, new RegExp(`; exec '${bwrapPath().replace(/[/.]/g, "\\$&")}' `));
    assert.doesNotMatch(w.cmd, /exec bwrap /);
  } finally {
    rmQuiet(scratch);
  }
});
