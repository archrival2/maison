// The coordinator's side of the desktop indicators: GET /events (one WebSocket, state pushed on change, a
// "finished" message marked mine for jobs submitted from the client's machine), job origin from the CLI, and a
// machine's worker set to on-request / paused / normal only when that machine's helper allows it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import { FakeWorker, ROOT, makeRepo, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, track, running, runCli } from "../helpers.mjs";

const HOST = os.hostname().toLowerCase().replace(/\.local$/, "").replace(/[^a-z0-9.-]/g, "-").slice(0, 63);

/** A live view: every message kept, the latest state at hand. */
function listen(url, host) {
  const ws = new WebSocket(url.replace(/^http/, "ws") + `/events?host=${encodeURIComponent(host)}`);
  const v = { ws, msgs: [], state: undefined, hello: undefined, closed: false };
  ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    v.msgs.push(m);
    if (m.type === "state") v.state = m;
    if (m.type === "hello") v.hello = m;
  });
  ws.on("close", () => (v.closed = true));
  return v;
}

const cli = (url, cwd, home, ...args) => runCli(args, { url, home, cwd });

const shell = (co, origin, cmd = "console.log('ok')", worker = "box1", groupId) =>
  co.c.submitJob({ type: "shell", action: "run", command: "node", args: ["-e", cmd], repoName: "demo", source: { kind: "none" }, requirements: { workerId: worker }, timeoutSec: 60, origin, ...(groupId ? { groupId } : {}) });

test("/events: hello and state at once; pushed on change, coalesced; finished is 'mine' only for this machine's jobs", async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "box1", maxJobs: 2 });
  const home = tmpDir("bm-cli-");
  const repo = makeRepo({ "package.json": JSON.stringify({ name: "x", scripts: { test: "node -e \"process.exit(1)\"" } }) });
  try {
    await waitFor(() => co.c.workers.get("box1")?.status === "online", { what: "worker" });
    const v = listen(co.url, HOST);
    await waitFor(() => v.state, { what: "first state" });
    assert.equal(v.msgs[0].type, "hello");
    assert.equal(v.hello.you.host, HOST);
    assert.deepEqual(v.state.workers.map((x) => [x.id, x.online, x.mode]), [["box1", true, "normal"]]);
    assert.equal(v.state.pool.workersOnline, 1);
    assert.match(v.state.models, /no local model/);

    // A job from another machine: in the state, finished but not mine.
    const other = shell(co, "elsewhere@10.9.9.9");
    await waitFor(() => v.msgs.some((m) => m.type === "finished" && m.job.id === other.id), { what: "other finished" });
    const fo = v.msgs.find((m) => m.type === "finished" && m.job.id === other.id);
    assert.equal(fo.mine, false);
    assert.match(fo.headline, /^demo shell\/run passed on box1$/);
    await waitFor(() => v.state.jobs.some((j) => j.id === other.id && j.status === "passed"), { what: "other in state" });

    // From this machine through the CLI (x-maison-origin): its failure is mine, with the tests counted.
    const before = v.msgs.filter((m) => m.type === "state").length;
    const r = await cli(co.url, repo.dir, home, "run", ".", "--type", "shell", "--action", "run", "--command", "node -e \"console.error('boom'); process.exit(3)\"", "--worker", "box1");
    assert.equal(r.code, 1, r.out);
    const id = /job (j-[0-9a-f]+)/.exec(r.out)[1];
    assert.match(co.c.getJob(id).origin, new RegExp(`^${HOST}@`));
    await waitFor(() => v.msgs.some((m) => m.type === "finished" && m.job.id === id), { what: "mine finished" });
    const fm = v.msgs.find((m) => m.type === "finished" && m.job.id === id);
    assert.equal(fm.mine, true);
    assert.equal(fm.job.status, "failed");
    assert.match(fm.headline, /failed on box1/);
    // Queued, running and finished each pushed a state, but coalesced: a handful, not one per log line.
    await waitFor(() => v.state.jobs.some((j) => j.id === id && j.status === "failed"), { what: "failure in state" });
    const states = v.msgs.filter((m) => m.type === "state").length - before;
    assert.ok(states >= 1 && states <= 12, `states pushed: ${states}`);
    await waitFor(() => v.state.pool.lastFailed === true, { what: "icon: failed" });
    // Idle: heartbeats that change nothing shown push nothing. (The hardware details arriving is a change: on a
    // machine whose GPU inventory is slow, Windows with two GPUs, they come seconds after the worker starts.)
    await waitFor(() => v.state.workers?.[0]?.hw, { timeoutMs: 60_000, what: "the worker's hardware shown" });
    await new Promise((r) => setTimeout(r, 1000));
    const quiet = v.msgs.filter((m) => m.type === "state").length;
    await new Promise((r) => setTimeout(r, 3000));
    const pushed = v.msgs.filter((m) => m.type === "state");
    // What changed, if something was pushed: the paths that differ from the state before.
    const diff = (a, b, at = "") =>
      a && b && typeof a === "object" && typeof b === "object"
        ? [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => diff(a[k], b[k], `${at}.${k}`))
        : JSON.stringify(a) === JSON.stringify(b) ? [] : [`${at}: ${JSON.stringify(a)?.slice(0, 120)} -> ${JSON.stringify(b)?.slice(0, 120)}`];
    const changes = pushed.slice(quiet - 1).flatMap((m, i, all) => (i ? diff(all[i - 1].state ?? all[i - 1], m.state ?? m) : []));
    assert.equal(pushed.length, quiet, `no state pushes while idle; changed: ${changes.join("; ").slice(0, 2000)}`);

    // Unreachable: the socket closes when the coordinator does.
    v.ws.close();
  } finally {
    await w.stop();
    rmQuiet(home);
    rmQuiet(repo.dir);
    await co.close();
  }
});

