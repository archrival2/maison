// Nothing secret (a key, a join code) is sent before whoever answers has proven it is the pool.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { execFile } from "node:child_process";
import { ROOT, rmQuiet, startCoordinator, tmpDir, waitFor } from "../helpers.mjs";
import { STEPS, enter, stubIo } from "../setup-page.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";
import { checkedPool, NameRefused, ensureTrusted, fetchCoordinatorCa, poolRequest, redeemCode, trustFrom } from "../../packages/shared/dist/index.js";
import { login } from "../../packages/cli/dist/access.js";
import { defaultIo, setupCommand } from "../../packages/cli/dist/setup.js";
import { saveUserKey } from "../../packages/cli/dist/setup-join.js";
import { webSetup } from "../../packages/cli/dist/setup-web.js";

const listen = (t, s) => new Promise((r) => s.listen(0, "127.0.0.1", () => (t.after(() => s.close()), r(s.address().port))));
const body = async (q) => {
  let s = "";
  for await (const d of q) s += d;
  return s;
};
const json = (s, status, v) => (s.writeHead(status, { "content-type": "application/json", connection: "close" }), s.end(JSON.stringify(v)));
/** http and https on one port, as the coordinator does. */
const both = (tls, h) => {
  const a = http.createServer(h), b = https.createServer(tls, h);
  return net.createServer((k) => {
    k.on("error", () => {});
    k.once("data", (d) => (k.pause(), k.unshift(d), (d[0] === 0x16 ? b : a).emit("connection", k), process.nextTick(() => k.resume())));
  });
};
function certs(t) {
  const dirs = [tmpDir("bm-real-"), tmpDir("bm-evil-")];
  t.after(() => dirs.forEach(rmQuiet));
  return dirs.map((d) => ensureTls(d, "https://127.0.0.1"));
}
function setupIo(home, over = {}) {
  const said = [];
  return { said, io: { ...defaultIo(), say: (s) => said.push(s), out: (s) => said.push(s), ask: undefined, env: { PATH: process.env.PATH }, home, cliHome: undefined, ...over } };
}
const workerJson = (dir) => path.join(dir, "data", "config", "worker.json");

test("a program in the middle that adds its own certificate behind the pool's gets nothing", async (t) => {
  const [real, evil] = certs(t);
  const nonce = crypto.randomBytes(32).toString("base64url");
  const pool = await listen(t, https.createServer({ key: real.key, cert: real.cert }, async (q, s) => {
    const b = JSON.parse((await body(q)) || "{}");
    if (q.url === "/api/pair") return json(s, 202, { id: "r1", nonce, approveAt: "https://x/access" });
    json(s, 200, b.peek ? { state: "waiting" } : { state: "approved", key: "WORKER-KEY", coordinator: { pin: real.pin, ca: real.ca } });
  }));
  const seen = [];
  let bundle = real.ca + evil.ca;
  const middle = await listen(t, both({ key: evil.key, cert: evil.cert + real.ca }, async (q, s) => {
    const b = await body(q);
    if (q.url === "/api/ca") return json(s, 200, { ca: bundle, pin: real.pin, names: [] });
    seen.push(q.url);
    const r = https.request({ host: "127.0.0.1", port: pool, path: q.url, method: q.method, rejectUnauthorized: false }, async (a) => json(s, a.statusCode, JSON.parse(await body(a))));
    r.end(b);
  }));
  const dir = tmpDir("bm-middle-");
  t.after(() => rmQuiet(dir));
  // (The pool's certificate first, the other way round, and alone: its key can't sign for the program in the middle.)
  for (const b of [real.ca + evil.ca, evil.ca + real.ca, real.ca])
    for (const scheme of ["http", "https"]) {
      bundle = b;
      const { io, said } = setupIo(dir);
      const code = await setupCommand(["join", "--url", `${scheme}://127.0.0.1:${middle}`, "--approval", "--fingerprint", real.pin, "--name", "victim", "--data", path.join(dir, "data"), "--timeout", "3"], io);
      assert.equal(code, 1, said.join("\n"));
    }
  assert.deepEqual(seen, [], "it was asked for nothing but its certificate");
  assert.equal(fs.existsSync(workerJson(dir)), false);
  // A machine that saved such a pair before: refused too, and the real pool gets the one certificate kept again.
  const bad = { coordinatorPin: real.pin, coordinatorCa: real.ca + evil.ca };
  await assert.rejects(ensureTrusted(`https://127.0.0.1:${middle}`, bad));
  const co = await startCoordinator({ tls: real, cfg: { publicUrl: "https://127.0.0.1" } });
  t.after(() => co.close());
  assert.deepEqual(await ensureTrusted(co.url, bad), { coordinatorPin: real.pin, coordinatorCa: real.ca });
  assert.equal(await ensureTrusted(co.url, { coordinatorPin: real.pin, coordinatorCa: real.ca }), undefined, "an honest pool: nothing to change");
});

