// Per-process CPU and GPU use, so the worker can tell its own jobs' load from other programs' (placement
// rules: non-Maison load = what the processes outside Maison's own process trees use). One long-running sampler,
// never a process per heartbeat:
//   Windows  one PowerShell loop reading the performance counters Task Manager uses: "\Process(*)" (CPU, parent pid)
//            and "\GPU Engine(*)", "\GPU Process Memory(*)" (GPU use and dedicated GPU memory per process; nvidia-smi
//            reports per-process memory as N/A under WDDM).
//   Linux    /proc for CPU and parents; a long-running `nvidia-smi pmon -s um` for GPU use and memory per process.
//   macOS    `ps` for CPU and parents (GPU use per process needs privileges a worker doesn't have).
// Where a part isn't available (counters localized or missing, no NVIDIA GPU), the snapshot says so and the worker
// falls back to whole-machine numbers.
import fs from "node:fs";
import os from "node:os";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { spawnProgram, runProgram } from "./tools.js";
import { stopChild } from "@maison/shared";
import { DrmSampler } from "./gpuload.js";

export type Proc = { pid: number; ppid: number; name: string; /** Windows: when it started (ms), exactly as Win32_Process has it. */ at?: number; cpuPct?: number; gpuPct?: number; gpuMemMB?: number; /** Its process group (not on Windows). */ pgid?: number; /** The memory it holds. */ memMB?: number };
export type Snapshot = {
  at: number;
  procs: Map<number, Proc>;
  /** CPU per process (percent of the whole machine) is known. */
  cpu: boolean;
  /** GPU use per process (percent) is known. */
  gpu: boolean;
  /** GPU memory per process is known. */
  gpuMem: boolean;
  /** Windows: each display adapter's load, any vendor, by its LUID. */
  adapters?: { luid: string; utilPct: number; dedicatedMB: number; sharedMB: number }[];
  /** Linux: DRM devices' load (i915, xe, amdgpu...), from the clients the worker's user can see. */
  drm?: Map<string, { driver: string; utilPct: number; vramMB: number }>;
};

/** The pids of `root` and everything started from it (at any depth). */
export function treeOf(root: number, procs: Map<number, Proc>): Set<number> {
  const kids = new Map<number, number[]>();
  for (const p of procs.values()) if (p.pid !== p.ppid) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p.pid]);
  const out = new Set<number>([root]);
  const todo = [root];
  while (todo.length) for (const k of kids.get(todo.pop()!) ?? []) if (!out.has(k)) out.add(k), todo.push(k);
  return out;
}

/** What processes outside `ours` use: CPU (% of the machine), GPU (%), GPU memory (MB), and the top users. */
/**
 * A process of a guest worker's VM on this machine: WSL's (vmmem, vmmemWSL on Windows), a container machine's on
 * the Mac (Podman's krunkit, vfkit or QEMU and its network proxy; Docker's virtualization service), a Hyper-V VM's.
 */
export function isGuestVm(name: string, kinds: ("wsl" | "container" | "vm")[], platform: NodeJS.Platform = process.platform): boolean {
  const n = name.toLowerCase().replace(/\.exe$/, "");
  if (platform === "win32") return (kinds.includes("wsl") || kinds.includes("vm") || kinds.includes("container")) && /^(vmmem|vmmemwsl|vmwp)$/.test(n);
  if (platform === "darwin") return kinds.includes("container") || kinds.includes("vm") ? /^(krunkit|vfkit|qemu-system-[\w-]+|gvproxy|com\.apple\.virtualization\.virtualmachine|com\.docker\.virtualization)$/.test(n) : false;
  return false;
}

export function othersLoad(s: Snapshot, ours: Set<number>) {
  let cpu = 0;
  let gpu = 0;
  let gpuMem = 0;
  let oursGpuMem = 0;
  const users: { pid: number; name: string; cpuPct: number; gpuPct: number }[] = [];
  for (const p of s.procs.values()) {
    if (ours.has(p.pid)) {
      oursGpuMem += p.gpuMemMB ?? 0;
      continue;
    }
    cpu += p.cpuPct ?? 0;
    gpu += p.gpuPct ?? 0;
    gpuMem += p.gpuMemMB ?? 0;
    if ((p.cpuPct ?? 0) >= 5 || (p.gpuPct ?? 0) >= 5) users.push({ pid: p.pid, name: p.name, cpuPct: p.cpuPct ?? 0, gpuPct: p.gpuPct ?? 0 });
  }
  return { cpuPct: Math.min(100, cpu), gpuPct: Math.min(100, gpu), gpuMemMB: gpuMem, oursGpuMemMB: oursGpuMem, users };
}

