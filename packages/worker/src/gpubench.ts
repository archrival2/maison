// GPU benchmarks by kind. A tool definition's capability may carry a `bench` (Blender's render backends,
// FFmpeg's hardware encoders, PyTorch's matrix multiply): the worker runs it where the capability passed, one at a
// time, only while the GPU has been idle for a while and nothing of Maison's runs, and keeps the result until the
// install, the definition or the GPUs change. Nothing is compiled and no model is loaded; a model server is never
// asked anything. A run another program disturbs (it used the GPU meanwhile) is thrown away and tried again later.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defRegex, expand, toolEnv, type Definitions, type GpuBench, type GpuBenchKind, type GpuBenchResult, type GpuInfo, type ToolInstall, chipLack } from "@maison/shared";
import { runProgram } from "./tools.js";

export type SavedBench = GpuBenchResult & { fp: string };
export type BenchFile = { v: 1; results: Record<string, SavedBench> };

/** One benchmark to run: a capability with a `bench` that passed on this install. */
export type BenchTask = { key: string; tool: string; cap: string; inst: ToolInstall; fp: string };

/** What the GPUs are, for "re-run on a driver or hardware change": names, drivers and memory, nothing identifying. */
export function gpusPrint(gpus: GpuInfo[] | undefined): string {
  return (gpus ?? [])
    .map((g) => `${g.name}/${g.driver ?? ""}/${g.vramMB ?? g.sharedMB ?? ""}`)
    .sort()
    .join(";");
}

const hash = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

/** Every benchmark this machine could run now, with the fingerprint its saved result must have to still count. */
export function benchTasks(defs: Definitions, tools: ToolInstall[], gpus: GpuInfo[] | undefined): BenchTask[] {
  const out: BenchTask[] = [];
  const g = gpusPrint(gpus);
  for (const inst of tools) {
    const def = defs.tools.get(inst.tool);
    if (!def) continue;
    for (const [cap, c] of Object.entries(def.capabilities)) {
      if (!c.bench || !inst.caps[cap]?.ok) continue;
      const key = `${inst.tool}.${cap}`;
      // One result per capability: the preferred install's (the one jobs use first), else the first that passed.
      if (out.some((t) => t.key === key) && !inst.preferred) continue;
      const fp = hash([inst.fingerprint, inst.path, g, JSON.stringify(c.bench)].join("|"));
      const t = { key, tool: inst.tool, cap, inst, fp };
      const i = out.findIndex((x) => x.key === key);
      if (i >= 0) out[i] = t;
      else out.push(t);
    }
  }
  return out;
}

/** The tasks whose saved result is missing or no longer counts (another install, definition or GPU). */
export function due(tasks: BenchTask[], saved: BenchFile, now = Date.now()): BenchTask[] {
  // One that gave no score (out of memory with another program's model in it, say) is tried again after a day.
  return tasks.filter((t) => saved.results[t.key]?.fp !== t.fp || (saved.results[t.key].score <= 0 && now - Date.parse(saved.results[t.key].measuredAt) > 24 * 3600_000));
}

/** The last match of a bench's score pattern, as a number. */
export function parseScore(out: string, re: string): number | undefined {
  let last: number | undefined;
  for (const m of out.matchAll(defRegex(re, "gm"))) {
    const n = Number(m.groups?.score ?? m[1]);
    if (Number.isFinite(n) && n > 0) last = n;
  }
  return last;
}

