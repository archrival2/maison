// A split of a thousand pieces costs the coordinator little: it has one thread, so while it reads a whole queue for
// each finished piece, every machine and every page waits. Counted in rows read, not in time: that holds on a busy computer.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { runCli, sleep, startCoordinator, tmpDir, waitFor, workerInfo } from "../helpers.mjs";
import { Statement } from "../../packages/coordinator/dist/sqlite.js";
import { Views } from "../../packages/coordinator/dist/views.js";

const summary = { failures: [], errors: [], steps: [] };
const FEATURES = "artifacts,plugins,rescan,secrets,shardEach,shards,shardVars,stages,testShards".split(",");

/** A machine that only takes notes. */
function machine(c, id, over = {}) {
  const w = { id, jobs: [], ws: { readyState: 1, send: (s) => ((s = JSON.parse(s)), s.type === "job" && w.jobs.push(s.job.jobId)), terminate() {}, close() {} } };
  const capabilities = [{ type: "shell", versions: ["sh"], actions: ["run"], tools: {} }, { type: "node", versions: ["24.1.0"], actions: ["test"], tools: {} }];
  c.registerWorker(workerInfo(id, { capabilities, maxConcurrentJobs: 2, ...over }), w.ws, [], [], FEATURES);
  w.beat = () => c.heartbeat(id, { load1: 0, memFreeMB: 8000, diskFreeMB: 1e5, runningJobs: w.jobs.filter((j) => c.getJob(j).status === "running"), healthy: true });
  w.end = (jobId = w.jobs.find((j) => c.getJob(j).status === "running"), over = {}) => c.jobDone(id, { jobId, status: "passed", exitCode: 0, durationMs: 2000, summary, ...over });
  return w;
}

/** Rows read from the database during fn. */
function rowsRead(fn) {
  const { all, get } = Statement.prototype;
  let n = 0;
  Statement.prototype.all = function (...a) { const r = all.apply(this, a); n += r.length; return r; };
  Statement.prototype.get = function (...a) { const r = get.apply(this, a); n += r ? 1 : 0; return r; };
  try {
    fn();
  } finally {
    Object.assign(Statement.prototype, { all, get });
  }
  return n;
}

const job = (over = {}) => ({ repoName: "r", source: { kind: "none" }, type: "shell", action: "run", command: "echo {n}", timeoutSec: 600, ...over });
const split = (c, groupId, count, over = {}) => c.submitJobs(Array.from({ length: count }, (_, index) => job({ groupId, shard: { index, count, items: [String(index)], valueName: "n" }, ...over })));

test("a machine that reports in while every slot is busy reads nothing of the queue", async () => {
  const { c, close } = await startCoordinator();
  try {
    const w = machine(c, "a");
    split(c, "g-1", 1000);
    const n = rowsRead(() => w.beat());
    assert.ok(n < 50, `${n} rows read`);
  } finally {
    await close();
  }
});

test("pieces that fit on no free machine are looked at once, not each", async () => {
  const { c, close } = await startCoordinator();
  try {
    const [a, b] = [machine(c, "a"), machine(c, "b", { os: { family: "windows", version: "t", arch: "x64" } })];
    split(c, "g-1", 1000, { requirements: { os: "linux" } });
    assert.equal(a.jobs.length, 2);
    // b is free all along, but none of them may run there: that is asked once, not for each.
    const { eligible } = c;
    let asked = 0;
    c.eligible = (...x) => (asked++, eligible.apply(c, x));
    a.end();
    assert.equal(a.jobs.length, 3, "the next piece is placed");
    assert.ok(asked < 20, `asked ${asked} times whether a piece may run on a machine`);
    c.submitJob(job({ requirements: { os: "windows" } }));
    assert.equal(b.jobs.length, 1, "a job behind them still gets its machine");
  } finally {
    await close();
  }
});