/** The Windows sampler: prints one block per sample (P pid ppid cpu name / T pid start / W pid bytes / G pid engtype util / M pid bytes / E). */
/**
 * Windows: a job object for each step of a job, in which Windows itself keeps what the step started, also when its starter
 * is long gone. Requests come on stdin ("add <pid>", "left <pid>", "mem <pid>", "drop <pid>") and are answered beside the samples
 * ("J <op> <pid> <answer>", on a line of its own also in the middle of another one). A program that wants out of a job object may leave it, or some would not start at all.
 */
const WINDOWS_JOBS = `
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Threading;
public static class MaisonJobs {
  [DllImport("kernel32", CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);
  [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j, int c, byte[] b, int n);
  [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr j, int c, IntPtr b, int n, IntPtr r);
  [DllImport("kernel32", SetLastError=true)] static extern IntPtr OpenProcess(uint a, bool i, int pid);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  static Dictionary<int, IntPtr> jobs = new Dictionary<int, IntPtr>();
  static void Drop(int pid) { if (jobs.ContainsKey(pid)) { CloseHandle(jobs[pid]); jobs.Remove(pid); } }
  static string Add(int pid) {
    Drop(pid);
    IntPtr p = OpenProcess(0x0101, false, pid); // PROCESS_SET_QUOTA, PROCESS_TERMINATE
    if (p == IntPtr.Zero) return "error " + Marshal.GetLastWin32Error();
    IntPtr j = CreateJobObjectW(IntPtr.Zero, null);
    byte[] b = new byte[IntPtr.Size == 8 ? 144 : 112]; // JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    b[17] = 8; // LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK (0x800)
    bool ok = SetInformationJobObject(j, 9, b, b.Length) && AssignProcessToJobObject(j, p);
    int e = Marshal.GetLastWin32Error();
    CloseHandle(p);
    if (!ok) { CloseHandle(j); return "error " + e; }
    jobs[pid] = j;
    return "ok";
  }
  static string Left(int pid) {
    if (!jobs.ContainsKey(pid)) return "none";
    int n = 8 + 4096 * IntPtr.Size; // JOBOBJECT_BASIC_PROCESS_ID_LIST
    IntPtr b = Marshal.AllocHGlobal(n);
    try {
      if (!QueryInformationJobObject(jobs[pid], 3, b, n, IntPtr.Zero)) return "error " + Marshal.GetLastWin32Error();
      List<string> s = new List<string>();
      for (int i = 0; i < Marshal.ReadInt32(b, 4); i++) s.Add(Marshal.ReadIntPtr(b, 8 + i * IntPtr.Size).ToString());
      return "ok " + string.Join(",", s.ToArray());
    } finally { Marshal.FreeHGlobal(b); }
  }
  static string Mem(int pid) {
    string l = Left(pid);
    if (!l.StartsWith("ok ")) return l;
    List<string> s = new List<string>();
    foreach (string id in l.Substring(3).Split(','))
      try { using (System.Diagnostics.Process p = System.Diagnostics.Process.GetProcessById(int.Parse(id))) s.Add(id + ":" + p.WorkingSet64); } catch { }
    return "ok " + string.Join(",", s.ToArray());
  }
  static void Say(string l) { Console.Out.Write("\\n" + l + "\\n"); Console.Out.Flush(); }
  public static void Start() {
    Say("J ready");
    Thread t = new Thread(delegate() {
      string l;
      while ((l = Console.In.ReadLine()) != null) {
        string[] a = l.Split(' '); int pid = int.Parse(a[1]); string r = "ok";
        if (a[0] == "add") r = Add(pid); else if (a[0] == "left") r = Left(pid); else if (a[0] == "mem") r = Mem(pid); else Drop(pid);
        Say("J " + a[0] + " " + pid + " " + r);
      }
      Environment.Exit(0); // the worker is gone
    });
    t.IsBackground = true; t.Start();
  }
}
'@
[MaisonJobs]::Start()
`;

