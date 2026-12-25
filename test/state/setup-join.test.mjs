// Joining a pool from setup's pages: both screens show the same code and nothing in between can fake it, the owner
// approves on the dashboard, the person at the new machine agrees, and the machine then runs jobs and its user can
// send them. The pool, its certificate, the worker and (where there is one) the browsers are real.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { startCoordinator, tmpDir, rmQuiet, waitFor, freePort } from "../helpers.mjs";
import { STEPS, enter, phase, standInServices, stubIo } from "../setup-page.mjs";
import { findBrowser, launchBrowser } from "../browser.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";
import { askToPair, NameRefused, pairingCode, poolRequest, pollPairing } from "../../packages/shared/dist/index.js";
import { browserWizard, parseSetupArgs } from "../../packages/cli/dist/setup.js";
import { webSetup } from "../../packages/cli/dist/setup-web.js";
import { addressesFor, forgetUser, saveUserKey, userKey } from "../../packages/cli/dist/setup-join.js";
import { tryWindowsPassword, windowsPassword } from "../../packages/cli/dist/setup-password.js";
import { askWindowsPassword } from "../../packages/cli/dist/setup.js";

const owner = { authorization: "Bearer client-secret", "content-type": "application/json" };
const AUTH = { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" };

/** A pool with its own certificate, and the owner's calls to it. */
async function tlsPool(t) {
  const dir = tmpDir("bm-join-tls-");
  const tls = ensureTls(dir, "https://127.0.0.1", []);
  const port = await freePort();
  const co = await startCoordinator({ tls, cfg: { ...AUTH, port, publicUrl: `https://127.0.0.1:${port}` } });
  t.after(async () => (await co.close(), rmQuiet(dir)));
  const pool = { base: co.url, ca: tls.ca, pin: tls.pin, url: co.url };
  const own = (method, p) => poolRequest(pool, method, p, { key: "client-secret", ...(method === "POST" ? { body: {} } : {}) }).then((r) => r.body);
  return { co, tls, pool, own, asking: async () => (await own("GET", "/api/pairing")).requests };
}
const ASK = { workerId: "new-pc", hostname: "new-pc", os: "win32 10.0 x64" };

test("the code: the same on both sides, and no code or approval before the machine has shown its secret", async (t) => {
  const { co, pool, asking } = await tlsPool(t);
  const kept = [];
  const r = await askToPair(pool, { ...ASK, cli: true }, {}, (k) => kept.push(k));
  assert.equal(r.ok, true);
  assert.match(r.code, /^[A-HJKMNP-TV-Z2-9]{4}$/);
  assert.equal(kept[0].secret, r.secret, "kept before it is sent");
  assert.deepEqual(await asking(), [], "nothing for the owner to compare yet");
  assert.equal(co.c.access.approvePairing(r.id), undefined);
  assert.deepEqual(await pollPairing(pool, r.id, r.secret, true), { state: "waiting" });
  const [shown] = await asking();
  assert.equal(shown.code, r.code);
  assert.equal(JSON.stringify(shown).includes(r.secret) || "nonce" in shown || "secretHash" in shown, false, "nothing secret in the owner's list");
  // Approved: asking how it stands leaves the keys; picking them up gives them once.
  assert.ok(co.c.access.approvePairing(r.id));
  assert.deepEqual(await pollPairing(pool, r.id, r.secret, true), { state: "approved" });
  const a = await pollPairing(pool, r.id, r.secret);
  assert.match(a.key, /^mk_/);
  assert.match(a.cliKey, /^mk_/);
  assert.equal(a.coordinator.pin, pool.pin);
  assert.equal((await pollPairing(pool, r.id, r.secret)).state, "unknown");
  const keys = co.c.auth.listKeys();
  assert.deepEqual(keys.map((k) => [k.name, k.scopes, k.bound]).sort(), [["new-pc", ["submit", "read"], undefined], ["worker new-pc", ["worker"], "new-pc"]]);
});

test("a program between the machine and the pool: it can't get the two screens to show the same code", async (t) => {
  const { pool, tls, asking } = await tlsPool(t);
  const dir = tmpDir("bm-join-fake-");
  const fake = ensureTls(dir, "https://127.0.0.1", []);
  // It passes everything on, over a connection of its own.
  const relay = https.createServer({ key: fake.key, cert: fake.cert }, async (q, s) => {
    let b = "";
    for await (const c of q) b += c;
    const r = await poolRequest(pool, q.method, q.url, b ? { body: JSON.parse(b) } : {});
    s.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
  });
  await new Promise((r) => relay.listen(0, "127.0.0.1", r));
  t.after(() => (relay.closeAllConnections(), relay.close(), rmQuiet(dir)));
  const base = `https://127.0.0.1:${relay.address().port}`;
  const seen = { base, ca: fake.ca, pin: fake.pin };
  const r = await askToPair(seen, ASK);
  await pollPairing(seen, r.id, r.secret, true);
  const [shown] = await asking();
  assert.equal(shown.workerId, "new-pc", "the request did arrive");
  assert.notEqual(shown.code, r.code);
  // Handing on the pool's real certificate doesn't help: the connection has to be the pool's own.
  await assert.rejects(askToPair({ base, ca: tls.ca, pin: tls.pin }, ASK), /certificate|issuer/i);
});

test("a secret that was sent is never used with another number, so a pool can't search for a matching code", async (t) => {
  const got = [];
  let nonce = "a".repeat(32);
  const s = http.createServer(async (q, r) => {
    let b = "";
    for await (const c of q) b += c;
    got.push(JSON.parse(b));
    r.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ id: "pr-1", nonce, approveAt: "http://x/access" }));
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => (s.closeAllConnections(), s.close()));
  const pool = { base: `http://127.0.0.1:${s.address().port}` };
  const first = await askToPair(pool, ASK);
  assert.equal("secret" in got[0], false, "only its hash");
  // A restart with the same number carries on; with another number it starts over with another secret.
  const same = await askToPair(pool, ASK, { secret: first.secret, nonce });
  assert.deepEqual([same.secret, same.code], [first.secret, first.code]);
  nonce = "b".repeat(32);
  const other = await askToPair(pool, ASK, { secret: first.secret, nonce: "a".repeat(32) });
  assert.notEqual(other.secret, first.secret);
  assert.equal(other.code, pairingCode({ secret: other.secret, nonce }));
  // One saved by an older worker, which sent it at once, isn't used again either.
  assert.notEqual((await askToPair(pool, ASK, { secret: first.secret })).secret, first.secret);
});