test("a join code goes only to the pool whose fingerprint was given, and over the connection that proved it", async (t) => {
  const [real, evil] = certs(t);
  const got = [];
  const honest = await listen(t, https.createServer({ key: real.key, cert: real.cert }, async (q, s) => {
    if (q.url === "/api/ca") return json(s, 200, { ca: real.ca, pin: real.pin, names: [] });
    const b = JSON.parse(await body(q));
    json(s, b.code === "GOOD-CODE" ? 201 : 403, b.code === "GOOD-CODE" ? { key: `key-of-${b.workerId}`, coordinator: { pin: real.pin, ca: real.ca } } : { error: "this join code is unknown" });
  }));
  const evilServer = https.createServer({ key: evil.key, cert: evil.cert }, async (q, s) => (got.push(await body(q)), json(s, q.url === "/api/ca" ? 200 : 201, { ca: evil.ca, key: "made-up" })));
  for (const passed of [1, 2]) {
    // The first connections reach the pool, the later ones don't.
    let n = 0;
    const middle = await listen(t, net.createServer((k) => {
      k.on("error", () => {});
      if (n++ >= passed) return evilServer.emit("connection", k);
      const r = net.connect(honest, "127.0.0.1");
      r.on("error", () => {});
      k.pipe(r).pipe(k);
    }));
    const dir = tmpDir("bm-code-");
    t.after(() => rmQuiet(dir));
    const { io, said } = setupIo(dir);
    assert.equal(await setupCommand(["join", "--url", `https://127.0.0.1:${middle}`, "--code", "GOOD-CODE", "--fingerprint", real.pin, "--name", "victim", "--data", path.join(dir, "data")], io), 1, said.join("\n"));
    assert.equal(fs.existsSync(workerJson(dir)), false);
  }
  assert.deepEqual(got.filter((b) => /GOOD-CODE/.test(b)), []);
  // The honest pool, from a machine that still has another pool's key and certificate: joined, the old file kept beside it.
  const dir = tmpDir("bm-code-");
  t.after(() => rmQuiet(dir));
  fs.mkdirSync(path.dirname(workerJson(dir)), { recursive: true });
  fs.writeFileSync(workerJson(dir), JSON.stringify({ schemaVersion: 1, workerId: "w", labels: ["mine"], coordinatorUrl: "https://old:7878", enrollmentToken: "old", coordinatorPin: evil.pin, coordinatorCa: evil.ca }));
  const { io, said } = setupIo(dir);
  const join = (code) => setupCommand(["join", "--url", `https://127.0.0.1:${honest}`, "--code", code, "--data", path.join(dir, "data")], io);
  assert.equal(await join("BAD"), 1);
  assert.match(said.join("\n"), /the join code was refused: it is used up, expired or mistyped/);
  assert.equal(await join("GOOD-CODE"), 0, said.join("\n"));
  const w = JSON.parse(fs.readFileSync(workerJson(dir), "utf8"));
  assert.deepEqual([w.enrollmentToken, w.coordinatorPin, w.coordinatorCa, w.labels, new URL(w.coordinatorUrl).port], ["key-of-w", real.pin, real.ca, ["mine"], String(honest)]);
  assert.equal(JSON.parse(fs.readFileSync(`${workerJson(dir)}.bak`, "utf8")).enrollmentToken, "old");
});

test("the certificate sent along with a key is kept only when it is the pinned one", async (t) => {
  const [real, evil] = certs(t);
  let answer;
  const at = await listen(t, https.createServer({ key: real.key, cert: real.cert }, async (q, s) => (await body(q), json(s, 201, { key: "k", coordinator: answer }))));
  const pool = { base: `https://127.0.0.1:${at}`, ca: real.ca, pin: real.pin };
  for (answer of [{ pin: real.pin, ca: real.ca + evil.ca }, { pin: real.pin, ca: evil.ca }, { pin: evil.pin, ca: evil.ca }, undefined]) await assert.rejects(redeemCode(pool, { code: "c", workerId: "w" }));
  answer = { pin: real.pin, ca: real.ca };
  assert.deepEqual((await redeemCode(pool, { code: "c", workerId: "w" })).trust, { coordinatorPin: real.pin, coordinatorCa: real.ca });
  assert.equal(trustFrom("http://x", undefined), undefined, "a pool without HTTPS sends none");
});

