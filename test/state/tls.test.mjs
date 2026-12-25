// HTTPS, key pinning, maison proxy and the switch-over.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import WebSocket from "ws";
import { startCoordinator, startRealWorker, tmpDir, waitFor, ROOT, shellJob, waitJobs, makeRepo, rmQuiet } from "../helpers.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";

/** openssl from PATH, or the one Git for Windows ships: only to read certificates here (Maison itself needs none). */
let found;
function openssl() {
  if (found) return found;
  const candidates = ["openssl"];
  const exec = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
  if (exec.status === 0) {
    const gitRoot = path.resolve(exec.stdout.trim(), "..", "..", "..");
    candidates.push(path.join(gitRoot, "usr", "bin", "openssl.exe"), path.join(gitRoot, "mingw64", "bin", "openssl.exe"));
  }
  for (const c of candidates) if (!spawnSync(c, ["version"], { stdio: "ignore" }).error) return (found = c);
  throw new Error("no openssl to read certificates with");
}
import { spkiPin, probeChain } from "../../packages/shared/dist/index.js";

const J = { "content-type": "application/json" };
/** A request that trusts `ca` (or nothing extra), without touching this process's default trust. */
function req(url, { method = "GET", ca, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const r = mod.request(u, { method, headers: { ...(body ? J : {}), ...headers }, ...(u.protocol === "https:" ? { ca } : {}) }, (res) => {
      let d = "";
      res.on("data", (x) => (d += x));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on("error", reject);
    r.end(body ? JSON.stringify(body) : undefined);
  });
}
const tlsFor = (dir, extra = []) => ensureTls(dir, "https://127.0.0.1", extra);
const cli = (home, args, env) => node(home, [path.join(ROOT, "packages/cli/dist/index.js"), ...args], env);
function node(home, args, env = {}) {
  const p = spawn(process.execPath, args, { env: { ...process.env, MAISON_HOME: home, MAISON_URL: "", MAISON_TOKEN: "", ...env } });
  let out = "";
  let err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  return new Promise((resolve) => p.on("close", (code) => resolve({ code, out, err })));
}
const writeCli = (home, data) => {
  fs.mkdirSync(path.join(home, "config"), { recursive: true });
  fs.writeFileSync(path.join(home, "config", "cli.json"), JSON.stringify(data));
};

test("the coordinator's own certificates: a name-constrained CA (mode 600 key), a short-lived server certificate; reissued with the same key", () => {
  const dir = tmpDir("bm-tls-");
  try {
    const a = tlsFor(dir);
    const ca = new crypto.X509Certificate(a.ca);
    assert.ok(ca.ca, "a CA");
    const text = execFileSync(openssl(), ["x509", "-noout", "-text"], { input: a.ca, encoding: "utf8" });
    assert.match(text, /Name Constraints: critical[\s\S]*Permitted:[\s\S]*DNS:[\s\S]*IP:127\.0\.0\.1/);
    const leaf = new crypto.X509Certificate(a.cert.split(/(?<=-----END CERTIFICATE-----\n)/)[0]);
    assert.ok(leaf.checkIssued(ca) && leaf.verify(ca.publicKey));
    assert.match(leaf.subjectAltName, /IP Address:127\.0\.0\.1/);
    assert.ok(new Date(leaf.validTo) - Date.now() < 91 * 86400_000, "short-lived");
    if (process.platform !== "win32") for (const f of ["ca.key", "server.key"]) assert.equal(fs.statSync(path.join(dir, "tls", f)).mode & 0o777, 0o600, f);
    assert.equal(a.pin, spkiPin(a.ca));
    // Nothing changed: the same files.
    assert.equal(tlsFor(dir).cert, a.cert);
    // A new name (after a move): CA and server certificate reissued, same keys, same pin.
    const b = tlsFor(dir, ["maison-moved.example"]);
    assert.notEqual(b.ca, a.ca);
    assert.equal(b.pin, a.pin);
    assert.match(execFileSync(openssl(), ["x509", "-noout", "-text"], { input: b.ca, encoding: "utf8" }), /DNS:maison-moved\.example/);
  } finally {
    rmQuiet(dir);
  }
});

test("an idle connection stays open for longer than a client's pause between two requests, over HTTP and HTTPS", async () => {
  const t = tlsFor(tmpDir("bm-tls-idle-"));
  for (const [tls, lib] of [[undefined, http], [t, https]]) {
    const co = await startCoordinator({ tls });
    const agent = new lib.Agent({ keepAlive: true, ...(tls ? { ca: tls.ca } : {}) });
    try {
      const says = await new Promise((resolve, reject) => lib.get(`${co.url}/healthz`, { agent }, (r) => (r.resume(), resolve(r.headers["keep-alive"]))).on("error", reject));
      assert.equal(says, "timeout=65", tls ? "HTTPS" : "HTTP");
    } finally {
      agent.destroy();
      await co.close();
    }
  }
});

test("closing doesn't wait for the idle time of a connection whose request ends meanwhile", async () => {
  const srv = await startCoordinator();
  const agent = new http.Agent({ keepAlive: true });
  try {
    const asked = new Promise((resolve, reject) => {
      const r = http.request(`${srv.url}/api/signin`, { agent, method: "POST", headers: { "content-type": "application/json", "content-length": 2 } }, (a) => (a.resume(), a.on("end", resolve)));
      r.on("error", reject);
      r.write("{");
      setTimeout(() => r.end("}"), 500);
    });
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    await Promise.all([asked, new Promise((r) => srv.server.close(r))]);
    assert.ok(Date.now() - t0 < 5000, `closed after ${Date.now() - t0} ms`);
  } finally {
    agent.destroy();
    await srv.close();
  }
});

test("HTTPS on: TLS and plain HTTP share the port; plain HTTP is refused (pages redirected) except healthz and /api/ca; the socket too", async () => {
  const dir = tmpDir("bm-tls-");
  const t = tlsFor(dir);
  const co = await startCoordinator({ tls: t, cfg: { publicUrl: "https://127.0.0.1" } });
  const plain = co.url.replace("https:", "http:");
  try {
    assert.equal((await req(`${co.url}/api/status`, { ca: t.ca })).status, 200);
    const h = JSON.parse((await req(`${co.url}/healthz`, { ca: t.ca })).body);
    assert.equal(h.tls, true);
    assert.equal(h.pin, t.pin);
    const r = await req(`${plain}/api/status`);
    assert.equal(r.status, 400);
    assert.match(JSON.parse(r.body).error, /only accepts HTTPS: use https:\/\/127\.0\.0\.1:\d+/);
    const page = await req(`${plain}/jobs/j-1?x=1`, { headers: { accept: "text/html" } });
    assert.equal(page.status, 308);
    assert.equal(page.headers.location, `${co.url}/jobs/j-1?x=1`);
    assert.equal((await req(`${plain}/healthz`)).status, 200);
    assert.equal(JSON.parse((await req(`${plain}/api/ca`)).body).pin, t.pin);
    // A connection that is reset before it says anything (a port scan, a dropped VPN) ends only itself.
    for (let i = 0; i < 3; i++) await new Promise((res) => net.connect(Number(new URL(co.url).port), "127.0.0.1", function () { this.resetAndDestroy(); }).on("close", res));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await req(`${co.url}/healthz`, { ca: t.ca })).status, 200);
    // Without trusting the CA, TLS fails (no silent fallback).
    await assert.rejects(req(`${co.url}/api/status`), /self.signed|unable to verify|certificate/i);
    const ws = new WebSocket(`${plain.replace("http", "ws")}/ws`);
    const code = await new Promise((res) => ws.on("unexpected-response", (_q, r2) => res(r2.statusCode)).on("error", () => res("error")));
    assert.equal(code, 400);
    const wss = new WebSocket(`${co.url.replace("https", "wss")}/ws`, { ca: t.ca });
    await new Promise((res, rej) => wss.on("open", res).on("error", rej));
    wss.close();
  } finally {
    await co.close();
    rmQuiet(dir);
  }
});