test("a pool from before codes: setup says to update it", async (t) => {
  const s = http.createServer((q, r) => (q.resume(), r.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "a pairing secret of at least 32 characters is needed" }))));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const dir = tmpDir("bm-join-old-");
  t.after(() => (s.closeAllConnections(), s.close(), rmQuiet(dir)));
  const url = `http://127.0.0.1:${s.address().port}`;
  const io = stubIo();
  const done = webSetup(io.io, { ...STEPS, folders: async (_r, d) => (fs.mkdirSync(path.join(d, "config"), { recursive: true }), d), discover: async () => url, pool: async () => ({ base: url, url }) }, { data: path.join(dir, "data"), pollMs: 50, idleMs: 3000, firstPort: await freePort() });
  await waitFor(() => io.opened.length, { what: "the page to open" });
  const page = await enter(io.opened[0]);
  await phase(page, "welcome");
  await page.act("/api/join", { folder: path.join(dir, "data") });
  assert.equal((await phase(page, "failed")).failure.text, "The pool runs an older version of Maison. Update it, then try again.");
  // Starting a pool of its own is still possible from there.
  await page.act("/api/start", { folder: path.join(dir, "data") });
  await phase(page, "ready");
  await done;
});

test("requests with a code are limited for everyone together; a machine set up again takes its old place", async (t) => {
  const { co, pool, own, asking } = await tlsPool(t);
  const join = async () => {
    const r = await askToPair(pool, ASK);
    await pollPairing(pool, r.id, r.secret, true);
    const [shown] = await asking();
    await own("POST", `/api/pairing/${r.id}/approve`);
    return { known: shown.known, key: (await pollPairing(pool, r.id, r.secret)).key };
  };
  const a = await join();
  assert.equal(a.known, false);
  const old = co.c.auth.listKeys().find((k) => k.bound === "new-pc");
  const b = await join();
  assert.equal(b.known, true, "the owner is told");
  assert.deepEqual(co.c.auth.listKeys().filter((k) => k.bound === "new-pc" && !k.revokedAt).map((k) => k.id === old.id), [false]);
  const who = co.c.auth.principalForKey(b.key);
  assert.equal(co.c.auth.claim(who, "worker", "new-pc"), undefined, "the new key may use the name");
  const ask = (i) => co.c.access.requestPairing({ workerId: `w${i}`, hostname: "h", os: "o", address: `198.51.100.${i}`, secretHash: i.toString(16).padStart(64, "0") });
  let error;
  for (let i = 1; i <= 60 && !error; i++) {
    const r = ask(i);
    if ("error" in r) error = r.error;
    else co.c.access.pairing.delete(r.id); // answered: it no longer counts as waiting
  }
  assert.match(error, /too many machines have asked to join in the last hour/);
});

