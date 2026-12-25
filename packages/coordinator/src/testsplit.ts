// Test splits: `maison run --shards N` on a test action, run N ways at once. With an adapter that lists its
// test units (classes, files, packages), one machine lists them first; the units are then cut into more, smaller
// pieces than N (PIECES_PER_WAY each), longest first, of about equal learned run time; at most N run at once, one per
// machine first, each where it would finish soonest: each machine's speed on this repository is learned too (a
// benchmark is only a first guess: a suite can run slower on one machine than its score says). The group's result is
// one merged verdict. With an adapter whose runner splits by itself (partition), the N pieces start at once.
import crypto from "node:crypto";
import type { Coordinator, SubmitParams } from "./core.js";
import type { Job } from "./db.js";
import { log } from "./log.js";
import { ApiError } from "./api.js";
import { capItemChars, plural } from "@maison/shared";

/** Default estimate for a unit never timed, when nothing else of the repository has been either. */
const UNKNOWN_MS = 1000;
/** Pieces per way: enough for a faster machine to take more, few enough that each piece's start-up stays small. */
const PIECES_PER_WAY = 3;
/** A piece shorter than this (estimated) isn't worth its start-up: fewer, larger pieces. */
const MIN_PIECE_MS = 60_000;
/** A piece names its units on one command line, and Windows' shell takes 8,191 characters in all. */
const MAX_UNIT_CHARS = 6000;
/** Learned times are kept as work at this benchmark score, so times from fast and slow machines agree. */
const BENCH_REF = 10_000;
/** A busy machine is waited for only if it would finish a piece clearly sooner than a free one (this much). */
const WAIT_GAIN = 0.9;

export type Machine = { id: string; bench: number };

/** Cut units into at most n bins of about equal total time: longest first, each into the least loaded bin. */
export function cutByTime(units: { id: string; ms: number }[], n: number, weights: number[] = []): string[][] {
  const bins = Array.from({ length: Math.max(1, Math.min(n, units.length)) }, (_, i) => ({ ms: 0, w: weights[i] ?? 1, ids: [] as string[] }));
  for (const u of [...units].sort((a, b) => b.ms - a.ms || a.id.localeCompare(b.id))) {
    // Into the piece least full for its weight; ties (units of no measurable time) to the one with fewer units.
    const load = (b: (typeof bins)[number]) => (b.ms + u.ms) / b.w;
    const bin = bins.reduce((best, b) => (load(b) < load(best) || (load(b) === load(best) && b.ids.length < best.ids.length) ? b : best));
    bin.ms += u.ms;
    bin.ids.push(u.id);
  }
  return bins.map((b) => b.ids.sort()).filter((ids) => ids.length);
}

export class TestSplits {
  constructor(private c: Coordinator) {}

  /** Queue a test split of `n` pieces: a list job, or the pieces straight away (partition). */
  submit(p: SubmitParams, n: number): { groupId: string; jobs: Job[] } {
    const a = this.c.defs.adapters.get(p.type);
    if (!a) throw new ApiError(400, `no toolchain adapter named ${p.type}`);
    if (!a.shard) throw new ApiError(400, `${p.type} tests can't be split yet (its adapter has no shard section); run them whole`);
    if (p.command) throw new ApiError(400, "a test split runs the adapter's test action; it doesn't go with a command (use over for a command)");
    if (p.action !== "test") throw new ApiError(400, `only the test action is split (not ${p.action})`);
    const groupId = "g-" + crypto.randomBytes(5).toString("hex");
    if (a.shard.partition) {
      const jobs = this.c.submitJobs(Array.from({ length: n }, (_, index) => ({ ...p, groupId, shard: { index, count: n, tests: true, keepGoing: true } })));
      log.info(`group ${groupId}: ${p.repoName} ${p.type} tests in ${n} pieces (the runner's own partition)`);
      return { groupId, jobs };
    }
    const job = this.c.submitJob({ ...p, groupId, shard: { index: 0, count: n, list: true } });
    log.info(`group ${groupId}: listing ${p.repoName} ${p.type} test ${plural(a.shard.unit)} first (${job.id}), then ${n} pieces`);
    return { groupId, jobs: [job] };
  }

  /** The learned run time of each unit (ms); units never timed get the median of the others (or a default). */
  estimates(repo: string, type: string, units: string[]): Map<string, number> {
    const { known, median } = this.known(repo, type);
    return new Map(units.map((u) => [u, known.get(u) ?? median]));
  }

