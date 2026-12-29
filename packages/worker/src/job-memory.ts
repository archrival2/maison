// How much memory each job's own programs use, from the list of programs that the worker samples anyway.
import fs from "node:fs";
import { command, jobGroups, jobObjectMemory, SHARED } from "./own-programs.js";
import { listPrograms, type Proc, type Snapshot } from "./procs.js";

export type JobUse = { mb: number; pids: number[] };
type About = { cmd: string; job?: string };

/** Programs whose name says nothing about what they run: .NET's and Java's build servers are among them. */
const HOST = /^(dotnet|msbuild|java)(\.exe)?$/i;
const SERVER = /\/nodemode:\d|VBCSCompiler|GradleDaemon|KotlinCompileDaemon|A-server\.jar/i;

/**
 * Each job's memory and programs. A program is the job's whose id its environment has (a build server gives what it
 * starts the environment of the job it works for), or that of its process group, or its starter's. Build servers
 * themselves serve every job and count for none.
 */
export function usesOf(procs: Map<number, Proc>, groups: { pid: number; job: string; pids?: Set<number> }[], about: Map<number, About>): Map<string, JobUse> {
  const jobs = new Set(groups.map((g) => g.job));
  const byGroup = new Map(groups.map((g) => [g.pid, g.job]));
  // Windows has no groups, but the programs known to be under each. Only those count: a program there keeps the number of
  // its starter for good, also once that is another program's.
  const seen = groups.some((g) => g.pids);
  const known = new Map(groups.flatMap((g) => [...(g.pids ?? [])].map((pid): [number, string] => [pid, g.job])));
  const found = new Map<number, string | undefined>();
  const jobOf = (pid: number): string | undefined => {
    if (found.has(pid)) return found.get(pid);
    found.set(pid, undefined); // (two programs that name each other as their starter)
    const p = procs.get(pid);
    const marked = about.get(pid)?.job;
    const job = marked && jobs.has(marked) ? marked : seen ? known.get(pid) : (byGroup.get(p?.pgid ?? pid) ?? (p && p.ppid > 1 ? jobOf(p.ppid) : undefined));
    found.set(pid, job);
    return job;
  };
  const out = new Map<string, JobUse>();
  for (const p of procs.values()) {
    if (p.memMB === undefined || p.pid === process.pid) continue;
    const job = jobOf(p.pid);
    if (!job || (HOST.test(p.name) ? SERVER.test(about.get(p.pid)?.cmd ?? "") : SHARED.test(p.name))) continue;
    const u = out.get(job) ?? { mb: 0, pids: [] };
    u.mb += p.memMB;
    u.pids.push(p.pid);
    out.set(job, u);
  }
  for (const u of out.values()) u.mb = Math.round(u.mb);
  return out;
}

/** The command line of each program, and the job in its environment (not on Windows, which doesn't show it). */
async function lookUp(procs: Proc[]): Promise<Map<number, About>> {
  const out = new Map<number, About>();
  const jobIn = (env: string) => /(?:^|[\0\s])MAISON_JOB_ID=(j-[0-9a-z]+)/.exec(env)?.[1];
  if (process.platform === "linux") {
    const read = (pid: number, what: string) => {
      try {
        return fs.readFileSync(`/proc/${pid}/${what}`, "utf8");
      } catch {
        return ""; // (another user's, or gone)
      }
    };
    for (const { pid } of procs) out.set(pid, { cmd: read(pid, "cmdline").replaceAll("\0", " "), job: jobIn(read(pid, "environ")) });
    return out;
  }
  if (process.platform === "win32") {
    const text = procs.length ? await command("powershell", ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter "Name='dotnet.exe' or Name='MSBuild.exe' or Name='java.exe'" | ForEach-Object { '{0} {1}' -f $_.ProcessId, ($_.CommandLine -replace '\\s+', ' ') }`]) : "";
    const cmds = new Map([...text.matchAll(/^(\d+) (.*?)\r?$/gm)].map((m) => [Number(m[1]), m[2]]));
    for (const { pid } of procs) out.set(pid, { cmd: cmds.get(pid) ?? "" });
    return out;
  }
  const ps = async (...args: string[]) => new Map(procs.length ? [...(await command("ps", [...args, "-p", procs.map((p) => p.pid).join(",")])).matchAll(/^\s*(\d+)\s(.*)$/gm)].map((m) => [Number(m[1]), m[2]]) : []);
  const [cmds, envs] = await Promise.all([ps("ww", "-o", "pid=,args="), ps("eww", "-o", "pid=,command=")]);
  for (const { pid } of procs) out.set(pid, { cmd: cmds.get(pid) ?? "", job: jobIn(envs.get(pid) ?? "") });
  return out;
}

/** The memory of the jobs running here. What a program is gets looked up once. */
export class JobMemory {
  last = new Map<string, JobUse>();
  private about = new Map<number, About & { is: string }>();
  constructor(private sampler: { latest(): Snapshot | undefined }) {}

  /** From a list of all programs. */
  async sample(procs: Map<number, Proc>): Promise<Map<string, JobUse>> {
    const groups = jobGroups(procs);
    if (!groups.length) return this.about.clear(), (this.last = new Map());
    // (A number is another's soon, and a shell becomes the program that it runs.)
    const is = (p: Proc) => `${p.name} ${p.ppid} ${p.at ?? ""}`;
    for (const [pid, a] of this.about) if (!procs.has(pid) || is(procs.get(pid)!) !== a.is) this.about.delete(pid);
    const fresh = [...procs.values()].filter((p) => !this.about.has(p.pid) && (process.platform !== "win32" || HOST.test(p.name)));
    for (const [pid, a] of await lookUp(fresh)) this.about.set(pid, { ...a, is: is(procs.get(pid)!) });
    return (this.last = usesOf(procs, groups, this.about));
  }

  /** Now, not at the last sample: memory goes in seconds. */
  async now(): Promise<Map<string, JobUse>> {
    if (process.platform !== "win32") return this.sample(new Map((await listPrograms()).map((p) => [p.pid, p])));
    // Windows takes seconds to list every program; what the job objects hold comes at once.
    const procs = this.sampler.latest()?.procs;
    const out = new Map<string, JobUse>();
    for (const [job, programs] of await jobObjectMemory()) {
      const own = programs.filter(({ pid }) => !SERVER.test(this.about.get(pid)?.cmd ?? "") && !SHARED.test(procs?.get(pid)?.name ?? ""));
      out.set(job, { mb: Math.round(own.reduce((n, p) => n + p.bytes, 0) / 1048576), pids: own.map((p) => p.pid) });
    }
    return out.size ? out : this.last;
  }
}