test("joining from the setup page, whole: a code on both screens, approved on the dashboard, and the machine runs jobs", { timeout: 240_000, skip: findBrowser() ? false : "no Chrome, Edge or Chromium on this machine" }, async (t) => {
  const { co, tls, own, asking } = await tlsPool(t);
  const dir = tmpDir("bm-join-flow-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const kids = new Map();
  const browsers = [];
  t.after(async () => {
    await Promise.all(browsers.map((b) => b.close()));
    await Promise.all([...kids.values()].map((k) => (k.kill(), new Promise((r) => (k.exitCode !== null || k.signalCode !== null ? r() : k.once("exit", r))))));
    rmQuiet(dir);
  });
  const open = async (url) => {
    const b = await launchBrowser({ spkiPin: tls.pin });
    browsers.push(b);
    await b.open(url);
    const until = (expr, what) => waitFor(() => b.eval(expr).catch(() => undefined), { timeoutMs: 60_000, what });
    const click = (text) => until(`(() => { const x = [...document.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(text)}); x?.click(); return !!x; })()`, `a button ${text}`);
    return { b, until, click, title: (text) => until(`document.querySelector("h1")?.textContent === ${JSON.stringify(text)}`, text), text: () => b.eval("document.body.innerText") };
  };
  const s = stubIo({ run: standInServices(home, kids), home, which: { git: "/usr/bin/git" }, io: { cliHome: home } });
  const data = path.join(dir, "data");
  const done = browserWizard(parseSetupArgs(["--data", data]), s.io, { discover: async () => co.url, prereqs: () => [], pollMs: 50, askMs: 200 });
  await waitFor(() => s.opened.length, { what: "the page to open" });
  const setup = await open(s.opened[0]);
  const dash = await open((await own("POST", "/api/signin-links")).url);
  await setup.click("Join this pool");
  await setup.title("Join this pool");
  await setup.click("Join");
  await setup.until(`!!document.querySelector(".code")`, "the code");
  const code = await setup.b.eval(`document.querySelector(".code").textContent`);
  // The dashboard, open already, shows the machine with the same code.
  await dash.until(`document.querySelector("#asking .code")?.textContent === ${JSON.stringify(code)}`, "the request on the dashboard");
  assert.match(await dash.text(), /wants to join your pool[\s\S]*Approve only if its screen shows this code\. It will run jobs, and its user can send jobs\./);
  assert.equal(fs.existsSync(path.join(data, "config", "worker.json")), false, "nothing is set up before the yes");
  await dash.click("Approve");
  await dash.until(`/Finish setup on that machine/.test(document.querySelector("#asking").textContent)`, "what comes next");
  // The machine doesn't start on the pool's word alone.
  await setup.title("Did the codes match?");
  assert.equal(kids.size, 0);
  assert.equal(co.c.auth.listKeys().some((k) => k.lastUsedAt), false);
  await setup.click("They matched");
  await waitFor(async () => /is in your pool|hasn't joined|didn't start/.test(await setup.b.eval("document.title")), { timeoutMs: 120_000, what: "the end" });
  assert.match(await setup.b.eval("document.title"), /^This \w+ is in your pool$/, await setup.text());
  assert.match(await setup.text(), /can run .* jobs/, "what it can build, read with its user's key");
  const id = JSON.parse(fs.readFileSync(path.join(data, "config", "worker.json"), "utf8"));
  assert.equal(co.c.workers.get(id.workerId).status, "online");
  assert.equal(id.coordinatorPin, tls.pin);
  await dash.until(`document.querySelector("#asking").childElementCount === 0`, "the note to go once it is online");
  // This user can send jobs and read their results, and no more.
  const mine = userKey(s.io);
  assert.equal(mine.coordinatorPin, tls.pin);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(home, ".config", "maison", "cli.json")).mode & 0o777, 0o600);
  assert.equal((await poolRequest({ base: co.url, ca: tls.ca }, "GET", "/api/status", { key: mine.token })).status, 200);
  assert.equal((await poolRequest({ base: co.url, ca: tls.ca }, "GET", "/api/pairing", { key: mine.token })).status, 403);
  // The dashboard opens signed in, as that user.
  await setup.click("Open the dashboard");
  await setup.until(`location.pathname === "/" && !!document.querySelector("main .lead")`, "the dashboard");
  assert.equal(await setup.b.eval(`fetch("/api/whoami").then((r) => r.json()).then((w) => w.scopes.join())`), "submit,read");
  assert.equal((await done).role, "worker");
  assert.deepEqual(await asking(), []);
});