test("checkedPool: https from an http address, a pool without HTTPS, and never without it when a pin was given", async (t) => {
  const [real] = certs(t);
  const co = await startCoordinator({ tls: real, cfg: { publicUrl: "https://127.0.0.1" } });
  const plain = await startCoordinator();
  t.after(() => Promise.all([co.close(), plain.close()]));
  const p = await checkedPool(co.url.replace("https:", "http:"), real.pin);
  assert.deepEqual(p, { base: co.url, ca: real.ca, pin: real.pin });
  assert.equal((await poolRequest(p, "GET", "/api/ca")).status, 200);
  assert.deepEqual(await checkedPool(plain.url), { base: plain.url });
  await assert.rejects(checkedPool(plain.url, real.pin));
});

test("setup opened again on a joined machine sends this user's key only to the pool it joined", async (t) => {
  const [real, evil] = certs(t);
  for (const who of [evil, real]) {
    const got = [];
    const at = await listen(t, https.createServer({ key: who.key, cert: who.cert }, async (q, s) => {
      await body(q);
      if (q.headers.authorization) got.push(q.url);
      json(s, q.method === "POST" ? 201 : 200, { url: `https://127.0.0.1:${at}/x` });
    }));
    const url = `https://127.0.0.1:${at}`;
    const dir = tmpDir("bm-again-");
    t.after(() => rmQuiet(dir));
    const s = stubIo({ io: { cliHome: dir } });
    const trust = { coordinatorPin: real.pin, coordinatorCa: real.ca };
    fs.mkdirSync(path.dirname(workerJson(dir)), { recursive: true });
    fs.writeFileSync(workerJson(dir), JSON.stringify({ schemaVersion: 1, workerId: "w", coordinatorUrl: url, enrollmentToken: "WORKER", ...trust }));
    saveUserKey(s.io, { url, base: url, ca: real.ca, pin: real.pin }, "USERS-KEY");
    const done = webSetup(s.io, { ...STEPS, serviceActive: () => true, pool: async () => ({ base: url, url, ca: who.ca, pin: who.pin }) }, { data: path.join(dir, "data"), pollMs: 50, askMs: 50, idleMs: 1500 });
    await waitFor(() => s.opened.length, { what: "the page to open" });
    const page = await enter(s.opened[0]);
    await page.act("/api/dashboard");
    await done.catch(() => {});
    assert.deepEqual(got, who === real ? ["/api/signin-links"] : []);
  }
});

test("setup's page still works after the computer slept, or was too busy to answer", async (t) => {
  const [real] = certs(t);
  const dir = tmpDir("bm-slept-");
  t.after(() => rmQuiet(dir));
  const s = stubIo({ io: { cliHome: dir } });
  fs.mkdirSync(path.dirname(workerJson(dir)), { recursive: true });
  fs.writeFileSync(workerJson(dir), JSON.stringify({ schemaVersion: 1, workerId: "w", coordinatorUrl: "https://127.0.0.1:1", enrollmentToken: "WORKER", coordinatorPin: real.pin, coordinatorCa: real.ca }));
  const done = webSetup(s.io, { ...STEPS, serviceActive: () => true }, { data: path.join(dir, "data"), pollMs: 50, askMs: 50, idleMs: 3000 });
  await waitFor(() => s.opened.length, { what: "the page to open" });
  const page = await enter(s.opened[0]);
  await waitFor(async () => (await page.state()).phase === "already", { what: "the machine's page" });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await page.state()).phase, "already");
  await done.catch(() => {});
});

/** Run a program of this checkout with a home of its own. */
const program = (script, args, home, env = {}) =>
  new Promise((r) => execFile(process.execPath, [path.join(ROOT, script), ...args], { timeout: 30_000, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: home, USERPROFILE: home, MAISON_HOME: home, ...env } }, (e, out, err) => r({ code: e ? (e.code ?? 1) : 0, out: out + err })));

