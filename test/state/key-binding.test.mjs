// A worker's or helper's key serves one machine. Issued by a join code or pairing it names that machine;
// otherwise it is bound to the first one it connects as. Another key, or the shared enrollment token, can't take a
// keyed machine's place (its jobs, its machine-bound secrets, its helper's agents and screenshots), and only the
// worker that ran a job may upload its artifacts. The owner's keys may be anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import path from "node:path";
import { spawn } from "node:child_process";
import { startCoordinator, waitFor, workerInfo, makeRepo, ROOT, tmpDir, rmQuiet } from "../helpers.mjs";

function push(url, dir, token) {
  // Asynchronous: the coordinator under test runs in this process.
  const home = tmpDir("bm-cli-");
  const p = spawn(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "push", "--json"], { cwd: dir, env: { ...process.env, MAISON_URL: url, MAISON_TOKEN: token, MAISON_HOME: home } });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  return new Promise((r) => p.on("close", () => (rmQuiet(home), r(JSON.parse(out)))));
}

/** Register as `id` with `token`; resolves "registered" or the refusal (message and close code). */
function register(url, id, token, features = ["artifacts"], headers = token ? { authorization: `Bearer ${token}` } : {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url.replace(/^http/, "ws") + "/ws", { headers });
    let error = "";
    ws.on("open", () => ws.send(JSON.stringify({ type: "register", info: workerInfo(id), runningJobs: [], features })));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "registered") resolve({ ok: true, ws });
      if (m.type === "error") error = m.message;
    });
    ws.on("close", (code) => resolve({ ok: false, code, error }));
    ws.on("error", () => {});
  });
}

function hello(url, helperId, machine, token, headers = { authorization: `Bearer ${token}` }) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url.replace(/^http/, "ws") + "/helper", { headers });
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", protocol: 1, helperId, machine, hostname: machine, user: "u", os: "linux", version: "0", commit: "abc", features: [], services: [] })));
    ws.on("message", (raw) => JSON.parse(raw.toString()).type === "welcome" && resolve({ ok: true, ws }));
    ws.on("close", (code, reason) => resolve({ ok: false, code, reason: reason.toString() }));
    ws.on("error", () => {});
  });
}

test("worker keys: bound when issued or on first use; another id, another key and the enrollment token are refused", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  const open = [];
  const keep = (r) => (r.ok && open.push(r.ws), r);
  try {
    const { key: a } = co.c.auth.createKey("worker a", ["worker"], undefined, "wa");
    const { key: t } = co.c.auth.createKey("worker t", ["worker"]);
    // An issued key: its own machine only.
    const wrong = await register(co.url, "wb", a);
    assert.equal(wrong.ok, false);
    assert.equal(wrong.code, 4005);
    assert.match(wrong.error, /^this key belongs to worker wa; it can't connect as wb$/);
    assert.ok(keep(await register(co.url, "wa", a)).ok);
    // An unbound key: bound to the first machine it connects as, then that one only.
    assert.ok(keep(await register(co.url, "wt", t)).ok);
    assert.equal(co.c.auth.listKeys().find((k) => k.name === "worker t").bound, "wt");
    assert.match((await register(co.url, "wt2", t)).error, /this key belongs to worker wt/);
    // A fresh key or the shared enrollment token can't take a keyed machine's place.
    const { key: fresh } = co.c.auth.createKey("worker fresh", ["worker"]);
    assert.match((await register(co.url, "wa", fresh)).error, /^worker wa has a key of its own; this key can't take its place$/);
    assert.equal(co.c.auth.listKeys().find((k) => k.name === "worker fresh").bound, undefined, "a refused claim binds nothing");
    assert.match((await register(co.url, "wa", "enroll-secret")).error, /^worker wa has a key of its own; connect with it, not the enrollment token$/);
    assert.ok(keep(await register(co.url, "w-token-only", "enroll-secret")).ok, "the token still enrolls machines without keys");
    // A join code names the machine.
    const jc = co.c.access.createJoinCode({ uses: 1 });
    const jr = await (await fetch(`${co.url}/api/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: jc.code, workerId: "wj" }) })).json();
    assert.ok(jr.key, JSON.stringify(jr));
    assert.match((await register(co.url, "wa2", jr.key)).error, /belongs to worker wj/);
    assert.ok(keep(await register(co.url, "wj", jr.key)).ok);
    // The owner's key may be any machine.
    const { key: owner } = co.c.auth.createKey("owner", ["owner"]);
    assert.ok(keep(await register(co.url, "w-owner", owner)).ok);
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 5, { what: "five workers" });
    assert.deepEqual(co.c.listWorkers({ onlineOnly: true }).map((w) => w.workerId ?? w.id).sort(), ["w-owner", "w-token-only", "wa", "wj", "wt"]);
  } finally {
    for (const ws of open) ws.close();
    await co.close();
  }
});

test("only the worker that ran a job uploads its artifacts or asks for its screenshot", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  const open = [];
  try {
    const { key: a } = co.c.auth.createKey("worker a", ["worker"], undefined, "wa");
    const { key: b } = co.c.auth.createKey("worker b", ["worker"], undefined, "wb");
    const ra = await register(co.url, "wa", a);
    assert.ok(ra.ok);
    open.push(ra.ws);
    let jobId;
    ra.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "job") {
        jobId = m.job.jobId;
        ra.ws.send(JSON.stringify({ type: "job_started", jobId }));
        ra.ws.send(JSON.stringify({ type: "job_done", jobId, status: "passed", exitCode: 0, durationMs: 5, summary: { failures: [], errors: [], steps: [] } }));
      }
    });
    const repo = makeRepo();
    const { bundleId } = await push(co.url, repo.dir, "client-secret");
    const sub = await (await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer client-secret" }, body: JSON.stringify({ bundleId, type: "shell", action: "run", command: "make", artifacts: ["bin/**"] }) })).json();
    await waitFor(() => co.c.getJob(sub.jobId)?.status === "passed", { what: "passed" });
    const up = (token) => fetch(`${co.url}/api/jobs/${sub.jobId}/artifacts`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ status: "none", message: "nothing" }) });
    const other = await up(b);
    assert.equal(other.status, 403);
    assert.match((await other.json()).error, /^this key belongs to worker wb; it can't act as wa$/);
    assert.equal((await up("enroll-secret")).status, 403, "nor the enrollment token: wa has its own key");
    assert.equal((await up(a)).status, 200);
    const shot = await fetch(`${co.url}/api/jobs/${sub.jobId}/screenshot`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${b}` }, body: "{}" });
    assert.ok([403, 409].includes(shot.status), String(shot.status));
  } finally {
    for (const ws of open) ws.close();
    await co.close();
  }
});

