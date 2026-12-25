import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

/**
 * CPU benchmark for scheduling. Only meaningful relative to other maison workers.
 *
 * Workload: a compiler-like mix (generate an object graph, JSON round-trip, regex over source-like
 * text, sorting, many small allocations). No crypto: SHA hardware extensions made an earlier
 * SHA-256 score ~10x apart between machines whose build speeds differ ~2-3x.
 *
 *  - single: units/s on one thread (serial parts of builds: restore, linking, test discovery).
 *  - multi:  units/s with one thread per logical CPU running at once, so SMT, core count, shared
 *            caches and thermal/power limits are measured rather than guessed.
 *  - score:  geometric mean of single and multi. Builds are partly serial, partly parallel.
 * Each figure is the median of several short runs after a warm-up.
 */
export interface BenchResult {
  score: number;
  single: number;
  multi: number;
  threads: number;
  measuredAt: string;
}

// Plain JS (runs in worker threads via eval): returns a checksum so the work isn't optimised away.
const UNIT_SRC = `
const SRC = Array.from({ length: 60 }, (_, i) =>
  "export function fn_" + i + "(a, b) { const x_" + i + " = a * " + (i % 9) + " + b; return call_" + ((i * 7) % 60) + "(x_" + i + ", \\"s" + i + "\\"); }"
).join("\\n");
function unit() {
  const objs = [];
  for (let i = 0; i < 300; i++) objs.push({ name: "ident_" + ((i * 7919) % 1000) + "_" + i.toString(36), kind: i % 7, deps: [i % 13, i % 17, i % 19], flag: i % 2 === 0, meta: { line: i, col: i % 80 } });
  const round = JSON.parse(JSON.stringify(objs));
  const names = round.map((o) => o.name).sort();
  let n = 0;
  for (const m of SRC.matchAll(/function (\\w+)\\((\\w+), (\\w+)\\) \\{ const (\\w+) = /g)) n += m[1].length + m[4].length;
  const map = new Map();
  for (const o of round) map.set(o.name, (map.get(o.name) || 0) + o.deps.reduce((a, b) => a + b, 0));
  return n + map.size + names[0].length;
}
function runFor(ms) {
  const start = performance.now(); let iters = 0, sink = 0;
  while (performance.now() - start < ms) { sink += unit(); iters++; }
  return { perSec: iters / ((performance.now() - start) / 1000), sink };
}
`;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const WORKER_SRC = `
const { parentPort } = require("node:worker_threads");
${UNIT_SRC}
for (let i = 0; i < 40; i++) unit();
parentPort.on("message", (ms) => parentPort.postMessage(runFor(ms).perSec));
parentPort.postMessage("ready");
`;

// The main-thread copy of the workload.
const local = new Function(`${UNIT_SRC}; return { unit, runFor };`)() as {
  unit: () => number;
  runFor: (ms: number) => { perSec: number; sink: number };
};

export async function benchmark(opts: { runs?: number; runMs?: number } = {}): Promise<BenchResult> {
  const runs = opts.runs ?? 5;
  const runMs = opts.runMs ?? 400;
  const threads = os.availableParallelism?.() ?? os.cpus().length;

  // Single-thread.
  for (let i = 0; i < 40; i++) local.unit();
  const singles: number[] = [];
  for (let r = 0; r < runs; r++) singles.push(local.runFor(runMs).perSec);

  // All logical CPUs at once.
  const workers = Array.from({ length: threads }, () => new Worker(WORKER_SRC, { eval: true }));
  try {
    await Promise.all(workers.map((w) => new Promise<void>((res, rej) => {
      w.once("message", () => res());
      w.once("error", rej);
    })));
    const multis: number[] = [];
    for (let r = 0; r < runs; r++) {
      const rates = await Promise.all(workers.map((w) => new Promise<number>((res) => {
        w.once("message", (v) => res(v as number));
        w.postMessage(runMs);
      })));
      multis.push(rates.reduce((a, b) => a + b, 0));
    }
    const single = Math.round(median(singles));
    const multi = Math.round(median(multis));
    return { score: Math.round(Math.sqrt(single * multi)), single, multi, threads, measuredAt: new Date().toISOString() };
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
}

// ---------------- load awareness ----------------

/** Fraction (0..1) of total CPU time that was busy over `ms`, measured across all logical CPUs (works on Windows too). */
export async function cpuBusy(ms = 1500): Promise<number> {
  const snap = () => os.cpus().map((c) => c.times);
  const a = snap();
  await new Promise((r) => setTimeout(r, ms));
  const b = snap();
  let busy = 0;
  let total = 0;
  b.forEach((t, i) => {
    const p = a[i];
    if (!p) return;
    const idle = t.idle - p.idle;
    const all = t.user - p.user + (t.nice - p.nice) + (t.sys - p.sys) + (t.irq - p.irq) + idle;
    busy += all - idle;
    total += all;
  });
  return total > 0 ? busy / total : 0;
}

/** A machine is "loaded" when more than half its CPU capacity is already in use. */
export const LOADED_THRESHOLD = 0.5;

export interface BenchState extends BenchResult {
  /** CPU busy fraction just before measuring (0..1). */
  busy: number;
  /** 1-min load average when measured (0 on Windows). */
  load1: number;
  /** Measured while the machine was busy: the score is probably too low. */
  loaded: boolean;
  /** Score carried over from an earlier idle measurement because the machine is busy now. */
  stale: boolean;
}

function readPersisted(file: string): BenchState | undefined {
  try {
    const p = JSON.parse(fs.readFileSync(file, "utf8")) as BenchState;
    return p.threads === (os.availableParallelism?.() ?? os.cpus().length) ? p : undefined; // hardware changed: discard
  } catch {
    return undefined;
  }
}

function persist(file: string, s: BenchState) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...s, stale: false }, null, 2) + "\n");
  } catch {}
}

/**
 * Measure, taking load into account:
 *  - idle: measure, persist as the machine's reference score.
 *  - busy and `preferPersisted` (startup) with an earlier idle score: reuse it, flagged stale.
 *  - busy otherwise: measure anyway, flagged loaded (not persisted).
 */
export async function measure(file: string, opts: { preferPersisted: boolean; keep?: boolean }): Promise<BenchState> {
  const busy = await cpuBusy();
  const load1 = process.platform === "win32" ? 0 : os.loadavg()[0];
  // keep: a machine that does no performance work (on request, paused) uses the score it has, if any.
  if (opts.keep) {
    const p = readPersisted(file);
    if (p) return { ...p, busy: round2(busy), load1: round2(load1), loaded: false, stale: false };
  }
  const loaded = busy >= LOADED_THRESHOLD;
  if (loaded && opts.preferPersisted) {
    const p = readPersisted(file);
    if (p) return { ...p, busy: round2(busy), load1: round2(load1), loaded: false, stale: true };
  }
  const r = await benchmark();
  const s: BenchState = { ...r, busy: round2(busy), load1: round2(load1), loaded, stale: false };
  if (!loaded) persist(file, s);
  return s;
}

const round2 = (x: number) => Math.round(x * 100) / 100;
