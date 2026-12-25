// Live GPU resources and backing off for the user. One long-lived `nvidia-smi --query-gpu ... -l 2`
// streams every NVIDIA GPU's load, memory and encoder sessions for the whole machine (games, model servers and our
// own jobs alike), never a process per heartbeat. With the per-process sampler (procs.ts) the worker works out the
// load of programs other than Maison; while it is high, the coordinator gives the machine no new pieces (BackOff).
// Nothing is ever stopped: pieces already running finish.
import fs from "node:fs";
import { type ChildProcess } from "node:child_process";
import { spawnProgram } from "./tools.js";
import { nvidiaSmi } from "./gpus.js";
import type { GpuInfo, GpuState } from "@maison/shared";
import { parseIoreg, readAmdgpuCards, readIoreg, pciIdOf, type CardLoad } from "./gpuload.js";
import { stopChild } from "@maison/shared";

const FIELDS = "index,name,utilization.gpu,memory.used,memory.total,encoder.stats.sessionCount";

const num = (s: string | undefined) => (s !== undefined && /^\d+(\.\d+)?$/.test(s.trim()) ? Number(s.trim()) : undefined);

/** One CSV line of the query ("0, NVIDIA GeForce RTX 3090, 97, 23968, 24576, 0"); undefined for anything else. */
export function parseGpuLine(line: string): GpuState | undefined {
  const p = line.split(",").map((x) => x.trim());
  if (p.length < 5) return undefined;
  const [index, util, used, total, enc] = [num(p[0]), num(p[p.length - 4]), num(p[p.length - 3]), num(p[p.length - 2]), num(p[p.length - 1])];
  if (index === undefined || util === undefined || used === undefined || total === undefined) return undefined;
  return { index, name: p.slice(1, p.length - 4).join(",").slice(0, 200), utilPct: util, memUsedMB: used, memTotalMB: total, ...(enc !== undefined ? { encSessions: enc } : {}) };
}

// ------------------------------------------------------------------------------------------- other vendors

/** Only NVIDIA's stream: MAISON_GPU_LOAD=nvidia. Tests set it, so a developer's GPU stays out. */
export const otherGpuLoad = () => process.env.MAISON_GPU_LOAD !== "nvidia";

const state = (g: GpuInfo | undefined, fallback: string, util: number, usedMB: number, totalMB: number | undefined, source: string): GpuState => ({
  name: g?.name ?? fallback,
  utilPct: Math.round(Math.max(0, Math.min(100, util))),
  memUsedMB: Math.round(usedMB),
  memTotalMB: Math.round(totalMB ?? 0),
  vendor: g?.vendor ?? "other",
  ...(g?.integrated !== undefined ? { integrated: g.integrated } : {}),
  source,
});

/**
 * Windows: the counters' adapters (by LUID, which nothing else names) -> the inventory's GPUs. NVIDIA's are left to
 * nvidia-smi: the adapter whose dedicated memory in use is closest to each NVIDIA reading is that card. Of the rest,
 * a discrete GPU takes the adapter with the most dedicated memory in use, an integrated one the busiest left
 * (software adapters, Remote Display among them, are idle).
 */
export function othersFromWindows(adapters: { luid: string; utilPct: number; dedicatedMB: number; sharedMB: number }[], nvidia: GpuState[], inv: GpuInfo[]): GpuState[] {
  const left = [...adapters];
  const take = (pick: (a: (typeof left)[number]) => number) => {
    if (!left.length) return undefined;
    const best = left.reduce((a, b) => (pick(b) > pick(a) ? b : a));
    left.splice(left.indexOf(best), 1);
    return best;
  };
  for (const n of nvidia) take((a) => -Math.abs(a.dedicatedMB - n.memUsedMB));
  const gs = inv.filter((g) => g.vendor !== "nvidia" || !nvidia.length).sort((a, b) => Number(!!a.integrated) - Number(!!b.integrated));
  const out: GpuState[] = [];
  for (const g of gs) {
    const a = g.integrated ? take((x) => x.utilPct * 1e6 + x.sharedMB) : take((x) => x.dedicatedMB * 1e3 + x.utilPct);
    if (!a) break;
    out.push(g.integrated ? state(g, "GPU", a.utilPct, a.sharedMB, g.sharedMB, "counters") : state(g, "GPU", a.utilPct, a.dedicatedMB, g.vramMB, "counters"));
  }
  return out;
}

/**
 * Linux: amdgpu's own counters (every user's work) and the DRM client statistics (the worker's user's processes)
 * -> one reading per GPU, the higher of the two. NVIDIA cards are nvidia-smi's when it runs.
 */