test("an upload that comes before the result is kept only from the key of the worker running it, whatever its headers say", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  const open = [];
  try {
    const { key: a } = co.c.auth.createKey("worker a", ["worker"], undefined, "wa");
    const { key: b } = co.c.auth.createKey("worker b", ["worker"], undefined, "wb");
    const ra = await register(co.url, "wa", a);
    assert.ok(ra.ok);
    open.push(ra.ws);
    let job;
    ra.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "job") (job = m.job), ra.ws.send(JSON.stringify({ type: "job_started", jobId: m.job.jobId }));
    });
    const rb = await register(co.url, "wb", b);
    assert.ok(rb.ok);
    open.push(rb.ws);
    const repo = makeRepo();
    const { bundleId } = await push(co.url, repo.dir, "client-secret");
    const sub = await (await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer client-secret" }, body: JSON.stringify({ bundleId, type: "shell", action: "run", command: "make", artifacts: ["bin/**"], requirements: { workerId: "wa" } }) })).json();
    await waitFor(() => job?.jobId === sub.jobId && co.c.getJob(sub.jobId)?.status === "running", { what: "running on wa" });
    assert.equal(job.attempt, 1);
    // Still running: the headers claim wa's attempt, and only wa's own key makes that true.
    const up = (token) =>
      fetch(`${co.url}/api/jobs/${sub.jobId}/artifacts`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-maison-worker": "wa", "x-maison-attempt": "1" },
        body: JSON.stringify({ status: "none", message: "planted" }),
      });
    const other = await up(b);
    assert.equal(other.status, 403);
    assert.match((await other.json()).error, /^this key belongs to worker wb; it can't act as wa$/);
    assert.equal((await up("enroll-secret")).status, 403, "nor the enrollment token");
    assert.equal(co.c.getJob(sub.jobId).artifactRecord, undefined, "nothing was planted");
    assert.equal((await up(a)).status, 200);
    assert.equal(co.c.getJob(sub.jobId).artifactRecord.message, "planted");
  } finally {
    for (const ws of open) ws.close();
    await co.close();
  }
});

test("helper keys: one helper on one machine; another helper's key, id or machine is refused", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "c" } });
  const open = [];
  try {
    // Issued by a join code or pairing: the helper id is known, its machine is filled in when it first connects.
    const { key: h1 } = co.c.auth.createKey("helper box1-me", ["helper"], undefined, "box1-me@");
    const { key: h2 } = co.c.auth.createKey("helper box2-me", ["helper"]);
    const bad = await hello(co.url, "box9-me", "box1", h1);
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 4005);
    const ok1 = await hello(co.url, "box1-me", "box1", h1);
    assert.ok(ok1.ok);
    open.push(ok1.ws);
    assert.equal(co.c.auth.listKeys().find((k) => k.name === "helper box1-me").bound, "box1-me@box1");
    assert.equal((await hello(co.url, "box1-me", "box2", h1)).code, 4005, "the same helper id on another machine");
    // Another helper's key can't take box1-me's place; it binds to its own.
    assert.equal((await hello(co.url, "box1-me", "box1", h2)).code, 4005);
    const ok2 = await hello(co.url, "box2-me", "box2", h2);
    assert.ok(ok2.ok);
    open.push(ok2.ws);
    assert.equal(co.c.helpers.find("box1").helperId, "box1-me");
  } finally {
    for (const ws of open) ws.close();
    await co.close();
  }
});

test("a dashboard session opened with a machine's key is held to that machine too", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true } });
  const open = [];
  const cookie = async (key) => {
    const r = await fetch(`${co.url}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) });
    assert.equal(r.status, 200, await r.clone().text());
    return { cookie: r.headers.get("set-cookie").split(";")[0] };
  };
  try {
    const { key: w } = co.c.auth.createKey("worker a", ["worker"], undefined, "wa");
    const { key: h } = co.c.auth.createKey("helper a", ["helper"], undefined, "u@ma");
    const wrong = await register(co.url, "wb", undefined, [], await cookie(w));
    assert.match(wrong.error ?? "", /^this key belongs to worker wa; it can't connect as wb$/);
    const own = await register(co.url, "wa", undefined, [], await cookie(w));
    assert.ok(own.ok, "its own machine still connects");
    open.push(own.ws);
    assert.equal((await hello(co.url, "u", "mb", undefined, await cookie(h))).ok, false);
    const ownHelper = await hello(co.url, "u", "ma", undefined, await cookie(h));
    assert.ok(ownHelper.ok);
    open.push(ownHelper.ws);
  } finally {
    for (const ws of open) ws.close();
    await co.close();
  }
});
