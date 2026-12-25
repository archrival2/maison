// Scheduled runs, split jobs and jobs that wait for a machine always come to an end: a run that is due isn't lost, "Run
// now" never answers with an older run, a cancelled group starts nothing more, and a job that no machine can run says so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeWorker, makeRepo, rmQuiet, shellJob, sleep, startCoordinator, waitFor, waitJobs } from "../helpers.mjs";
import { plainWait } from "../../packages/coordinator/dist/views.js";

const src = { kind: "git", url: "x", ref: "main" };
const features = ["shards", "testShards", "plugins", "stages"];
const start = (j, w) => (w.running.add(j.jobId), w.send({ type: "job_started", jobId: j.jobId }));
const fail = (w, id, o = {}) => (w.running.delete(id), w.send({ type: "job_done", jobId: id, status: "error", exitCode: null, durationMs: 5, summary: { failures: [], errors: ["the scene can't be fetched"], steps: [], ...o } }));
const nightly = (url) => ({ name: "nightly", source: { url, repo: "lib" }, when: { cron: "0 2 * * *" }, job: { type: "shell", action: "run", command: "x" } });
const trusted = { core: { sandbox: { trustedRepos: ["lib"] } } };

test("a nightly run is still started when the coordinator stops while it fetches the code", async () => {
  let co = await startCoordinator(trusted);
  const remote = makeRepo({ "a.txt": "1\n" });
  try {
    let s = co.c.schedules;
    s.put(nightly(remote.dir), "me", true);
    const due = s.get("nightly").nextAt + 1000;
    s.now = () => due;
    let fetching = false;
    co.c.store.fetchRemote = () => ((fetching = true), new Promise(() => {}));
    void s.tick();
    await waitFor(() => fetching);
    assert.equal(s.runs("nightly").length, 0);
    await co.close({ keep: true });
    co = await startCoordinator({ ...trusted, home: co.home });
    s = co.c.schedules;
    s.now = () => due + 60_000;
    await s.tick();
    assert.deepEqual(s.runs("nightly").map((r) => r.outcome), ["submitted"]);
    await s.tick();
    assert.equal(s.runs("nightly").length, 1, "once");
    assert.equal(s.get("nightly").pending, undefined);
  } finally {
    await co.close();
    rmQuiet(remote.dir);
  }
});

test("a branch that can't be fetched is tried three times, a minute apart; the run then says why", async () => {
  const co = await startCoordinator(trusted);
  const remote = makeRepo({ "a.txt": "1\n" });
  try {
    const s = co.c.schedules;
    s.put(nightly(remote.dir), "me", true);
    let now = s.get("nightly").nextAt + 1000;
    s.now = () => now;
    const real = co.c.store.fetchRemote.bind(co.c.store);
    let calls = 0;
    co.c.store.fetchRemote = async () => (calls++, Promise.reject(new Error("could not resolve host")));
    await s.tick();
    assert.deepEqual(s.runs("nightly").map((r) => [r.outcome, r.reason]), [["deferred", "could not resolve host; try 2 of 3 in a minute"]]);
    now += 30_000;
    await s.tick();
    assert.equal(calls, 1, "not before the minute is over");
    now += 31_000;
    co.c.store.fetchRemote = real;
    await s.tick();
    assert.deepEqual(s.runs("nightly").map((r) => [r.outcome, r.reason]), [["submitted", null]], "the network is back");
    // The next night it stays away.
    co.c.store.fetchRemote = async () => (calls++, Promise.reject(new Error("could not resolve host")));
    now = s.get("nightly").nextAt + 1000;
    for (let i = 0; i < 6; i++, now += 61_000) await s.tick();
    assert.equal(calls, 4);
    assert.deepEqual(s.runs("nightly").map((r) => [r.outcome, r.reason]), [["error", "could not resolve host"], ["submitted", null]]);
  } finally {
    await co.close();
    rmQuiet(remote.dir);
  }
});

