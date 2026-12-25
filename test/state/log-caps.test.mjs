// Every log Maison writes has a size cap. Each moves to <name>.1 once it is over its cap (replacing the one
// before), so it takes at most twice the cap: the programs' own logs, the helper's, the update log, and on Windows
// the service wrapper's.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ROOT, rmQuiet, tmpDir } from "../helpers.mjs";
import { appendCapped, LOG_CAPS } from "../../packages/shared/dist/config.js";

test("a program's log moves to .1 at its cap, and keeps only that one", () => {
  const dir = tmpDir("bm-logcap-");
  try {
    const file = path.join(dir, "logs", "worker.log");
    const shared = pathToFileURL(path.join(ROOT, "packages/shared/dist/config.js")).href;
    const script = `import { setupProcessLogging } from ${JSON.stringify(shared)};
setupProcessLogging();
for (let i = 0; i < 500; i++) console.log("line " + i + " " + "x".repeat(90));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, MAISON_LOG_FILE: file, MAISON_LOG_MAX_BYTES: "10000" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.statSync(file).size <= 10_000, `worker.log is ${fs.statSync(file).size} bytes`);
    assert.ok(fs.statSync(file + ".1").size <= 10_000);
    assert.ok(!fs.existsSync(file + ".2"), "one old file, no more");
    assert.match(fs.readFileSync(file, "utf8"), /line 499 /, "the newest lines are in the log itself");
  } finally {
    rmQuiet(dir);
  }
});

test("appendCapped (the helper's and the update log) moves the log aside at its cap", () => {
  const dir = tmpDir("bm-logcap-");
  try {
    const file = path.join(dir, "logs", "deploys.log");
    for (let i = 0; i < 100; i++) appendCapped(file, `${"y".repeat(99)}\n`, 1000);
    assert.ok(fs.statSync(file).size <= 1100);
    assert.ok(fs.existsSync(file + ".1"));
    assert.deepEqual(Object.keys(LOG_CAPS).sort(), ["deploys", "helper", "service", "wrapper"]);
  } finally {
    rmQuiet(dir);
  }
});