test("joining, when it doesn't go to plan: no answer, turned down, a restarted pool, a yes nobody gave", { timeout: 60_000 }, async (t) => {
  const { co, pool, own, asking } = await tlsPool(t);
  const dir = tmpDir("bm-join-fail-");
  t.after(() => rmQuiet(dir));
  const s = stubIo({ platform: "win32", io: { cliHome: dir } });
  const services = [];
  const passwords = ["first", null, "second"];
  const steps = {
    ...STEPS,
    folders: async (_r, d) => (fs.mkdirSync(path.join(d, "config"), { recursive: true }), d),
    pool: async (url) => {
      if (url.includes("corp.example")) throw new NameRefused(url);
      if (new URL(url).host !== new URL(pool.url).host) throw new Error("ECONNREFUSED");
      return pool;
    },
    password: async () => passwords.shift(),
    service: async (role, _d, _p, _io, password) => {
      services.push([role, password]);
      if (services.length === 1) throw new Error("the service said no");
    },
  };
  const done = webSetup(s.io, steps, { data: path.join(dir, "data"), pollMs: 50, askMs: 50, idleMs: 3000 });
  await waitFor(() => s.opened.length, { what: "the page to open" });
  const page = await enter(s.opened[0]);
  await phase(page, "welcome");
  // An address nobody answers at, then the right one.
  let r = await page.act("/api/find", { address: "mac-mimi" });
  assert.equal(r.status, 400);
  assert.match(r.error, /^No Maison pool found at mac-mimi\. Check the name/);
  assert.match((await page.act("/api/find", { address: "box.corp.example" })).error, /^The machine at box\.corp\.example runs Maison, but/);
  assert.match((await page.act("/api/find", { address: "  " })).error, /^Enter the name of the machine/);
  assert.equal((await page.act("/api/join", { folder: path.join(dir, "data") })).status, 200);
  assert.equal((await page.state()).phase, "welcome", "no pool yet: nothing to join");
  assert.equal((await page.act("/api/find", { address: new URL(pool.url).host })).status, 200);
  await page.act("/api/join", { folder: path.join(dir, "data") });
  let v = await phase(page, "waiting");
  assert.equal(v.joining.code, (await asking())[0].code);
  // Turned down: it says so, and asks again with another code.
  await own("DELETE", `/api/pairing/${(await asking())[0].id}`).catch(() => {});
  co.c.access.denyPairing((await asking())[0]?.id);
  v = await phase(page, "refused");
  assert.match(v.failure.text, /denied on the dashboard/);
  // Windows' prompt was answered before, so it isn't shown again.
  await page.act("/api/retry");
  v = await phase(page, "waiting");
  const code = v.joining.code;
  // The pool restarted: its requests are gone, so the machine asks again by itself.
  co.c.access.pairing.clear();
  v = await waitFor(async () => ((x) => (x.phase === "waiting" && x.joining.code !== code ? x : undefined))(await page.state()), { what: "another code" });
  assert.equal(v.joining.code, (await asking())[0].code);
  // Approved, but the person here says the dashboard never showed it: nothing is saved or started.
  co.c.access.approvePairing((await asking())[0].id);
  await phase(page, "approved");
  await page.act("/api/confirm", { same: false });
  v = await phase(page, "refused");
  assert.match(v.failure.text, /another device may be posing as your pool/);
  assert.deepEqual(services, []);
  assert.equal(fs.existsSync(path.join(dir, "data", "config", "worker.json")), false);
  // Again, with a yes. The service fails; trying again asks for the password again, and a cancelled prompt says so.
  await page.act("/api/retry");
  await phase(page, "waiting");
  co.c.access.approvePairing((await asking()).find((x) => x.state === "waiting").id);
  await phase(page, "approved");
  await page.act("/api/confirm", { same: true });
  v = await phase(page, "failed");
  assert.match(v.failure.text, /is in your pool, but Maison didn't start on it/);
  assert.deepEqual(services, [["worker", "first"]]);
  await page.act("/api/retry");
  v = await waitFor(async () => ((x) => (x.phase === "failed" && /password/.test(x.failure.text) ? x : undefined))(await page.state()), { what: "the cancelled prompt" });
  await page.act("/api/retry");
  await phase(page, "ready");
  assert.deepEqual(services[1], ["worker", "second"]);
  assert.equal((await done).role, "worker");
});

test("a computer from its first page to its last: only sends jobs, then runs them, is checked, and is removed", { timeout: 240_000 }, async (t) => {
  const { co, own, asking } = await tlsPool(t);
  const dir = tmpDir("bm-walk-");
  const home = path.join(dir, "home"), data = path.join(dir, "data"), project = path.join(home, "app");
  fs.mkdirSync(project, { recursive: true });
  // The checks read the settings of the user who runs them.
  const env = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^MAISON_(HOME|URL|TOKEN|FINGERPRINT|COORDINATOR)/.test(k)) delete process.env[k];
  process.env.XDG_CONFIG_HOME = process.env.APPDATA = path.join(home, ".config");
  const kids = new Map();
  t.after(async () => {
    process.env = env;
    await Promise.all([...kids.values()].map((k) => (k.kill(), new Promise((r) => (k.exitCode !== null || k.signalCode !== null ? r() : k.once("exit", r))))));
    rmQuiet(dir);
  });
  const s = stubIo({ run: standInServices(home, kids), home, which: { git: "/usr/bin/git" }, io: { cliHome: home } });
  const open = async () => {
    const done = browserWizard(parseSetupArgs(["--data", data]), s.io, { discover: async () => co.url, prereqs: () => [], trust: undefined, pollMs: 50, askMs: 200, idleMs: 1500 });
    await waitFor(() => s.opened.length, { what: "the page to open" });
    return { page: await enter(s.opened.pop()), done };
  };
  const good = async (r) => assert.equal((await r).status, 200, JSON.stringify(await r));
  const checked = async (page) => {
    await good(page.act("/api/health"));
    return (await waitFor(async () => ((v) => (v.health.at && !v.health.going ? v : undefined))(await page.state()), { timeoutMs: 60_000, what: "the check" })).health.problems;
  };

  // It only sends jobs.
  let { page, done } = await open();
  await phase(page, "welcome");
  await good(page.act("/api/join", { jobs: false }));
  await phase(page, "waiting");
  await own("POST", `/api/logins/${(await own("GET", "/api/logins")).requests[0].id}/approve`);
  await phase(page, "approved");
  await good(page.act("/api/confirm", { same: true }));
  await phase(page, "ready");
  await done;
  assert.deepEqual([kids.size, fs.existsSync(data)], [0, false]);

  // Opened again: checked, told about a project, and set up to run jobs too.
  ({ page, done } = await open());
  await phase(page, "already");
  assert.deepEqual(await checked(page), []);
  await good(page.act("/api/projects", { folder: project }));
  await good(page.act("/api/run-jobs"));
  await good(page.act("/api/join", { folder: data, jobs: true }));
  await phase(page, "waiting");
  await own("POST", `/api/pairing/${(await asking())[0].id}/approve`);
  await phase(page, "approved");
  await good(page.act("/api/confirm", { same: true }));
  await phase(page, "ready", 120_000);
  const id = JSON.parse(fs.readFileSync(path.join(data, "config", "worker.json"), "utf8")).workerId;
  assert.equal(co.c.workers.get(id).status, "online");
  await done;

  // Opened again: waiting, a check, a file for a bug report, and the end.
  ({ page, done } = await open());
  const v = await phase(page, "already");
  assert.deepEqual([v.role, v.projects], ["worker", [project]]);
  await good(page.act("/api/machine", { wait: true }));
  assert.equal((await page.state()).machine.wait, true);
  assert.deepEqual(await checked(page), []);
  const worker = kids.get("worker");
  await good(page.act("/api/report"));
  const { file } = (await waitFor(async () => ((x) => (x.health.report.going ? undefined : x))(await page.state()), { timeoutMs: 60_000, what: "the file" })).health.report;
  assert.ok(fs.statSync(file).size > 0);
  await good(page.act("/api/remove", { folder: data }));
  const end = await waitFor(async () => ((x) => (x.phase === "removed" || x.removing?.problem ? x : undefined))(await page.state()), { timeoutMs: 60_000, what: "the end" });
  assert.deepEqual([end.phase, end.removing, fs.existsSync(data), userKey(s.io)], ["removed", null, false, undefined], s.said.slice(-8).join("\n"));
  assert.ok(await waitFor(() => worker.exitCode !== null || worker.signalCode !== null, { what: "the worker to end" }));
  await done;
  assert.ok(!fs.existsSync(data), "nothing makes the folder again");
});

