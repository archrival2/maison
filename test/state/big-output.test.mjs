// Large output, large logs and readers that stop reading: nothing stands still, and nothing waits without a limit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { EventHub } from "../../packages/coordinator/dist/events.js";
import { ResponseStore } from "../../packages/coordinator/dist/translate.js";
import { parseErrors, parseJunit, parseTestOutput } from "../../packages/shared/dist/index.js";
import { runSteps } from "../../packages/worker/dist/runner.js";
import { makeRepo, rmQuiet, shellJob, startCoordinator, startRealWorker, tmpDir, waitFor, waitJobs } from "../helpers.mjs";

test("big and odd test logs are read in moments, with the same results", () => {
  const dir = tmpDir("bm-xml-");
  fs.writeFileSync(path.join(dir, "ctest.xml"), `<testsuite><testcase name="t" classname="t"><failure message=""/><system-out>got ${"deadbeef".repeat(40_000)} want x</system-out></testcase></testsuite>`);
  const n = 10_000;
  const many = (f, k = n) => Array.from({ length: k }, (_, i) => f(i));
  try {
    const t = performance.now();
    assert.equal(parseJunit(dir).tests.failed, 1);
    parseTestOutput(Array(50_000).fill(""));
    for (const line of [`FAIL x${" ".repeat(130_000)}x`, `= ${"1".repeat(130_000)}`, `Tests: ${"1".repeat(130_000)}`, "deadbeef".repeat(16_000)]) parseTestOutput([line]), parseErrors([line]);
    const go = parseTestOutput([...many((i) => `=== RUN   TestAbc/case_${i}`), ...many((i) => `    --- PASS: TestAbc/case_${i} (0.00s)`), "ok  \tx\t1s"]);
    assert.deepEqual(go.tests, { passed: n, failed: 0, skipped: 0, total: n });
    const cargo = parseTestOutput([...many((i) => `test a${i} ... FAILED`, 2000), "", "---- a7 stdout ----", "thread 'a7' panicked at src/lib.rs:16:9:", "boom", ...many((i) => `line ${i}`, 90_000)]);
    assert.deepEqual(cargo.failures[7], { name: "a7", id: "\ta7", message: "boom | line 0 | line 1 | line 2 | line 3", location: "src/lib.rs:16" });
    // .NET's newer test runner lists every project between the heading and the numbers.
    const mtp = parseTestOutput(["Test run summary: Failed!", ...many((i) => `  /home/ci/src/tests/Company.Product${i}.Tests/bin/Release/net9.0/Company.Product${i}.Tests.dll (net9.0|x64) passed (1s 200ms)`, 200), "", "  total: 300", "  failed: 1", "  succeeded: 298", "  skipped: 1"]);
    assert.deepEqual(mtp.tests, { total: 300, failed: 1, passed: 298, skipped: 1 });
    assert.ok(performance.now() - t < 10_000, `took ${Math.round(performance.now() - t)} ms`);
  } finally {
    rmQuiet(dir);
  }
});

const job = { jobId: "j-1", type: "node", action: "test", args: [], timeoutSec: 100 };

test("a job that prints 400,000 lines: the worker's own thread is never held up for long, and the result is right", async () => {
  const dir = tmpDir("bm-lines-");
  fs.writeFileSync(path.join(dir, "t.js"), `let s=""; for (let i=0;i<400000;i++){ s+="line "+i+" ".repeat(20)+"x\\n"; if(s.length>60000){ require("fs").writeSync(1,s); s=""; } } require("fs").writeSync(1,s+"x".repeat(3e6)+"\\n# tests 3\\n# pass 3\\n");`);
  let longest = 0;
  let last = performance.now();
  const t = setInterval(() => ((longest = Math.max(longest, performance.now() - last)), (last = performance.now())), 20);
  try {
    const r = await runSteps({ job, steps: [{ name: "test", cmd: "node t.js" }], cwd: dir, env: process.env, resultsDir: dir, emit: () => {} }).done;
    assert.equal(r.status, "passed", JSON.stringify(r));
    assert.equal(r.summary.tests.total, 3);
    assert.ok(longest < 5000, `held up for ${Math.round(longest)} ms`);
  } finally {
    clearInterval(t);
    rmQuiet(dir);
  }
});

test("reports that can't be read in time: never passed, and the reading is stopped", async () => {
  const dir = tmpDir("bm-slow-");
  fs.writeFileSync(path.join(dir, "ok.js"), "");
  fs.writeFileSync(path.join(dir, "bad.js"), "process.exit(3)");
  fs.writeFileSync(path.join(dir, "r.xml"), "<testsuite>" + "<testcase name='x'>".repeat(400_000));
  const run = (f) => runSteps({ job, steps: [{ name: "test", cmd: `node ${f}` }], cwd: dir, env: process.env, resultsDir: dir, results: ["junit"], emit: () => {}, summaryMs: 1500 }).done;
  try {
    const [ok, bad] = await Promise.all([run("ok.js"), run("bad.js")]);
    assert.equal(ok.status, "error");
    assert.match(ok.summary.errors[0], /couldn't be read: they weren't read within 2 s/);
    assert.equal(bad.status, "failed");
    assert.match(bad.summary.note, /exited with 3/);
  } finally {
    rmQuiet(dir);
  }
});

