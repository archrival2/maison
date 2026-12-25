// A stranger picks the coordinator's port at init (--port), and a port in use is said plainly, not a stack.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, tmpDir, rmQuiet } from "../helpers.mjs";

const COORD = path.join(ROOT, "packages/coordinator/dist/index.js");

function run(home, args, ms = 60_000) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [COORD, ...args], { env: { ...process.env, MAISON_HOME: home, MAISON_LOG_FILE: "" } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => p.kill(), ms);
    p.on("close", (code) => (clearTimeout(t), resolve({ code, out })));
  });
}

test("coordinator port: init --port sets a new config's port; a port in use stops it with what to do", async (t) => {
  const home = path.join(tmpDir("bm-port-"), "maison-data");
  t.after(() => rmQuiet(path.dirname(home)));
  // A port taken by another program.
  const busy = net.createServer();
  await new Promise((r) => busy.listen(0, "127.0.0.1", r));
  t.after(() => busy.close());
  const port = busy.address().port;

  for (const bad of ["0", "70000", "x"]) {
    const r = await run(home, ["init", "--port", bad]);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /--port needs a port number \(1-65535\)/);
  }
  const init = await run(home, ["init", "--port", String(port)]);
  assert.equal(init.code, 0, init.out);
  const file = path.join(home, "config", "coordinator.json");
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.port, port);
  // Never advertise from a test coordinator; and listen where the busy port is.
  fs.writeFileSync(file, JSON.stringify({ ...cfg, mdns: false, host: "127.0.0.1", tls: "off" }, null, 2));

  // Rerunning init with another port keeps the config's and says so.
  const again = await run(home, ["init", "--port", String(port + 1)]);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, new RegExp(`already sets port ${port}; --port ${port + 1} applies only to a new config`));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).port, port);

  const r = await run(home, ["run"]);
  assert.equal(r.code, 78, r.out);
  assert.match(r.out, new RegExp(`port ${port} is in use by another program \\(or another coordinator\\); free it, or set "port" in .*coordinator\\.json`));
  assert.doesNotMatch(r.out, /EADDRINUSE|at .*server\.js/);
});
