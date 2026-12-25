// Maison on Windows runs from a scheduled task, not a service: a service that runs as a user needs that user's
// password, a task doesn't. The task starts `<entry> service run`, which is this file: it runs the program itself
// (`<entry> run`) as its child and does what a service manager would. It gives the program its environment, keeps what
// it prints before its own log starts, starts it again when it ends, and stops it in order when asked. The task has two
// triggers: Windows starting, and every minute, which does nothing while it runs.
//
// Whoever may write in the data folder may stop it: a file there holds it stopped. A named pipe exists while it runs,
// which anyone sees in Windows' own list of pipes. Nothing connects to it: Windows would refuse whoever started setup
// without administrator rights.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import nodePath from "node:path";
import { stopChild } from "./child.js";
import { LOG_CAPS, rotateIfOver } from "./config.js";

export type TaskRole = "coordinator" | "worker";
export const taskName = (role: TaskRole) => `maison-${role}`;
const pipeOf = (name: string) => (process.platform === "win32" ? `\\\\.\\pipe\\${name}` : nodePath.join(os.tmpdir(), `${name}.sock`));

// ------------------------------------------------------------------------------------------ the environment

/** %VAR% expanded from env (names in any letter case, as Windows does); an unknown one is left as it is. */
export function expandWin(s: string, env: NodeJS.ProcessEnv): string {
  const lower = new Map(Object.entries(env).map(([k, v]) => [k.toLowerCase(), v]));
  return s.replace(/%([^%;]+)%/g, (m, k: string) => lower.get(k.toLowerCase()) ?? m);
}

/** A value from `reg query KEY /v NAME`: the text after its type, or undefined. */
export function regValue(stdout: string, name: string): string | undefined {
  const m = new RegExp(`^\\s*${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.*?)\\s*$`, "im").exec(stdout);
  return m ? m[1] : undefined;
}

/** The system's and this user's Path from the registry, unexpanded. Either is undefined when it can't be read. */
export function readWindowsPath(run: (cmd: string, args: string[]) => { status: number | null; stdout: string }): { system?: string; user?: string } {
  const q = (key: string) => {
    const r = run("reg.exe", ["query", key, "/v", "Path"]);
    return r.status === 0 ? regValue(r.stdout, "Path") : undefined;
  };
  return { system: q("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"), user: q("HKCU\\Environment") };
}

/**
 * The PATH and DOTNET_ROOT the worker runs with on Windows: the system Path, then the user's own (where rustup, a
 * per-user dotnet, and user-scope winget and npm shims go), then the per-user toolchain folders whether they exist yet
 * or not, all expanded. Undefined without the system Path, so a registry that couldn't be read changes nothing.
 */
export function windowsToolchainEnv(raw: { system?: string; user?: string } | undefined, home: string, exists: (p: string) => boolean = fs.existsSync, env: NodeJS.ProcessEnv = process.env): { path: string[]; dotnetRoot?: string } | undefined {
  if (!raw?.system?.trim()) return undefined;
  const W = nodePath.win32;
  const e = { USERPROFILE: home, ...env };
  const parts = (v?: string) => (v ? expandWin(v, e).split(";").map((d) => d.trim()).filter(Boolean) : []);
  const own = [W.join(home, ".dotnet"), W.join(home, ".dotnet", "tools"), W.join(home, ".cargo", "bin")];
  const seen = new Set<string>();
  const path = [...parts(raw.system), ...parts(raw.user), ...own].filter((d) => {
    const k = d.replace(/\\+$/, "").toLowerCase();
    return seen.has(k) ? false : (seen.add(k), true);
  });
  const dotnetRoot = env.DOTNET_ROOT || (exists(W.join(home, ".dotnet")) ? W.join(home, ".dotnet") : undefined);
  return { path, ...(dotnetRoot ? { dotnetRoot } : {}) };
}

