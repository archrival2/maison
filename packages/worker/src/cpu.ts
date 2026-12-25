// CPU busy fraction (0..1) for the heartbeat, on every OS, sampled every couple of seconds in the background.
// Windows: Task Manager's number, "% Processor Utility" (it counts turbo clocks, so it reads up to ~2x higher than
// "% Processor Time" under load), streamed by one long-lived typeperf process, never one per heartbeat.
// Elsewhere, or if typeperf is missing, fails or goes quiet (localized counter names): os.cpus() deltas.
import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { stopChild } from "@maison/shared";

export const UTILITY_COUNTER = "\\Processor Information(_Total)\\% Processor Utility";

/** A typeperf CSV data line ("timestamp","value") as a fraction capped at 1; undefined for headers and errors. */
export function parseTypeperfLine(line: string): number | undefined {
  const m = line.trim().match(/^"[^"]*","(-?[\d.]+)"/);
  if (!m) return undefined;
  const v = Number(m[1]);
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v / 100)) : undefined;
}

export class CpuMeter {
  private prev = os.cpus().map((c) => c.times);
  private fromCpus = 0;
  private fromCounter?: { v: number; at: number };
  private timer?: NodeJS.Timeout;
  private child?: ChildProcess;
  private stopped = false;

  constructor(
    private opts: {
      intervalMs?: number;
      /** Use the Windows counter (default: on Windows). */
      counter?: boolean;
      /** Command and arguments that stream the counter (tests pass a fake). */
      typeperf?: [string, string[]];
    } = {},
  ) {}

  start(): this {
    const ms = this.opts.intervalMs ?? 2000;
    this.timer = setInterval(() => this.sampleCpus(), ms);
    this.timer.unref();
    if (this.opts.counter ?? process.platform === "win32") this.startCounter(ms);
    return this;
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    stopChild(this.child);
  }

  /** The latest busy fraction: the Windows counter while it is fresh, else os.cpus() over the last interval. */
  busy(): number {
    const ms = this.opts.intervalMs ?? 2000;
    if (this.fromCounter && Date.now() - this.fromCounter.at < ms * 3) return this.fromCounter.v;
    return this.fromCpus;
  }

  /** Which source busy() uses right now. */
  source(): "counter" | "os.cpus" {
    const ms = this.opts.intervalMs ?? 2000;
    return this.fromCounter && Date.now() - this.fromCounter.at < ms * 3 ? "counter" : "os.cpus";
  }

  private sampleCpus() {
    const now = os.cpus().map((c) => c.times);
    let busy = 0;
    let total = 0;
    now.forEach((t, i) => {
      const p = this.prev[i];
      if (!p) return;
      const idle = t.idle - p.idle;
      const all = t.user - p.user + (t.nice - p.nice) + (t.sys - p.sys) + (t.irq - p.irq) + idle;
      busy += all - idle;
      total += all;
    });
    this.prev = now;
    if (total > 0) this.fromCpus = Math.round((busy / total) * 100) / 100;
  }

  private startCounter(ms: number, attempt = 0) {
    const [cmd, args] = this.opts.typeperf ?? ["typeperf", [UTILITY_COUNTER, "-si", String(Math.max(1, Math.round(ms / 1000)))]];
    let p: ChildProcess;
    try {
      p = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return;
    }
    this.child = p;
    let buf = "";
    let got = false;
    p.stdout!.setEncoding("utf8");
    p.stdout!.on("data", (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const v = parseTypeperfLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (v !== undefined) {
          got = true;
          this.fromCounter = { v: Math.round(v * 100) / 100, at: Date.now() };
        }
      }
    });
    p.on("error", () => {});
    p.on("exit", () => {
      if (this.child === p) this.child = undefined;
      // It stopped (killed, or a sampling hiccup): restart it a few times if it had worked, else stay on os.cpus().
      if (!this.stopped && got && attempt < 5) setTimeout(() => this.startCounter(ms, attempt + 1), ms).unref();
    });
  }
}