/** Setup opened on a computer whose user's settings are in `dir`, near `pool`. */
async function nearPool(t, pool, dir, steps = {}) {
  const s = stubIo({ io: { cliHome: dir } });
  const services = [];
  const data = path.join(dir, "data");
  const all = {
    ...STEPS,
    folders: async (_r, d) => (fs.mkdirSync(path.join(d, "config"), { recursive: true }), d),
    discover: async () => pool.url,
    pool: async () => pool,
    service: async (role) => void services.push(role),
    ...steps,
  };
  const done = webSetup(s.io, all, { data, pollMs: 20, askMs: 30, idleMs: 1500, firstPort: await freePort() });
  await waitFor(() => s.opened.length, { what: "the page to open" });
  return { ...s, done, data, services, page: await enter(s.opened[0]) };
}

test("a computer that only sends jobs: approved with a code, and nothing runs here", { timeout: 60_000 }, async (t) => {
  const { pool, own } = await tlsPool(t);
  const dir = tmpDir("bm-client-");
  t.after(() => rmQuiet(dir));
  const logins = async () => (await own("GET", "/api/logins")).requests;
  const joinAndApprove = async (s) => {
    await phase(s.page, "welcome");
    await s.page.act("/api/join", { jobs: false });
    const v = await phase(s.page, "waiting");
    const asked = (await logins()).filter((r) => r.state === "waiting");
    assert.deepEqual(asked.map((r) => r.code), [v.joining.code]);
    await own("POST", `/api/logins/${asked[0].id}/approve`);
    await phase(s.page, "approved");
    assert.equal(userKey(s.io), undefined, "nothing is kept before the person here agrees");
  };
  // Too many requests wait already: it says that, not that the pool is off.
  const waiting = [];
  for (let i = 0; i < 3; i++) waiting.push((await poolRequest(pool, "POST", "/api/login", { body: { name: `x${i}`, secretHash: `${i}`.repeat(64) } })).body.id);
  let s = await nearPool(t, pool, dir);
  await phase(s.page, "welcome");
  await s.page.act("/api/join", { jobs: false });
  assert.equal((await phase(s.page, "failed")).failure.text, "The pool has too many requests waiting. Approve or deny them on the dashboard, then try again.");
  for (const id of waiting) await own("DELETE", `/api/logins/${id}`);
  await s.page.act("/api/retry");
  await phase(s.page, "waiting");
  for (const r of await logins()) await own("DELETE", `/api/logins/${r.id}`);
  await phase(s.page, "refused");
  await s.page.act("/api/back");
  // The codes didn't match: no key is kept.
  await joinAndApprove(s);
  await s.page.act("/api/confirm", { same: false });
  await phase(s.page, "refused");
  assert.equal(userKey(s.io), undefined);
  await s.page.act("/api/back");

  await joinAndApprove(s);
  await s.page.act("/api/confirm", { same: true });
  let v = await phase(s.page, "ready");
  assert.deepEqual([v.role, v.ready.role, v.extras, v.machine], ["client", "client", null, null]);
  assert.match(v.ready.can, /^This computer can send jobs to your pool\.$/);
  const key = userKey(s.io);
  assert.equal(key.coordinatorPin, pool.pin);
  assert.equal((await poolRequest(pool, "GET", "/api/status", { key: key.token })).status, 200);
  assert.equal((await poolRequest(pool, "GET", "/api/pairing", { key: key.token })).status, 403);
  assert.deepEqual([fs.existsSync(s.data), s.services], [false, []]);
  assert.equal((await s.done).role, "client");

  // Opened again: its own page, and the dashboard signed in as this user. Another pool nearby changes nothing.
  s = await nearPool(t, pool, dir, { discover: async () => "https://127.0.0.1:9", health: async (_d, sends) => [{ area: "pool", status: "fail", what: "x", plain: { what: String(sends) } }] });
  v = await phase(s.page, "already");
  assert.deepEqual([v.role, v.machine, v.extras], ["client", null, null]);
  await s.page.act("/api/health");
  await waitFor(async () => (await s.page.state()).health.problems[0]?.what === "true", { what: "the pool's checks" });
  const { url } = await s.page.act("/api/dashboard");
  assert.match(url, new RegExp(`^${pool.url}/`));
  assert.notEqual(new URL(url).hash + new URL(url).search, "", "a link that signs in");
  await s.done;
});