test("Run now never answers with an older run: while another schedule fetches it says so and follows, and one that is off is refused", async () => {
  const co = await startCoordinator(trusted);
  const remote = makeRepo({ "a.txt": "1\n" });
  try {
    const s = co.c.schedules;
    s.put(nightly(remote.dir), "me", true);
    const first = await s.fire("nightly", "me");
    assert.equal(first.outcome, "submitted");
    s.put({ ...nightly(remote.dir), name: "slow" }, "me", true);
    const real = co.c.store.fetchRemote.bind(co.c.store);
    let go;
    co.c.store.fetchRemote = (...a) => new Promise((r) => (go = () => r(real(...a))));
    const slow = s.fire("slow", "me");
    await waitFor(() => go);
    const second = await s.fire("nightly", "me");
    assert.match(second.waiting ?? JSON.stringify(second), /^another schedule is being started/);
    // Asked for again while its own fetch goes on: that request isn't lost with the first one's.
    assert.match((await s.fire("slow", "again")).waiting, /^another schedule/);
    go();
    assert.equal((await slow).outcome, "submitted");
    co.c.store.fetchRemote = real;
    await s.tick();
    assert.equal(s.runs("nightly").length, 2);
    assert.deepEqual(s.runs("slow").map((r) => r.cause), ["again", "me"]);

    s.put({ ...nightly(remote.dir), enabled: false }, "me", true);
    const r = await fetch(`${co.url}/api/schedules/nightly/run`, { method: "POST" });
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /schedule nightly is turned off/);
    assert.equal(s.get("nightly").pending, undefined, "nothing stays noted");
  } finally {
    await co.close();
    rmQuiet(remote.dir);
  }
});

test("a split job cancelled between two of its steps starts no other, also after a restart", async () => {
  let co = await startCoordinator();
  const plugin = [...co.c.defs.plugins.values()].find((r) => r.join && !r.split.machines);
  const spec = { name: plugin.name, hash: plugin.hash, params: {}, split: "range", gpu: false, key: "plugin:x", unit: "frame", units: "frames", title: plugin.name };
  const group = (gid, o = {}) =>
    [0, 1].map((n) => {
      const id = co.c.submitJob({ ...shellJob(src), groupId: gid, plugin: spec, shard: { index: n, count: 2, start: n, end: n }, artifacts: ["**"], requirements: { labels: ["nobody"] } }).id;
      if (!o.open) co.db.prepare("UPDATE jobs SET status='passed', finished_at=? WHERE id=?").run(Date.now(), id);
      return id;
    });
  try {
    const ids = group("g-00000000ab"); // both passed, their files are on their way
    const r = co.c.cancelGroup("g-00000000ab");
    assert.deepEqual([r.ok, r.message], [true, "cancelled g-00000000ab before its next step"]);
    for (const id of ids) co.c.setArtifacts(id, { status: "stored", files: 1, bytes: 1 });
    await sleep(300);
    const steps = () => co.c.groupJobs("g-00000000ab").filter((j) => j.plugin.stage).map((j) => [j.plugin.stage, j.status]);
    assert.deepEqual(steps(), [["join", "cancelled"]]);
    assert.match(co.c.cancelGroup("g-00000000ab").message, /already finished/);
    // Cancelled while its pieces run, which then pass before the cancel reaches them.
    const open = group("g-00000000ac", { open: true });
    assert.equal(co.c.cancelGroup("g-00000000ac").cancelled, 2);
    for (const id of open) co.db.prepare("UPDATE jobs SET status='passed', artifacts=? WHERE id=?").run(JSON.stringify({ status: "stored", files: 1, bytes: 1 }), id);
    await co.close({ keep: true });
    co = await startCoordinator({ home: co.home });
    await sleep(6000); // (it looks for steps that are due 5 s after its start)
    assert.deepEqual(steps(), [["join", "cancelled"]]);
    assert.deepEqual(co.c.groupJobs("g-00000000ac").filter((j) => j.plugin.stage).map((j) => [j.plugin.stage, j.status]), [["join", "cancelled"]]);
  } finally {
    await co.close();
  }
});