export const WINDOWS_SCRIPT = (intervalSec: number, jobs = true) => `
$ErrorActionPreference = 'SilentlyContinue'
${jobs ? WINDOWS_JOBS : ""}$paths = '\\Process(*)\\ID Process', '\\Process(*)\\Creating Process ID', '\\Process(*)\\% Processor Time', '\\Process(*)\\Elapsed Time', '\\Process(*)\\Working Set - Private', '\\GPU Engine(*)\\Utilization Percentage', '\\GPU Process Memory(*)\\Dedicated Usage', '\\GPU Adapter Memory(*)\\Dedicated Usage', '\\GPU Adapter Memory(*)\\Shared Usage'
while ($true) {
  $s = (Get-Counter -Counter $paths -ErrorAction SilentlyContinue).CounterSamples
  $p = @{}
  foreach ($x in $s) {
    $path = $x.Path.ToLowerInvariant()
    if ($path -match '\\\\process\\((.+)\\)\\\\(.+)$') {
      $i = $matches[1]; $c = $matches[2]
      if (-not $p.ContainsKey($i)) { $p[$i] = @{ id = -1; pp = 0; cpu = 0; at = 0; ws = 0 } }
      if ($c -eq 'id process') { $p[$i].id = [int]$x.RawValue } elseif ($c -eq 'creating process id') { $p[$i].pp = [int]$x.RawValue } elseif ($c -eq 'elapsed time') { $p[$i].at = [math]::Floor($x.RawValue / 10000) - 11644473600000 } elseif ($c -eq 'working set - private') { $p[$i].ws = $x.RawValue } else { $p[$i].cpu = $x.CookedValue }
    } elseif ($path -match 'pid_(\\d+)_luid_(0x[0-9a-f]+_0x[0-9a-f]+)_.*engtype_([a-z0-9]+)\\)\\\\utilization') {
      if ($x.CookedValue -gt 0.1) { "G $($matches[1]) $($matches[3]) $([math]::Round($x.CookedValue, 1)) $($matches[2])" }
    } elseif ($path -match 'gpu adapter memory\\(luid_(0x[0-9a-f]+_0x[0-9a-f]+)_phys_\\d+\\)\\\\(dedicated|shared) usage') {
      "$(if ($matches[2] -eq 'dedicated') { 'D' } else { 'S' }) $($matches[1]) $($x.RawValue)"
    } elseif ($path -match 'pid_(\\d+)_.*\\\\dedicated usage') {
      if ($x.RawValue -gt 0) { "M $($matches[1]) $($x.RawValue)" }
    }
  }
  foreach ($k in $p.Keys) { $v = $p[$k]; if ($v.id -gt 0) { "P $($v.id) $($v.pp) $([math]::Round($v.cpu, 1)) $($k -replace '#\\d+$', '')"; "T $($v.id) $($v.at)"; "W $($v.id) $($v.ws)" } }
  'E'
  [Console]::Out.Flush()
  Start-Sleep -Seconds ${intervalSec}
}
`;