test("/events: a 3-job group shows its jobs running, then one 'finished' for the group", async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "box1", maxJobs: 3 });
  try {
    await waitFor(() => co.c.workers.get("box1")?.status === "online", { what: "worker" });
    const v = listen(co.url, HOST);
    await waitFor(() => v.state, { what: "state" });
    const ids = [1, 2, 3].map((n) => shell(co, `${HOST}@127.0.0.1`, n === 3 ? "setTimeout(() => process.exit(2), 2500)" : "setTimeout(() => {}, 1500)", "box1", "g-0000000003").id);
    await waitFor(() => v.state.jobs.filter((j) => ids.includes(j.id) && j.status === "running").length >= 2, { what: "running shown" });
    assert.ok(v.state.pool.running >= 2);
    assert.ok(v.state.workers[0].slots.used >= 2);
    await waitFor(() => v.msgs.some((m) => m.type === "finished" && m.group === "g-0000000003"), { timeoutMs: 20_000, what: "group finished" });
    await new Promise((r) => setTimeout(r, 300));
    const fin = v.msgs.filter((m) => m.type === "finished" && ids.includes(m.job.id));
    assert.equal(fin.length, 1, "one message for the group");
    assert.equal(fin[0].mine, true);
    assert.equal(fin[0].job.status, "failed");
    assert.equal(fin[0].path, "/groups/g-0000000003");
    assert.match(fin[0].headline, /fails on/);
    v.ws.close();
  } finally {
    await w.stop();
    await co.close();
  }
});