  /** A repository's learned times, kept until learn() changes them: placing one piece asks for them many times. */
  private kept?: { of: string; known: Map<string, number>; median: number };
  private known(repo: string, type: string) {
    const of = `${repo}\0${type}`;
    if (this.kept?.of === of) return this.kept;
    const rows = this.c.db.prepare("SELECT unit, ms FROM test_units WHERE repo_name=? AND type=?").all(repo, type) as { unit: string; ms: number }[];
    const sorted = rows.map((r) => r.ms).sort((a, b) => a - b);
    return (this.kept = { of, known: new Map(rows.map((r) => [r.unit, r.ms])), median: sorted.length ? sorted[Math.floor(sorted.length / 2)] : UNKNOWN_MS });
  }

  /**
   * How much longer than the learned work a machine takes on this repository's tests (ms per ms of work): learned
   * from its pieces once their units' times are known; until then from its benchmark score.
   */
  factor(repo: string, type: string, m: Machine): number {
    const row = this.c.db.prepare("SELECT factor FROM test_machines WHERE repo_name=? AND type=? AND worker_id=?").get(repo, type, m.id) as { factor: number } | undefined;
    return row?.factor ?? BENCH_REF / (m.bench || BENCH_REF);
  }

  /** How long a piece should take on a machine, from its units' learned work and the machine's learned speed. */
  pieceMs(job: Job, m: Machine): number {
    const units = job.shard?.items ?? [];
    const est = this.estimates(job.repoName, job.type, units);
    return units.reduce((a, u) => a + est.get(u)!, 0) * this.factor(job.repoName, job.type, m);
  }

  /**
   * Where the split's queued pieces should start now; one that isn't named stays queued. They are laid out in turn
   * (longest first), each on the machine that would finish it soonest: a free one (now), or one running a piece of the
   * split (once that ends). A piece that lands on a busy one waits, and a free machine takes a later piece, or nothing
   * if it would only finish the work later. With none of the split running there is nothing to wait for: the first free
   * machine takes the piece asked about.
   */
  layout(job: Job, free: Machine[], able: Machine[], now = Date.now()): Map<string, string> {
    const out = new Map<string, string>();
    const group = this.c.groupJobs(job.groupId!).filter((j) => j.shard?.tests);
    const running = group.filter((j) => j.status === "running" && j.workerId);
    if (!running.length) return out.set(job.id, free[0].id);
    const lanes = new Map<string, { m: Machine; at: number; free: boolean }>();
    for (const m of free) lanes.set(m.id, { m, at: now, free: true });
    for (const r of running) {
      const m = able.find((x) => x.id === r.workerId);
      if (!m || lanes.get(m.id)?.free) continue;
      // A piece past its estimate: it ends soon, or it's a straggler (the tail copy's business); either way not now.
      const end = Math.max((r.startedAt ?? now) + this.pieceMs(r, m), now + 1000);
      lanes.set(m.id, { m, at: Math.max(end, lanes.get(m.id)?.at ?? 0), free: false });
    }
    const queued = group.filter((j) => j.status === "queued").sort((a, b) => a.shard!.index - b.shard!.index);
    for (const p of queued) {
      if (![...lanes.values()].some((l) => l.free)) break; // (the rest wait)
      let best: { id: string; end: number } | undefined;
      for (const [id, l] of lanes) {
        const end = l.at + this.pieceMs(p, l.m);
        // Waiting must pay: a busy machine is chosen only if clearly sooner.
        const cost = l.free ? end : now + (end - now) / WAIT_GAIN;
        if (!best || cost < best.end) best = { id, end: cost };
      }
      const lane = lanes.get(best!.id)!;
      if (lane.free) out.set(p.id, best!.id);
      lanes.set(best!.id, { m: lane.m, at: lane.at + this.pieceMs(p, lane.m), free: false });
    }
    return out;
  }

  /** A list job's result is in: its units become the pieces. */
  listed(job: Job) {
    if (job.shard?.list && job.groupId && job.status === "passed") this.cut(job);
  }

  /** A job of a test split finished: a piece's time teaches the estimates. */
  finished(job: Job) {
    const s = job.shard;
    if (!s || !job.groupId) return;
    // A timed-out piece teaches too: its units took at least that long.
    if (s.tests && ["passed", "failed", "timeout"].includes(job.status) && s.items?.length) this.learn(job);
  }

