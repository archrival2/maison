// Stopping a child whose spawn failed must not signal our own process group (Node sends kill(0, ...) while the
// failed child has no pid yet). Found in use: the CPU meter's test took down the whole `npm test` job on WSL.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ROOT } from "../helpers.mjs";

const run = (code) =>
  new Promise((resolve) => {
    // Its own process group (detached), so a group-wide signal can only reach it, never this test runner.
    const p = spawn(process.execPath, ["--input-type=module", "-e", code], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("exit", (c, sig) => resolve({ c, sig, out }));
  });

test("stopChild on a child whose program is missing leaves our process group alone", { skip: process.platform === "win32" && "Windows has no process groups to signal" }, async () => {
  const shared = pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href;
  const r = await run(`
    import { spawn } from "node:child_process";
    import { stopChild } from ${JSON.stringify(shared)};
    for (let i = 0; i < 20; i++) { const p = spawn("/no/such/program-${process.pid}", []); p.on("error", () => {}); stopChild(p); }
    setTimeout(() => console.log("alive"), 300);
  `);
  assert.equal(r.sig, null, `killed by ${r.sig}`);
  assert.match(r.out, /alive/);
});