test("machine mode: refused unless that machine's helper allows workerMode; then on-request, paused (no new jobs, says why) and back to normal", async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "box1", maxJobs: 2 });
  const hhome = tmpDir("bm-helper-");
  const post = (mode) => fetch(co.url + "/api/machines/box1/mode", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  let h;
  try {
    await waitFor(() => co.c.workers.get("box1")?.status === "online", { what: "worker" });
    const v = listen(co.url, "box1");
    await waitFor(() => v.state, { what: "state" });
    assert.equal(v.state.workers[0].modeLocked, true, "the icon is told that it can't change the mode");
    let r = await post("on-request");
    assert.equal(r.status, 409);
    assert.match(r.body.error, /^box1 wasn't changed: .*dashboard.*"Pause from the icon"/);
    assert.ok(r.body.error.length < 255, "Windows cuts a longer notification");
    assert.equal((await post("sideways")).status, 400);

    fs.writeFileSync(path.join(hhome, "helper.json"), JSON.stringify({ schemaVersion: 1, machine: "box1", helperId: "box1-me", features: { workerMode: { enabled: true } } }));
    const e = { ...process.env, MAISON_HELPER_HOME: hhome, MAISON_HOME: path.join(hhome, "no-worker"), MAISON_URL: co.url };
    delete e.NODE_TEST_CONTEXT;
    h = track(spawn(process.execPath, [path.join(ROOT, "packages/worker/dist/helper/index.js"), "serve"], { env: e, stdio: "ignore" }));
    await waitFor(() => co.c.helpers.find("box1")?.features.find((f) => f.name === "workerMode")?.enabled, { timeoutMs: 20_000, what: "helper with workerMode" });
    await waitFor(() => v.state.workers[0].modeLocked === undefined, { timeoutMs: 5000, what: "the icon told that it can now" });

    r = await post("on-request");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await waitFor(() => v.state?.workers[0].mode === "on-request", { timeoutMs: 20_000, what: "on-request shown" });
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.home, "worker.json"), "utf8")).placement, "on-request");

    // Paused while a job runs: shown (and applied) at once, not when the job ends.
    const busy = shell(co, "x@1.1.1.1", "setTimeout(() => {}, 6000)");
    await waitFor(() => co.c.getJob(busy.id).status === "running", { what: "busy job running" });
    r = await post("paused");
    assert.equal(r.status, 200);
    await waitFor(() => v.state?.workers[0].mode === "paused", { timeoutMs: 2500, what: "paused shown at once" });
    assert.equal(co.c.getJob(busy.id).status, "running");
    const j = shell(co, "x@1.1.1.1");
    await waitFor(() => /paused/.test(co.c.waitingWhy(co.c.getJob(j.id)) ?? ""), { timeoutMs: 10_000, what: "waits: paused" });
    assert.equal(co.c.getJob(j.id).status, "queued");

    r = await post("normal");
    assert.equal(r.status, 200);
    await waitFor(() => co.c.getJob(j.id).status === "passed", { timeoutMs: 20_000, what: "runs once normal" });
    await waitFor(() => v.state.workers[0].mode === "normal", { what: "normal shown" });
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.home, "worker.json"), "utf8")).placement, undefined);
    await waitFor(() => co.c.getJob(busy.id).status === "passed", { timeoutMs: 15_000, what: "busy job done" });
    v.ws.close();
  } finally {
    if (h && running(h)) {
      h.kill("SIGTERM");
      await new Promise((res) => h.once("exit", res));
    }
    await w.stop();
    rmQuiet(hhome);
    await co.close();
  }
});

test("busy reasons lose their live numbers (no state push per heartbeat)", async () => {
  const { busyLine } = await import(pathToFileURL(path.join(ROOT, "packages/coordinator/dist/events.js")).href);
  assert.equal(busyLine("CPU 62% busy with other programs (average over 60 s): Sim.World.Tests (pid 553160, 54%), Sim.Core.Tests (pid 572379, 8%)"), "CPU busy with other programs: Sim.World.Tests, Sim.Core.Tests");
  assert.equal(busyLine("GPU busy with another program"), "GPU busy with another program");
});

test("/events counts every job, not only the newest 40, and an icon that connects late still sees a machine leave", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "box1", { features: ["shards"], onJob: (j, f) => f.send({ type: "job_started", jobId: j.jobId }) }); // never ends one
  const first = listen(co.url, HOST);
  try {
    await w.connect();
    const ids = Array.from({ length: 60 }, () => shell(co, "x@10.9.9.9").id);
    const running = () => co.c.listJobs(100).filter((j) => j.status === "running").length;
    await waitFor(() => running() > 0 && first.state?.pool.running === running(), { what: "running shown" });
    assert.equal(first.state.pool.queued, ids.length - running());
    // The machine leaves, the last icon goes, the machine is back: what a new icon is told isn't compared with that.
    await w.close();
    await waitFor(() => first.state.workers[0].online === false, { what: "offline shown" });
    first.ws.close();
    await waitFor(() => first.closed, { what: "closed" });
    await w.connect();
    const late = listen(co.url, HOST);
    await waitFor(() => late.state?.workers[0].online === true, { what: "online shown" });
    await w.close();
    await waitFor(() => late.state.workers[0].online === false, { what: "offline shown again" });
    late.ws.close();
  } finally {
    await w.close();
    await co.close();
  }
});
