// The acceptance suite's own pool, set up as a new install sets one up (coordinator init, an owner key, the
// CLI pinning the coordinator's certificate on first use, a worker joining with a code over HTTPS), runs two checks.
// It covers the install path end to end: `maison-worker init --join` once failed on a new data folder (no config/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ROOT } from "../helpers.mjs";

test("acceptance --local: a fresh pool with keys and HTTPS comes up, a worker joins by code, checks pass", { timeout: 240_000 }, () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.MAISON_URL;
  delete env.MAISON_TOKEN;
  env.ACCEPT_FIND_TOOLS = "0";
  const r = spawnSync(process.execPath, [path.join(ROOT, "acceptance/run.mjs"), "--local", "--only", "cross-origin,status-api"], { env, encoding: "utf8", timeout: 230_000 });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, out.slice(-3000));
  assert.match(out, /against https:\/\/127\.0\.0\.1:\d+ \(a local pool of its own\)/);
  assert.match(out, /1 worker\(s\) online/);
  assert.match(out, /^(\d+)\/\1 passed, 0 skipped/m, out.slice(-1500));
});