test("the switch-over grace window: plain HTTP and requests without keys still work; a wrong key is still refused; then keys are enforced", async () => {
  const dir = tmpDir("bm-tls-");
  const t = tlsFor(dir);
  const cfg = { publicUrl: "https://127.0.0.1", requireAuth: true, clientToken: "client-secret", graceUntil: new Date(Date.now() + 3600_000).toISOString() };
  const co = await startCoordinator({ tls: t, cfg });
  const plain = co.url.replace("https:", "http:");
  try {
    assert.equal((await req(`${plain}/api/status`)).status, 200);
    assert.equal((await req(`${co.url}/api/status`, { ca: t.ca })).status, 200);
    assert.equal((await req(`${plain}/api/status`, { headers: { authorization: "Bearer mk_wrong" } })).status, 401);
    assert.match(JSON.parse((await req(`${plain}/healthz`)).body).graceUntil, /^\d{4}-/);
    cfg.graceUntil = new Date(Date.now() - 1).toISOString(); // the window ends (the server reads it live)
    co.c.auth.cfg.graceUntil = cfg.graceUntil;
    assert.equal((await req(`${plain}/api/status`)).status, 400);
    assert.equal((await req(`${co.url}/api/status`, { ca: t.ca })).status, 401);
  } finally {
    await co.close();
    rmQuiet(dir);
  }
});