test("a computer with a key from maison login can still run jobs", { timeout: 60_000 }, async (t) => {
  const { pool, own, asking } = await tlsPool(t);
  const dir = tmpDir("bm-client-");
  t.after(() => rmQuiet(dir));
  const { key } = (await poolRequest(pool, "POST", "/api/keys", { key: "client-secret", body: { name: "me", scopes: "submit,read" } })).body;
  saveUserKey(stubIo({ io: { cliHome: dir } }).io, pool, key);
  const s = await nearPool(t, pool, dir, { discover: async () => undefined });
  assert.equal((await phase(s.page, "already")).role, "client");
  await s.page.act("/api/run-jobs");
  let v = await phase(s.page, "welcome");
  assert.deepEqual([!!v.found, v.client], [true, true], "the pool it sends jobs to, though none was found nearby");
  await s.page.act("/api/back");
  assert.equal((await phase(s.page, "already")).role, "client");
  await s.page.act("/api/run-jobs");
  await s.page.act("/api/join", { folder: s.data, jobs: true });
  await phase(s.page, "waiting");
  await own("POST", `/api/pairing/${(await asking())[0].id}/approve`);
  await phase(s.page, "approved");
  await s.page.act("/api/confirm", { same: true });
  v = await phase(s.page, "ready");
  assert.deepEqual([v.role, s.services], ["worker", ["worker"]]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.data, "config", "worker.json"), "utf8")).coordinatorPin, pool.pin);
  assert.equal(userKey(s.io).token, key, "the key it had already");
  await s.done;

  // A pool of its own instead: the saved key doesn't make this computer look set up, so it still looks for a free port.
  const other = tmpDir("bm-client-");
  t.after(() => rmQuiet(other));
  saveUserKey(stubIo({ io: { cliHome: other } }).io, pool, key);
  const ports = [];
  const own2 = await nearPool(t, pool, other, { service: async (_r, _d, port) => void ports.push(port) });
  await phase(own2.page, "already");
  await own2.page.act("/api/run-jobs");
  await own2.page.act("/api/start", { folder: own2.data });
  await phase(own2.page, "ready");
  assert.equal(typeof ports[0], "number", "not 7878: a free one was looked for");
  await own2.done;
});

