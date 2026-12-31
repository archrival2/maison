// The indicators' shared rules (indicators/gnome/.../model.js; the macOS and Windows apps port them, and these
// cases are the reference), fed with a real coordinator's /events messages; and `maison indicator setup`.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet } from "../helpers.mjs";

const m = await import(pathToFileURL(path.join(ROOT, "indicators/gnome/maison-indicator@maison/model.js")).href);

const state = (over = {}) => ({
  type: "state",
  pool: { workersOnline: 4, workers: 5, slots: { used: 3, max: 12 }, running: 2, queued: 1, lastFailed: false },
  workers: [
    { id: "pc-1", online: true, healthy: true, os: "windows", slots: { used: 2, max: 4 }, mode: "on-request" },
    { id: "laptop", online: false, healthy: true, os: "linux", slots: { used: 0, max: 3 }, mode: "normal" },
    { id: "mini", online: true, healthy: false, problem: "disk low", os: "macos", slots: { used: 0, max: 2 }, mode: "normal" },
    { id: "pc-2", online: true, healthy: true, os: "windows", slots: { used: 1, max: 4 }, mode: "paused" },
    { id: "wsl", online: true, healthy: true, os: "linux", slots: { used: 0, max: 2 }, mode: "normal", busy: "GPU busy with another program" },
  ],
  jobs: [],
  models: "no local model loaded",
  ...over,
});

test("icon, summary and worker lines", () => {
  assert.equal(m.iconState(state(), false), "unreachable");
  assert.equal(m.iconState(undefined, true), "unreachable");
  assert.equal(m.iconState(state(), true), "running");
  assert.equal(m.iconState(state({ pool: { ...state().pool, running: 0, lastFailed: true } }), true), "failed");
  assert.equal(m.iconState(state({ pool: { ...state().pool, running: 0 } }), true), "idle");
  assert.equal(m.summaryLine(state()), "4 of 5 machines online · 3 of 12 slots · 2 running, 1 waiting");
  assert.equal(m.summaryLine(state({ pool: { ...state().pool, running: 0, queued: 0 } })), "4 of 5 machines online · 3 of 12 slots · no jobs running");
  assert.deepEqual(state().workers.map(m.workerLine), [
    "pc-1   2/4   when asked",
    "laptop   -   offline",
    "mini   0/2   can't run jobs: disk low",
    "pc-2   1/4   paused",
    "wsl   0/2   busy: GPU busy with another program",
  ]);
});

test("the menu stays short: what runs and waits, five at most, and a finished job only when the icon warns about it", () => {
  const show = (lastFailed, ...all) => {
    const { jobs, more } = m.menuJobs(state({ pool: { ...state().pool, lastFailed }, jobs: all.map(([id, status, piece]) => ({ id, status, piece })) }));
    return `${jobs.map((j) => j.id).join(",")}+${more}`;
  };
  assert.equal(show(false, ["q1", "queued"], ["r1", "running"], ["d1", "passed"], ["d2", "failed"]), "r1,q1+0");
  assert.equal(show(true, ["d0", "failed", "1/2"], ["d1", "failed"], ["d2", "passed"]), "d1+0");
  assert.equal(show(true, ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => [`r${i}`, "running"]), ["d1", "failed"]), "r1,r2,r3,r4,r5,d1+3");
  assert.equal(show(false), "+0");
  assert.equal(m.modelsLine(state()), null);
  assert.equal(m.modelsLine(state({ models: "qwen3-coder on pc-2" })), "Local models: qwen3-coder on pc-2");
});