/** Parse one Windows sample block (lines between E markers). */
export function parseWindowsBlock(lines: string[], cores = os.cpus().length): Snapshot {
  const procs = new Map<number, Proc>();
  const eng = new Map<number, Map<string, number>>();
  const mem = new Map<number, number>();
  // Per adapter (LUID), any vendor: each engine type's use summed over processes; memory in use.
  const ad = new Map<string, { types: Map<string, number>; dedicatedMB: number; sharedMB: number }>();
  const adapter = (luid: string) => ad.get(luid) ?? (ad.set(luid, { types: new Map(), dedicatedMB: 0, sharedMB: 0 }), ad.get(luid)!);
  for (const l of lines) {
    const t = l.trim().split(" ");
    if (t[0] === "P" && t.length >= 4) {
      const pid = Number(t[1]);
      procs.set(pid, { pid, ppid: Number(t[2]), cpuPct: Number(t[3]) / Math.max(1, cores), name: t.slice(4).join(" ") || `pid ${pid}` });
    } else if (t[0] === "T" && t.length === 3) {
      const p = procs.get(Number(t[1]));
      if (p) p.at = Number(t[2]);
    } else if (t[0] === "W" && t.length === 3) {
      const p = procs.get(Number(t[1]));
      if (p) p.memMB = Number(t[2]) / 1048576;
    } else if (t[0] === "G" && (t.length === 4 || t.length === 5)) {
      const m = eng.get(Number(t[1])) ?? new Map<string, number>();
      m.set(t[2], (m.get(t[2]) ?? 0) + Number(t[3]));
      eng.set(Number(t[1]), m);
      if (t[4]) {
        const a = adapter(t[4]);
        a.types.set(t[2], (a.types.get(t[2]) ?? 0) + Number(t[3]));
      }
    } else if ((t[0] === "D" || t[0] === "S") && t.length === 3) {
      const a = adapter(t[1]);
      if (t[0] === "D") a.dedicatedMB += Number(t[2]) / 1048576;
      else a.sharedMB += Number(t[2]) / 1048576;
    } else if (t[0] === "M" && t.length === 3) mem.set(Number(t[1]), (mem.get(Number(t[1])) ?? 0) + Number(t[2]) / 1048576);
  }
  // A process's GPU use is its busiest engine type (as Task Manager shows it), copying aside.
  for (const [pid, m] of eng) {
    const p = procs.get(pid) ?? { pid, ppid: 0, name: `pid ${pid}` };
    p.gpuPct = Math.max(0, ...[...m].filter(([k]) => k !== "copy").map(([, v]) => v));
    procs.set(pid, p);
  }
  for (const [pid, mb] of mem) {
    const p = procs.get(pid) ?? { pid, ppid: 0, name: `pid ${pid}` };
    p.gpuMemMB = Math.round(mb);
    procs.set(pid, p);
  }
  // Counters missing or under localized names: say what is unknown rather than report zero.
  const cpu = [...procs.values()].filter((p) => p.cpuPct !== undefined).length > 5;
  const adapters = [...ad].map(([luid, a]) => ({
    luid,
    utilPct: Math.min(100, Math.max(0, ...[...a.types].filter(([k]) => k !== "copy").map(([, v]) => v))),
    dedicatedMB: Math.round(a.dedicatedMB),
    sharedMB: Math.round(a.sharedMB),
  }));
  return { at: Date.now(), procs, cpu, gpu: eng.size > 0 || mem.size > 0, gpuMem: mem.size > 0, ...(adapters.length ? { adapters } : {}) };
}

/**
 * nvidia-smi pmon lines: a header ("# gpu pid type sm mem enc dec ... fb ... command") names the columns; each row
 * is one process on one GPU. Returns pid -> { sm %, fb MB, name }; "-" counts as 0.
 */
export function parsePmon(lines: string[]): Map<number, { gpuPct: number; gpuMemMB: number; name: string }> {
  let cols: string[] = [];
  const out = new Map<number, { gpuPct: number; gpuMemMB: number; name: string }>();
  for (const l of lines) {
    if (l.startsWith("#")) {
      const c = l.replace(/^#\s*/, "").trim().split(/\s+/);
      if (c.includes("pid")) cols = c;
      continue;
    }
    const v = l.trim().split(/\s+/);
    if (!cols.length || v.length < cols.length - 1) continue;
    const get = (k: string) => v[cols.indexOf(k)];
    const pid = Number(get("pid"));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const n = (s: string | undefined) => (s && /^\d+(\.\d+)?$/.test(s) ? Number(s) : 0);
    const prev = out.get(pid);
    out.set(pid, { gpuPct: (prev?.gpuPct ?? 0) + n(get("sm")), gpuMemMB: (prev?.gpuMemMB ?? 0) + n(get("fb")), name: v.slice(cols.indexOf("command")).join(" ") || `pid ${pid}` });
  }
  return out;
}

let pageKB: number | undefined;
/** macOS and Linux: every program now, with its memory; Linux with its CPU time (ticks), macOS with its CPU use. */
export async function listPrograms(): Promise<(Proc & { ticks?: number })[]> {
  const out: (Proc & { ticks?: number })[] = [];
  if (process.platform === "linux") {
    try {
      pageKB ??= Number(execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8", windowsHide: true })) / 1024;
    } catch {
      pageKB = 4;
    }
    for (const n of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x)))
      try {
        const st = fs.readFileSync(`/proc/${n}/stat`, "utf8");
        const f = st.slice(st.lastIndexOf(")") + 2).split(" ");
        out.push({ pid: Number(n), ppid: Number(f[1]), pgid: Number(f[2]), name: st.slice(st.indexOf("(") + 1, st.lastIndexOf(")")), ticks: Number(f[11]) + Number(f[12]), memMB: (Number(f[21]) * pageKB) / 1024 });
      } catch {}
    return out;
  }
  const r = await runProgram("ps", ["-A", "-o", "pid=,ppid=,pgid=,rss=,%cpu=,comm="], 10_000);
  for (const l of r.out.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/.exec(l);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), memMB: Number(m[4]) / 1024, cpuPct: Number(m[5]) / os.cpus().length, name: m[6].split("/").pop() ?? m[6] });
  }
  return out;
}