test("addresses people type, and a key for another pool kept beside the new one", (t) => {
  assert.deepEqual(addressesFor("mac-mini"), ["https://mac-mini.local:7878", "https://mac-mini:7878"]);
  assert.deepEqual(addressesFor(" Mac-Mini.local "), ["https://mac-mini.local:7878"]);
  assert.deepEqual(addressesFor("192.168.1.9:7900"), ["https://192.168.1.9:7900"]);
  assert.deepEqual(addressesFor("https://mac-mini.local:7878/access#x"), ["https://mac-mini.local:7878"]);
  assert.deepEqual(addressesFor("http://box.example:80"), ["http://box.example:80"]);
  assert.deepEqual(addressesFor("the mac"), []);
  assert.deepEqual(addressesFor(""), []);
  const dir = tmpDir("bm-join-key-");
  t.after(() => rmQuiet(dir));
  const { io } = stubIo({ io: { cliHome: dir } });
  assert.equal(userKey(io), undefined);
  saveUserKey(io, { base: "https://a:1", url: "https://a:1", ca: "CA", pin: "A" }, "mk_a");
  saveUserKey(io, { base: "http://b:1", url: "http://b:1" }, "mk_b");
  assert.deepEqual(userKey(io), { url: "http://b:1", token: "mk_b" }, "no certificate of the other pool's stays");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".config", "maison", "cli.json.bak"), "utf8")).token, "mk_a");
  // The same pool under another address, as maison login found it: its key goes with the rest, another pool's stays.
  saveUserKey(io, { base: "https://192.168.1.9:7878", url: "http://192.168.1.9:7878", ca: "CA", pin: "A" }, "mk_a");
  assert.equal(forgetUser(io, dir, "https://mac-mini.local:7878", "B"), false);
  assert.equal(forgetUser(io, dir, "https://mac-mini.local:7878"), false);
  assert.equal(userKey(io).token, "mk_a");
  assert.equal(forgetUser(io, dir, "https://mac-mini.local:7878", "A"), true);
  assert.equal(userKey(io), undefined);
});