test("pinning: the CLI refuses a stand-in coordinator with another key; a certificate reissued with the same key is accepted and kept", async () => {
  const dirA = tmpDir("bm-tls-a-");
  const dirB = tmpDir("bm-tls-b-");
  const a = tlsFor(dirA);
  const oldCa = a.ca;
  const b = tlsFor(dirB);
  assert.notEqual(a.pin, b.pin);
  const standIn = await startCoordinator({ tls: b, cfg: { publicUrl: "https://127.0.0.1" } });
  const home = tmpDir("bm-cli-");
  try {
    writeCli(home, { url: standIn.url, coordinatorPin: a.pin, coordinatorCa: a.ca });
    const r = await cli(home, ["workers"]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /presents a different key[\s\S]*refusing/);
    // The real one, after its certificates were reissued (a new name): same key, so accepted, and the new CA kept.
    const a2 = tlsFor(dirA, ["maison-moved.example"]);
    const real = await startCoordinator({ tls: a2, cfg: { publicUrl: "https://127.0.0.1" } });
    try {
      writeCli(home, { url: real.url.replace("https:", "http:"), coordinatorPin: a.pin, coordinatorCa: oldCa });
      const ok = await cli(home, ["workers"]);
      assert.equal(ok.code, 0, ok.err);
      assert.match(ok.err, /certificate changed with the same key/);
      const saved = JSON.parse(fs.readFileSync(path.join(home, "config", "cli.json"), "utf8"));
      assert.equal(saved.coordinatorCa, a2.ca);
      assert.equal(saved.coordinatorPin, a.pin);
      // probeChain sees the pinned key in what the server presents, verified to that CA alone.
      const p = await probeChain(real.url, a2.ca);
      assert.ok(p.trusted && p.pins.includes(a.pin));
      assert.equal((await probeChain(real.url, b.ca)).trusted, false);
    } finally {
      await real.close();
    }
  } finally {
    await standIn.close();
    for (const d of [dirA, dirB, home]) rmQuiet(d);
  }
});