export function othersFromLinux(cards: CardLoad[], drm: Map<string, { driver: string; utilPct: number; vramMB: number }> | undefined, inv: GpuInfo[], nvidiaRunning: boolean, pciOf: (pdev: string) => string | undefined = (p) => pciIdOf(p)): GpuState[] {
  // By PCI address, not model: a machine may have two of the same card.
  const by = new Map<string, { pci: string; util: number; used: number; total?: number; driver: string }>();
  for (const c of cards) by.set(c.slot ?? c.card, { pci: c.pci, util: c.utilPct ?? 0, used: c.vramUsedMB ?? 0, total: c.vramTotalMB, driver: c.driver });
  for (const [pdev, d] of drm ?? []) {
    const pci = pciOf(pdev);
    if (!pci) continue;
    const cur = by.get(pdev);
    by.set(pdev, { pci, util: Math.max(cur?.util ?? 0, d.utilPct), used: Math.max(cur?.used ?? 0, d.vramMB), total: cur?.total, driver: cur?.driver ?? d.driver });
  }
  const out: GpuState[] = [];
  for (const { pci, ...v } of by.values()) {
    const g = inv.find((x) => x.pci === pci);
    if ((g?.vendor === "nvidia" || pci.startsWith("10de:")) && nvidiaRunning) continue;
    const s = state(g, `GPU ${pci}`, v.util, g?.integrated ? 0 : v.used, g?.integrated ? 0 : (v.total ?? g?.vramMB), v.driver === "amdgpu" ? "amdgpu" : "drm");
    if (!g) s.vendor = pci.startsWith("1002:") ? "amd" : pci.startsWith("8086:") ? "intel" : "other";
    out.push(s);
  }
  return out;
}

/** macOS: IOAccelerator's statistics -> the GPU (Apple's, or a Mac's discrete card by order). */
export function othersFromMac(entries: { utilPct: number; memUsedMB?: number }[], inv: GpuInfo[]): GpuState[] {
  return entries.map((e, i) => {
    const g = inv[i];
    return state(g, "GPU", e.utilPct, e.memUsedMB ?? 0, g?.integrated ? 0 : g?.vramMB, "ioreg");
  });
}

export class GpuMonitor {
  private gpus = new Map<number, GpuState & { at: number }>();
  private child?: ChildProcess;
  private stopped = false;
  /** No NVIDIA driver here (nvidia-smi missing): nothing to report. */
  absent = false;
  private listeners: ((g: GpuState[]) => void)[] = [];

  /** Other vendors' readings, replaced as a whole at each reading. */
  private others: { at: number; list: GpuState[] } = { at: 0, list: [] };
  private amd: CardLoad[] = [];
  private drm?: Map<string, { driver: string; utilPct: number; vramMB: number }>;
  private poll?: NodeJS.Timeout;

  constructor(
    private o: { exe?: string; intervalSec?: number; log?: (l: string) => void; inventory?: () => GpuInfo[] | undefined } = {},
  ) {}

  private get inv() {
    return this.o.inventory?.() ?? [];
  }

  /** Other vendors' readings in (Windows: from the counters, through the process sampler). */
  setOthers(list: GpuState[]) {
    this.others = { at: Date.now(), list };
    if (list.length) for (const f of this.listeners) f(this.current());
  }

  /** Windows: the process sampler's adapters. */
  fromAdapters(adapters: { luid: string; utilPct: number; dedicatedMB: number; sharedMB: number }[]) {
    if (!otherGpuLoad() || process.env.MAISON_FAKE_GPU_LOAD) return;
    this.setOthers(othersFromWindows(adapters, this.nvidia(), this.inv));
  }

  /** Linux: the process sampler's DRM devices. */
  fromDrm(drm: Map<string, { driver: string; utilPct: number; vramMB: number }> | undefined) {
    if (!otherGpuLoad() || process.env.MAISON_FAKE_GPU_LOAD) return;
    this.drm = drm;
    this.setOthers(othersFromLinux(this.amd, this.drm, this.inv, this.nvidia().length > 0));
  }

  private startOthers() {
    // Tests: a file of readings (JSON GpuState[]) in place of the OS's, on any OS.
    const fake = process.env.MAISON_FAKE_GPU_LOAD;
    if (!fake && (!otherGpuLoad() || (process.platform !== "darwin" && process.platform !== "linux"))) return;
    const tick = async () => {
      if (this.stopped) return;
      try {
        if (fake) this.setOthers(JSON.parse(fs.readFileSync(fake, "utf8")) as GpuState[]);
        else if (process.platform === "darwin") this.setOthers(othersFromMac(parseIoreg(await readIoreg()), this.inv));
        else {
          this.amd = readAmdgpuCards();
          if (this.amd.length) this.setOthers(othersFromLinux(this.amd, this.drm, this.inv, this.nvidia().length > 0));
        }
      } catch {}
    };
    this.poll = setInterval(() => void tick(), 1000 * (this.o.intervalSec ?? 2));
    this.poll.unref();
    void tick();
  }

  private nvidia(): GpuState[] {
    const fresh = Date.now() - 3 * 1000 * (this.o.intervalSec ?? 2) - 2000;
    return [...this.gpus.values()].filter((g) => g.at >= fresh).sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(({ at: _at, ...g }) => g);
  }

