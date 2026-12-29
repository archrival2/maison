// The programs this worker has started: written down, ended with their job or with the worker, and what a job leaves
// running is found and ended.
import { execFile, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { writeSecretJson } from "@maison/shared";
import type { Proc, ProcSampler } from "./procs.js";

/**
 * Commands running now, each a process group of its own (on Windows a tree): job steps and checks. They end with the
 * worker, also when it exits before a stopped one has: its job runs elsewhere by then. A worker that is killed can't
 * do that, so job steps are written down too, and the next start ends them (endLeftGroups).
 */
type Group = {
  pid: number;
  at: number;
  job?: string;
  stopping?: boolean;
  /** Its command is over and nothing of it is left in its process group (the number may be another's by now). */
  gone?: boolean;
  /** Windows, which has no process groups: the programs seen under it. */
  seen: Known;
};
/** Programs by number, which is soon used again: when each started, and until when it surely was there. */
type Known = Map<number, { at: number; last: number }>;
const groups = new Map<number, Group>();
let jobObject: ProcSampler["jobObject"] = async () => undefined;
/** Windows: keep each step's programs in a job object, through the sampler's PowerShell. */
export const useJobObjects = (s: ProcSampler) => void (jobObject = s.jobObject.bind(s));
let groupsFile: string | undefined;

function noteGroups() {
  if (!groupsFile) return;
  try {
    writeSecretJson(groupsFile, [...groups.values()].filter((g) => g.job && !g.gone).map(({ seen, ...g }) => g));
  } catch {} // (a full disk: only the clean-up after a crash is missed)
}

const endGroup = ({ pid }: Group, signal: "SIGTERM" | "SIGKILL" = "SIGKILL") => {
  if (process.platform === "win32") return void spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
  try {
    process.kill(-pid, signal);
  } catch {}
};

/** Count a command that was started detached as this worker's own, until it ends. */
export function ownGroup(p: ChildProcess, job?: string) {
  const pid = p.pid;
  if (!pid) return;
  groups.set(pid, { pid, at: Date.now(), seen: new Map([[pid, { at: Date.now() - 100, last: Infinity }]]), ...(job ? { job } : {}) });
  if (job) noteGroups();
  if (job) void jobObject("add", pid);
  // One being stopped stays: what it started may still be there (killTree ends that). So does a job's step, for what it
  // left running, until its job ends (endJob).
  p.once("exit", () => {
    const g = groups.get(pid);
    if (!g || g.stopping) return;
    if (!job) return forget(pid);
    g.seen.get(pid)!.last = Date.now();
    g.gone = !inUse(pid);
    noteGroups();
  });
}
const inUse = (pid: number) => {
  try {
    return process.kill(-pid, 0);
  } catch (e: any) {
    return e.code === "EPERM";
  }
};
/** Windows: which programs run under each step now (index.ts samples them), as one's starter may be gone by the job's end. */
export function sawPrograms(procs: Map<number, Proc>) {
  if (process.platform !== "win32") return;
  const all = [...procs.values()].flatMap((p) => (p.at ? [{ pid: p.pid, ppid: p.ppid, at: p.at }] : []));
  const last = Math.max(...all.map((p) => p.at)); // (the sample is at least as new as its newest program)
  for (const g of groups.values()) if (g.job) for (const p of fromJob(all, g.seen)) g.seen.set(p.pid, { at: p.at, last });
}

/**
 * Windows: which of these programs are known ones, or were started by one, at any depth. A number alone says nothing:
 * the start times decide whose it was, as a program's starter may be gone and its number another's.
 */
export function fromJob<P extends { pid: number; ppid: number; at: number }>(all: P[], known: Known): P[] {
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const ours = new Set(all.filter((p) => Math.abs(p.at - (known.get(p.pid)?.at ?? -Infinity)) <= 2));
  for (let n = -1; n !== ours.size; ) {
    n = ours.size;
    for (const p of all) {
      const parent = byPid.get(p.ppid);
      const was = known.get(p.ppid);
      if ((parent && ours.has(parent) && parent.at <= p.at) || (was && was.at <= p.at && p.at <= was.last)) ours.add(p);
    }
  }
  return [...ours];
}

/**
 * Programs that serve every job of the account and end by themselves when idle, or hold containers: build servers,
 * compiler caches, adb, Podman's. Another job may be using them now.
 */
export const SHARED = /\/nodemode:\d|VBCSCompiler|mspdbsrv|GradleDaemon|KotlinCompileDaemon|sccache|\bbazel\b|A-server\.jar|watchman|\badb\b|podman|conmon|catatonit|aardvark-dns|rootlessport|slirp4netns|\bpasta\b|krunkit|vfkit|gvproxy|qemu-system/i;

/** Whether a job has started a command here. */
export const hasSteps = (job: string) => [...groups.values()].some((g) => g.job === job);
/**
 * The steps of the jobs running here; on Windows with the programs seen under each. Elsewhere without those whose group
 * is empty: the number may be another program's by now.
 */
export const jobGroups = (procs: Map<number, Proc>) =>
  [...groups.values()].flatMap((g) => (g.job && (process.platform === "win32" || !(g.gone ||= !inUse(g.pid))) ? [{ pid: g.pid, job: g.job, ...(process.platform === "win32" ? { pids: new Set([...(g.gone ? [] : [g.pid]), ...[...g.seen].filter(([pid, k]) => Math.abs((procs.get(pid)?.at ?? -Infinity) - k.at) <= 2).map(([pid]) => pid)]) } : {}) }] : []));

/** Windows: the programs in each job's job objects and their memory, now. Empty when there is no answer. */
export async function jobObjectMemory(): Promise<Map<string, { pid: number; bytes: number }[]>> {
  const out = new Map<string, { pid: number; bytes: number }[]>();
  await Promise.all(
    [...groups.values()].map(async (g) => {
      const a = g.job && !g.gone ? await jobObject("mem", g.pid) : undefined;
      if (a?.startsWith("ok ")) out.set(g.job!, [...(out.get(g.job!) ?? []), ...a.slice(3).split(",").filter(Boolean).map((x) => ({ pid: Number(x.split(":")[0]), bytes: Number(x.split(":")[1]) }))]);
    }),
  );
  return out;
}

/** End a job's programs at once, without asking them: the machine is running out of memory. */
export async function endNow(job: string, pids: number[]) {
  if (process.platform === "win32") {
    const steps = [...groups.values()].filter((g) => g.job === job && !g.gone).map((g) => g.pid);
    // (/T goes by the starter's number alone, which may have been another program's: only for the steps themselves.)
    const kill = (these: number[], ...how: string[]) => (these.length ? command("taskkill", ["/F", ...how, ...these.flatMap((p) => ["/pid", String(p)])]) : undefined);
    return void (await Promise.all([kill(steps, "/T"), kill(pids.filter((p) => !steps.includes(p)))]));
  }
  for (const g of groups.values()) if (g.job === job && !g.gone) endGroup(g);
  for (const pid of pids)
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
}

/** Without those programs, and without what they started: a build server's children may be at another job's work. */
export function notShared<P extends { pid: number; ppid: number; cmd: string }>(left: P[], all: P[]): P[] {
  const byPid = new Map(all.map((p) => [p.pid, p]));
  return left.filter((p) => {
    const line = new Set<P>();
    // (Process 1 of a container can be Podman's: every program without a starter is under it.)
    for (let q: P | undefined = p; q && q.pid !== 1 && q.pid !== process.pid && !line.has(q); q = byPid.get(q.ppid)) line.add(q);
    return ![...line].some((q) => SHARED.test(q.cmd));
  });
}

export const command = (exe: string, args: string[]) => new Promise<string>((res) => execFile(exe, args, { encoding: "utf8", timeout: 10_000, maxBuffer: 64e6, windowsHide: true, env: { ...process.env, LC_ALL: "C" } }, (_e, out) => res(out ?? "")));

/**
 * What a job left running: on macOS and Linux, programs that carry its id (MAISON_JOB_ID), and those in a step's process
 * group whose variables can't be seen; so a script keeps one by starting it without that variable. On Windows, those in a
 * step's job object, and by who started whom: without job objects, one whose starter ended between two samples is missed.
 */
async function leftOver(mine: Group[], job: string): Promise<{ pid: number; cmd: string }[]> {
  if (process.platform === "win32") {
    const out = await command("powershell", ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $(if ($_.CommandLine) { $_.CommandLine -replace '\\s+', ' ' } else { $_.Name }) }`]);
    const all = [...out.matchAll(/^(\d+) (\d+) (\d+) (.*?)\r?$/gm)].map((m) => ({ pid: +m[1], ppid: +m[2], at: +m[3], cmd: m[4] }));
    const inObject = new Set((await Promise.all(mine.map((g) => jobObject("left", g.pid)))).flatMap((a) => (a?.startsWith("ok ") ? a.slice(3).split(",").map(Number) : [])));
    return notShared([...new Set([...mine.flatMap((g) => fromJob(all, g.seen)), ...all.filter((p) => inObject.has(p.pid))])], all).filter((p) => !/\bconhost\.exe\b/i.test(p.cmd));
  }
  const ps = (...args: string[]) => command("ps", args);
  const pids = new Set(
    [...(await ps("axeww", "-o", "pid=,pgid=,command=")).matchAll(/^\s*(\d+)\s+(\d+)\s(.*)$/gm)]
      .filter(([, pid, pgid, text]) => {
        const g = mine.find((x) => x.pid === +pgid);
        return +pid !== process.pid && !g?.stopping && (text.split(" ").includes(`MAISON_JOB_ID=${job}`) || (!!g && !g.gone && !/ PATH=/.test(text)));
      })
      .map((m) => +m[1]),
  );
  if (!pids.size) return [];
  const all = [...(await ps("axww", "-o", "pid=,ppid=,stat=,args=")).matchAll(/^\s*(\d+)\s+(\d+)\s+([^Z\s]\S*)\s+(.*)$/gm)].map((m) => ({ pid: +m[1], ppid: +m[2], cmd: m[4] }));
  return notShared(all.filter((p) => pids.has(p.pid)), all);
}

/** A job has ended: end what it left running, and say what that was. */
export async function endJob(job: string, say: (l: string) => void) {
  const mine = [...groups.values()].filter((g) => g.job === job);
  if (!mine.length) return;
  try {
    // (Most are only just ending by themselves.)
    if (!(await leftOver(mine, job)).length) return;
    await sleep(500);
    const left = await leftOver(mine, job);
    if (!left.length) return;
    const shown = left.slice(0, 5).map((p) => `${p.cmd.slice(0, 150)} (process ${p.pid})`);
    say(`the job left ${left.length === 1 ? "a program" : `${left.length} programs`} running; ended: ${shown.join("; ")}${left.length > shown.length ? "; ..." : ""}`);
    const pids = left.map((p) => String(p.pid));
    if (process.platform === "win32") return void (await command("taskkill", ["/F", ...pids.flatMap((p) => ["/pid", p])]));
    await command("/bin/sh", ["-c", 'exec 2>/dev/null; for p; do kill -s TERM $p; done; for i in 1 2 3 4 5 6 7 8 9 10; do on=; for p; do kill -0 $p && on=1; done; [ $on ] || exit 0; sleep 0.2; done; for p; do kill -s KILL $p; done', "sh", ...pids]);
  } finally {
    for (const g of mine) if (!g.stopping) forget(g.pid);
  }
}
const forget = (pid: number) => {
  const g = groups.get(pid);
  groups.delete(pid);
  if (g?.job) noteGroups();
  if (g?.job) void jobObject("drop", pid);
};
process.on("exit", () => {
  for (const g of groups.values()) if (!g.gone) endGroup(g);
});

/**
 * End what a worker that was killed left running: the process groups it wrote down. Only those that are surely its own:
 * the first process started when it was written down, or one of them carries the job's id in its environment.
 */
export function endLeftGroups(file: string, log: (l: string) => void) {
  let left: Group[] = [];
  try {
    left = JSON.parse(fs.readFileSync(file, "utf8")).filter((g: any) => Number.isSafeInteger(g?.pid) && g.pid > 1 && typeof g.job === "string");
  } catch {}
  groupsFile = file;
  const run = (cmd: string, ...args: string[]) => spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, timeout: 20_000, env: { ...process.env, LC_ALL: "C" } }).stdout ?? "";
  for (const g of left) {
    const near = (started: string) => Math.abs(Date.parse(started) - g.at) < 3000;
    let own: boolean;
    if (process.platform === "win32") own = near(run("powershell", "-NoProfile", "-Command", `(Get-Process -Id ${g.pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToString("o")`).trim());
    else {
      const members = run("ps", "-A", "-o", "pid=,pgid=,lstart=").split("\n").map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)).filter((m) => m && Number(m[2]) === g.pid);
      own = members.some((m) => (Number(m![1]) === g.pid && near(m![3])) || run("ps", "eww", "-o", "command=", "-p", m![1]).split(/\s/).includes(`MAISON_JOB_ID=${g.job}`));
    }
    if (!own) continue;
    log(`${g.job} was still running here from before this start: ended`);
    endGroup(g);
  }
  noteGroups();
}

/** Stop a process and what it started. */
export function killTree(p: ChildProcess) {
  const pid = p.pid;
  if (!pid) return;
  const g: Group = groups.get(pid) ?? { pid, at: 0, seen: new Map() };
  if (process.platform === "win32") return endGroup(g);
  g.stopping = true;
  endGroup(g, "SIGTERM");
  setTimeout(() => {
    endGroup(g);
    forget(pid);
  }, 5000).unref();
}