test("pinning: `maison config --url https://...` pins the key it sees (first use) and keeps it; a cli.json from before pinning gets the key on first use; MAISON_URL alone pins nothing", async () => {
  const dirA = tmpDir("bm-tls-c-");
  const dirB = tmpDir("bm-tls-d-");
  const a = tlsFor(dirA);
  const b = tlsFor(dirB);
  const real = await startCoordinator({ tls: a, cfg: { publicUrl: "https://127.0.0.1" } });
  const standIn = await startCoordinator({ tls: b, cfg: { publicUrl: "https://127.0.0.1" } });
  const home = tmpDir("bm-cli-");
  const saved = () => JSON.parse(fs.readFileSync(path.join(home, "config", "cli.json"), "utf8"));
  try {
    const c = await cli(home, ["config", "--url", real.url]);
    assert.equal(c.code, 0, c.err);
    assert.match(c.err, /trusting the coordinator's key .* \(first use/);
    assert.equal(saved().coordinatorPin, a.pin);
    // Later calls check that key, silently.
    const w = await cli(home, ["workers"]);
    assert.equal(w.code, 0, w.err);
    assert.doesNotMatch(w.err, /first use/);
    // The same address, now answered by another key: refused, also by `config` itself, and the pin is kept.
    writeCli(home, { ...saved(), url: standIn.url });
    const again = await cli(home, ["config", "--url", standIn.url]);
    assert.notEqual(again.code, 0);
    assert.match(again.err, /presents a different key/);
    assert.equal(saved().coordinatorPin, a.pin);
    // A cli.json from before pinning (address and key only): the first call pins, the next ones check.
    writeCli(home, { url: real.url });
    const first = await cli(home, ["workers"]);
    assert.equal(first.code, 0, first.err);
    assert.equal(saved().coordinatorPin, a.pin);
    // An address only in MAISON_URL (another coordinator): trusted for that call, nothing saved against cli.json.
    const env = await cli(home, ["workers"], { MAISON_URL: standIn.url });
    assert.notEqual(env.code, 0, "cli.json's pin is for its own address; another key is refused");
    // An http:// address (a publicUrl as coordinator.json writes it) of a coordinator that serves HTTPS pins its
    // key too, and later calls go over https.
    const plain = await cli(home, ["config", "--url", real.url.replace("https:", "http:")]);
    assert.equal(plain.code, 0, plain.err);
    assert.match(plain.err, /the coordinator serves HTTPS: the CLI uses it and keeps its key pin/);
    assert.equal(saved().coordinatorPin, a.pin);
    const overHttps = await cli(home, ["workers"]);
    assert.equal(overHttps.code, 0, overHttps.err);
  } finally {
    await real.close();
    await standIn.close();
    for (const d of [dirA, dirB, home]) rmQuiet(d);
  }
});

test("pinning: a worker refuses a stand-in coordinator; with the right pin it connects over wss and runs a job", async () => {
  const dirA = tmpDir("bm-tls-a-");
  const dirB = tmpDir("bm-tls-b-");
  const a = tlsFor(dirA);
  const b = tlsFor(dirB);
  const standIn = await startCoordinator({ tls: b, cfg: { publicUrl: "https://127.0.0.1" } });
  let w;
  try {
    w = startRealWorker(standIn.url, { workerId: "w-pinned", config: { coordinatorPin: a.pin, coordinatorCa: a.ca, pairing: false } });
    await waitFor(() => w.log().includes("REFUSING the coordinator"), { timeoutMs: 20_000, what: "refusal" });
    assert.equal(standIn.c.workers.get("w-pinned"), undefined);
    await w.stop();
    const real = await startCoordinator({ tls: a, cfg: { publicUrl: "https://127.0.0.1" } });
    try {
      w = startRealWorker(real.url.replace("https:", "http:"), { workerId: "w-pinned", config: { coordinatorPin: a.pin, coordinatorCa: a.ca, pairing: false } });
      await waitFor(() => real.c.workers.get("w-pinned")?.status === "online", { timeoutMs: 30_000, what: "worker online over wss" });
      assert.match(w.log(), /connected to wss:/);
      const repo = makeRepo();
      const job = real.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "echo over-tls"));
      const [done] = await waitJobs(real.c, [job.id]);
      assert.equal(done.status, "passed");
      rmQuiet(repo.dir);
    } finally {
      await w?.stop();
      w = undefined;
      await real.close();
    }
  } finally {
    await w?.stop();
    await standIn.close();
    for (const d of [dirA, dirB]) rmQuiet(d);
  }
});

