// How long a job is expected to take on a worker, from the history of passed runs of the same job.
import crypto from "node:crypto";

/** Warm: a reused workspace (outputs kept). Cold: a new or cleaned workspace, a fresh checkout, or unknown. */
export type Mode = "warm" | "cold";

export interface Sample {
  worker: string;
  ms: number;
  mode: Mode;
}

/** Samples older than this are ignored, so a worker that was slow once gets re-tried eventually. */
export const HISTORY_DAYS = 14;
/** How many own samples other workers' runs of the same mode count as (smooths one lucky or unlucky run). */
export const PRIOR_WEIGHT = 1;
/** Own samples used (most recent first). */
export const OWN_SAMPLES = 5;
/** A cold run takes about this many times a warm one, when only the other kind is known. */
export const COLD_FACTOR = 2.5;
/** With no history at all: a minute on a machine with benchmark 1000. */
export const UNKNOWN_MS = 60_000;

/** Identifies "the same job" for estimates: type, action, command, args and cwd (not the commit or env). */
export function jobKey(j: { type: string; action: string; command?: string | null; args?: string[] | null; cwd?: string | null }): string {
  return crypto
    .createHash("sha1")
    .update(JSON.stringify([j.type, j.action, j.command ?? "", j.args ?? [], j.cwd ?? ""]))
    .digest("hex")
    .slice(0, 16);
}

export const modeOf = (workspace: string | null | undefined): Mode => (workspace === "warm" ? "warm" : "cold");

export function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Expected run time of a job on `worker` in `mode`, from passed samples of that job (newest first).
 * Own samples of the same mode (median of the last 5), blended with other workers' samples of that mode scaled by
 * benchmark. Without own samples: those peers, else runs of the other mode (cold ≈ 2.5 × warm), else a guess from
 * the benchmark; such guesses never outweigh a measurement. A worker's single cold run therefore never sets its
 * warm estimate, and failed runs (a 1 s compile error) never enter.
 */
export function estimate(samples: Sample[], worker: string, mode: Mode, bench: (id: string) => number | undefined): number {
  const mine = bench(worker) || 1000;
  // Benchmarks measured under load are rough: never let one scale a duration by more than 4×.
  const scale = (s: Sample) => {
    const b = bench(s.worker);
    return b ? s.ms * Math.min(4, Math.max(0.25, b / mine)) : undefined;
  };
  const other: Mode = mode === "warm" ? "cold" : "warm";
  const factor = mode === "warm" ? 1 / COLD_FACTOR : COLD_FACTOR;
  const own = samples.filter((s) => s.worker === worker && s.mode === mode).slice(0, OWN_SAMPLES);
  const peers = (m: Mode) =>
    median(
      samples
        .filter((s) => s.worker !== worker && s.mode === m)
        .slice(0, 20)
        .map(scale)
        .filter((x): x is number => x !== undefined),
    );
  const ownOther = median(samples.filter((s) => s.worker === worker && s.mode === other).slice(0, OWN_SAMPLES).map((s) => s.ms));
  const peersOther = peers(other);
  const same = peers(mode);
  if (own.length) {
    const m = median(own.map((s) => s.ms))!;
    return same === undefined ? m : (own.length * m + PRIOR_WEIGHT * same) / (own.length + PRIOR_WEIGHT);
  }
  return (
    same ??
    (ownOther !== undefined ? ownOther * factor : undefined) ??
    (peersOther !== undefined ? peersOther * factor : undefined) ??
    (UNKNOWN_MS * 1000) / mine
  );
}

export const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
