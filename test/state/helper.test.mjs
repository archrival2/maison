// The per-user helper. Its own key (scope helper), pairing and join codes, services it may start only when
// its user allowed them, words when it is missing, revocation cutting it off, restart on a new build, install plans.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { programIn, Services } from "../../packages/worker/dist/helper/services.js";
import { startCoordinator, tmpDir, waitFor, ROOT, rmQuiet, track, running, freePort } from "../helpers.mjs";

const HELPER = path.join(ROOT, "packages/worker/dist/helper/index.js");
const J = { "content-type": "application/json" };
const post = (url, p, body, headers = {}) => fetch(url + p, { method: "POST", headers: { ...J, ...headers }, body: JSON.stringify(body ?? {}) });

/** A helper process (serve, or run = the supervisor) with its own home and settings. */
function startHelper(url, { config = {}, cmd = "serve", env = {}, home = tmpDir("bm-helper-") } = {}) {
  if (config) fs.writeFileSync(path.join(home, "helper.json"), JSON.stringify({ schemaVersion: 1, machine: "box1", helperId: "box1-me", ...config }));
  const e = { ...process.env, MAISON_HELPER_HOME: home, MAISON_HOME: path.join(home, "no-worker"), MAISON_URL: url, ...env };
  delete e.NODE_TEST_CONTEXT;
  const p = track(spawn(process.execPath, [HELPER, cmd], { env: e, stdio: ["ignore", "pipe", "pipe"] }));
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return {
    p,
    home,
    log: () => out,
    async stop() {
      if (running(p)) {
        p.kill("SIGTERM");
        await new Promise((r) => p.once("exit", r));
      }
      rmQuiet(home);
    },
  };
}

/** A tiny service: an HTTP server answering /health on a port. */
function serviceScript(dir) {
  const f = path.join(dir, "svc.mjs");
  fs.writeFileSync(f, `import http from "node:http"; http.createServer((q, s) => { s.writeHead(q.url === "/health" ? 200 : 404); s.end("ok"); }).listen(Number(process.argv[2]), "127.0.0.1");\n`);
  return f;
}

test("auth on: a helper asks to join, the owner approves it, and its key can only open the helper socket", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  const owner = { authorization: "Bearer client-secret" };
  const h = startHelper(co.url);
  try {
    await waitFor(() => co.c.access.pairingView().some((r) => r.kind === "helper"), { what: "helper pairing request" });
    const req = co.c.access.pairingView().find((r) => r.kind === "helper");
    assert.equal(req.workerId, "box1-me");
    await waitFor(() => h.log().includes(`code ${req.code}`), { what: "the helper logs the code to compare" });
    const a = await (await post(co.url, `/api/pairing/${req.id}/approve`, {}, owner)).json();
    assert.equal(a.kind, "helper");
    await waitFor(async () => (await (await fetch(`${co.url}/api/helpers`, { headers: owner })).json()).helpers.length === 1, { what: "helper connected" });
    const key = JSON.parse(fs.readFileSync(path.join(h.home, "helper.json"), "utf8")).key;
    assert.match(key, /^mk_/);
    const keys = await (await fetch(`${co.url}/api/keys`, { headers: owner })).json();
    assert.deepEqual(keys.keys.find((k) => k.name === "helper box1-me").scopes, ["helper"]);
    const hk = { authorization: `Bearer ${key}` };
    for (const [m, p] of [["GET", "/api/status"], ["GET", "/api/jobs"], ["GET", "/api/whoami"], ["GET", "/api/helpers"], ["POST", "/api/helpers/box1/services/x/start"], ["GET", "/git/x/HEAD"]])
      assert.equal((await fetch(co.url + p, { method: m, headers: { ...hk, ...J }, ...(m === "POST" ? { body: "{}" } : {}) })).status, 403, `${m} ${p} refused to a helper key`);
    // The worker socket refuses it too.
    const { default: WebSocket } = await import("ws");
    const code = await new Promise((r) => {
      const ws = new WebSocket(co.url.replace(/^http/, "ws") + "/ws", { headers: hk });
      ws.on("unexpected-response", (_q, res) => r(res.statusCode));
      ws.on("open", () => r("open"));
    });
    assert.equal(code, 403);
  } finally {
    await h.stop();
    await co.close();
  }
});