test("a render's finished piece reads the queue once, and not the whole render again", async () => {
  const { c, close } = await startCoordinator();
  try {
    const w = machine(c, "a", { tools: [{ tool: "blender", name: "blender@5.3.1", path: "/x", version: "5.3.1", fingerprint: "5.3.1 h", caps: {} }] });
    const plugin = { name: "blender-render", hash: c.defs.plugins.get("blender-render").hash, params: { scene: "a.blend", device: "CPU" }, split: "range", gpu: false, key: "plugin:k", unit: "frame", units: "frames", title: "t" };
    for (let i = 0; i < 200; i++) c.db.prepare("INSERT INTO footprints (job_key, worker_id, ram_mb, items, duration_ms, at) VALUES ('plugin:k', 'a', 100, 1, 2000, ?)").run(Date.now());
    c.submitJobs(Array.from({ length: 1000 }, (_, i) => job({ command: undefined, type: "plugin", action: "blender-render", plugin, groupId: "g-1", shard: { index: i, count: 1000, start: i, end: i } })));
    assert.equal(w.jobs.length, 2);
    const n = rowsRead(() => w.end());
    assert.equal(w.jobs.length, 3);
    assert.ok(n < 2000, `${n} rows read`);
  } finally {
    await close();
  }
});

test("a test split reads the learned times once, however many pieces it has", async () => {
  const { c, close } = await startCoordinator();
  try {
    const ws = Array.from({ length: 6 }, (_, i) => machine(c, `m${i}`));
    const units = Array.from({ length: 2000 }, (_, i) => `t/${i}.js`);
    const add = c.db.prepare("INSERT INTO test_units (repo_name, type, unit, ms, runs, at) VALUES ('r', 'node', ?, 5000, 3, 1)");
    c.db.transaction(() => units.forEach((u) => add.run(u)))();
    const { jobs } = c.testSplits.submit(job({ type: "node", action: "test", command: undefined }), 6);
    const lister = ws.find((w) => w.jobs.includes(jobs[0].id));
    const n = rowsRead(() => lister.end(jobs[0].id, { summary: { ...summary, listed: units } }));
    assert.equal(ws.reduce((a, w) => a + w.jobs.length, 0), 7, "the list job and six pieces");
    assert.ok(n < 6000, `${n} rows read`);
    // What a finished piece teaches counts at once.
    const w = ws.find((x) => x.jobs.some((j) => c.getJob(j).status === "running"));
    const piece = c.getJob(w.jobs.find((j) => c.getJob(j).status === "running"));
    const unit = piece.shard.items[0];
    w.end(piece.id, { summary: { ...summary, unitMs: { [unit]: 90_000 } } });
    assert.ok(c.testSplits.estimates("r", "node", [unit]).get(unit) > 5000);
  } finally {
    await close();
  }
});

test("jobs take turns: one sent after a big split waits for one piece of it, and two splits share the machines", async () => {
  const { c, close } = await startCoordinator();
  try {
    const w = machine(c, "a", { maxConcurrentJobs: 4 });
    const of = (id) => c.getJob(id).groupId ?? id;
    split(c, "g-1", 20);
    assert.deepEqual(w.jobs.map(of), ["g-1", "g-1", "g-1", "g-1"], "alone, it has every slot");
    const late = c.submitJob(job()).id;
    split(c, "g-2", 20);
    const [first, second] = [c.submitJob(job({ groupId: "g-os" })).id, c.submitJob(job({ groupId: "g-os" })).id];
    w.jobs.length = 0;
    const running = () => c.db.prepare("SELECT id FROM jobs WHERE status='running' AND group_id='g-1' ORDER BY rowid LIMIT 1").get().id;
    for (let i = 0; i < 4; i++) w.end(running());
    // The single job, a piece of the second split, a job of an --all-os run (no split: each of them counts alone), and
    // then the first split again, the oldest of those with nothing running.
    assert.deepEqual(w.jobs.map((id) => c.getJob(id).shard ? of(id) : id), [late, "g-2", first, "g-1"]);
    for (const id of [late, first]) w.end(id);
    assert.equal(w.jobs[4], second);
    w.end(second);
    assert.deepEqual(w.jobs.slice(5).map(of), ["g-1", "g-2"], "two pieces of each run");
  } finally {
    await close();
  }
});

test("a piece that can run isn't put behind a later split by pieces of its own that can't run now", async () => {
  const { c, db, close } = await startCoordinator();
  try {
    const w = machine(c, "x", { maxConcurrentJobs: 1 });
    machine(c, "p", { placement: "paused" });
    c.submitJob(job());
    c.submitJobs(["p", "p", "x"].map((workerId, index) => job({ groupId: "g-1", requirements: { workerId }, shard: { index, count: 3, items: [String(index)], valueName: "n" } })));
    await sleep(5);
    split(c, "g-2", 50);
    w.end();
    assert.equal(c.getJob(w.jobs[1]).groupId, "g-1");
    // Sent in the same millisecond: still in the order they came.
    db.prepare("UPDATE jobs SET created_at=1 WHERE status='queued' AND group_id='g-2'").run();
    db.prepare("UPDATE jobs SET created_at=1 WHERE id=?").run(c.submitJob(job()).id);
    w.end();
    assert.equal(c.getJob(w.jobs[2]).groupId, "g-2");
  } finally {
    await close();
  }
});