/** What the program gets. Read each time it starts, so a tool installed since is found after a restart. */
export function taskEnv(role: TaskRole, data: string, o: { env?: NodeJS.ProcessEnv; node?: string; home?: string; raw?: { system?: string; user?: string }; exists?: (p: string) => boolean } = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env) };
  const tc = role === "worker" ? windowsToolchainEnv(o.raw, o.home ?? os.homedir(), o.exists, env) : undefined;
  if (tc) {
    // Windows' own name for it is Path; two spellings in one environment would leave it to chance which one counts.
    for (const k of Object.keys(env)) if (k.toLowerCase() === "path") delete env[k];
    env.PATH = [nodePath.win32.dirname(o.node ?? process.execPath), ...tc.path].filter((d, i, a) => a.findIndex((x) => x.toLowerCase() === d.toLowerCase()) === i).join(";");
    if (tc.dotnetRoot) env.DOTNET_ROOT = tc.dotnetRoot;
  }
  return { ...env, MAISON_HOME: data, MAISON_LOG_FILE: nodePath.join(data, "logs", `${role}.log`), MAISON_SERVICE: "1" };
}

// ------------------------------------------------------------------------------------------ holding it stopped

const holdFile = (data: string, role: TaskRole) => nodePath.join(data, "service", `${role}.hold`);
/** Stops it, and keeps the every-minute trigger from starting it, for as long as the program that says so runs. */
export function hold(data: string, role: TaskRole): void {
  fs.mkdirSync(nodePath.dirname(holdFile(data, role)), { recursive: true });
  fs.writeFileSync(holdFile(data, role), String(process.pid));
}
export const release = (data: string, role: TaskRole) => fs.rmSync(holdFile(data, role), { force: true });
/** Not after its holder ended, or from before Windows last started, when the number may be another program's. */
export function held(data: string, role: TaskRole): boolean {
  try {
    const f = holdFile(data, role);
    const pid = Number(fs.readFileSync(f, "utf8"));
    if (!(pid > 0) || fs.statSync(f).mtimeMs < Date.now() - os.uptime() * 1000) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// ------------------------------------------------------------------------------------------ the task's program

export interface TaskOptions {
  role: TaskRole;
  data: string;
  /** The program's entry; it runs as `node <entry> run`. */
  entry: string;
  /** The pipe's name; the task's by default (tests use their own). */
  name?: string;
  env?: NodeJS.ProcessEnv;
  restartMs?: number;
  /** How long the program may take to stop before it is ended. */
  stopMs?: number;
}

/** Runs the program until it is told to stop. Resolves with the task's exit code. */
export async function runTask(o: TaskOptions): Promise<number> {
  const logs = nodePath.join(o.data, "logs");
  if (held(o.data, o.role) || !fs.existsSync(nodePath.join(o.data, "config"))) return 0; // the next minute looks again
  fs.mkdirSync(logs, { recursive: true });
  const log = nodePath.join(logs, `${o.role}.service.log`);
  const note = (s: string) => {
    try {
      fs.appendFileSync(log, `${new Date().toISOString()} ${s}\n`);
    } catch {}
  };
  let child: ChildProcess | undefined;
  let stopping = false;
  let wake = () => {};
  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(watch);
    wake();
    if (!child) return;
    if (child.connected) child.send("stop", () => {});
    setTimeout(() => {
      note(`it didn't stop within ${(o.stopMs ?? 20_000) / 1000} s, so it was ended`);
      if (process.platform === "win32" && child?.pid) spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else stopChild(child, "SIGKILL");
    }, o.stopMs ?? 20_000).unref();
  };

  const watch = setInterval(() => (held(o.data, o.role) ? stop() : undefined), 500);
  const server = net.createServer((s) => s.destroy());
  const pipe = pipeOf(o.name ?? taskName(o.role));
  if (taskRuns(o.name ?? taskName(o.role))) return clearInterval(watch), 0;
  await new Promise<void>((resolve) => {
    server.once("error", (e) => (note(`nobody can tell that it runs: ${e.message}`), resolve()));
    server.listen(pipe, resolve);
  });

  if (held(o.data, o.role)) stop(); // since it was looked at above
  while (!stopping) {
    rotateIfOver(log, LOG_CAPS.wrapper);
    const out = fs.openSync(log, "a");
    const env = o.env ?? taskEnv(o.role, o.data, { raw: readWindowsPath((c, a) => spawnSync(c, a, { encoding: "utf8", windowsHide: true })) });
    child = spawn(process.execPath, [o.entry, "run"], { cwd: o.data, env, windowsHide: true, stdio: ["ignore", out, out, "ipc"] });
    fs.closeSync(out);
    const code = await new Promise<number | string>((resolve) => {
      child!.on("error", (e) => resolve(e.message));
      child!.on("exit", (c, sig) => resolve(c ?? sig ?? "?"));
    });
    child = undefined;
    if (stopping) break;
    note(`${o.role} ended (${code}); starting it again`);
    await new Promise<void>((r) => {
      const t = setTimeout(r, o.restartMs ?? 10_000);
      wake = () => (clearTimeout(t), r());
    });
  }
  await new Promise((r) => server.close(r));
  return 0;
}

/** Whether the task's program runs, whoever asks. */
export function taskRuns(name: string): boolean {
  try {
    return process.platform === "win32" ? fs.readdirSync("\\\\.\\pipe\\").includes(name) : fs.existsSync(pipeOf(name));
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Stops it and waits until it has, then holds it until `release`, or this program's end. Throws when it wouldn't stop. */
export async function stopTask(role: TaskRole, data: string, name = taskName(role), waitMs = 45_000): Promise<void> {
  hold(data, role);
  for (const until = Date.now() + waitMs; taskRuns(name); await sleep(200)) if (Date.now() > until) throw new Error(`${name} didn't stop within ${waitMs / 1000} seconds`);
}

/** Starts the task now, not at its next minute. */
export function startTask(name: string, run = spawnSync): void {
  const r = run("schtasks.exe", ["/run", "/tn", name], { encoding: "utf8", windowsHide: true });
  if (r.error || r.status !== 0) throw new Error(`Windows didn't start the task ${name}: ${String(r.stderr || r.stdout || r.error?.message).trim()}`);
}

/** Stops it and starts it again, with the program as it is on the disk now. `between` runs while it is stopped. */
export async function restartTask(role: TaskRole, data: string, name = taskName(role), between?: () => void): Promise<void> {
  try {
    await stopTask(role, data, name);
    between?.();
  } finally {
    release(data, role);
  }
  // Windows ignores the first try when it hasn't noticed yet that the last run ended.
  for (let i = 0; i < 10; i++) {
    startTask(name);
    for (let j = 0; j < 10; j++) if ((await sleep(200), taskRuns(name))) return;
  }
  throw new Error(`Windows was asked to start ${name}, and it doesn't run`);
}

/** `<entry> service run|stop|restart --data FOLDER`: for the task itself and for the programs that manage it. */
export async function serviceCommand(role: TaskRole, args: string[]): Promise<number> {
  const at = args.indexOf("--data");
  const data = at >= 0 ? args[at + 1] : process.env.MAISON_HOME;
  try {
    if (!data) throw new Error("--data FOLDER is missing");
    if (args[0] === "run") return await runTask({ role, data, entry: process.argv[1]! });
    if (args[0] === "stop") return await stopTask(role, data), 0;
    if (args[0] === "restart") return await restartTask(role, data), 0;
    throw new Error("the actions are run, stop and restart");
  } catch (e) {
    console.error(`maison ${role} service: ${(e as Error).message}`);
    return 1;
  }
}

/** For the program itself: stops when the task's program says so, or when that has gone. */
export function onTaskStop(shutdown: (why: string) => void): void {
  if (process.env.MAISON_SERVICE !== "1" || !process.send) return;
  delete process.env.MAISON_SERVICE;
  process.on("message", (m) => (m === "stop" ? shutdown("stop") : undefined));
  process.on("disconnect", () => shutdown("the task ended"));
}