test("a test split cancelled just as its list comes in runs no tests and hasn't passed; an agent pipeline cancelled between steps ends", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "w1", { features, info: { capabilities: [{ type: "node", versions: ["24"], actions: ["test"], tools: {} }] }, onJob: start });
  try {
    await w.connect();
    const list = co.c.submitJob({ ...shellJob(src), type: "node", action: "test", command: undefined, groupId: "g-00000000ad", shard: { index: 0, count: 2, list: true } }).id;
    await waitFor(() => w.running.has(list), { what: "the list job" });
    assert.equal(co.c.cancelGroup("g-00000000ad").cancelled, 1);
    w.running.delete(list);
    w.send({ type: "job_done", jobId: list, status: "passed", exitCode: 0, durationMs: 5, summary: { failures: [], errors: [], steps: [], listed: ["a.test.mjs", "b.test.mjs"] } });
    await waitJobs(co.c, [list], 5000);
    assert.deepEqual(co.c.groupJobs("g-00000000ad").map((j) => j.status), ["cancelled"]);

    const flow = { kind: "pipeline", step: "implement", round: 0, implementer: "codex", reviewer: "copilot", rounds: 1 };
    const id = co.c.submitJob({ ...shellJob(src), groupId: "g-00000000ae", requirements: { labels: ["nobody"] } }).id;
    co.db.prepare("UPDATE jobs SET status='passed', started_at=?, finished_at=?, agent_json=? WHERE id=?").run(Date.now(), Date.now(), JSON.stringify({ name: "codex", mode: "patch", task: "t", flow }), id);
    assert.equal(co.c.cancelGroup("g-00000000ae").message, "cancelled g-00000000ae before its next step");
    assert.equal(co.c.flows.ended("g-00000000ae"), "stopped: it was cancelled");
    assert.match(co.c.cancelGroup("g-00000000ae").message, /already finished/);
  } finally {
    await w.close();
    await co.close();
  }
});

const piece = (o = {}) => ({ ...shellJob(src), groupId: "g-00000000af", shard: { index: 0, count: 1, start: 0, end: 0 }, ...o });