export class ProcSampler {
  private snap?: Snapshot;
  private child?: ChildProcess;
  /** Windows: who waits for an answer about a job object, in the order asked; undefined until PowerShell can answer. */
  private asked?: { what: string; res: (answer?: string) => void }[];
  /** Windows: the last PowerShell ended before it could answer. The next one only samples: an antivirus may refuse the rest. */
  private noJobs = false;
  private pmon?: ChildProcess;
  /** pmon printed its header: GPU use per process is really known (a failed start leaves this false). */
  private pmonUp = false;
  /** By GPU and pid: pmon prints a line per GPU, and a process may use two. */
  private pmonRows = new Map<string, { pid: number; gpuPct: number; gpuMemMB: number; name: string; at: number }>();
  private timer?: NodeJS.Timeout;
  private prevTicks = new Map<number, number>();
  private prevAt = 0;
  private stopped = false;
  private listeners: ((s: Snapshot) => void)[] = [];

  /** Linux DRM client statistics; off with MAISON_GPU_LOAD=nvidia (tests: a developer's GPU stays out). */
  private drm?: DrmSampler;
  constructor(private o: { intervalSec?: number; smi?: string; windowsCounters?: boolean; log?: (l: string) => void; procRoot?: string } = {}) {
    if (process.platform === "linux" && process.env.MAISON_GPU_LOAD !== "nvidia") this.drm = new DrmSampler(o.procRoot);
  }

  private get interval() {
    return this.o.intervalSec ?? 5;
  }

  start(): this {
    if (this.o.windowsCounters ?? (process.platform === "win32" && !process.env.MAISON_NVIDIA_SMI)) this.startWindows(0);
    else {
      this.startPmon(0);
      this.timer = setInterval(() => void this.sampleUnix(), this.interval * 1000);
      this.timer.unref();
      void this.sampleUnix();
    }
    return this;
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    stopChild(this.child);
    stopChild(this.pmon);
  }

  /** Windows: ask about the job object of the step started as `pid` (WINDOWS_JOBS); undefined when there is no answer. */
  jobObject(op: "add" | "left" | "mem" | "drop", pid: number): Promise<string | undefined> {
    const { asked, child } = this;
    if (!asked) return Promise.resolve(undefined);
    return new Promise((res) => {
      setTimeout(res, 3000, undefined).unref();
      asked.push({ what: `${op} ${pid}`, res });
      child!.stdin!.write(`${op} ${pid}\n`);
    });
  }

  onSample(f: (s: Snapshot) => void) {
    this.listeners.push(f);
  }

  /** The latest snapshot, if it is recent (three intervals). */
  latest(): Snapshot | undefined {
    return this.snap && Date.now() - this.snap.at < 3 * this.interval * 1000 + 5000 ? this.snap : undefined;
  }

  private emit(s: Snapshot) {
    this.snap = s;
    for (const f of this.listeners) f(s);
  }