  get exe() {
    // On PATH, else where WSL and Windows drivers put it (WSL's GPU was missed).
    return this.o.exe ?? process.env.MAISON_NVIDIA_SMI ?? nvidiaSmi() ?? "nvidia-smi";
  }

  start(): this {
    this.spawn(0);
    this.startOthers();
    return this;
  }

  stop() {
    this.stopped = true;
    if (this.poll) clearInterval(this.poll);
    stopChild(this.child);
  }

  onSample(f: (g: GpuState[]) => void) {
    this.listeners.push(f);
  }

  /** The latest reading of every GPU, any vendor (NVIDIA's first; none older than three intervals or 20 s). */
  current(): GpuState[] {
    const others = Date.now() - this.others.at < Math.max(20_000, 3 * 1000 * (this.o.intervalSec ?? 2)) ? this.others.list : [];
    return [...this.nvidia(), ...others].slice(0, 8);
  }

  private spawn(attempt: number) {
    if (this.stopped) return;
    let p: ChildProcess;
    try {
      p = spawnProgram(this.exe, [`--query-gpu=${FIELDS}`, "--format=csv,noheader,nounits", "-l", String(this.o.intervalSec ?? 2)], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      this.absent = true;
      return;
    }
    this.child = p;
    let buf = "";
    let got = false;
    let err = "";
    p.stderr!.on("data", (d) => (err = (err + d).slice(-400)));
    p.stdout!.setEncoding("utf8");
    p.stdout!.on("data", (d: string) => {
      buf += d;
      let i;
      let any = false;
      while ((i = buf.indexOf("\n")) >= 0) {
        const g = parseGpuLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (!g) continue;
        got = any = true;
        this.gpus.set(g.index ?? 0, { ...g, at: Date.now() });
      }
      if (any) for (const f of this.listeners) f(this.current());
    });
    p.on("error", (e: any) => {
      if (e.code === "ENOENT") this.absent = true;
    });
    p.on("exit", (code) => {
      if (this.child === p) this.child = undefined;
      if (this.stopped || this.absent) return;
      // It stopped (driver busy right after start, driver reset, killed): start again, soon, and keep trying.
      if (!got && (attempt === 0 || attempt === 10))
        this.o.log?.(`GPU monitor: ${this.exe} exited (code ${code}) without a reading${err.trim() ? `: ${err.trim().split(/\r?\n/).pop()}` : ""}; trying again ${attempt < 10 ? "every 5 s" : "every minute"}`);
      setTimeout(() => this.spawn(got ? 0 : attempt + 1), got ? 2000 : attempt < 10 ? 5000 : 60_000).unref();
    });
  }
}

export type BackOffSettings = { thresholdPct: number; windowSec: number; resumeSec: number };
export const BACKOFF_DEFAULTS: BackOffSettings = { thresholdPct: 30, windowSec: 60, resumeSec: 120 };

/**
 * Back off for the user, one rule for CPU and GPU (and later for schedules): other programs' load, averaged over the
 * last windowSec seconds, above thresholdPct pauses new pieces; once the average has stayed at or below it for
 * resumeSec seconds, pieces resume. Time before the first reading counts as no load, so a sudden heavy load pauses
 * the machine after about window x threshold seconds (18 s with the defaults). Running pieces always finish.
 */
export class BackOff {
  private samples: Record<"gpu" | "cpu", { t: number; v: number }[]> = { gpu: [], cpu: [] };
  private calmSince: { gpu?: number; cpu?: number } = {};
  readonly why: { gpu?: string; cpu?: string } = {};

  constructor(readonly c: BackOffSettings = BACKOFF_DEFAULTS) {}

  /** The average load of other programs over the window (percent). */
  average(k: "gpu" | "cpu", now = Date.now()): number {
    const w = this.c.windowSec * 1000;
    const s = this.samples[k];
    let sum = 0;
    for (let i = 0; i < s.length; i++) {
      const from = Math.max(i ? s[i - 1].t : s[i].t - 5000, now - w);
      if (s[i].t > from) sum += s[i].v * (s[i].t - from);
    }
    return sum / w;
  }

  /** A reading: other programs' load now (percent) on the GPU or CPU; `who` names the main ones. */
  sample(k: "gpu" | "cpu", pct: number, who = "", now = Date.now()) {
    const s = this.samples[k];
    s.push({ t: now, v: Math.max(0, Math.min(100, pct)) });
    while (s.length > 1 && s[1].t <= now - this.c.windowSec * 1000) s.shift();
    const avg = this.average(k, now);
    if (avg > this.c.thresholdPct) {
      this.why[k] = `${k === "gpu" ? "GPU" : "CPU"} ${Math.round(avg)}% busy with other programs (average over ${this.c.windowSec} s)${who ? `: ${who}` : ""}`;
      delete this.calmSince[k];
    } else if (this.why[k]) {
      this.calmSince[k] ??= now;
      if (now - this.calmSince[k]! >= this.c.resumeSec * 1000) {
        delete this.why[k];
        delete this.calmSince[k];
      }
    }
  }
}