test("job lines, notifications, reconnect delays, URLs", () => {
  const now = 1_000_000_000;
  assert.equal(m.clock(9), "0:09");
  assert.equal(m.clock(75), "1:15");
  assert.equal(m.clock(3725), "1:02:05");
  assert.equal(m.jobLine({ title: "maison node/test", status: "running", worker: "pc-2", startedAt: now - 72_000, stage: "test", createdAt: 0 }, now), "▶ maison node/test · pc-2 · test 1:12");
  assert.equal(m.jobLine({ title: "render shot.blend", piece: "2/3", status: "running", worker: "pc-2", startedAt: now - 5000, stage: "build", progress: { done: 4, total: 10 }, createdAt: 0 }, now), "▶ render shot.blend (2/3) · pc-2 · build 0:05 4/10");
  assert.equal(m.jobLine({ title: "x", status: "queued", worker: null, createdAt: now - 3000 }, now), "… x · waiting 0:03");
  assert.equal(m.jobLine({ title: "maison node/test", status: "passed", worker: "pc-1", durationSec: 134, timings: { queue: 0, prep: 2.1, test: 130.2 }, createdAt: 0 }, now), "✓ maison node/test · pc-1 · 2:14 (prep 0:02, test 2:10)");
  assert.equal(m.jobLine({ title: "maison node/test", status: "failed", worker: "pc-2", durationSec: 61, tests: { total: 181, failed: 1 }, createdAt: 0 }, now), "✗ maison node/test · pc-2 · 1:01 · 1 of 181 tests");
  assert.equal(m.cancellable({ status: "queued" }) && m.cancellable({ status: "running" }) && !m.cancellable({ status: "passed" }), true);
  const fin = { type: "finished", mine: true, headline: "maison node/test failed on pc-2: 1 of 181 tests", job: { id: "j-1", status: "failed" } };
  assert.deepEqual(m.notification(fin, "http://c:7878/"), { title: "Maison: failed", body: fin.headline, url: "http://c:7878/jobs/j-1", urgent: true });
  assert.equal(m.notification({ ...fin, mine: false }, "http://c"), null);
  assert.equal(m.notification({ ...fin, path: "/groups/g-1" }, "http://c").url, "http://c/groups/g-1");
  const said = (choice) => ["passed", "failed", "error", "timeout", "cancelled"].filter((status) => m.notification({ ...fin, job: { id: "j-1", status } }, "http://c", choice)).join();
  assert.equal(said("all"), "passed,failed,error,timeout", "a cancelled job is quiet");
  assert.equal(said("failures"), "failed,error,timeout");
  assert.equal(said("off"), "");
  assert.deepEqual([undefined, "", "sometimes", "failures\n", "off"].map(m.notifyChoice), ["all", "all", "all", "failures", "off"], "every job unless the file says otherwise");
  assert.deepEqual([0, 1, 2, 3, 9].map(m.reconnectDelayMs), [1000, 2000, 5000, 10000, 10000]);
  assert.equal(m.eventsUrl("https://c:7878/", "box 1"), "wss://c:7878/events?host=box%201");
  assert.equal(m.ownWorker(state(), "pc-2").mode, "paused");
  assert.equal(m.modePage(m.ownWorker(state(), "pc-2")), null, "the mode is changed in the menu");
  assert.equal(m.modePage({ id: "pc 2", mode: "normal", modeLocked: true }), "/settings#machine-pc%202", "only the dashboard can change it");
  assert.equal(m.SILENCE_MS, 35000);
});

test("GNOME's indicator opens a sign-in link that no other user sees", { skip: process.platform !== "linux" && "the others open it themselves" }, async (t) => {
  const dir = tmpDir("bm-open-");
  t.after(() => rmQuiet(dir));
  const seen = path.join(dir, "seen");
  fs.writeFileSync(path.join(dir, "xdg-open"), `#!/bin/sh\nprintf %s "$1" > "${seen}.part"; mv "${seen}.part" "${seen}"\n`, { mode: 0o755 });
  const { SSH_CONNECTION, SSH_TTY, ...env } = process.env;
  const p = spawn(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "indicator", "open"], { env: { ...env, DISPLAY: ":0", PATH: `${dir}:${env.PATH}` }, stdio: ["pipe", "ignore", "inherit"] });
  p.stdin.end("https://pool.example/#the-secret");
  const ended = new Promise((r) => p.on("close", r));
  const shown = await waitFor(() => fs.existsSync(seen) && fs.readFileSync(seen, "utf8"), { what: "the browser to be started" });
  assert.match(shown, /^http:\/\/127\.0\.0\.1:\d+\/[\w-]+$/);
  assert.equal((await fetch(shown, { redirect: "manual" })).headers.get("location"), "https://pool.example/#the-secret");
  assert.equal(await ended, 0);
});

test("with a real coordinator: its messages drive the model; maison indicator setup writes this user's connection", async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "box1" });
  const ihome = tmpDir("bm-ind-");
  const home = tmpDir("bm-cli-");
  try {
    await waitFor(() => co.c.workers.get("box1")?.status === "online", { what: "worker" });
    const r = await new Promise((res) => {
      const p = spawn(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "indicator", "setup"], { env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home, MAISON_INDICATOR_HOME: ihome, MAISON_WORKER_CONFIG: path.join(w.home, "worker.json") } });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("close", (code) => res({ code, out }));
    });
    assert.equal(r.code, 0, r.out);
    const f = path.join(ihome, "connection.json");
    const conn = JSON.parse(fs.readFileSync(f, "utf8"));
    assert.equal(conn.url, co.url);
    assert.equal(conn.machine, "box1");
    assert.equal(conn.key, undefined);
    if (process.platform !== "win32") assert.equal(fs.statSync(f).mode & 0o077, 0, "readable by this user only");

    const msgs = [];
    const ws = new WebSocket(m.eventsUrl(conn.url, conn.host));
    ws.on("message", (d) => msgs.push(JSON.parse(String(d))));
    await waitFor(() => msgs.some((x) => x.type === "state"), { what: "state" });
    const s = msgs.find((x) => x.type === "state");
    assert.equal(m.iconState(s, true), "idle");
    assert.equal(m.summaryLine(s), "1 of 1 machines online · 0 of 1 slots · no jobs running");
    // The real worker reports its hardware once it has read it. The menu leaves it out: it never changes.
    await waitFor(() => msgs.some((x) => x.type === "state" && m.ownWorker(x, conn.machine)?.hw), { what: "hardware in the state" });
    assert.equal(m.workerLine(m.ownWorker(msgs.filter((x) => x.type === "state").pop(), conn.machine)), "box1   0/1");
    ws.close();
  } finally {
    await w.stop();
    rmQuiet(ihome);
    rmQuiet(home);
    await co.close();
  }
});