test("a join code made for a helper gives it a helper key (init --join)", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "c" } });
  const home = tmpDir("bm-helper-");
  try {
    const { code } = co.c.access.createJoinCode();
    const r = await new Promise((resolve) => {
      const p = spawn(process.execPath, [HELPER, "init", "--url", co.url, "--join", code, "--machine", "box2"], { env: { ...process.env, MAISON_HELPER_HOME: home, MAISON_HOME: path.join(home, "nw") } });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("close", (c) => resolve({ c, out }));
    });
    assert.equal(r.c, 0, r.out);
    const cfg = JSON.parse(fs.readFileSync(path.join(home, "helper.json"), "utf8"));
    assert.match(cfg.key, /^mk_/);
    assert.equal(cfg.features.services.enabled, false, "every feature starts off");
    const k = co.c.auth.listKeys().find((x) => x.scopes.includes("helper"));
    assert.ok(k, "a helper key");
    assert.deepEqual(k.scopes, ["helper"]);
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(home, "helper.json")).mode & 0o777, 0o600);
  } finally {
    rmQuiet(home);
    await co.close();
  }
});

test("services: only allowed ones start and stop; turned off, not allowed or no helper each say why", async () => {
  const co = await startCoordinator();
  const dir = tmpDir("bm-svc-");
  const port = await freePort();
  const svc = { command: [process.execPath, serviceScript(dir), String(port)], cwd: dir, url: `http://127.0.0.1:${port}`, healthPath: "/health", startTimeoutSec: 20 };
  const call = async (p) => {
    const r = await post(co.url, p);
    return { status: r.status, body: await r.json() };
  };
  // No helper at all.
  let r = await call("/api/helpers/box1/services/img/start");
  assert.equal(r.status, 409);
  assert.match(r.body.error, /no helper is running on box1 \(not installed, or stopped\)/);
  const h = startHelper(co.url, { config: { features: { services: { enabled: false, allow: { img: svc } } } } });
  try {
    await waitFor(() => co.c.helpers.find("box1"), { what: "helper connected" });
    r = await call("/api/helpers/box1/services/img/start");
    assert.match(r.body.error, /services is turned off in the helper's settings on box1/);
    // Turned on (helper.json is re-read without a restart), with folders that don't include the service's.
    const cfgFile = path.join(h.home, "helper.json");
    const other = tmpDir("bm-other-");
    fs.writeFileSync(cfgFile, JSON.stringify({ schemaVersion: 1, machine: "box1", helperId: "box1-me", features: { services: { enabled: true, folders: [other], allow: { img: svc } } } }));
    await waitFor(() => co.c.helpers.find("box1")?.features.find((f) => f.name === "services").enabled, { what: "settings reloaded" });
    r = await call("/api/helpers/box1/services/nope/start");
    assert.match(r.body.error, /doesn't allow the services entry "nope"/);
    r = await call("/api/helpers/box1/services/img/start");
    assert.equal(r.status, 409);
    assert.match(r.body.error, /outside the folders/);
    fs.writeFileSync(cfgFile, JSON.stringify({ schemaVersion: 1, machine: "box1", helperId: "box1-me", features: { services: { enabled: true, folders: [dir], allow: { img: svc } } } }));
    await waitFor(() => co.c.helpers.find("box1")?.features.find((f) => f.name === "services").folders?.[0] === dir, { what: "settings reloaded" });
    r = await call("/api/helpers/box1/services/img/start");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.service.state, "running");
    assert.equal((await fetch(`${svc.url}/health`)).status, 200, "it answers");
    const view = await (await fetch(`${co.url}/api/status`)).json();
    assert.equal(view.helpers.helpers[0].services.find((s) => s.name === "img").state, "running", "listed in the status (dashboard)");
    r = await call("/api/helpers/box1/services/img/stop");
    assert.equal(r.body.service.state, "stopped");
    await waitFor(async () => !(await fetch(`${svc.url}/health`).then(() => true, () => false)), { what: "service stopped" });
    rmQuiet(other);
  } finally {
    await h.stop();
    await co.close();
    rmQuiet(dir);
  }
});

test("revoking a helper's key cuts it off within 5 seconds, and its features say why", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "c" } });
  const owner = { authorization: "Bearer c" };
  const { key, row } = co.c.auth.createKey("helper box1-me", ["helper"]);
  const h = startHelper(co.url, { config: { key, features: { services: { enabled: true, allow: {} } } } });
  try {
    await waitFor(() => co.c.helpers.find("box1"), { what: "helper connected" });
    const t0 = Date.now();
    assert.equal((await fetch(`${co.url}/api/keys/${row.id}`, { method: "DELETE", headers: owner })).status, 200);
    await waitFor(() => !co.c.helpers.find("box1"), { timeoutMs: 5000, what: "helper cut off" });
    assert.ok(Date.now() - t0 < 5000);
    const r = await (await post(co.url, "/api/helpers/box1/services/x/start", {}, owner)).json();
    assert.match(r.error, /the helper on box1 is not connected: its key was revoked/);
    // It drops the revoked key and asks to join again instead of retrying it.
    await waitFor(() => co.c.access.pairingView().some((p) => p.kind === "helper"), { what: "asks again" });
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.home, "helper.json"), "utf8")).key, undefined);
    assert.match(h.log(), /key was revoked/);
  } finally {
    await h.stop();
    await co.close();
  }
});