  private cut(list: Job) {
    const units = list.summary?.listed ?? [];
    // Once per group: a copy of the list job (a straggler run twice) that also finishes cuts nothing.
    if (!units.length || this.c.groupJobs(list.groupId!).some((j) => j.shard?.tests)) return;
    const est = this.estimates(list.repoName, list.type, units);
    const ways = list.shard!.count;
    const total = units.reduce((a, u) => a + est.get(u)!, 0);
    const known = this.c.db.prepare("SELECT COUNT(*) n FROM test_units WHERE repo_name=? AND type=?").get(list.repoName, list.type) as { n: number };
    // The minimum piece is a minute on this pool's machines (the median benchmark of those online), not at BENCH_REF.
    const benches = [...this.c.workers.values()].filter((w) => w.status === "online").map((w) => w.info.benchScore || BENCH_REF).sort((a, b) => a - b);
    const typical = benches.length ? benches[Math.floor(benches.length / 2)] : BENCH_REF;
    const realMs = (total * BENCH_REF) / typical;
    const count = Math.max(ways, Math.min(ways * PIECES_PER_WAY, known.n ? Math.floor(realMs / MIN_PIECE_MS) : ways * PIECES_PER_WAY));
    // Longest first: the first N pieces twice the size of the rest, so they start while every machine is free and
    // the small ones fill the end (each machine's end comes closer together).
    const size = (b: string[]) => b.reduce((a, id) => a + est.get(id)!, 0);
    const weights = count > ways ? Array.from({ length: count }, (_, i) => (i < ways ? 2 : 1)) : [];
    const forms = [this.c.defs.adapters.get(list.type)?.shard?.only ?? []].flat();
    const named = (id: string) => forms.map((f) => f.each.replace(/\{id(:q)?\}/g, () => id) + f.join).reduce((a, b) => (b.length > a.length ? b : a), id);
    const short = (ids: string[]) => {
      let at = 0;
      return capItemChars(ids.map(named), [ids.length], MAX_UNIT_CHARS).map((n) => ids.slice(at, (at += n)));
    };
    const bins = cutByTime(units.map((id) => ({ id, ms: est.get(id)! })), count, weights).flatMap(short).sort((a, b) => size(b) - size(a) || a[0].localeCompare(b[0]));
    const p: SubmitParams = {
      repoName: list.repoName,
      source: list.source,
      type: list.type,
      action: list.action,
      args: list.args,
      cwd: list.cwd,
      env: list.env,
      requirements: list.requirements,
      timeoutSec: list.timeoutSec,
      clean: list.clean,
      groupId: list.groupId,
      by: "pool",
      ...(list.artifacts?.length ? { artifacts: list.artifacts } : {}),
    };
    this.c.submitJobs(bins.map((items, index) => ({ ...p, shard: { index, count: bins.length, items, tests: true, keepGoing: true, ways } })));
    const share = bins.map((b) => Math.round(size(b) / 1000)).join("/");
    log.info(`group ${list.groupId}: ${units.length} test units in ${bins.length} pieces, ${ways} at once (estimated work ${share})`);
  }

  /** Spread the piece's test time over its units in proportion to their estimates, and fold that into what's known. */
  private learn(job: Job) {
    const steps = job.summary?.steps ?? [];
    const ran = job.startedAt && job.finishedAt ? job.finishedAt - job.startedAt : 0;
    const took = steps.filter((x) => /test/i.test(x.name)).reduce((a, x) => a + x.durationMs, 0) || steps.at(-1)?.durationMs || ran;
    if (!took || !job.workerId) return;
    const m = { id: job.workerId, bench: this.c.workers.get(job.workerId)?.info.benchScore || BENCH_REF };
    const units = job.shard!.items!;
    const est = this.estimates(job.repoName, job.type, units);
    const total = units.reduce((a, u) => a + est.get(u)!, 0) || 1;
    // Times on this machine become work through its speed as known before this piece.
    const f = this.factor(job.repoName, job.type, m);
    const ms = took / f;
    // The machine's speed, once every unit of the piece had been timed before (else the estimate is a guess).
    const timed = this.c.db.prepare(`SELECT COUNT(*) n FROM test_units WHERE repo_name=? AND type=? AND unit IN (${units.map(() => "?").join(",")})`).get(job.repoName, job.type, ...units) as { n: number };
    if (timed.n === units.length && total > 1000 && job.status !== "timeout") {
      this.c.db
        .prepare(
          `INSERT INTO test_machines (repo_name, type, worker_id, factor, runs, at) VALUES (?, ?, ?, ?, 1, ?)
           ON CONFLICT (repo_name, type, worker_id) DO UPDATE SET factor = excluded.factor, runs = test_machines.runs + 1, at = excluded.at`,
        )
        .run(job.repoName, job.type, m.id, (f + took / total) / 2, Date.now()); // averaged with what was known (or guessed)
    }
    // The runner's own per-test times, when it prints them, beat a share of the piece.
    const own = job.summary?.unitMs ?? {};
    const scale = 1 / f;
    const up = this.c.db.prepare(
      `INSERT INTO test_units (repo_name, type, unit, ms, runs, at) VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (repo_name, type, unit) DO UPDATE SET ms = (test_units.ms + excluded.ms) / 2, runs = test_units.runs + 1, at = excluded.at`,
    );
    const now = Date.now();
    this.kept = undefined;
    this.c.db.transaction(() => units.forEach((u) => up.run(job.repoName, job.type, u, own[u] !== undefined ? own[u] * scale : (ms * est.get(u)!) / total, now)))();
  }
}