  private startWindows(attempt: number) {
    if (this.stopped) return;
    let p: ChildProcess;
    try {
      // As -EncodedCommand (UTF-16LE, base64): a script fed on stdin (-Command -) is read line by line, and
      // PowerShell 5.1 ended at once without running the loop (seen on both Windows workers).
      const encoded = Buffer.from(WINDOWS_SCRIPT(this.interval, !this.noJobs), "utf16le").toString("base64");
      p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      return;
    }
    this.child = p;
    p.stdin!.on("error", () => {}); // (its exit says so)
    let buf = "";
    let block: string[] = [];
    p.stdout!.setEncoding("utf8");
    p.stdout!.on("data", (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line === "E") {
          this.emit(parseWindowsBlock(block));
          block = [];
        } else if (line === "J ready") this.asked = [];
        else if (line.startsWith("J ")) {
          const [, op, pid, ...answer] = line.split(" ");
          const i = this.asked?.findIndex((a) => a.what === `${op} ${pid}`) ?? -1;
          for (const a of this.asked?.splice(0, i + 1) ?? []) a.res(a.what === `${op} ${pid}` ? answer.join(" ") : undefined);
        }
        else if (line) block.push(line);
      }
    });
    p.on("exit", (code) => {
      this.noJobs = !this.asked;
      this.asked = undefined;
      if (this.stopped) return;
      if (attempt === 0) this.o.log?.(`process sampler (performance counters) exited (code ${code}); trying again every 30 s`);
      setTimeout(() => this.startWindows(attempt + 1), 30_000).unref();
    });
  }

  private startPmon(attempt: number) {
    if (this.stopped) return;
    const exe = this.o.smi ?? process.env.MAISON_NVIDIA_SMI ?? "nvidia-smi";
    let p: ChildProcess;
    try {
      p = spawnProgram(exe, ["pmon", "-s", "um", "-d", String(this.interval)], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return;
    }
    this.pmon = p;
    let buf = "";
    let header = "";
    p.on("error", () => {});
    p.stdout!.setEncoding("utf8");
    p.stdout!.on("data", (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.startsWith("#")) {
          if (line.includes("pid")) (header = line), (this.pmonUp = true);
          continue;
        }
        for (const [pid, v] of parsePmon([header, line])) this.pmonRows.set(`${line.trim().split(/\s+/)[0]} ${pid}`, { pid, ...v, at: Date.now() });
      }
    });
    p.on("exit", () => {
      this.pmon = undefined;
      this.pmonUp = false;
      if (this.stopped) return;
      // No NVIDIA GPU (or no pmon): try again now and then; without it GPU use per process is unknown.
      setTimeout(() => this.startPmon(attempt + 1), attempt < 5 ? 10_000 : 300_000).unref();
    });
  }

  private async sampleUnix() {
    const procs = new Map<number, Proc>();
    const now = Date.now();
    const dt = this.prevAt ? (now - this.prevAt) / 1000 : 0;
    let cpu = false;
    const list = await listPrograms();
    if (process.platform === "linux") {
      const hz = 100;
      for (const { ticks = 0, ...p } of list) {
        const prev = this.prevTicks.get(p.pid);
        procs.set(p.pid, { ...p, ...(dt && prev !== undefined ? { cpuPct: (100 * (ticks - prev)) / hz / dt / os.cpus().length } : {}) });
      }
      this.prevTicks = new Map(list.map((p) => [p.pid, p.ticks ?? 0]));
      cpu = dt > 0;
    } else {
      for (const p of list) procs.set(p.pid, p);
      cpu = procs.size > 0;
    }
    this.prevAt = now;
    const fresh = now - 3 * this.interval * 1000 - 2000;
    const pmonPids = new Set<number>();
    for (const [key, v] of this.pmonRows) {
      if (v.at < fresh) {
        this.pmonRows.delete(key);
        continue;
      }
      const p = procs.get(v.pid) ?? { pid: v.pid, ppid: 0, name: v.name };
      procs.set(v.pid, { ...p, gpuPct: Math.min(100, (p.gpuPct ?? 0) + v.gpuPct), gpuMemMB: (p.gpuMemMB ?? 0) + v.gpuMemMB });
      pmonPids.add(v.pid);
    }
    // Other vendors' GPU use per process (and NVIDIA's open driver too), from DRM client statistics; added to
    // what pmon said for the same process (a process may use two GPUs).
    let drm: ReturnType<DrmSampler["sample"]> | undefined;
    if (process.platform === "linux" && this.drm) {
      drm = this.drm.sample(now);
      for (const [pid, v] of drm.procs) {
        const p = procs.get(pid);
        if (!p) continue;
        const pmon = pmonPids.has(pid);
        procs.set(pid, { ...p, gpuPct: Math.min(100, (pmon ? (p.gpuPct ?? 0) : 0) + v.gpuPct), gpuMemMB: (pmon ? (p.gpuMemMB ?? 0) : 0) + v.gpuMemMB });
      }
    }
    const gpu = (!!this.pmon && this.pmonUp) || !!drm?.any;
    this.emit({ at: now, procs, cpu, gpu, gpuMem: gpu, ...(drm?.any ? { drm: drm.devices } : {}) });
  }
}
