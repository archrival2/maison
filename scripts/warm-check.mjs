// Warm-vs-clean verdict check: N rounds of alternating edits; each round runs once in the worker's warm workspace
// and once clean (--clean), and the verdicts must match. Exit 1 on any mismatch.
//
//   node scripts/warm-check.mjs REPO_DIR --edit FILE --break "FIND=>REPLACE" [--rounds 50] [--worker W]
//        [--action build|test] [--arg A]...
//
// Round i edits FILE (relative to REPO_DIR) three ways in turn: original, broken (FIND replaced by REPLACE, which
// should fail the build or a test), original plus a comment line. FILE is restored at the end.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "packages/cli/dist/index.js");
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const repo = path.resolve(argv[0] ?? ".");
const rounds = Number(opt("--rounds", "50"));
const file = path.join(repo, opt("--edit") ?? (console.error("--edit FILE is required"), process.exit(2)));
const [find, replace] = (opt("--break") ?? (console.error('--break "FIND=>REPLACE" is required'), process.exit(2))).split("=>");
const common = ["--wait", "50", "--json", "--action", opt("--action", "test")];
if (opt("--worker")) common.push("--worker", opt("--worker"));
argv.forEach((a, i) => a === "--arg" && common.push("--arg", argv[i + 1]));

const original = fs.readFileSync(file, "utf8");
if (!original.includes(find)) {
  console.error(`"${find}" is not in ${file}`);
  process.exit(2);
}
const variants = [original, original.replace(find, replace), `${original.trimEnd()}\n// warm-check\n`];

const call = (args) =>
  new Promise((resolve) => execFile(process.execPath, [cli, ...args], { maxBuffer: 64 << 20, timeout: 900_000 }, (_e, out) => resolve(JSON.parse(out))));
async function run(extra = []) {
  const t0 = performance.now();
  const r = await call(["run", repo, ...common, ...extra]);
  let job = r.job;
  while (!["passed", "failed", "error", "timeout", "cancelled"].includes(job.status)) job = await call(["job", job.jobId, "--wait", "50", "--json"]);
  return { status: job.status, workspace: job.workspace, sec: (performance.now() - t0) / 1000, jobId: job.jobId };
}

let mismatches = 0;
const tally = {};
try {
  for (let i = 0; i < rounds; i++) {
    fs.writeFileSync(file, variants[i % 3]);
    const warm = await run();
    const clean = await run(["--clean"]);
    const same = warm.status === clean.status;
    if (!same) mismatches++;
    tally[warm.status] = (tally[warm.status] ?? 0) + 1;
    console.log(
      `round ${i + 1} (${["original", "broken", "comment"][i % 3]}): warm ${warm.status} [${warm.workspace}] ${warm.sec.toFixed(1)} s, clean ${clean.status} [${clean.workspace}] ${clean.sec.toFixed(1)} s${same ? "" : `  MISMATCH ${warm.jobId} vs ${clean.jobId}`}`,
    );
  }
} finally {
  fs.writeFileSync(file, original);
}
console.log(`${rounds} rounds: ${mismatches} mismatch(es); warm verdicts ${JSON.stringify(tally)}`);
process.exit(mismatches ? 1 : 0);
