// Round-trip timing for `maison run`, as an agent sees it: wall time from the client, the job's own step time, and
// maison's overhead (wall minus steps: push, queue, checkout, reporting).
//
//   node scripts/bench-roundtrip.mjs REPO_DIR [--worker W] [--rounds N] [--edit FILE] [--clean] [--action test]
//
// Without --edit every round runs the same tree (the "unchanged" case; the first round is reported apart, since it
// warms things up). With --edit, each round toggles a comment line at the end of FILE (relative to REPO_DIR) first:
// a one-file edit that forces a rebuild of that project and its dependents. FILE is restored at the end.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "packages/cli/dist/index.js");
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const repo = path.resolve(argv[0] ?? ".");
const rounds = Number(opt("--rounds", "5"));
const edit = opt("--edit");
const extra = ["--wait", "50", "--json", "--action", opt("--action", "test")];
if (opt("--worker")) extra.push("--worker", opt("--worker"));
if (argv.includes("--clean")) extra.push("--clean");

const MARK = "// maison-bench";
const editFile = edit && path.join(repo, edit);
const original = editFile && fs.readFileSync(editFile, "utf8");

function run() {
  return new Promise((resolve) => {
    const t0 = performance.now();
    execFile(process.execPath, [cli, "run", repo, ...extra], { maxBuffer: 64 << 20, timeout: 600_000 }, async (err, stdout) => {
      let r;
      try {
        r = JSON.parse(stdout);
      } catch {
        return resolve({ wallMs: performance.now() - t0, error: String(err ?? stdout).slice(0, 300) });
      }
      let job = r.job;
      // Longer than one call's wait: follow it (counts toward wall time, as an agent calling job would).
      while (job && !["passed", "failed", "error", "timeout", "cancelled"].includes(job.status)) {
        job = await new Promise((res) =>
          execFile(process.execPath, [cli, "job", job.jobId, "--wait", "50", "--json"], { maxBuffer: 64 << 20 }, (_e, out) => res(JSON.parse(out))),
        );
      }
      // The job view: timings in seconds (build and test steps; prep = source and checkout on the worker).
      const t = job?.timings ?? {};
      const stepsMs = ((t.buildSec ?? 0) + (t.testSec ?? 0)) * 1000;
      resolve({ wallMs: performance.now() - t0, status: job?.status, worker: job?.worker, workspace: job?.workspace, stepsMs, prepMs: (t.prepSec ?? 0) * 1000, jobId: job?.jobId });
    });
  });
}

const s = (ms) => (ms / 1000).toFixed(1);
const results = [];
try {
  for (let i = 0; i < rounds; i++) {
    if (editFile) fs.writeFileSync(editFile, i % 2 === 0 ? `${original.trimEnd()}\n${MARK} ${Date.now()}\n` : original);
    const r = await run();
    results.push(r);
    console.log(`round ${i + 1}: ${r.status ?? "?"} on ${r.worker ?? "?"} [${r.workspace ?? "-"}]  wall ${s(r.wallMs)} s  steps ${s(r.stepsMs ?? 0)} s  overhead ${s(r.wallMs - (r.stepsMs ?? 0))} s  prep ${s(r.prepMs ?? 0)} s  ${r.jobId ?? r.error ?? ""}`);
  }
} finally {
  if (editFile) fs.writeFileSync(editFile, original);
}
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const tail = editFile ? results : results.slice(1);
if (tail.length) {
  console.log(
    `median of ${editFile ? "all" : "rounds 2+"}: wall ${s(median(tail.map((r) => r.wallMs)))} s, steps ${s(median(tail.map((r) => r.stepsMs ?? 0)))} s, overhead ${s(median(tail.map((r) => r.wallMs - (r.stepsMs ?? 0))))} s`,
  );
}