/** Run one benchmark. Never throws. */
export async function runBench(defs: Definitions, t: BenchTask, tmp: string, env: NodeJS.ProcessEnv = process.env): Promise<{ result?: GpuBenchResult; why?: string; ms: number }> {
  const def = defs.tools.get(t.tool)!;
  const c = def.capabilities[t.cap];
  const b = c.bench!;
  let dir: string | undefined;
  try {
    fs.mkdirSync(tmp, { recursive: true });
    dir = fs.mkdtempSync(path.join(tmp, `bench-${t.tool}-${t.cap}-`));
    const r = await runProgram(t.inst.path, expand(b.args, { tool: t.inst.path, def: def.dir, tmp: dir }), b.timeoutSec * 1000, dir, toolEnv(def, env, t.inst.path));
    const score = parseScore(r.out, b.score);
    if (score === undefined) return { why: `no score (exit ${r.code}): ${r.out.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 200)}`, ms: r.ms };
    // The GPU the capability's probe named (Blender's "Path tracing on: ..."), when its pattern has a gpu group.
    const gpu = /\(\?<gpu>/.test(c.expect) ? t.inst.caps[t.cap]?.detail : undefined;
    return {
      result: { kind: b.kind, score: Math.round(score * 100) / 100, unit: b.unit, install: t.inst.name, ...(gpu ? { gpu: gpu.slice(0, 200) } : {}), measuredAt: new Date().toISOString() },
      ms: r.ms,
    };
  } catch (e: any) {
    return { why: e.message, ms: 0 };
  } finally {
    try {
      if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {}
  }
}

/**
 * The GPU's recent use, for "idle for a while": every sample's busiest reading (whole GPU or other programs'), kept
 * for the last few minutes.
 */
export class IdleWindow {
  private samples: { at: number; pct: number }[] = [];
  push(pct: number, at = Date.now()) {
    this.samples.push({ at, pct });
    const cut = at - 10 * 60_000;
    while (this.samples.length && this.samples[0].at < cut) this.samples.shift();
  }
  /** At or below `pct` for the whole of the last `ms` (with samples covering it). */
  quiet(ms: number, pct: number, now = Date.now()): boolean {
    const recent = this.samples.filter((s) => s.at >= now - ms);
    return !!recent.length && recent[0].at <= now - ms * 0.8 && recent.every((s) => s.pct <= pct);
  }
  /** The busiest reading since `at`. */
  maxSince(at: number): number {
    return Math.max(0, ...this.samples.filter((s) => s.at >= at).map((s) => s.pct));
  }
}

/** Below this, the GPU counts as idle (%); a run is thrown away when other programs went over DISTURBED meanwhile. */
export const IDLE_PCT = 5;
export const DISTURBED_PCT = 15;
export const IDLE_MS = 2 * 60_000;

export class GpuBenchRunner {
  private saved: BenchFile;
  private changed = false;
  private running = false;
  private forced = new Set<string>();
  note?: string;

  constructor(private o: { file: string; tmp: string; log: (l: string) => void }) {
    this.saved = GpuBenchRunner.read(o.file);
  }

  static read(file: string): BenchFile {
    try {
      const f = JSON.parse(fs.readFileSync(file, "utf8")) as BenchFile;
      if (f.v === 1 && f.results && typeof f.results === "object") return f;
    } catch {}
    return { v: 1, results: {} };
  }

  private save() {
    try {
      fs.mkdirSync(path.dirname(this.o.file), { recursive: true });
      fs.writeFileSync(this.o.file, JSON.stringify(this.saved, null, 2) + "\n");
    } catch {}
  }

  /** What the coordinator gets: the results that still count for these tasks, and why others are missing. */
  report(tasks: BenchTask[]): GpuBench | undefined {
    const results: Record<string, GpuBenchResult> = {};
    for (const t of tasks) {
      const s = this.saved.results[t.key];
      if (s?.fp === t.fp && s.score > 0) {
        const { fp: _fp, ...r } = s;
        results[t.key] = { ...r, ...(t.inst.version ? { version: t.inst.version.slice(0, 60) } : {}) };
      }
    }
    if (!tasks.length && !Object.keys(results).length) return undefined;
    return { results, ...(this.note ? { note: this.note.slice(0, 300) } : {}) };
  }

  /** Something changed since the last report (a result, or a note). */
  takeChange(): boolean {
    const c = this.changed;
    this.changed = false;
    return c;
  }

  private setNote(n: string | undefined) {
    if (n !== this.note) {
      this.note = n;
      this.changed = true;
    }
  }

  /**
   * Run the next due benchmark if `blocked()` says nothing stands in the way, and keep its result unless
   * `disturbed(since)` says another program used the GPU meanwhile. One per call: the caller calls again later.
   */
  async tick(defs: Definitions, tasks: BenchTask[], blocked: () => string | undefined, disturbed: (since: number) => string | undefined, force = false): Promise<void> {
    if (this.running) return;
    // Results of capabilities gone (an install removed, a probe failing now) are dropped.
    const keys = new Set(tasks.map((t) => t.key));
    for (const k of Object.keys(this.saved.results))
      if (!keys.has(k)) {
        delete this.saved.results[k];
        this.changed = true;
        this.save();
      }
    // A requested re-run: every benchmark again, once nothing stands in the way (results count until then).
    if (force) this.forced = new Set(tasks.map((t) => t.key));
    const pending = () => [...due(tasks, this.saved), ...tasks.filter((t) => this.forced.has(t.key) && !due(tasks, this.saved).includes(t))];
    const next = pending()[0];
    if (!next) return this.setNote(undefined);
    const why = blocked();
    if (why) return this.setNote(`${pending().length} GPU benchmark(s) waiting: ${why}`);
    this.forced.delete(next.key);
    this.running = true;
    try {
      const since = Date.now();
      this.o.log(`GPU benchmark ${next.key} (${next.inst.name}): starting`);
      const r = await runBench(defs, next, this.o.tmp);
      const d = disturbed(since);
      if (d) {
        this.o.log(`GPU benchmark ${next.key}: thrown away (${d}); tried again once the GPU is idle`);
        return this.setNote(`a benchmark was disturbed (${d}); trying again once the GPU is idle`);
      }
      if (!r.result) {
        // A benchmark that can't give a score isn't run again until something changes.
        this.o.log(`GPU benchmark ${next.key}: ${r.why}`);
        this.saved.results[next.key] = { kind: defs.tools.get(next.tool)!.capabilities[next.cap].bench!.kind, score: 0, unit: "", install: next.inst.name, measuredAt: new Date().toISOString(), fp: next.fp };
      } else {
        this.o.log(`GPU benchmark ${next.key}: ${r.result.score} ${r.result.unit} (${(r.ms / 1000).toFixed(1)} s)`);
        this.saved.results[next.key] = { ...r.result, fp: next.fp };
      }
      this.changed = true;
      this.save();
      this.setNote(pending().length ? this.note : undefined);
    } finally {
      this.running = false;
    }
  }
}

/**
 * Why a benchmarked capability's probe failed, for people: the GPU's own note where its chip lacks the engine the
 * capability is named for (h264_nvenc on a GP108: "GP108 has no NVENC"), else the probe's reason without the per-run
 * prefix some tools print ("[h264_nvenc @ 0x5f7e6a9b0880] ").
 */
export function reason(cap: string, detail: string | undefined, gpus: GpuInfo[]): string {
  const engine = cap.split("_").pop()!;
  const notes = gpus.map((g) => (g.media as Record<string, { state?: string; why?: string } | undefined>)[engine]).filter((m) => m);
  const chip = notes.find((m) => chipLack(m?.why))?.why;
  if (chip && !notes.some((m) => m?.state !== "unusable")) return chip;
  return (detail ?? "its probe failed").replace(/^\[[^\]]* @ 0x[0-9a-f]+\]\s*/i, "");
}

/**
 * For each kind with nothing to measure here, the benchmarked capabilities whose probe failed and why (the preferred
 * install's), so a machine says "compute: PyTorch sees no GPU here" rather than nothing. Encoders the build doesn't
 * have ("not built in") aren't reasons.
 */
export function benchNotRun(defs: Definitions, tools: ToolInstall[], tasks: BenchTask[], gpus: GpuInfo[] = []): Record<string, { kind: GpuBenchKind; why: string }> {
  const out: Record<string, { kind: GpuBenchKind; why: string }> = {};
  const measured = new Set(tasks.map((t) => defs.tools.get(t.tool)?.capabilities[t.cap]?.bench?.kind));
  const byTool = new Map<string, ToolInstall>();
  for (const i of tools) if (!byTool.has(i.tool) || i.preferred) byTool.set(i.tool, i);
  for (const [tool, inst] of byTool) {
    for (const [cap, c] of Object.entries(defs.tools.get(tool)?.capabilities ?? {})) {
      const got = inst.caps[cap];
      if (!c.bench || !got || got.ok || measured.has(c.bench.kind)) continue;
      if (/not built in|no such/i.test(got.detail ?? "")) continue;
      out[`${tool}.${cap}`] = { kind: c.bench.kind, why: reason(cap, got.detail, gpus).slice(0, 200) };
    }
  }
  return out;
}
