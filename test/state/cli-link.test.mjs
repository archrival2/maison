// The CLI wrappers in bin/ must work through a symlink (docs/checkout.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, startCoordinator, tmpDir, rmQuiet } from "../helpers.mjs";

test("bin/maison works when called through a symlink in another folder", { skip: process.platform === "win32" }, async () => {
  const co = await startCoordinator();
  const dir = tmpDir("bm-bin-");
  try {
    for (const name of ["maison"]) {
      fs.symlinkSync(path.join(ROOT, "bin", name), path.join(dir, name));
      const out = await new Promise((resolve, reject) => {
        const p = spawn(path.join(dir, name), ["workers", "--json"], { env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: dir } });
        let s = "";
        p.stdout.on("data", (d) => (s += d));
        p.stderr.on("data", (d) => (s += d));
        p.on("exit", (code) => (code === 0 ? resolve(s) : reject(new Error(`${name} exit ${code}: ${s}`))));
      });
      assert.deepEqual(JSON.parse(out), [], name);
    }
  } finally {
    rmQuiet(dir);
    await co.close();
  }
});
