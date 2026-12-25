// keepOnFailure per job (a fresh checkout, kept a day on the worker when the job fails; maison job says where
// and until when; maintenance removes it after, or beyond 20), and (tail lines clipped; a job_done with a
// non-terminal status is refused).
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { cliPush, FakeWorker, makeRepo, ROOT, startCoordinator, startRealWorker, sleep, tmpDir, waitFor, waitJobs, rmQuiet, runCli } from "../helpers.mjs";

const { sweepJobDirs, KEEP_MARKER } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/maintenance.js")).href);
const { summarize } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/summarize.js")).href);

const cli = (url, ...args) => runCli(args, { url, home: "inherit" });

test("keepOnFailure: the failed job's checkout stays on the worker, and maison job says where and until when", async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "data.txt": "evidence\n" });
  const w = startRealWorker(co.url, { workerId: "keep-w" });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000, what: "worker" });
    const { bundleId } = await cliPush(co.url, repo.dir);
    const post = (body) => fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
    const bad = await post({ bundleId, type: "shell", action: "run", command: "node -e \"require('fs').writeFileSync('made-by-job.txt','x'); process.exit(3)\"", keepOnFailure: true });
    const good = await post({ bundleId, type: "shell", action: "run", command: "echo fine", keepOnFailure: true });
    const [b, g] = await waitJobs(co.c, [bad.jobId, good.jobId], 30_000);
    assert.equal(b.status, "failed");
    assert.equal(g.status, "passed");
    const kept = b.summary.kept;
    assert.ok(kept, "a kept folder is reported");
    assert.equal(kept.dir, path.join(w.home, "worker", "jobs", bad.jobId, "src"));
    const until = Date.parse(kept.until);
    assert.ok(until > Date.now() + 23 * 3600_000 && until <= Date.now() + 24 * 3600_000, kept.until);
    await sleep(500); // cleanup runs in the background
    assert.equal(fs.readFileSync(path.join(kept.dir, "data.txt"), "utf8"), "evidence\n", "the checkout");
    assert.ok(fs.existsSync(path.join(kept.dir, "made-by-job.txt")), "with what the job left");
    assert.ok(fs.existsSync(path.join(w.home, "worker", "jobs", bad.jobId, KEEP_MARKER)));
    assert.equal(g.summary.kept, undefined, "a passed job isn't kept");
    // Cleanup runs in the background (slower on a busy Windows machine): wait for it.
    await waitFor(() => !fs.existsSync(path.join(w.home, "worker", "jobs", good.jobId)), { timeoutMs: 15_000, what: "the passed job's folder to go" });
    const t = await cli(co.url, "job", bad.jobId);
    assert.match(t.out, new RegExp(`\\nkept for inspection on keep-w until \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC \\(sooner if over 20 are kept\\): ${kept.dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));
  } finally {
    await w.stop();
    await co.close();
  }
});

test("maintenance keeps marked folders until their time, 20 at most, even with keepFailedJobDirs off", async () => {
  const jobs = tmpDir("bm-jobs-");
  const NOW = Date.now();
  try {
    const mk = (name, until, ageMs = 0) => {
      const d = path.join(jobs, name);
      fs.mkdirSync(d);
      if (until) fs.writeFileSync(path.join(d, KEEP_MARKER), new Date(until).toISOString());
      const t = new Date(NOW - ageMs);
      fs.utimesSync(d, t, t);
    };
    mk("j-keep", NOW + 3600_000);
    mk("j-expired", NOW - 1000, 3600_000);
    mk("j-plain", undefined);
    for (let i = 0; i < 22; i++) mk(`j-many${String(i).padStart(2, "0")}`, NOW + 7200_000, 60_000 * (i + 1));
    await sweepJobDirs({ jobsDir: jobs, running: () => new Set(), keepFailedJobDirs: false, log: () => {}, now: () => NOW });
    const left = fs.readdirSync(jobs).sort();
    assert.ok(left.includes("j-keep"));
    assert.ok(!left.includes("j-expired"));
    assert.ok(!left.includes("j-plain"));
    assert.equal(left.length, 20, left.join(" "));
    assert.ok(!left.includes("j-many21") && !left.includes("j-many20"), "the oldest beyond 20 go");
  } finally {
    rmQuiet(jobs);
  }
});

test("a kept job keeps its temp folder; a removed job's, an orphan's and an expired one's go; a running job's stays", async () => {
  const jobs = tmpDir("bm-jobs-");
  const tmp = tmpDir("bm-jobtmp-");
  const NOW = Date.now();
  try {
    const job = (name, until) => {
      fs.mkdirSync(path.join(jobs, name));
      if (until) fs.writeFileSync(path.join(jobs, name, KEEP_MARKER), new Date(until).toISOString());
    };
    const temp = (id) => fs.mkdirSync(path.join(tmp, id.replace(/^j-/, "")), { recursive: true });
    job("j-kept", NOW + 3600_000);
    job("j-done");
    for (const id of ["j-kept", "j-done", "j-orphan", "j-running"]) temp(id);
    await sweepJobDirs({ jobsDir: jobs, jobTmpDir: tmp, running: () => new Set(["j-running"]), keepFailedJobDirs: false, log: () => {}, now: () => NOW });
    assert.deepEqual(fs.readdirSync(tmp).sort(), ["kept", "running"]);
    // Its time over, the kept job's folder goes, and its temp folder with it.
    await sweepJobDirs({ jobsDir: jobs, jobTmpDir: tmp, running: () => new Set(), keepFailedJobDirs: false, log: () => {}, now: () => NOW + 7200_000 });
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    rmQuiet(jobs);
    rmQuiet(tmp);
  }
});

test("tail lines are clipped; a job_done with a non-terminal status is refused", async () => {
  const s = summarize({ type: "shell", action: "run", lines: ["short", "x".repeat(50_000)], resultsDir: tmpDir("bm-r-"), steps: [], ok: false });
  assert.ok(s.tail.every((l) => l.length <= 301), String(s.tail.map((l) => l.length)));
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "c14", {
    onJob: (job, fw) => {
      fw.running.add(job.jobId);
      fw.send({ type: "job_started", jobId: job.jobId });
      fw.send({ type: "job_done", jobId: job.jobId, status: "running", exitCode: 0, durationMs: 5, summary: { failures: [], errors: [], steps: [] } });
    },
  });
  try {
    await w.connect();
    const j = co.c.submitJob({ repoName: "t", source: { kind: "git", url: "x", ref: "main" }, type: "shell", action: "run", command: "x" });
    await waitFor(() => co.c.getJob(j.id).status === "running", { what: "running" });
    await sleep(300);
    const r = co.c.getJob(j.id);
    assert.equal(r.status, "running");
    assert.equal(r.finishedAt, undefined, "not marked finished by a bad job_done");
  } finally {
    await w.close();
    await co.close();
  }
});
