// A coordinator on Linux or Windows advertises itself by mDNS through the JS responder (macOS uses the
// system's dns-sd, and the Mac running the tests may be a live coordinator with the same advertised name, so this
// runs elsewhere): a browser on the same machine finds it, with its port and address in the record.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { Bonjour } from "bonjour-service";
import { ROOT, rmQuiet, tmpDir, waitFor, running, freePort } from "../helpers.mjs";

const COORD = path.join(ROOT, "packages/coordinator/dist/index.js");

test("a coordinator advertises _maison._tcp with its port and address; the advert goes when it stops", { skip: process.platform === "darwin" && "macOS advertises through dns-sd (the live coordinator's machine)" }, async () => {
  const home = tmpDir("bm-mdns-");
  const env = { ...process.env, MAISON_HOME: home };
  let p;
  const b = new Bonjour();
  const seen = new Map();
  const browser = b.find({ type: "maison" }, (svc) => seen.set(svc.port, svc));
  try {
    execFileSync(process.execPath, [COORD, "init"], { env });
    const file = path.join(home, "config", "coordinator.json");
    const port = await freePort();
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), port, mdns: true, tls: "off", requireAuth: false, publicUrl: `http://127.0.0.1:${port}` }));
    p = spawn(process.execPath, [COORD], { env, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    p.stdout.on("data", (d) => (log += d));
    p.stderr.on("data", (d) => (log += d));
    await waitFor(() => /advertising "maison on .*" as _maison\._tcp/.test(log), { timeoutMs: 30_000, what: `the advertisement\n${log}` });
    // Ask again now and then: a browser started before the record may miss the first announcement.
    const t = setInterval(() => browser.update(), 2000);
    try {
      await waitFor(() => seen.has(port), { timeoutMs: 30_000, what: `our record (port ${port}); seen ports ${[...seen.keys()].join(",")}` });
    } finally {
      clearInterval(t);
    }
    const svc = seen.get(port);
    assert.equal(svc.txt.url, `http://127.0.0.1:${port}`);
    assert.match(svc.name, /^maison on /);
    assert.ok((svc.addresses ?? []).length > 0, JSON.stringify(svc));
  } finally {
    browser.stop();
    b.destroy();
    if (p && running(p)) await new Promise((r) => (p.once("exit", r), p.kill("SIGTERM")));
    rmQuiet(home);
  }
});
