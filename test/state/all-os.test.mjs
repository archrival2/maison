// All-OS job groups. One job per OS that has an online worker able to run it (the best of each OS), and one
// combined result of at most 2,000 characters: each OS's verdict, then the failures normalized (paths, slashes,
// CRs, timings) so identical ones collapse and differences stand out ("fails on linux only: ...").
import { test } from "node:test";
import assert from "node:assert/strict";
import { cliPush, FakeWorker, makeRepo, startCoordinator } from "../helpers.mjs";
import { formatGroup, normalizeFailure } from "../../packages/shared/dist/index.js";

const shell = [{ type: "shell", versions: ["sh"], actions: ["run"], tools: {} }];
const osInfo = (family, bench = 1000) => ({ os: { family, version: "t", arch: "x64" }, capabilities: shell, benchScore: bench });

/** A worker that reports `result(job)` as job_done. */
function scripted(co, id, info, result) {
  return new FakeWorker(co.url, id, {
    info,
    onJob: (job, fw) => {
      fw.running.add(job.jobId);
      fw.send({ type: "job_started", jobId: job.jobId });
      setTimeout(() => {
        fw.running.delete(job.jobId);
        const r = result(job);
        fw.send({ type: "job_done", jobId: job.jobId, status: r.status, exitCode: r.status === "passed" ? 0 : 1, durationMs: 1200, summary: { failures: [], errors: [], steps: [], ...r.summary } });
      }, 20).unref();
    },
  });
}

const caseFail = (root, sep) => ({
  name: "src/index.mjs loads the helper",
  message: `Cannot find module '${root}${sep}src${sep}Helper.mjs' imported from ${root}${sep}src${sep}index.mjs\r\n  after 12.5ms`,
  location: `${root}${sep}test${sep}index.test.mjs:4`,
});
const eolFail = { name: "records splits the committed file into lines", message: "Expected values to be strictly equal:\n\n1 !== 3\n", location: "test/records.test.mjs:9" };
const shared = (root, sep) => ({ name: "flaky timing", message: `took 1234 ms, budget 1000 ms in ${root}${sep}src${sep}t.mjs`, location: "test/t.test.mjs:2" });

test("one job per OS, on the best worker of each; one combined result naming what fails where", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const lroot = "/home/u/maison-data/worker/ws/app/0";
  const wroot = "C:\\maison-data\\worker\\ws\\app\\1";
  const lin = scripted(co, "lin", osInfo("linux"), () => ({ status: "failed", summary: { tests: { total: 6, passed: 4, failed: 2, skipped: 0 }, failures: [caseFail(lroot, "/"), shared(lroot, "/")] } }));
  const mac = scripted(co, "mac", { ...osInfo("macos"), facts: { casesensitive: "true" } }, () => ({ status: "passed", summary: { tests: { total: 6, passed: 6, failed: 0, skipped: 0 } } }));
  const winSlow = scripted(co, "win-slow", osInfo("windows", 500), () => ({ status: "failed", summary: {} }));
  const winFast = scripted(co, "win-fast", osInfo("windows", 3000), () => ({ status: "failed", summary: { tests: { total: 6, passed: 4, failed: 2, skipped: 0 }, failures: [eolFail, shared(wroot, "\\")] } }));
  const all = [lin, mac, winSlow, winFast];
  try {
    for (const w of all) await w.connect();
    const { bundleId } = await cliPush(co.url, repo.dir);
    const r = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId, type: "shell", action: "run", command: "npm test", allOs: true }) });
    assert.equal(r.status, 201);
    const sub = await r.json();
    assert.match(sub.groupId, /^g-[0-9a-f]{10}$/);
    assert.deepEqual(sub.jobs.map((j) => j.os).sort(), ["linux", "macos", "windows"]);
    const g = await (await fetch(`${co.url}/api/groups/${sub.groupId}?wait=20`)).json();
    assert.equal(g.done, true);
    const by = Object.fromEntries(g.jobs.map((j) => [j.os, j]));
    assert.equal(by.windows.worker, "win-fast", "the best worker of the OS");
    assert.equal(by.linux.worker, "lin");
    const t = g.text;
    assert.ok(t.length <= 2000, `${t.length} chars`);
    assert.match(t, /^failed: \S+ shell\/run \(npm test\) fails on linux, windows; passes on macos\n/);
    assert.match(t, /\n  linux +failed on lin in 1\.2 s \(2 of 6 tests failed\)  j-/);
    assert.match(t, /\n  macos +passed on mac, case-sensitive file system, in [\d.]+ s \(6 tests passed\)  j-/, "a work folder unusual for its OS is pointed out");
    assert.match(t, /\nfails on linux only:\n  - src\/index\.mjs loads the helper \(test\/index\.test\.mjs:4\): Cannot find module 'src\/Helper\.mjs' imported from src\/index\.mjs \| after #ms\n/);
    assert.match(t, /\nfails on windows only:\n  - records splits the committed file into lines \(test\/records\.test\.mjs:9\): Expected values to be strictly equal: \| 1 !== 3\n/);
    // The same failure on two OSes, with different paths and slashes: listed once.
    assert.match(t, /\nfails on linux, windows:\n  - flaky timing \(test\/t\.test\.mjs:2\): took #ms, budget #ms in src\/t\.mjs\n/);
    assert.equal(t.match(/flaky timing/g).length, 1);
  } finally {
    for (const w of all) await w.close();
    await co.close();
  }
});

test("the combined result stays within 2,000 characters however much fails, and says what's still running", () => {
  const many = (os) =>
    Array.from({ length: 40 }, (_, i) => ({ name: `${os} test number ${i} with a long descriptive name`, message: "x".repeat(300), location: `test/t${i}.mjs:${i}` }));
  const g = {
    groupId: "g-0123456789",
    jobs: ["linux", "windows", "macos"].map((os) => ({ jobId: `j-${os}`, os, status: "failed", repo: "app", task: "node/test", worker: os, durationSec: 3, failures: many(os) })),
  };
  const t = formatGroup(g);
  assert.ok(t.length <= 2000, `${t.length}`);
  for (const os of ["linux", "macos", "windows"]) assert.match(t, new RegExp(`fails on ${os} only:\\n  - ${os} test number 0`), "every OS gets room");
  assert.match(t, /\(\+\d+ more\)/);
  assert.match(t, /group g-0123456789/);
  const running = formatGroup({ groupId: "g-1", jobs: [{ jobId: "j-1", os: "linux", status: "running", runningForSec: 4, repo: "app", task: "node/test", worker: "lin" }, { jobId: "j-2", os: "macos", status: "passed", repo: "app", task: "node/test", worker: "mac" }] });
  assert.match(running, /^running: app node\/test on linux, macos; linux running\n/);
  assert.match(running, /still running: maison job g-1|g-1/);
  // Normalization alone.
  assert.equal(normalizeFailure("at C:\\x\\maison-data\\worker\\ws\\app\\0\\src\\a.mjs:3 in 15 ms\r"), "at src/a.mjs:3 in #ms");
  assert.equal(normalizeFailure("at file:///home/u/d/worker/jobs/j-0a1b2c3d4e/src/a.mjs:3"), "at a.mjs:3");
  // Escapes in assertion diffs are not paths.
  assert.equal(normalizeFailure("+ 'alpha\\nbeta\\ngamma\\n' at src\\records.mjs:6"), "+ 'alpha\\nbeta\\ngamma\\n' at src/records.mjs:6");
});
