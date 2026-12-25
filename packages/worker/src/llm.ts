// Local model servers: look for the known engines on their default ports and the
// owner's own entries, every minute and when the network changes, and report what each lists and has loaded. Quiet
// and cheap: no server is the normal case; one short request or two per server, logged only when something changes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeEngine, type EngineCandidate, type ProbeResult } from "@maison/shared";
import { runProgram } from "./tools.js";

/** The process listening on a local TCP port (to measure a model server's GPU memory), if the platform says. */
export async function listenerPid(port: number): Promise<number | undefined> {
  const r =
    process.platform === "win32"
      ? await runProgram("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`], 15_000)
      : process.platform === "linux"
        ? await runProgram("ss", ["-ltnpH", `sport = :${port}`], 10_000)
        : await runProgram("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], 10_000);
  const m = process.platform === "linux" ? /pid=(\d+)/.exec(r.out) : /^\s*(\d+)/m.exec(r.out);
  const pid = m ? Number(m[1]) : NaN;
  if (pid > 0) return pid;
  // Linux without ss (a minimal image, a container): the listening socket's inode from /proc/net, then the process
  // holding it among those this user may look into.
  return process.platform === "linux" ? procListenerPid(port) : undefined;
}

/** The pid listening on `port`, from /proc alone (Linux). */
export function procListenerPid(port: number, proc = "/proc"): number | undefined {
  const inodes = new Set<string>();
  for (const f of ["net/tcp", "net/tcp6"]) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(proc, f), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      // local_address is HEXIP:HEXPORT; st 0A is LISTEN; the inode is the tenth column.
      if (c.length > 9 && c[3] === "0A" && parseInt(c[1].split(":")[1] ?? "", 16) === port && c[9] !== "0") inodes.add(c[9]);
    }
  }
  if (!inodes.size) return undefined;
  let pids: string[] = [];
  try {
    pids = fs.readdirSync(proc).filter((d) => /^\d+$/.test(d));
  } catch {
    return undefined;
  }
  for (const pid of pids) {
    let fds: string[];
    try {
      fds = fs.readdirSync(path.join(proc, pid, "fd"));
    } catch {
      continue; // another user's process
    }
    for (const fd of fds) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(path.join(proc, pid, "fd", fd)));
        if (m && inodes.has(m[1])) return Number(pid);
      } catch {}
    }
  }
  return undefined;
}

/** The port of a model server's URL when it is on this machine. */
function localPort(url: string): number | undefined {
  try {
    const u = new URL(url);
    if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(u.hostname)) return undefined;
    return Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  } catch {
    return undefined;
  }
}

export interface LlmProbeOpts {
  candidates: EngineCandidate[];
  intervalMs?: number;
  timeoutMs?: number;
  log: (s: string) => void;
}

/** A signature of this machine's network addresses: a change (Wi-Fi, VPN, a cable) triggers a probe. */
const netSig = () =>
  Object.entries(os.networkInterfaces())
    .flatMap(([n, as]) => (as ?? []).map((a) => `${n}=${a.address}`))
    .sort()
    .join(",");

export class LlmProbe {
  private found: ProbeResult[] = [];
  /** The process serving each found URL on this machine (its tree's GPU memory says whether a model is loaded). */
  private pids = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private netTimer?: NodeJS.Timeout;
  private last = "";
  private net = "";
  private busy = false;

  constructor(private o: LlmProbeOpts) {}

  /** Servers found by the last probe (empty when none). */
  servers(): ProbeResult[] {
    return this.found;
  }

  /** A server this worker found, by its id (the only ones it relays to). */
  candidate(id: string): EngineCandidate | undefined {
    return this.found.some((f) => f.id === id) ? this.o.candidates.find((c) => c.id === id) : undefined;
  }

  /** The process listening for a found server's URL, when it is local and the platform says. */
  pidOf(url: string): number | undefined {
    return this.pids.get(url);
  }

  start(): this {
    if (!this.o.candidates.length) return this;
    this.net = netSig();
    void this.tick(true);
    this.timer = setInterval(() => void this.tick(false), this.o.intervalMs ?? 60_000);
    this.timer.unref();
    this.netTimer = setInterval(() => {
      const n = netSig();
      if (n === this.net) return;
      this.net = n;
      void this.tick(false);
    }, 15_000);
    this.netTimer.unref();
    return this;
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.netTimer);
  }

  async tick(first = false) {
    if (this.busy) return;
    this.busy = true;
    try {
      const all = await Promise.all(this.o.candidates.map((c) => probeEngine(c, this.o.timeoutMs)));
      this.found = all.filter((s): s is ProbeResult => !!s);
      for (const s of this.found) {
        const port = localPort(s.url);
        const pid = port ? await listenerPid(port).catch(() => undefined) : undefined;
        if (pid) this.pids.set(s.url, pid);
        else this.pids.delete(s.url);
      }
      const desc = this.found.length
        ? this.found
            .map((s) => {
              const loaded = s.models.filter((m) => m.loaded).map((m) => m.id);
              const what = s.loadedBy === "gpu" ? (s.model ? `using ${s.model} when loaded` : s.models.length === 1 ? `using ${s.models[0].id} when loaded` : "which model is loaded isn't reported: pin one (llmModel)") : loaded.length ? `loaded: ${loaded.join(", ")}` : "none loaded";
              return `${s.id} at ${s.url} (${s.models.length} model(s), ${what})`;
            })
            .join("; ")
        : "none";
      if (first || desc !== this.last) this.o.log(`local model servers: ${desc}`);
      this.last = desc;
    } finally {
      this.busy = false;
    }
  }
}