test("a piece that fails for its machine's reasons waits for one that is off as long as a pinned job does, then ends with its error", async () => {
  const co = await startCoordinator({ core: { offlineAfterMs: 300, sweepMs: 50, pinnedOfflineGraceMs: 1500 } });
  const on = new FakeWorker(co.url, "on", { features, onJob: (j, w) => (start(j, w), fail(w, j.jobId)) });
  const off = new FakeWorker(co.url, "off", { features });
  const beat = setInterval(() => (on.heartbeat(), off.heartbeat()), 100);
  try {
    await off.connect();
    await off.close();
    await on.connect();
    await waitFor(() => co.c.workers.get("off").status === "offline");
    const id = co.c.submitJob(piece()).id;
    await waitFor(() => co.c.getJob(id).status === "queued" && co.c.getJob(id).attempts === 1, { what: "it waits" });
    assert.match(co.c.explainQueued(co.c.getJob(id)), /it failed on the machine that is on \(the scene can't be fetched\); waiting up to 2 s for off/);
    assert.equal(plainWait(co.c, co.c.getJob(id)), "The machines that can run it are offline: off. The job ends if that lasts 2 s.");
    const [j] = await waitJobs(co.c, [id], 5000);
    assert.equal(j.status, "error");
    assert.deepEqual(j.summary.errors, ["the scene can't be fetched"]);
    // The other one comes back in time: it runs there.
    const again = co.c.submitJob(piece({ groupId: "g-00000000b0" })).id;
    await waitFor(() => co.c.getJob(again).status === "queued" && co.c.getJob(again).attempts === 1, { what: "it waits" });
    await off.connect();
    const [k] = await waitJobs(co.c, [again], 5000);
    assert.deepEqual([k.status, k.workerId], ["passed", "off"]);
  } finally {
    clearInterval(beat);
    await on.close();
    await off.close();
    await co.close();
  }
});

test("a cancelled piece whose worker answers with an error, or goes away, doesn't start again elsewhere", async () => {
  const co = await startCoordinator({ core: { offlineAfterMs: 300, sweepMs: 50 } });
  const a = new FakeWorker(co.url, "a", { features, onJob: start });
  const b = new FakeWorker(co.url, "b", { features, onJob: start });
  let beating = [a, b];
  const beat = setInterval(() => beating.forEach((w) => w.heartbeat()), 100);
  try {
    await a.connect();
    await b.connect();
    const run = async (gid) => {
      const id = co.c.submitJob(piece({ groupId: gid })).id;
      const w = await waitFor(() => [a, b].find((x) => x.running.has(id)), { what: "the piece" });
      co.c.cancelJob(id);
      return [id, w];
    };
    const [one, w1] = await run("g-00000000b1");
    fail(w1, one);
    await waitJobs(co.c, [one], 3000);
    assert.equal(co.c.getJob(one).attempts, 1);
    const [two, w2] = await run("g-00000000b2");
    beating = [a, b].filter((x) => x !== w2);
    await w2.close();
    const [j] = await waitJobs(co.c, [two], 5000);
    assert.equal(j.status, "cancelled");
  } finally {
    clearInterval(beat);
    await a.close();
    await b.close();
    await co.close();
  }
});

test("a cancelled job stays cancelled when the coordinator restarts before its worker answers", async () => {
  let co = await startCoordinator();
  const w = new FakeWorker(co.url, "a", { features, onJob: start });
  try {
    await w.connect();
    const { id } = co.c.submitJob(piece({ groupId: "g-00000000c1" }));
    await waitFor(() => w.running.has(id), { what: "the piece" });
    co.c.cancelJob(id);
    await co.close({ keep: true });
    co = await startCoordinator({ home: co.home });
    co.c.requeue(id, "its worker went away");
    assert.equal(co.c.getJob(id).status, "cancelled");
  } finally {
    await w.close();
    await co.close();
  }
});

test("the time a piece runs on the second machine doesn't count as waiting for one", async () => {
  const co = await startCoordinator({ core: { offlineAfterMs: 300, sweepMs: 50, pinnedOfflineGraceMs: 1000 } });
  const a = new FakeWorker(co.url, "a", { features, onJob: (j, w) => (start(j, w), fail(w, j.jobId)) });
  const b = new FakeWorker(co.url, "b", { features, onJob: start });
  let beating = [a, b];
  const beat = setInterval(() => beating.forEach((w) => w.heartbeat()), 100);
  try {
    await a.connect();
    await b.connect();
    co.c.workers.get("b").info.placement = "paused";
    const { id } = co.c.submitJob(piece({ groupId: "g-00000000c2" }));
    await waitFor(() => co.c.getJob(id).attempts === 1 && co.c.getJob(id).status === "queued", { timeoutMs: 3000, what: "it waits for b" });
    co.c.workers.get("b").info.placement = "normal";
    co.c.schedule();
    await waitFor(() => b.running.has(id), { timeoutMs: 3000, what: "the piece on b" });
    await sleep(1500);
    beating = [a];
    await b.close();
    await waitFor(() => co.c.getJob(id).status === "queued", { timeoutMs: 3000, what: "the piece waits again" });
    await sleep(400);
    assert.equal(co.c.getJob(id).status, "queued", "not over at once");
  } finally {
    clearInterval(beat);
    await a.close();
    await b.close();
    await co.close();
  }
});

test("an edited, removed or restarted schedule leaves no run that waits for ever", async () => {
  const co = await startCoordinator(trusted);
  const remote = makeRepo({ "a.txt": "1\n" });
  try {
    const s = co.c.schedules;
    let now = Date.now();
    s.now = () => now;
    const def = { ...nightly(remote.dir), when: { cron: "0 2 * * *", webhook: true } };
    const latest = () => s.runs("nightly", 1)[0];
    let during = () => {};
    const real = co.c.store.fetchRemote.bind(co.c.store);
    co.c.store.fetchRemote = async () => (during(), Promise.reject(new Error("could not resolve host")));
    s.put(def, "me", true);
    // Changed during a fetch that fails.
    during = () => s.put(def, "me", true);
    await s.fire("nightly", "manual");
    assert.equal(latest().outcome, "error");
    // Changed, started again and removed while it waits for its next try.
    during = () => {};
    for (const [what, why] of [[() => s.put(def, "me", true), /changed/], [() => s.fire("nightly", "manual"), /started again/], [() => s.remove("nightly"), /removed/]]) {
      await s.fire("nightly", "manual");
      const { id, outcome } = latest();
      assert.equal(outcome, "deferred");
      await what();
      const row = s.runs("nightly").find((r) => r.id === id);
      assert.deepEqual([row.outcome, why.test(row.reason)], ["skipped", true], row.reason);
    }
    // Two webhooks for one commit, the second during the first one's fetch.
    s.put(def, "me", true);
    let second;
    co.c.store.fetchRemote = async (...args) => ((second ??= s.fire("nightly", "webhook")), await sleep(300), real(...args));
    await s.fire("nightly", "webhook");
    await second;
    await s.tick();
    assert.equal(s.runs("nightly").filter((r) => r.outcome === "submitted").length, 1);
  } finally {
    await co.close();
    rmQuiet(remote.dir);
  }
});

test("a job that ran out of GPU memory goes to a larger GPU, and fails when there is none, also the next time", async () => {
  const co = await startCoordinator();
  const oom = (j, w) => (start(j, w), fail(w, j.jobId, { errors: ["GPU out of memory"], outOfGpuMemory: true, retryElsewhere: "GPU out of memory" }));
  const gpu = (total, used = 500) => ({ gpu: [{ index: 0, name: "Test GPU", utilPct: 0, memUsedMB: used, memTotalMB: total }] });
  const small = new FakeWorker(co.url, "small", { features, onJob: oom });
  const big = new FakeWorker(co.url, "big", { features, onJob: oom });
  const plugin = [...co.c.defs.plugins.values()].find((r) => r.name === "blender-render");
  const spec = { name: plugin.name, hash: plugin.hash, params: {}, split: "range", gpu: true, key: "plugin:gpu", unit: "frame", units: "frames", title: plugin.name };
  const cached = co.c.eligible.bind(co.c);
  // (Which machines have the tool isn't what this is about.)
  co.c.eligible = (job, w) => cached({ ...job, plugin: undefined }, w);
  co.c.resolveFor = () => ({ params: {}, caps: [], install: { tool: "x", name: "x", path: "x", fingerprint: "x", caps: {} } });
  const submit = (gid) => co.c.submitJob(piece({ groupId: gid, plugin: spec })).id;
  try {
    await small.connect();
    await big.connect();
    small.heartbeat(gpu(12_000));
    big.heartbeat(gpu(24_000));
    await waitFor(() => co.c.workers.get("big").gpu?.length && co.c.workers.get("small").gpu?.length);
    for (const gid of ["g-00000000b3", "g-00000000b4"]) {
      const [j] = await waitJobs(co.c, [submit(gid)], 5000);
      assert.equal(j.status, "error", gid);
      assert.deepEqual(j.summary.errors, ["GPU out of memory"]);
      assert.equal(j.workerId, "big", "the largest had its turn");
    }
    // Known by now to need more than the small one has: it isn't tried there while the large one is on.
    assert.match(co.c.notNow(co.c.getJob(submit("g-00000000b5")), co.c.workers.get("small")), /needs about \d+ MB of GPU memory, its GPU has 12000 MB/);
    // A little larger than the one that ran out, or without a reading (Apple): it is tried, and then preferred.
    for (const [i, reading] of [[6, gpu(14_000)], [7, {}]]) {
      co.db.prepare("DELETE FROM footprints").run();
      big.o.onJob = undefined; // passes
      co.c.workers.get("big").gpu = reading.gpu;
      co.c.workers.get("small").info.placement = "normal";
      co.c.workers.get("big").info.placement = "paused";
      const id = submit(`g-00000000b${i}`);
      await waitFor(() => co.c.getJob(id).attempts === 1 && co.c.getJob(id).status === "queued", { what: "out of memory on the small one" });
      co.c.workers.get("big").info.placement = "normal";
      co.c.schedule();
      const [j] = await waitJobs(co.c, [id], 5000);
      assert.deepEqual([j.status, j.workerId], ["passed", "big"], String(i));
    }
    // A peak that this GPU just holds: the headroom isn't asked of it.
    co.db.prepare("DELETE FROM footprints").run();
    co.c.workers.get("big").gpu = gpu(24_000).gpu;
    co.db.prepare("INSERT INTO footprints (job_key, worker_id, vram_mb, items, duration_ms, at) VALUES ('plugin:gpu','big',20000,1,1000,?)").run(Date.now());
    co.c.workers.get("big").info.placement = "paused";
    const last = co.c.getJob(submit("g-00000000b8"));
    co.c.workers.get("big").info.placement = "normal";
    assert.equal(co.c.notNow(last, co.c.workers.get("big")), undefined);
  } finally {
    await small.close();
    await big.close();
    await co.close();
  }
});
