// The memory this machine has left, and what happens when it is nearly gone: the job that uses the most is stopped
// before the system ends programs of its own choice, or stops responding.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { JobUse } from "./job-memory.js";
import type { RunHandle } from "./runner.js";

const MB = 1048576;
export type MemoryNow = { totalMB: number; availableMB: number };

/** Gigabytes as shown: 26.4, or 61. */
export const gb = (mb: number) => `${Math.round((mb / 1024) * 10) / 10} GB`;

const read = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** Linux: the folders of this process's cgroup (version 2) and those above it, its own first. */
const cgroupDirs = (root: string, self: string) => {
  const own = /^0::(\/.*)$/m.exec(self)?.[1];
  if (!own) return [];
  const parts = own.split("/").filter(Boolean);
  return parts.map((_, i) => path.join(root, ...parts.slice(0, parts.length - i))).concat(root);
};

/** Linux: the least that a container or a limited service leaves this process. File cache can be had back. */
export function cgroupMemory(root: string, self: string): { limitMB: number; availableMB: number } | undefined {
  let limit = Infinity;
  let available = Infinity;
  for (const dir of cgroupDirs(root, self)) {
    const max = parseInt(read(path.join(dir, "memory.max")), 10);
    if (!Number.isFinite(max)) continue; // ("max", or the machine's own)
    const cache = [...read(path.join(dir, "memory.stat")).matchAll(/^(?:in)?active_file (\d+)$/gm)].reduce((n, m) => n + Number(m[1]), 0);
    limit = Math.min(limit, max);
    available = Math.min(available, max - Number(read(path.join(dir, "memory.current"))) + cache);
  }
  return limit === Infinity ? undefined : { limitMB: Math.round(limit / MB), availableMB: Math.max(0, Math.round(available / MB)) };
}

/** macOS: free, inactive and purgeable memory, from vm_stat. */
export function macAvailableMB(vmStat: string): number | undefined {
  const pages = (what: string) => Number(new RegExp(`^Pages ${what}:\\s+(\\d+)\\.`, "m").exec(vmStat)?.[1] ?? NaN);
  const mb = (["free", "speculative", "inactive", "purgeable"].reduce((n, w) => n + pages(w), 0) * Number(/page size of (\d+) bytes/.exec(vmStat)?.[1])) / MB;
  return Number.isFinite(mb) ? Math.round(mb) : undefined;
}

/**
 * What programs can still get. macOS keeps little memory free, so there the free pages alone say nothing; Node counts
 * the others from libuv 1.52 on. When they can't be read, all of it: no job is stopped on a guess.
 */
export function availableMB(uv = process.versions.uv): number {
  if (process.platform === "linux") return Math.round(os.freemem() / MB); // (with a limit, availableMemory counts file cache as used)
  if (process.platform !== "darwin" || Number(uv.split(".")[1]) >= 52) return Math.round(process.availableMemory() / MB);
  try {
    return macAvailableMB(execFileSync("/usr/bin/vm_stat", { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] })) ?? Math.round(os.totalmem() / MB);
  } catch {
    return Math.round(os.totalmem() / MB);
  }
}

let pretended: MemoryNow | undefined;
/** Memory in all, and what programs can still get. */
export function machineMemory(): MemoryNow {
  // Tests only: a file with the figures, so that no machine is really filled.
  if (process.env.MAISON_TEST_MEMORY) {
    try {
      pretended = JSON.parse(fs.readFileSync(process.env.MAISON_TEST_MEMORY, "utf8"));
    } catch {} // (just being written)
    if (pretended) return pretended;
  }
  const whole = { totalMB: Math.round(os.totalmem() / MB), availableMB: availableMB() };
  const box = process.platform === "linux" ? cgroupMemory("/sys/fs/cgroup", read("/proc/self/cgroup")) : undefined;
  return box && box.limitMB < whole.totalMB ? { totalMB: box.limitMB, availableMB: Math.min(box.availableMB, whole.availableMB) } : whole;
}

/** Linux: how many programs of this service the system has ended for memory. */
export function systemKills(): number | undefined {
  const dir = process.platform === "linux" ? cgroupDirs("/sys/fs/cgroup", read("/proc/self/cgroup"))[0] : undefined;
  const n = dir && /^oom_kill (\d+)$/m.exec(read(path.join(dir, "memory.events")))?.[1];
  return n ? Number(n) : undefined;
}

/**
 * low: a job is stopped below this. tight: no new job. job: one that uses less isn't stopped, as other programs took the
 * memory. The fixed amounts are less on a small machine, which would never have that much left.
 */
export function memoryLimits(totalMB: number) {
  const least = (share: number, mb: number, most: number) => Math.round(Math.max(totalMB * share, Math.min(mb, totalMB / most)));
  return { lowMB: least(0.05, 1024, 8), tightMB: least(0.1, 2048, 4), jobMB: least(0, 1024, 8) };
}