test("a job cancelled while its reports are read ends at once, and no signal goes to its ended command", async () => {
  const dir = tmpDir("bm-cancel-");
  fs.writeFileSync(path.join(dir, "r.xml"), "<testsuite>" + "<testcase name='x'>".repeat(400_000));
  const signals = [];
  const real = process.kill;
  try {
    const h = runSteps({ job, steps: [{ name: "test", cmd: "node -v" }], cwd: dir, env: process.env, resultsDir: dir, results: ["junit"], emit: () => {}, summaryMs: 30_000 });
    await new Promise((r) => setTimeout(r, 1500));
    process.kill = (...a) => (signals.push(a), true);
    const t = performance.now();
    h.cancel("test");
    const r = await h.done;
    assert.equal(r.status, "cancelled");
    assert.deepEqual(r.summary.errors, []);
    assert.ok(performance.now() - t < 3000);
    assert.deepEqual(signals, []);
  } finally {
    process.kill = real;
    rmQuiet(dir);
  }
});

test("a job that prints faster than the network carries: lines are left out with their number, the result is whole", async () => {
  const co = await startCoordinator();
  // A slow line: the worker's side is read at about 6 MB a second.
  const line = net.createServer((a) => {
    const b = net.connect(co.port, "127.0.0.1");
    b.pipe(a);
    a.on("data", (d) => {
      b.write(d);
      a.pause();
      setTimeout(() => a.resume(), d.length / 6000);
    });
    for (const s of [a, b]) s.on("error", () => {}).on("close", () => (a.destroy(), b.destroy()));
  });
  await new Promise((r) => line.listen(0, "127.0.0.1", r));
  const total = 150_000;
  const repo = makeRepo({ "p.js": `let s=""; for (let i=0;i<${total};i++){ s+="line "+i+" "+"y".repeat(400)+"\\n"; if(s.length>60000){ require("fs").writeSync(1,s); s=""; } } require("fs").writeSync(1,s+"# tests 2\\n# pass 1\\n# fail 1\\n");` });
  const w = startRealWorker(`http://127.0.0.1:${line.address().port}`, { workerId: "slow", env: { MAISON_LOG_WAITING_MAX: "200000" } });
  try {
    await waitFor(() => co.c.workers.get("slow")?.status === "online", { timeoutMs: 30_000, what: "the worker" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "node p.js", { timeoutSec: 60 })).id;
    const [j] = await waitJobs(co.c, [id], 60_000);
    assert.equal(j.status, "failed", "the last lines count though they may not be in the log");
    assert.deepEqual(j.summary.tests, { total: 2, passed: 1, failed: 1, skipped: 0 });
    const rows = co.db.prepare("SELECT stream, line FROM logs WHERE job_id=?").all(id);
    const left = rows.flatMap((r) => (r.stream === "system" ? [Number(/^(\d+) line\(s\) of output are left out/.exec(r.line)?.[1] ?? 0)] : [])).reduce((a, b) => a + b, 0);
    const there = rows.filter((r) => r.stream === "stdout" && /^line \d+ y{400}$/.test(r.line)).length;
    assert.ok(left > 1000, `left out: ${left}`);
    assert.ok(Math.abs(there + left - total) < total / 100, `${there} there and ${left} left out of ${total}`);
  } finally {
    await w.stop();
    line.close();
    await co.close();
    rmQuiet(repo.dir);
  }
});

test("stored answers have a limit in size, and a live-updates client that stops reading is let go", async () => {
  const s = new ResponseStore(60_000, 1000, 10_000);
  for (let i = 0; i < 50; i++) s.put(`r${i}`, [{ type: "message", role: "user", content: "x".repeat(900) }], { id: i });
  const kept = Array.from({ length: 50 }, (_, i) => i).filter((i) => s.get(`r${i}`));
  assert.ok(kept.length >= 8 && kept.length <= 11 && kept.at(-1) === 49, `kept ${kept}`);
  s.put("huge", [{ content: "x".repeat(20_000) }], {});
  assert.equal(s.get("huge"), undefined);
  s.put("after", [], {});
  assert.ok(s.get("after"));

  const co = await startCoordinator();
  const hub = new EventHub(co.c, 30);
  const client = (o) => Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, ended: false, send() {}, ping() { o.answers && this.emit("pong"); }, terminate() { this.ended = true; this.emit("close"); }, close() {} }, o);
  try {
    const [good, silent, full] = [client({ answers: true }), client({}), client({ answers: true, bufferedAmount: 2e6 })];
    for (const c of [good, silent, full]) hub.add(c, { url: "/events", socket: {} }, undefined);
    await waitFor(() => silent.ended && full.ended, { timeoutMs: 5000, what: "both let go" });
    assert.equal(good.ended, false);
    assert.equal(hub.size, 1);
  } finally {
    hub.close();
    await co.close();
  }
});