test("the Windows password: read from Windows' own prompt, never on a command line; cancelled and unavailable are told apart", async () => {
  const calls = [];
  const stand = (code, out, error) => (cmd, args, o) => {
    calls.push([cmd, ...args].join(" "));
    const p = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    setImmediate(() => {
      if (error) return p.emit("error", new Error("ENOENT"));
      if (out) p.stdout.emit("data", Buffer.from(out));
      p.emit("close", code);
    });
    assert.equal(o.env.MAISON_ACCOUNT, "PC\\jo");
    return p;
  };
  const typed = "p\u00e4ss w\u00f6rd\u20ac";
  assert.equal(await windowsPassword("PC\\jo", "why", stand(0, Buffer.from(typed).toString("base64"))), typed);
  assert.equal(await windowsPassword("PC\\jo", "why", stand(3)), null);
  assert.equal(await windowsPassword("PC\\jo", "why", stand(1)), undefined);
  assert.equal(await windowsPassword("PC\\jo", "why", stand(0, "", true)), undefined);
  assert.ok(calls.every((c) => !c.includes("jo") && !c.includes("why")), "account and words go in the environment");
});

test("the Windows password is tried at once, over stdin, and a wrong one is asked for again, three times in all", async () => {
  let given = "";
  const stand = (out, error) => (cmd, args, o) => {
    const p = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stdin: Object.assign(new EventEmitter(), { end: (d) => (given = Buffer.from(d, "base64").toString("utf8")) }) });
    assert.doesNotMatch([cmd, ...args, ...Object.values(o.env)].join(" "), /s\u00e9same/, "not where other programs can read it");
    setImmediate(() => (error ? p.emit("error", new Error("ENOENT")) : (p.stdout.emit("data", Buffer.from(out)), p.emit("close", 0))));
    return p;
  };
  // 1385: a right password of an account that may not run services yet, which installing grants.
  for (const [out, verdict] of [["ok\r\n", "right"], ["1326\r\n", "wrong"], ["1909", "locked"], ["1385", "unknown"], ["", "unknown"]]) assert.equal(await tryWindowsPassword("PC\\jo", "s\u00e9same", stand(out)), verdict, out);
  assert.equal(await tryWindowsPassword("PC\\jo", "s\u00e9same", stand("", true)), "unknown");
  assert.equal(given, "s\u00e9same");

  const attempt = async (verdicts, { typed = ["a", "b", "c", "d"], window = true } = {}) => {
    const asked = [];
    const said = [];
    const next = (words) => (asked.push(words), typed.shift());
    const r = await askWindowsPassword("PC\\jo", async (q) => next(q), { inTerminal: () => said.push("here"), wrong: () => said.push("wrong") }, { prompt: window ? async (_a, words) => next(words) : undefined, check: async () => verdicts.shift() }).catch((e) => e);
    return { r, asked, said };
  };
  let x = await attempt(["wrong", "right"]);
  assert.equal(x.r, "b");
  assert.deepEqual(x.said, ["wrong"]);
  assert.match(x.asked[0], /^Enter your Windows password, not your PIN\. If you sign in with a Microsoft account/);
  assert.match(x.asked[1], /^Incorrect password\. Enter your Windows password/);
  x = await attempt(["wrong", "wrong", "wrong", "right"]);
  assert.match(x.r.message, /^Windows didn't accept that password for PC\\jo\./);
  assert.equal(x.asked.length, 3);
  assert.match((await attempt(["locked"])).r.message, /locked your account/);
  assert.equal((await attempt(["unknown"])).r, "a", "one that can't be tried goes on, as before");
  assert.equal((await attempt([], { typed: [null] })).r, null, "cancelled");
  // No window (over SSH): in the terminal, also the second time.
  x = await attempt(["wrong", "right"], { window: false });
  assert.equal(x.r, "b");
  assert.deepEqual(x.said, ["here", "wrong", "here"]);
});

test("deleting Maison's data takes this user's key for that pool with it, and leaves another pool's", (t) => {
  const home = tmpDir("bm-forget-");
  t.after(() => rmQuiet(home));
  const io = { cliHome: home, env: {}, probe: { platform: "linux" } };
  const file = path.join(home, ".config", "maison", "cli.json");
  const data = path.join(home, "data");
  saveUserKey(io, { url: "https://desk:7878" }, "k1");
  assert.equal(forgetUser(io, data, "https://other:7878"), false);
  assert.equal(userKey(io)?.token, "k1", "another pool's key stays");
  assert.equal(forgetUser(io, data, "https://desk:7878"), true);
  assert.ok(!fs.existsSync(file), "nothing else was in it");
  // The note of where the data was goes too; what else the file holds stays.
  fs.writeFileSync(file, JSON.stringify({ url: "https://desk:7878", token: "k2", data, other: 1 }));
  assert.equal(forgetUser(io, data, "https://desk:7878"), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { other: 1 });
});