type Ended = Awaited<RunHandle["done"]>;
/** The result of a job that was stopped because its machine ran out of memory: an error, not a failed test. */
export function outOfMemory(r: Ended, worker: string, e: { usedMB?: number; leftMB?: number; totalMB: number }): Ended {
  // (leftMB: the worker stopped it. Without: the system did, and the figure is from before.)
  const used = e.usedMB === undefined ? `it has ${gb(e.totalMB)}` : e.leftMB === undefined ? `the job was using at least ${gb(e.usedMB)} of ${gb(e.totalMB)}` : `the job was using ${gb(e.usedMB)}, and ${gb(e.leftMB)} of ${gb(e.totalMB)} was left`;
  const { steps, timings, peak, ran, assets } = r.summary;
  const errors = [`stopped on ${worker}: the machine ${e.leftMB === undefined ? "ran" : "was almost"} out of memory`, used];
  // What the system ended may be a helper that the job did without: what failed then is the job's own.
  const kept = e.leftMB === undefined ? { ...r.summary, errors: [...errors, ...r.summary.errors] } : { failures: [], errors, steps, timings, peak, ran, assets };
  return { ...r, status: "error", summary: { ...kept, outOfMemory: { usedMB: e.usedMB, totalMB: e.totalMB } } };
}

/** How long a stopped job may take to end before the next one is looked at. */
const ENDING_MS = 10_000;

export class MemoryWatch {
  private low = 0;
  private tight = false;
  private ending?: { job: string; at: number };
  private said = -Infinity;
  private kills?: number;
  private looking = false;
  constructor(
    private o: {
      read: () => MemoryNow;
      /** Jobs running here, oldest first. */
      running: () => string[];
      /** Whether it has started a program yet. */
      started: (job: string) => boolean;
      /** What each used at the last sample, and what each uses now. */
      last: () => Map<string, JobUse>;
      uses: () => Promise<Map<string, JobUse>>;
      stop: (job: string, use: JobUse, m: MemoryNow) => void;
      kills: () => number | undefined;
      /** The system ended a program of this job. */
      killed: (job: string) => void;
      /** No new jobs, and why; undefined: there is room again. */
      tight: (why?: string) => void;
      log: (l: string) => void;
      now?: () => number;
    },
  ) {}

  /** Once a second. */
  async tick() {
    if (this.looking) return;
    this.looking = true;
    try {
      await this.look();
    } finally {
      this.looking = false;
    }
  }

  /** Whether the system ended a program since the last look; also asked when a job ends. */
  checkKills() {
    const n = this.o.kills();
    const more = n !== undefined && this.kills !== undefined && n > this.kills;
    this.kills = n;
    if (!more) return;
    const running = this.o.running();
    const last = this.o.last();
    // One without a figure is newer than the last sample: it grew the fastest.
    const job = running.findLast((j) => !last.has(j) && this.o.started(j)) ?? largest(last, running);
    if (job) this.o.killed(job);
  }

  private async look() {
    this.checkKills();
    const m = this.o.read();
    const { lowMB, tightMB, jobMB } = memoryLimits(m.totalMB);
    const running = this.o.running();
    const left = `${gb(m.availableMB)} of ${gb(m.totalMB)} left`;
    // With none of its jobs to wait for, a small machine whose owner uses it still takes one.
    const floor = running.length ? tightMB : lowMB;
    const tight = m.availableMB < (this.tight ? floor * 1.25 : floor);
    if (tight !== this.tight) this.o.tight((this.tight = tight) ? `almost out of memory (${left})` : undefined);
    const now = (this.o.now ?? Date.now)();
    if (this.ending && running.includes(this.ending.job) && now - this.ending.at < ENDING_MS) return;
    this.ending = undefined;
    this.low = m.availableMB < lowMB ? this.low + 1 : 0;
    if (this.low < 2) return;
    const uses = await this.o.uses();
    const job = largest(uses, this.o.running());
    const use = job ? uses.get(job)! : undefined;
    if (!job || !use || use.mb < jobMB) {
      if (now - this.said >= 60_000) this.o.log(`almost out of memory (${left}), but no job here uses ${gb(jobMB)} or more: other programs do`);
      if (now - this.said >= 60_000) this.said = now;
      return;
    }
    this.low = 0;
    this.ending = { job, at: now };
    this.o.stop(job, use, m);
  }
}

const largest = (uses: Map<string, JobUse>, running: string[]) => running.filter((j) => uses.has(j)).reduce<string | undefined>((a, j) => (a && uses.get(a)!.mb >= uses.get(j)!.mb ? a : j), undefined);

const systemctl = (...args: string[]) => new Promise<string>((res) => execFile("systemctl", args, { encoding: "utf8", timeout: 10_000 }, (_e, out) => res(out ?? "")));

/**
 * Linux: by default systemd stops a whole service when the system ends one of its programs for memory, so Maison and
 * every job with it. Setup writes the unit with OOMPolicy=continue; one from before gets that line here. It counts from
 * the reload on, without a restart.
 */
export async function keepServiceRunning(log: (l: string) => void, run = systemctl) {
  if (process.platform !== "linux") return;
  try {
    const out = await run("--user", "show", "maison-worker.service", "-p", "MainPID,OOMPolicy,FragmentPath");
    const has = Object.fromEntries(out.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    // Only its own service, and not a policy that the owner chose.
    if (Number(has.MainPID) !== process.pid || has.OOMPolicy !== "stop" || !has.FragmentPath) return;
    const unit = fs.readFileSync(has.FragmentPath, "utf8");
    if (/^OOMPolicy=/m.test(unit) || !/^Type=simple$/m.test(unit)) return;
    const next = `${has.FragmentPath}.new`;
    fs.writeFileSync(next, unit.replace(/^Type=simple$/m, "Type=simple\nOOMPolicy=continue"));
    fs.renameSync(next, has.FragmentPath);
    await run("--user", "daemon-reload");
    log("the service now keeps running when the system ends a job for memory");
  } catch (e: any) {
    log(`the service stops when the system ends a job for memory, and that couldn't be changed: ${e.message}`);
  }
}