test("maison proxy: an OpenAI-style client on 127.0.0.1 reaches /v1 over the pinned connection with this machine's key", async () => {
  const dir = tmpDir("bm-tls-");
  const t = tlsFor(dir);
  const co = await startCoordinator({ tls: t, cfg: { publicUrl: "https://127.0.0.1", requireAuth: true, clientToken: "client-secret" } });
  const home = tmpDir("bm-cli-");
  const { key } = co.c.auth.createKey("laptop models", ["models"]);
  let proxy;
  try {
    writeCli(home, { url: co.url, token: key, coordinatorPin: t.pin, coordinatorCa: t.ca });
    const port = await new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
    proxy = spawn(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "proxy", "--port", String(port)], { env: { ...process.env, MAISON_HOME: home, MAISON_URL: "", MAISON_TOKEN: "" } });
    let err = "";
    proxy.stderr.on("data", (d) => (err += d));
    await waitFor(() => err.includes("OpenAI-compatible base URL"), { timeoutMs: 20_000, what: "proxy ready" });
    // The app sends any (or no) API key; the proxy uses this machine's.
    const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: "Bearer anything" } });
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal((await r.json()).object, "list");
    assert.equal((await req(`${co.url}/v1/models`, { ca: t.ca })).status, 401, "the coordinator itself wants a key");
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`)).status, 404, "only /v1");
    // Asked as written: fetch would tidy the path first.
    const raw = (path) => new Promise((ok, no) => http.get({ host: "127.0.0.1", port, path }, (r) => (r.resume(), ok(r.statusCode))).on("error", no));
    for (const p of ["/v1/../api/status", "/v1/%2e%2e/api/status", "/v1/..\\..\\api/whoami", "/v1", `http://127.0.0.1:${port}/v1/models`]) assert.equal(await raw(p), 404, p);
    assert.equal(await raw("/v1/models?x=1"), 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { origin: "https://evil.example" } })).status, 403, "no browser pages");
  } finally {
    proxy?.kill();
    await co.close();
    for (const d of [dir, home]) rmQuiet(d);
  }
});

test("switch-over rehearsal: a worker on the shared token keeps working in the grace window, asks to join, is approved, pins the key and moves to wss; finish and abort edit the config", async () => {
  const dir = tmpDir("bm-tls-");
  const t = tlsFor(dir);
  const cfg = { publicUrl: "https://127.0.0.1", requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret", graceUntil: new Date(Date.now() + 3600_000).toISOString() };
  const co = await startCoordinator({ tls: t, cfg });
  const plain = co.url.replace("https:", "http:");
  let w;
  try {
    w = startRealWorker(plain, { workerId: "w-old", config: { enrollmentToken: "enroll-secret" } });
    await waitFor(() => co.c.workers.get("w-old")?.status === "online", { timeoutMs: 30_000, what: "old worker online over plain HTTP" });
    let pr;
    await waitFor(() => (pr = co.c.access.pairingView()[0]), { timeoutMs: 20_000, what: "pairing request while connected" });
    assert.equal(co.c.workers.get("w-old")?.status, "online", "still working while waiting");
    co.c.access.approvePairing(pr.id);
    await waitFor(() => w.log().includes("connected to wss:"), { timeoutMs: 30_000, what: "moved to wss" });
    await waitFor(() => co.c.workers.get("w-old")?.status === "online", { timeoutMs: 20_000, what: "back online" });
    const wcfg = JSON.parse(fs.readFileSync(path.join(w.home, "worker.json"), "utf8"));
    assert.match(wcfg.enrollmentToken, /^mk_/);
    assert.equal(wcfg.coordinatorPin, t.pin);
    assert.ok(fs.existsSync(path.join(w.home, "coordinator-ca.pem")));
    // The window ends: the worker, on its own key over wss, keeps working.
    co.c.auth.cfg.graceUntil = new Date(Date.now() - 1).toISOString();
    co.c.auth.cfg.legacyTokens = false;
    const repo = makeRepo();
    const job = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "echo after-switch"));
    const [done] = await waitJobs(co.c, [job.id], 90_000);
    assert.equal(done.status, "passed");
    rmQuiet(repo.dir);
    assert.equal((await req(`${co.url}/api/status`, { ca: t.ca, headers: { authorization: "Bearer client-secret" } })).status, 401, "shared tokens end at finish");
  } finally {
    await w?.stop();
    await co.close();
    rmQuiet(dir);
  }
  // The command that edits coordinator.json.
  const home = tmpDir("bm-sw-");
  try {
    const coord = path.join(ROOT, "packages/coordinator/dist/index.js");
    const env = { ...process.env, MAISON_HOME: home };
    const file = path.join(home, "config", "coordinator.json");
    execFileSync(process.execPath, [coord, "init"], { env });
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), requireAuth: false, tls: "off" }));
    const run = (...a) => (execFileSync(process.execPath, [coord, "switch-over", ...a], { env, encoding: "utf8" }), JSON.parse(fs.readFileSync(file, "utf8")));
    let c = run("start", "--hours", "2");
    assert.equal(c.tls, "auto");
    assert.equal(c.requireAuth, true);
    assert.ok(Math.abs(Date.parse(c.graceUntil) - Date.now() - 2 * 3600_000) < 60_000);
    c = run("finish");
    assert.equal(c.graceUntil, undefined);
    assert.equal(c.legacyTokens, false);
    c = run("abort");
    assert.deepEqual([c.tls, c.requireAuth, c.legacyTokens, c.plainHttp], ["auto", false, undefined, true]);
    assert.ok(fs.existsSync(`${file}.bak`));
  } finally {
    rmQuiet(home);
  }
});

