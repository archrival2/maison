// Every program refuses an old Node with one plain sentence, before anything else runs (no TypeError from
// deep inside). An old Node is simulated: a preload makes process.versions say 18.20.0 (and 22.18.0, 23.11.0, 24.4.0:
// no tls.setDefaultCACertificates).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ROOT, tmpDir, rmQuiet } from "../helpers.mjs";

const PROGRAMS = {
  "maison (CLI)": "packages/cli/dist/index.js",
  "maison (single file)": "packages/cli/dist/maison.mjs",
  coordinator: "packages/coordinator/dist/index.js",
  worker: "packages/worker/dist/index.js",
  helper: "packages/worker/dist/helper/index.js",
};

test("an old Node gets \"needs Node 22.19.0 or newer\" from every program, and nothing else runs", (t) => {
  const dir = tmpDir("bm-node-");
  t.after(() => rmQuiet(dir));
  const pre = path.join(dir, "old-node.mjs");
  fs.writeFileSync(pre, 'Object.defineProperty(process, "versions", { value: { ...process.versions, node: "18.20.0" } });\n');
  for (const [name, rel] of Object.entries(PROGRAMS)) {
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(pre).href, path.join(ROOT, rel), "--version"], {
      encoding: "utf8",
      env: { ...process.env, MAISON_HOME: dir },
    });
    assert.equal(r.status, 1, `${name}: ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, "", `${name} printed nothing else`);
    assert.match(r.stderr, /^maison: needs Node 22\.19\.0 or newer \(on Node 24, 24\.5\.0 or newer; not Node 23\); this is Node 18\.20\.0 \(.+\)\. Install a current Node/, name);
    assert.doesNotMatch(r.stderr, /TypeError|at .*\.js:\d+/, name);
  }
  // Nodes without tls.setDefaultCACertificates are refused too.
  for (const v of ["22.18.0", "23.11.0", "24.4.0"]) {
    fs.writeFileSync(pre, `Object.defineProperty(process, "versions", { value: { ...process.versions, node: "${v}" } });\n`);
    for (const [name, rel] of Object.entries(PROGRAMS)) {
      const r = spawnSync(process.execPath, ["--import", pathToFileURL(pre).href, path.join(ROOT, rel), "--version"], { encoding: "utf8", env: { ...process.env, MAISON_HOME: dir } });
      assert.equal(r.status, 1, `${name} ${v}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, new RegExp(`^maison: needs Node 22\\.19\\.0 or newer .*; this is Node ${v.replace(/\./g, "\\.")} `), `${name} ${v}`);
    }
  }
  // This Node is new enough: the same programs start.
  const ok = spawnSync(process.execPath, [path.join(ROOT, PROGRAMS["maison (CLI)"]), "help"], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  for (const f of ["package.json", ...["shared", "cli", "coordinator", "worker"].map((p) => `packages/${p}/package.json`)])
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8")).engines?.node, ">=22.19 <23 || >=24.5", f);
});
