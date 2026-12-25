// A worker given a key and an http:// address (as a single-machine install does: the coordinator was set up
// a moment ago on this machine) moves to the coordinator's https:// address and keeps its key pin, trusting it on
// first use as a join does. Before, a new install (HTTPS on) refused it ("only accepts HTTPS") and it retried
// forever. A coordinator without HTTPS keeps the http:// address, and nothing is said.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { startCoordinator, tmpDir, ROOT, rmQuiet } from "../helpers.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";

const WORKER = path.join(ROOT, "packages/worker/dist/index.js");

function init(home, url) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [WORKER, "init", "--token-stdin", "--url", url, "--id", "solo"], { env: { ...process.env, MAISON_HOME: home } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.stdin.end("bmk_not_checked_at_init\n");
    p.on("close", (code) => resolve({ code, out, cfg: JSON.parse(fs.readFileSync(path.join(home, "config", "worker.json"), "utf8")) }));
  });
}

test("worker init with a key and an http:// address: moves to https and pins a coordinator that serves it", async (t) => {
  const dir = tmpDir("bm-winit-");
  t.after(() => rmQuiet(dir));
  const tls = ensureTls(path.join(dir, "co"), "https://127.0.0.1");
  const co = await startCoordinator({ tls, cfg: { publicUrl: "https://127.0.0.1" } });
  t.after(() => co.close());
  const plain = co.url.replace("https:", "http:");
  const home = path.join(dir, "w");
  fs.mkdirSync(home);
  const r = await init(home, plain);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.cfg.coordinatorUrl, co.url);
  assert.equal(r.cfg.coordinatorPin, tls.pin);
  assert.ok(r.cfg.coordinatorCa?.includes("BEGIN CERTIFICATE"));
  assert.ok(fs.existsSync(path.join(home, "config", "coordinator-ca.pem")));
  assert.match(r.out, new RegExp(`the coordinator serves HTTPS: this worker uses ${co.url.replace(/[.]/g, "\\.")} and keeps its key pin`));

  // Plain HTTP only: the address stays, no pin, nothing said about certificates.
  const co2 = await startCoordinator();
  t.after(() => co2.close());
  const home2 = path.join(dir, "w2");
  fs.mkdirSync(home2);
  const r2 = await init(home2, co2.url);
  assert.equal(r2.code, 0, r2.out);
  assert.equal(r2.cfg.coordinatorUrl, co2.url);
  assert.equal(r2.cfg.coordinatorPin, undefined);
  assert.doesNotMatch(r2.out, /certificate|HTTPS/);
});