test("the supervisor restarts the helper when Maison's build changes on disk (update or rollback)", async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-helper-");
  const bi = path.join(home, "build-info.json");
  fs.writeFileSync(bi, JSON.stringify({ commit: "aaaaaaa" }));
  const h = startHelper(co.url, { cmd: "run", home, env: { MAISON_HELPER_BUILD_INFO: bi } });
  try {
    await waitFor(() => co.c.helpers.find("box1"), { what: "helper connected" });
    const first = co.c.helpers.find("box1").connectedAt;
    fs.writeFileSync(bi, JSON.stringify({ commit: "bbbbbbb" }));
    await waitFor(() => (co.c.helpers.find("box1")?.connectedAt ?? first) > first, { timeoutMs: 30_000, what: "helper restarted" });
    const log = fs.readFileSync(path.join(home, "logs", "helper.log"), "utf8");
    assert.match(log, /Maison was updated \(aaaaaaa -> bbbbbbb\); restarting the helper/);
  } finally {
    await h.stop();
    await co.close();
  }
});

test("install plans: a LaunchAgent, a logon task and a systemd user unit, each running the supervisor as the user", async () => {
  const { installPlan } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/helper/install.js")).href);
  const base = { name: "t-helper", program: "/usr/bin/node", args: ["/opt/maison/helper.js", "run"], env: { MAISON_HELPER_HOME: "/h" }, home: "/Users/u" };
  const mac = installPlan({ ...base, platform: "darwin", uid: 501 });
  assert.equal(mac.file, "/Users/u/Library/LaunchAgents/t-helper.plist");
  assert.match(mac.content, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(mac.content, /<string>\/opt\/maison\/helper\.js<\/string>\s*<string>run<\/string>/);
  assert.deepEqual(mac.commands[0], ["launchctl", "bootstrap", "gui/501", mac.file]);
  assert.deepEqual(mac.remove[0], ["launchctl", "bootout", "gui/501/t-helper"]);
  const win = installPlan({ ...base, env: {}, program: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\maison\\helper.js", "run"], platform: "win32", user: "PC\\me" });
  assert.match(win.content, /<LogonTrigger><Enabled>true<\/Enabled><UserId>PC\\me<\/UserId><\/LogonTrigger>/);
  assert.match(win.content, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(win.content, /--headless/);
  assert.match(win.content, /&quot;C:\\Program Files\\nodejs\\node\.exe&quot;/);
  assert.deepEqual(win.commands[0].slice(0, 3), ["schtasks", "/Create", "/TN"]);
  const lin = installPlan({ ...base, platform: "linux", home: "/home/u" });
  assert.equal(lin.file, "/home/u/.config/systemd/user/t-helper.service");
  assert.match(lin.content, /ExecStart="\/usr\/bin\/node" "\/opt\/maison\/helper\.js" "run"/);
  assert.match(lin.content, /WantedBy=default\.target/);
  assert.match(lin.content, /Environment="MAISON_HELPER_HOME=\/h"/);
});

test("without any helper, the rest of the pool works and /api/helpers is empty", async () => {
  const co = await startCoordinator();
  try {
    const r = await (await fetch(`${co.url}/api/helpers`)).json();
    assert.deepEqual(r, { helpers: [], gone: [] });
    assert.equal((await fetch(`${co.url}/api/status`)).status, 200);
  } finally {
    await co.close();
  }
});

test("asked from the dashboard, a helper ends and its supervisor starts it again; one without a supervisor refuses", async () => {
  const co = await startCoordinator();
  const h = startHelper(co.url, { cmd: "run" }), alone = startHelper(co.url, { config: { machine: "box2", helperId: "box2-me" } });
  try {
    await waitFor(() => co.c.helpers.find("box1") && co.c.helpers.find("box2"), { what: "both helpers" });
    const first = co.c.helpers.find("box1");
    assert.equal(first.restarts, true);
    assert.equal(co.c.helpers.find("box2").restarts, false);
    assert.deepEqual((({ ok, error }) => ({ ok, error }))(await co.c.helpers.restart("box2")), { ok: false, error: "nothing would start it again" });
    assert.equal((await co.c.helpers.restart("box1")).ok, true);
    await waitFor(() => { const n = co.c.helpers.find("box1"); return n && n.ws !== first.ws; }, { what: "the helper back", timeoutMs: 15_000 });
    assert.ok(running(alone.p));
  } finally {
    await h.stop();
    await alone.stop();
    await co.close();
  }
});

test("services: on Windows a program named without a folder may be in the service's own", () => {
  const cwd = tmpDir("bm-svc-");
  fs.writeFileSync(path.join(cwd, "server.exe"), "");
  for (const name of ["server", "server.exe"]) assert.equal(programIn(cwd, name, "win32"), path.join(cwd, "server.exe"));
  assert.deepEqual([programIn(cwd, "node", "win32"), programIn(undefined, "server", "win32"), programIn(cwd, "server.exe", "linux")], ["node", "server", "server.exe"]);
});

test("services: a pid saved before the machine restarted is another program now, never ours to stop", async () => {
  const home = tmpDir("bm-helper-boot-");
  const svc = { img: { command: ["x"] }, old: { command: ["x"] } };
  fs.writeFileSync(path.join(home, "services.json"), JSON.stringify({ img: { pid: process.pid, since: Date.now() }, old: { pid: process.pid, since: 1000 } }));
  const s = new Services(home, () => svc, () => undefined, () => {});
  assert.deepEqual((await s.list()).map((x) => x.state), ["running", "stopped"]);
  rmQuiet(home);
});

test("with pairing off, a helper whose key is refused waits longer each time instead of asking without a pause", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, clientToken: "client-secret" } });
  const h = startHelper(co.url, { config: { key: "mk_revoked", pairing: false } });
  try {
    await waitFor(() => /reconnecting in 2 s/.test(h.log()), { timeoutMs: 20_000, what: "a longer wait" });
    assert.ok((h.log().match(/refused this helper/g) ?? []).length <= 3, h.log());
  } finally {
    await h.stop();
    await co.close();
  }
});