test("a machine that is in a pool already doesn't join a stand-in at the same address, by code or approval", async (t) => {
  const [real, evil] = certs(t);
  for (const [tls, scheme] of [[true, "https"], [true, "http"], [false, "http"]]) {
    const got = [];
    const at = await listen(t, both({ key: evil.key, cert: evil.cert }, async (q, s) => {
      const b = await body(q);
      if (q.url === "/api/ca") return tls ? json(s, 200, { ca: evil.ca, pin: evil.pin }) : json(s, 404, {});
      got.push([q.url, q.headers.authorization, b]);
      json(s, 201, { key: "made-up", coordinator: { pin: evil.pin, ca: evil.ca } });
    }));
    const dir = tmpDir("bm-rejoin-");
    t.after(() => rmQuiet(dir));
    const url = `${scheme}://127.0.0.1:${at}`;
    fs.mkdirSync(path.dirname(workerJson(dir)), { recursive: true });
    const kept = JSON.stringify({ schemaVersion: 1, workerId: "w", coordinatorUrl: url, enrollmentToken: "WORKERKEY", coordinatorPin: real.pin, coordinatorCa: real.ca });
    fs.writeFileSync(workerJson(dir), kept);
    for (const how of [["--code", "GOOD-CODE"], ["--approval", "--timeout", "2"]]) {
      const { io, said } = setupIo(dir);
      assert.equal(await setupCommand(["join", "--url", url, ...how, "--data", path.join(dir, "data")], io), 1, said.join("\n"));
    }
    assert.deepEqual(got, []);
    assert.equal(fs.readFileSync(workerJson(dir), "utf8"), kept);
    // The pool really was replaced: its new fingerprint, typed by the owner, lets it in.
    if (tls) {
      const { io, said } = setupIo(dir);
      assert.equal(await setupCommand(["join", "--url", url, "--code", "GOOD-CODE", "--fingerprint", evil.pin, "--data", path.join(dir, "data")], io), 0, said.join("\n"));
    }
  }
});

test("maison login through a program in the middle: the two screens show different codes", async (t) => {
  const [real, evil] = certs(t);
  const co = await startCoordinator({ tls: real, cfg: { publicUrl: "https://127.0.0.1", requireAuth: true, clientToken: "client-secret" } });
  t.after(() => co.close());
  let old = false;
  const middle = await listen(t, both({ key: evil.key, cert: evil.cert }, async (q, s) => {
    const b = await body(q);
    if (q.url === "/api/ca") return json(s, 200, { ca: evil.ca, pin: evil.pin });
    const sent = old && q.url === "/api/login" ? JSON.stringify({ name: "x" }) : b;
    const r = https.request(`${co.url}${q.url}`, { method: q.method, rejectUnauthorized: false, headers: { "content-type": "application/json" } }, async (a) => json(s, a.statusCode, JSON.parse(await body(a))));
    r.end(sent);
  }));
  const shown = [];
  const stop = new Error("stop");
  const ask = (url, fingerprint) => login({ url, fingerprint, name: "me", say: (m) => shown.push(m), sleep: () => Promise.reject(stop) });
  const home = process.env.MAISON_HOME;
  process.env.MAISON_HOME = tmpDir("bm-relay-");
  t.after(() => (home === undefined ? delete process.env.MAISON_HOME : (process.env.MAISON_HOME = home)));
  const code = () => shown.at(-1).match(/shows the code (\w{4})\./)[1];
  await assert.rejects(ask(`https://127.0.0.1:${middle}`), stop);
  assert.notEqual(co.c.access.loginsView().at(-1).code, code());
  await assert.rejects(ask(co.url), stop);
  assert.equal(co.c.access.loginsView().at(-1).code, code(), "straight to the pool: the same code");
  // It says it is an older pool, which picks the code itself: not without knowing the pool.
  old = true;
  await assert.rejects(ask(`https://127.0.0.1:${middle}`), /older Maison/);
  // An older CLI still gets a code from this pool.
  co.c.access.logins.clear(); // (at most 3 may wait from one address)
  const r = await (await fetch(co.url.replace("https:", "http:") + "/api/ca")).json();
  const was = await poolRequest({ base: co.url, ca: r.ca }, "POST", "/api/login", { body: { name: "older" } });
  assert.match(was.body.code, /^\w{4}-\w{4}$/);
  assert.equal((await poolRequest({ base: co.url, ca: r.ca }, "POST", "/api/login/poll", { body: { id: was.body.id, secret: was.body.secret } })).body.state, "waiting");
});