test("a test split waits for a machine that may be free soon, but no longer than a second piece here takes", async (t) => {
  const units = Array.from({ length: 12 }, (_, i) => `t/${i}.js`);
  // Nobody knows when b is free: its job is late, or others go first there.
  for (const how of ["late", "wanted"]) {
    const { c, db, close } = await startCoordinator();
    try {
      const [a, b] = [machine(c, "a", { maxConcurrentJobs: 4, benchScore: 10_000 }), machine(c, "b", { maxConcurrentJobs: 1, benchScore: 10_000 })];
      for (const u of units) db.prepare("INSERT INTO test_units (repo_name, type, unit, ms, runs, at) VALUES ('r', 'node', ?, 20000, 3, 1)").run(u);
      const other = () => c.submitJob(job({ command: "render", requirements: { workerId: "b" } })).id;
      b.end(other(), { durationMs: 30_000 });
      db.prepare("UPDATE jobs SET started_at=? WHERE id=?").run(Date.now() - (how === "late" ? 30_500 : 1000), other());
      if (how === "wanted") other();
      const { jobs } = c.testSplits.submit(job({ type: "node", action: "test", command: undefined }), 4);
      a.end(jobs[0].id, { summary: { ...summary, listed: units } }); // four pieces of a minute
      assert.equal(a.jobs.length - 1, 1, how);
      // Counted from when it began to wait, not from when the pieces were made: the later ones are old by their turn.
      db.prepare("UPDATE jobs SET created_at=created_at-125000 WHERE status='queued' AND shard_json IS NOT NULL").run();
      c.schedule();
      assert.equal(a.jobs.length - 1, 1, how);
      t.mock.method(Date, "now", () => performance.timeOrigin + performance.now() + 125_000);
      c.schedule();
      t.mock.restoreAll();
      assert.equal(a.jobs.length - 1, 2, `${how}: two minutes later, about as long as two pieces here`);
    } finally {
      await close();
    }
  }
});

test("a test split doubles up on a machine rather than wait for one that is busy with something long", async () => {
  for (const [otherMs, expected] of [[3_600_000, 3], [5_000, 2]]) {
    const { c, close } = await startCoordinator();
    try {
      const [a, b] = [machine(c, "a"), machine(c, "b", { maxConcurrentJobs: 1 })];
      // How long b's other job usually takes.
      const other = job({ command: "render", requirements: { workerId: "b" } });
      b.end(c.submitJob(other).id, { durationMs: otherMs });
      c.submitJob(other);
      const units = Array.from({ length: 12 }, (_, i) => `t/${i}.js`);
      const { jobs } = c.testSplits.submit(job({ type: "node", action: "test", command: undefined }), 4);
      a.end(jobs[0].id, { summary: { ...summary, listed: units } });
      assert.equal(a.jobs.length, expected, `b is free in ${otherMs / 1000} s`);
      assert.equal(b.jobs.length, 2);
    } finally {
      await close();
    }
  }
});