test("services: asked to start twice at once, a service starts once and both get its answer", async () => {
  const dir = tmpDir("bm-twice-"), home = tmpDir("bm-twice-h-");
  const port = await freePort();
  const script = path.join(dir, "svc.cjs");
  fs.writeFileSync(script, `require("fs").appendFileSync("starts", "x"); require("http").createServer((q, s) => s.end("ok")).listen(Number(process.argv[2]), "127.0.0.1");`);
  const sv = new Services(home, () => ({ img: { command: [process.execPath, script, String(port)], cwd: dir, url: `http://127.0.0.1:${port}`, startTimeoutSec: 20 } }), () => [dir], () => {});
  try {
    const both = await Promise.all([sv.start("img"), sv.start("img")]);
    assert.deepEqual(both.map((r) => r.service?.state), ["running", "running"], JSON.stringify(both));
    assert.equal(fs.readFileSync(path.join(dir, "starts"), "utf8"), "x");
    assert.equal((await sv.stop("img")).service.state, "stopped");
    // Stopped while it starts, and started again at once.
    const first = sv.start("img");
    await waitFor(() => sv.state.get("img")?.state === "starting", { what: "the start" });
    assert.equal((await sv.stop("img")).service.state, "stopped");
    assert.equal((await sv.start("img")).service?.state, "running", "and again after a stop");
    assert.equal((await first).ok, false);
  } finally {
    await sv.stop("img");
    rmQuiet(home);
    rmQuiet(dir);
  }
});

test("a service that takes a connection and doesn't answer doesn't keep the helper from the pool", async () => {
  const mute = net.createServer(() => {});
  await new Promise((r) => mute.listen(0, "127.0.0.1", r));
  const co = await startCoordinator();
  const h = startHelper(co.url, { config: { features: { services: { enabled: true, folders: [ROOT], allow: { img: { command: ["x"], url: `http://127.0.0.1:${mute.address().port}` } } } } } });
  try {
    await waitFor(() => co.c.helpers.find("box1"), { timeoutMs: 12_000, what: "the helper" }).catch((e) => { throw new Error(`${e.message}\n${h.log()}`); });
  } finally {
    await h.stop();
    await co.close();
    mute.close();
  }
});

test("uninstall ends the helper's supervisor, and never another program that has its number by now", async () => {
  const co = await startCoordinator();
  const h = startHelper(co.url, { cmd: "run" });
  const other = track(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }));
  const pid = path.join(h.home, "helper.pid");
  // (Under a name that nothing on this machine has.)
  const uninstall = () => spawnSync(process.execPath, [HELPER, "uninstall", "--name", "maison-test-nothing"], { encoding: "utf8", env: { ...process.env, MAISON_HELPER_HOME: h.home } }).stdout;
  try {
    await waitFor(() => fs.existsSync(pid), { what: "the supervisor" });
    const own = fs.readFileSync(pid, "utf8");
    fs.writeFileSync(pid, String(other.pid));
    assert.doesNotMatch(uninstall(), /stopped the helper/);
    assert.ok(running(other), "the other program goes on");
    fs.writeFileSync(pid, own);
    assert.match(uninstall(), new RegExp(`stopped the helper \\(pid ${own}\\)`));
  } finally {
    other.kill();
    await h.stop();
    await co.close();
  }
});