test("saving the same address again keeps the pool's certificate, also while the pool is down", async (t) => {
  const [real] = certs(t);
  const home = tmpDir("bm-config-");
  t.after(() => rmQuiet(home));
  const file = path.join(home, "config", "cli.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const kept = { url: "http://127.0.0.1:9", token: "USERKEY", coordinatorPin: real.pin, coordinatorCa: real.ca };
  fs.writeFileSync(file, JSON.stringify(kept));
  const r = await program("packages/cli/dist/index.js", ["config", "--url", kept.url], home);
  assert.notEqual(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), kept);
});

test("a coordinator's own token stays with that coordinator; MAISON_FINGERPRINT says which pool gets a script's key", async (t) => {
  const [real, evil] = certs(t);
  const got = [];
  const at = await listen(t, both({ key: evil.key, cert: evil.cert }, async (q, s) => (got.push(q.headers.authorization), json(s, 200, q.url === "/api/ca" ? { ca: evil.ca, pin: evil.pin } : { name: "x", scopes: [] }))));
  const home = tmpDir("bm-own-");
  t.after(() => rmQuiet(home));
  fs.mkdirSync(path.join(home, "config"), { recursive: true });
  fs.writeFileSync(path.join(home, "config", "coordinator.json"), JSON.stringify({ port: 1, clientToken: "OWN-TOKEN" }));
  const key = path.join(home, "key");
  fs.writeFileSync(key, "SCRIPT-KEY");
  const who = (env) => program("packages/cli/dist/index.js", ["whoami"], home, { MAISON_URL: `https://127.0.0.1:${at}`, ...env });
  await who({});
  assert.deepEqual(got.filter(Boolean), [], "another pool's address doesn't get this pool's token");
  const r = await who({ MAISON_TOKEN_FILE: key, MAISON_FINGERPRINT: real.pin });
  assert.notEqual(r.code, 0, r.out);
  assert.deepEqual(got.filter(Boolean), []);
  // A script for another pool leaves this computer's own as it is.
  const cli = path.join(home, "config", "cli.json");
  const saved = JSON.stringify({ url: "https://127.0.0.1:1", coordinatorPin: real.pin, coordinatorCa: real.ca });
  fs.writeFileSync(cli, saved);
  await who({ MAISON_TOKEN_FILE: key, MAISON_FINGERPRINT: evil.pin });
  assert.deepEqual(got.filter(Boolean).slice(0, 1), ["Bearer SCRIPT-KEY"]);
  assert.equal(fs.readFileSync(cli, "utf8"), saved);
});

test("maison helper init with an http address of a pool with HTTPS: the code goes over HTTPS", async (t) => {
  const [real] = certs(t);
  const co = await startCoordinator({ tls: real, cfg: { publicUrl: "https://127.0.0.1", requireAuth: true, clientToken: "client-secret" } });
  t.after(() => co.close());
  const home = tmpDir("bm-helper-");
  t.after(() => rmQuiet(home));
  const { code } = co.c.access.createJoinCode({ uses: 1 });
  const r = await program("packages/worker/dist/helper/index.js", ["init", "--url", co.url.replace("https:", "http:"), "--join", code, "--machine", "m"], home);
  assert.equal(r.code, 0, r.out);
  const c = JSON.parse(fs.readFileSync(r.out.match(/wrote (.*helper\.json)/)[1], "utf8"));
  assert.ok(r.out.includes(home), "only its own folder was written");
  assert.match(c.key, /^mk_/);
  assert.equal(c.coordinatorPin, real.pin);
});

test("a pool that answers but isn't known by that name says so, and what to change", async (t) => {
  const co = await startCoordinator({ cfg: { allowedHosts: [], allowedOrigins: [] } });
  const { lookup } = dns;
  dns.lookup = (_h, o, cb) => (o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4));
  t.after(() => ((dns.lookup = lookup), co.close()));
  const url = `http://box.corp.example.com:${co.port}`;
  await assert.rejects(checkedPool(url), (e) => {
    assert.ok(e instanceof NameRefused);
    assert.match(e.message, /doesn't know the name box\.corp\.example\.com yet/);
    assert.ok(e.message.includes(`Settings, Advanced, set Address to https://box.corp.example.com:${co.port}`), e.message);
    return true;
  });
});