test("the CA leaves out localhost and loopback addresses unless named; a pinned CLI on the coordinator's machine set to 127.0.0.1 uses its LAN address", async () => {
  const dir = tmpDir("bm-tls-");
  const home = tmpDir("bm-cli-");
  const t = ensureTls(dir, "https://maison-coordinator.test");
  assert.ok(!t.names.some((n) => ["localhost", "127.0.0.1", "::1"].includes(n)), t.names.join(","));
  assert.ok(t.names.includes("maison-coordinator.test"));
  const text = execFileSync(openssl(), ["x509", "-noout", "-text"], { input: t.ca, encoding: "utf8" });
  assert.ok(!/DNS:localhost|IP:127\.0\.0\.1/.test(text), text);
  const co = await startCoordinator({ tls: t, cfg: { host: "0.0.0.0", publicUrl: "https://maison-coordinator.test" } });
  try {
    writeCli(home, { url: `http://127.0.0.1:${co.port}`, coordinatorPin: t.pin, coordinatorCa: t.ca });
    const r = await cli(home, ["workers"]);
    assert.equal(r.code, 0, r.err);
    // maison update asks for the releases in its own way.
    const ask = `const { clientFor } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "packages/cli/dist/update.js")).href)}); console.log((await clientFor(${JSON.stringify(dir)}).get("/api/releases")).status);`;
    const u = await node(home, ["--input-type=module", "-e", ask]);
    assert.equal(u.out.trim(), "200", u.err);
  } finally {
    await co.close();
    for (const d of [dir, home]) rmQuiet(d);
  }
});

test("maison-coordinator --help prints its help, an unknown command is refused, and neither creates anything; a worker's data folder never becomes a coordinator by accident", () => {
  const home = tmpDir("bm-args-");
  const coord = path.join(ROOT, "packages/coordinator/dist/index.js");
  const run = (...a) => spawnSync(process.execPath, [coord, ...a], { env: { ...process.env, MAISON_HOME: home }, encoding: "utf8", timeout: 20_000 });
  try {
    for (const a of [["--help"], ["-h"], ["run", "--help"]]) {
      const r = run(...a);
      assert.equal(r.status, 0, a.join(" "));
      assert.match(r.stdout, /^maison coordinator( run)?: /);
    }
    const typo = run("serve");
    assert.equal(typo.status, 2);
    assert.match(typo.stderr, /^maison coordinator: serve isn't a command\./);
    assert.deepEqual(fs.readdirSync(home), [], "nothing written");
    fs.mkdirSync(path.join(home, "config"));
    fs.writeFileSync(path.join(home, "config", "worker.json"), JSON.stringify({ workerId: "w" }));
    for (const a of [[], ["run"], ["reset-owner"]]) {
      const r = run(...a);
      assert.equal(r.status, 78, a.join(" ") + r.stderr);
      assert.match(r.stderr, /belongs to a worker[\s\S]*maison-coordinator init/);
    }
    assert.deepEqual(fs.readdirSync(path.join(home, "config")), ["worker.json"]);
    assert.equal(run("init").status, 0, "init is the explicit way");
    assert.ok(fs.existsSync(path.join(home, "config", "coordinator.json")));
  } finally {
    rmQuiet(home);
  }
});