test("old jobs and their logs are deleted a little at a time", async () => {
  const co = await startCoordinator();
  let c;
  try {
    const old = Date.now() - 30 * 86_400_000;
    const { id } = co.c.submitJob(job());
    const keep = co.c.submitJob(job()).id;
    co.db.prepare("UPDATE jobs SET status='passed', finished_at=? WHERE id=?").run(old, id);
    const add = co.db.prepare("INSERT INTO logs (job_id, seq, ts, stream, line) VALUES (?, ?, 0, 'stdout', 'x')");
    co.db.transaction(() => { for (let i = 0; i < 10_000; i++) add.run(id, i + 10); })();
    const lines = () => co.db.prepare("SELECT COUNT(*) n FROM logs WHERE job_id=?").get(id).n;
    const seen = [lines()];
    co.c.guarded("retention", () => co.c.retention());
    while (co.c.getJob(id)) {
      seen.push(lines());
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(seen.every((n, i) => !i || seen[i - 1] - n <= 1000), `lines left at each turn: ${seen}`);
    assert.equal(lines(), 0);
    assert.ok(co.c.getJob(keep), "a job that isn't old stays");
    // When the database can't be written halfway: said, and tried again at its next turn, not thrown at the process.
    co.db.prepare("UPDATE jobs SET status='passed', finished_at=? WHERE id=?").run(old, keep);
    co.db.transaction(() => { for (let i = 0; i < 3000; i++) add.run(keep, i + 10); })();
    co.c.guarded("retention", () => co.c.retention());
    co.db.raw.exec("PRAGMA query_only=1");
    await sleep(50);
    assert.match(co.c.failing.get("retention") ?? "", /readonly|read-only/i);
    co.db.raw.exec("PRAGMA query_only=0");
    co.c.guarded("retention", () => co.c.retention());
    await waitFor(() => !co.c.getJob(keep), { what: "the clean-up's next turn" });
  } finally {
    await co.close();
  }
});

test("cancelling a split is one write, also when a piece's failure stops it; its input files are marked used once", async () => {
  const { c, db, close } = await startCoordinator();
  try {
    const w = machine(c, "a");
    let commits = 0;
    const { exec } = db.raw;
    const { run } = Statement.prototype;
    let open = false;
    db.raw.exec = (sql) => (sql === "BEGIN" ? (open = true) : sql === "COMMIT" && ((open = false), commits++), exec.call(db.raw, sql));
    Statement.prototype.run = function (...a) { if (!open) commits++; return run.apply(this, a); };
    try {
      const used = [];
      c.assets.use = (id) => used.push(id);
      split(c, "g-1", 200, { source: { kind: "assets", manifest: "m1" } });
      assert.deepEqual(used, ["m1"]);
      commits = 0;
      c.cancelGroup("g-1");
      assert.ok(commits < 10, `${commits} writes`);
      assert.equal(c.groupJobs("g-1").filter((j) => j.status === "queued").length, 0);
      for (const id of w.jobs) w.end(id, { status: "cancelled" });
      split(c, "g-2", 200);
      commits = 0;
      w.end(undefined, { status: "failed", exitCode: 1 });
      assert.ok(commits < 30, `${commits} writes`);
      assert.equal(c.groupJobs("g-2").filter((j) => j.status === "cancelled").length, 198);
    } finally {
      Statement.prototype.run = run;
      delete db.raw.exec;
    }
  } finally {
    await close();
  }
});

test("asking about a split works out once why its pieces wait, and the page gets only what it draws", async () => {
  const { c, url, close } = await startCoordinator();
  try {
    const w = machine(c, "a");
    split(c, "g-abc", 300, { command: `echo {n} ${"x".repeat(500)}` });
    const { eligible } = c;
    let asked = 0;
    c.eligible = (...x) => (asked++, eligible.apply(c, x));
    const get = async (p) => (await fetch(url + p)).text();
    const whole = await get("/api/groups/g-abc"), page = await get("/api/groups/g-abc?page=1");
    await get("/api/status");
    assert.ok(asked < 40, `asked ${asked} times whether a piece may run on a machine`);
    const [a, b] = [JSON.parse(whole), JSON.parse(page)];
    assert.match(a.jobs[299].waitingBecause, /every slot busy/);
    assert.equal(b.jobs.length, 300);
    assert.ok(page.length < whole.length / 3, `${page.length} of ${whole.length} characters`);
    for (const k of ["jobId", "status", "worker"]) assert.equal(b.jobs[0][k], a.jobs[0][k]);
    assert.equal(b.jobs[7].shard.label, a.jobs[7].shard.label);
    assert.deepEqual([b.page.state, b.page.total], ["running", 300]);
    w.end();
    assert.equal(JSON.parse(await get("/api/groups/g-abc")).jobs[0].status, "passed");
  } finally {
    await close();
  }
});

/** Two passed pieces of an encode whose files are still on their way to the coordinator: the joining step waits. */
function betweenSteps(c, w, groupId) {
  const plugin = { name: "ffmpeg-encode", hash: c.defs.plugins.get("ffmpeg-encode").hash, params: {}, split: "time", gpu: false, key: "plugin:e", unit: "second", units: "seconds", title: "ffmpeg-encode a.mp4" };
  c.submitJobs([0, 1].map((index) => job({ command: undefined, type: "plugin", action: "ffmpeg-encode", plugin, groupId, artifacts: ["out/**"], shard: { index, count: 2, time: { start: index, end: index + 1 } } })));
  assert.equal(c.groupJobs(groupId).every((j) => j.status === "running"), true);
  for (const j of c.groupJobs(groupId)) w.end(j.id);
}
const FFMPEG = { tools: [{ tool: "ffmpeg", name: "ffmpeg@8.0", path: "/x", version: "8.0", fingerprint: "8.0 h", caps: { libx264: { ok: true }, aac: { ok: true } } }] };

test("waiting for a split between two of its steps holds the answer, instead of saying at once that it isn't done", async () => {
  const { c, url, close } = await startCoordinator();
  try {
    betweenSteps(c, machine(c, "a", FFMPEG), "g-abc");
    const t = Date.now();
    const g = await (await fetch(`${url}/api/groups/g-abc?wait=1`)).json();
    assert.equal(g.done, false, g.text);
    assert.ok(Date.now() - t >= 900, `answered after ${Date.now() - t} ms`);
    // And it answers soon after the end: here the files are lost, so the joining step fails.
    const asked = fetch(`${url}/api/groups/g-abc?wait=20`).then((r) => r.json());
    for (const j of c.groupJobs("g-abc")) c.setArtifacts(j.id, { status: "failed", message: "gone" });
    assert.equal((await asked).verdict, "error");
    assert.ok(Date.now() - t < 10_000);
  } finally {
    await close();
  }
});

test("the job list reads only the jobs that can be in the state asked for, and misses none", async () => {
  const { c, url, close } = await startCoordinator();
  try {
    const w = machine(c, "a", { ...FFMPEG, maxConcurrentJobs: 6 });
    const ids = c.submitJobs(Array.from({ length: 600 }, () => job())).map((j) => j.id);
    const end = (id, status) => c.finish(id, { status, exitCode: 0, durationMs: 1, summary });
    ids.forEach((id, i) => i !== 1 && i !== 3 && end(id, i === 0 ? "failed" : i === 2 ? "cancelled" : "passed"));
    betweenSteps(c, w, "g-abc");
    split(c, "g-def", 3, { requirements: { os: "windows" } });
    const list = async (state) => (await (await fetch(`${url}/api/entries?limit=30&state=${state}`)).json()).entries.map((e) => e.id);
    const views = new Views(c, () => 14);
    const n = rowsRead(() => views.entries({ limit: 30, state: "failed" }));
    assert.ok(n < 100, `${n} rows read for one failed job among 600`);
    assert.deepEqual(await list("failed"), [ids[0]]);
    assert.deepEqual(await list("cancelled"), [ids[2]]);
    assert.deepEqual((await list("running")).sort(), [ids[1], ids[3], "g-abc"].sort());
    assert.deepEqual(await list("waiting"), ["g-def"]);
    assert.equal((await list("passed")).length, 30);
  } finally {
    await close();
  }
});

test("a log download goes at its reader's pace, and a list asked for without limits has one", async () => {
  const { c, db, url, port, close } = await startCoordinator();
  let socket;
  try {
    const { id } = c.submitJob(job());
    const add = db.prepare("INSERT INTO logs (job_id, seq, ts, stream, line) VALUES (?, ?, 0, 'stdout', ?)");
    db.transaction(() => { for (let i = 0; i < 100_000; i++) add.run(id, i, "x".repeat(200)); })();
    db.prepare("UPDATE jobs SET log_lines=100000 WHERE id=?").run(id);
    c.logSeq.delete(id);
    assert.equal((await (await fetch(`${url}/api/jobs/${id}/logs?limit=-1`)).json()).lines.length, 0);
    assert.equal((await (await fetch(`${url}/api/jobs/${id}/logs?limit=100000`)).json()).lines.length, 5000);
    assert.equal((await (await fetch(`${url}/api/jobs?limit=-1`)).json()).length, 1);
    const whole = await (await fetch(`${url}/api/jobs/${id}/logs?download=1`)).text();
    assert.equal(whole.length, 100_000 * 201);
    // Someone who asks and then reads nothing: the coordinator doesn't read the whole log into memory for them.
    const { getLogs } = c;
    let pages = 0;
    c.getLogs = (...a) => (pages++, getLogs.apply(c, a));
    socket = net.connect(port, "127.0.0.1");
    socket.write(`GET /api/jobs/${id}/logs?download=1 HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n\r\n`);
    socket.pause();
    await sleep(700);
    assert.ok(pages > 0 && pages < 15, `${pages} of 20 parts read`);
    // The job is deleted meanwhile: the download breaks off, or it would look like the whole log.
    db.prepare("DELETE FROM logs WHERE job_id=?").run(id);
    db.prepare("DELETE FROM jobs WHERE id=?").run(id);
    let last = "";
    socket.on("data", (d) => (last = d.toString("latin1").slice(-10))).on("error", () => {}).resume();
    await once(socket, "close");
    assert.ok(!last.endsWith("0\r\n\r\n"), "ended as if it were whole");
  } finally {
    socket?.destroy();
    await close();
  }
});

/** A tar.gz as a worker sends it. */
function archive(files) {
  const blocks = files.flatMap(([name, body]) => {
    const h = Buffer.alloc(512);
    h.write(name), h.write("0000644\0", 100), h.write(body.length.toString(8).padStart(11, "0") + "\0", 124), h.write("00000000000\0", 136), h.write("        ", 148), h.write("0", 156), h.write("ustar\0", 257);
    h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    return [h, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  });
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
async function store(c, url, id, files) {
  c.finish(id, { status: "passed", exitCode: 0, durationMs: 1, summary });
  const r = await fetch(`${url}/api/jobs/${id}/artifacts`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-maison-encoding": "gzip" }, body: archive(files) });
  assert.ok(r.ok, await r.text());
}

test("a picture on a job's page: the rest of the archive isn't read, and the browser keeps it", async () => {
  const { c, url, close } = await startCoordinator();
  const { createReadStream } = fs;
  try {
    const { id } = c.submitJob(job({ artifacts: ["**"] }));
    const last = crypto.randomBytes(1000);
    await store(c, url, id, [["a.png", Buffer.from("picture")], ["big.bin", crypto.randomBytes(8_000_000)], ["z.png", last]]);
    const opened = [];
    fs.createReadStream = (...a) => (opened.push(createReadStream(...a)), opened.at(-1));
    const r = await fetch(`${url}/api/jobs/${id}/artifacts/file?path=a.png&inline=1`);
    assert.equal(await r.text(), "picture");
    assert.match(r.headers.get("cache-control"), /private, max-age=\d+/);
    assert.ok(opened[0].bytesRead < 2_000_000, `${opened[0].bytesRead} bytes read of 8 MB`);
    assert.deepEqual(Buffer.from(await (await fetch(`${url}/api/jobs/${id}/artifacts/file?path=z.png`)).arrayBuffer()), last, "the last file, whole");
  } finally {
    fs.createReadStream = createReadStream;
    await close();
  }
});

test("a split's outputs are fetched several at a time, and a file that several pieces made is there from each", async () => {
  const { c, url, server, close } = await startCoordinator();
  const out = tmpDir("bm-out-");
  try {
    const jobs = split(c, "g-abc", 12, { artifacts: ["**"] });
    // The first piece's archive is the slowest to come.
    const many = Array.from({ length: 1100 }, (_, k) => [`many/${k}.txt`, Buffer.from("x")]);
    for (const [i, j] of jobs.entries()) await store(c, url, j.id, [...(i ? [] : many), [`own-${i}.bin`, crypto.randomBytes(i ? 10 : 3_000_000)], ["same.txt", Buffer.from(`piece ${i}`)]]);
    let open = 0, most = 0;
    server.on("request", (req, res) => req.url.endsWith("/archive") && ((most = Math.max(most, ++open)), res.on("close", () => open--)));
    const r = await runCli(["artifacts", "g-abc", "-o", out], { env: { MAISON_URL: url } });
    assert.equal(r.code, 0, r.out);
    for (let i = 0; i < 12; i++) assert.equal(fs.readFileSync(path.join(out, `piece-${String(i + 1).padStart(2, "0")}`, "same.txt"), "utf8"), `piece ${i}`, r.out);
    assert.equal(fs.readdirSync(out).length, 25);
    assert.match(r.out, /g-abc: 1124 files from 12 pieces/);
    assert.deepEqual([...r.out.matchAll(/\(piece (\d+),/g)].map((m) => +m[1]), Array.from({ length: 12 }, (_, i) => i + 1), "told in the pieces' order");
    assert.ok(most > 1, "one after the other");
  } finally {
    await close();
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("files are sent several at a time, and one that is refused is said at once, not after the big one beside it", async () => {
  const { url, server, close } = await startCoordinator();
  const dir = tmpDir("bm-send-"), home = tmpDir("bm-cli-");
  try {
    fs.writeFileSync(path.join(dir, "a-big.bin"), crypto.randomBytes(300_000));
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(dir, `b${i}.bin`), crypto.randomBytes(100));
    let open = 0, most = 0, came = 0, refuse = false;
    const [handle] = server.listeners("request");
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.method !== "PUT") return handle(req, res);
      const big = req.headers["x-maison-bytes"] === "300000";
      came++, (most = Math.max(most, ++open)), res.on("close", () => open--);
      if (refuse && !big) return req.resume().on("end", () => res.writeHead(507, { "content-type": "application/json" }).end('{"error":"the disk is full"}'));
      setTimeout(() => handle(req, res), big ? 3000 : 50);
    });
    Object.assign(process.env, { MAISON_URL: url, MAISON_HOME: home }); // (not the settings of who runs the tests)
    const { sendAssets } = await import("../../packages/cli/dist/plugin.js");
    refuse = true;
    const t0 = Date.now();
    await assert.rejects(sendAssets(dir, []), /the disk is full/);
    assert.ok(Date.now() - t0 < 2000, `said after ${Date.now() - t0} ms`);
    // The other three may not even have come yet.
    await waitFor(() => came === 4 && !open, { what: "the others to be over" });
    (refuse = false), (most = 0);
    assert.equal((await sendAssets(dir, [])).files, 7);
    assert.ok(most > 1 && most <= 4, `${most} at a time`);
  } finally {
    delete process.env.MAISON_URL;
    delete process.env.MAISON_HOME;
    await close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("placing a job reads a project's past runs once, and by their key, however many are kept and however many jobs run", async () => {
  const { c, db, close } = await startCoordinator();
  try {
    const ws = Array.from({ length: 5 }, (_, i) => machine(c, `w${i}`, { maxConcurrentJobs: 8 }));
    split(c, "g-1", 200);
    const queries = [];
    const { prepare } = db;
    db.prepare = (sql) => (/FROM history/.test(sql) && queries.push(sql), prepare.call(db, sql));
    ws[0].end();
    db.prepare = prepare;
    assert.ok(queries.length <= 4, `${queries.length} questions about past runs`);
    const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${queries.find((q) => q.includes("job_key"))}`).all("r", "shell", "run", "k", 0).map((x) => x.detail).join();
    assert.match(plan, /history_job \(repo_name=\? AND type=\? AND action=\? AND job_key=\? AND finished_at>\?\)/);
  } finally {
    await close();
  }
});

test("a file that comes in wrong ends the jobs that read it in one write; the hourly clean-ups let others in between", async () => {
  const { c, db, close } = await startCoordinator();
  try {
    machine(c, "a");
    const at = (n) => ({ path: `f${n}`, sha256: crypto.createHash("sha256").update(String(n)).digest("hex"), size: 1, mode: 0o644 });
    for (let n = 0; n < 120; n++) fs.writeFileSync(c.assets.blobPath(at(n).sha256), "x");
    const [bad, good] = [[at(1), at(2)], [at(2), at(3)]].map((files) => c.assets.putManifest(files).id);
    split(c, "g-1", 200, { source: { kind: "assets", manifest: bad } });
    const other = c.submitJob(job({ source: { kind: "assets", manifest: good } })).id;
    const { manifest } = c.assets;
    let read = 0;
    c.assets.manifest = (...a) => (read++, manifest.apply(c.assets, a));
    const { exec } = db.raw;
    let writes = 0;
    db.raw.exec = (sql) => (/^COMMIT/.test(sql) && writes++, exec.call(db.raw, sql));
    c.assetFailed(at(1).sha256, "wrong checksum");
    delete db.raw.exec;
    c.assets.manifest = manifest;
    assert.deepEqual([read, writes], [2, 1]);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs WHERE status='queued' AND id!=?").get(other).n, 0);
    assert.notEqual(c.getJob(other).status, "cancelled");
    let turns = 0, over = false;
    const count = () => over || (turns++, setImmediate(count));
    count();
    const { blobs } = await c.expireAssets(Date.now() + 31 * 86_400_000);
    over = true;
    assert.ok(blobs > 100 && turns > 2, `${blobs} files, ${turns} turns`);
  } finally {
    await close();
  }
});
