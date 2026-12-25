// User-level services the helper may start and stop, only those its user listed in helper.json
// (features.services.allow). A service runs detached in its own process group, with its output in
// <helper home>/logs/<name>.log, so it outlives a helper restart (an update); its pid is kept in services.json.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { insideFolder, LOG_CAPS, type HelperService, type HelperServiceState } from "@maison/shared";

type Entry = { pid?: number; since?: number; state: HelperServiceState["state"]; error?: string };

/** Windows: a program that the helper's settings name without a folder may be in the service's own, as Windows has it. */
export function programIn(cwd: string | undefined, name: string, platform: string = process.platform): string {
  if (platform !== "win32" || !cwd || /[\\/]/.test(name)) return name;
  return [name, `${name}.exe`].map((n) => path.join(cwd, n)).find((f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile()) ?? name;
}

export class Services {
  private state = new Map<string, Entry>();
  private stateFile: string;
  private logDir: string;

  constructor(
    home: string,
    private allow: () => Record<string, HelperService>,
    private folders: () => string[] | undefined,
    private log: (m: string) => void,
    private env: () => NodeJS.ProcessEnv = () => process.env,
  ) {
    this.stateFile = path.join(home, "services.json");
    this.logDir = path.join(home, "logs");
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as Record<string, { pid: number; since: number }>;
      // After a restart of the machine the same pid is another program, which must never be stopped.
      const booted = Date.now() - os.uptime() * 1000;
      for (const [k, v] of Object.entries(saved)) if (v.since > booted && alive(v.pid)) this.state.set(k, { pid: v.pid, since: v.since, state: "running" });
    } catch {}
  }

  private save() {
    const out: Record<string, { pid: number; since: number }> = {};
    for (const [k, v] of this.state) if (v.pid && (v.state === "running" || v.state === "starting")) out[k] = { pid: v.pid, since: v.since ?? Date.now() };
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(out, null, 2));
  }

  /** The state of every allowed service (refreshing pids that died). */
  async list(): Promise<HelperServiceState[]> {
    return Promise.all(Object.keys(this.allow()).map((n) => this.status(n)));
  }

  async status(name: string): Promise<HelperServiceState> {
    const def = this.allow()[name];
    const e = this.state.get(name);
    if (e?.pid && !alive(e.pid) && e.state !== "failed") {
      this.state.set(name, { state: "stopped", since: Date.now(), error: "it exited" });
      this.save();
    }
    const cur = this.state.get(name) ?? { state: "stopped" as const };
    let st = cur.state;
    // Answering without being ours: someone started it by hand. Reported, never stopped by the helper.
    if (st === "stopped" && def?.url && (await healthy(def))) st = "external";
    return { name, state: st, ...(cur.pid && (st === "running" || st === "starting") ? { pid: cur.pid } : {}), ...(def?.url ? { url: def.url } : {}), ...(cur.since ? { since: cur.since } : {}), ...(cur.error && st !== "running" ? { error: cur.error } : {}) };
  }

  private starts = new Map<string, Promise<{ ok: boolean; error?: string; service?: HelperServiceState }>>();

  /** Start an allowed service and wait until it answers (or fails, or the timeout passes). Asked twice, it starts once. */
  start(name: string) {
    const going = this.starts.get(name);
    if (going) return going;
    const p = this.begin(name).finally(() => this.starts.delete(name));
    this.starts.set(name, p);
    return p;
  }

  private async begin(name: string): Promise<{ ok: boolean; error?: string; service?: HelperServiceState }> {
    const def = this.allow()[name];
    if (!def) return { ok: false, error: `"${name}" is not an allowed service in helper.json` };
    const now = await this.status(name);
    if (now.state === "running" || now.state === "external") return { ok: true, service: now };
    if (now.state === "starting") return this.waitReady(name, def);
    const cwd = def.cwd ? path.resolve(def.cwd) : undefined;
    const folders = this.folders();
    if (folders?.length && cwd && !folders.some((f) => insideFolder(cwd, f))) return { ok: false, error: `${cwd} is outside the folders the services feature may use (features.services.folders)` };
    if (folders && !folders.length && cwd) return { ok: false, error: `features.services.folders is empty, so no folder may be used (${cwd})` };
    fs.mkdirSync(this.logDir, { recursive: true });
    const logFile = path.join(this.logDir, `${name}.log`);
    rotate(logFile);
    const out = fs.openSync(logFile, "a");
    let child;
    try {
      child = spawn(programIn(cwd, def.command[0]), def.command.slice(1), { cwd, env: { ...this.env(), ...(def.env ?? {}) }, detached: true, stdio: ["ignore", out, out], windowsHide: true });
    } catch (e: any) {
      fs.closeSync(out);
      this.state.set(name, { state: "failed", since: Date.now(), error: e.message });
      return { ok: false, error: `could not start ${name}: ${e.message}`, service: await this.status(name) };
    } finally {
      try {
        fs.closeSync(out);
      } catch {}
    }
    const spawnError = new Promise<string>((r) => child.once("error", (e) => r(e.message)));
    child.unref();
    const since = Date.now();
    this.state.set(name, { pid: child.pid, since, state: "starting" });
    this.save();
    this.log(`service ${name}: started (pid ${child.pid}), log ${logFile}`);
    const err = await Promise.race([spawnError, new Promise<undefined>((r) => setTimeout(() => r(undefined), 300))]);
    if (err) {
      this.state.set(name, { state: "failed", since, error: err });
      this.save();
      return { ok: false, error: `could not start ${name}: ${err}`, service: await this.status(name) };
    }
    return this.waitReady(name, def);
  }

  private async waitReady(name: string, def: HelperService): Promise<{ ok: boolean; error?: string; service?: HelperServiceState }> {
    const e = this.state.get(name)!;
    const deadline = (e.since ?? Date.now()) + (def.startTimeoutSec ?? 120) * 1000;
    for (;;) {
      if (e.pid && !alive(e.pid)) {
        const tail = lastLines(path.join(this.logDir, `${name}.log`), 5);
        this.state.set(name, { state: "failed", since: Date.now(), error: `exited while starting${tail ? `: ${tail}` : ""}` });
        this.save();
        return { ok: false, error: `${name} exited while starting${tail ? `; its log ends: ${tail}` : ""}`, service: await this.status(name) };
      }
      if (!def.url || (await healthy(def))) {
        this.state.set(name, { ...e, state: "running" });
        this.save();
        this.log(`service ${name}: running`);
        return { ok: true, service: await this.status(name) };
      }
      if (Date.now() > deadline) {
        await this.stop(name, true);
        this.state.set(name, { state: "failed", since: Date.now(), error: `did not answer at ${def.url} within ${def.startTimeoutSec ?? 120} s` });
        this.save();
        return { ok: false, error: `${name} did not answer at ${def.url}${def.healthPath ?? "/"} within ${def.startTimeoutSec ?? 120} s; stopped it`, service: await this.status(name) };
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  /** Stop a service this helper started (one started by hand is left alone). */
  async stop(name: string, own = false): Promise<{ ok: boolean; error?: string; service?: HelperServiceState }> {
    if (!this.allow()[name]) return { ok: false, error: `"${name}" is not an allowed service in helper.json` };
    const e = this.state.get(name);
    if (!e?.pid || !alive(e.pid)) {
      const s = await this.status(name);
      if (s.state === "external") return { ok: false, error: `${name} answers but was not started by this helper; left alone`, service: s };
      return { ok: true, service: s };
    }
    // A start that still waits for it finds it gone, and says so; a new one begins after that.
    const start = e.state === "starting" && !own ? this.starts.get(name) : undefined;
    killTree(e.pid);
    for (let i = 0; i < 50 && alive(e.pid); i++) await new Promise((r) => setTimeout(r, 100));
    if (alive(e.pid)) killTree(e.pid, true);
    await start;
    this.state.set(name, { state: "stopped", since: Date.now() });
    this.save();
    this.log(`service ${name}: stopped`);
    return { ok: true, service: await this.status(name) };
  }
}

export function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
}

function killTree(pid: number, hard = false) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", ...(hard ? ["/F"] : ["/F"])], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, hard ? "SIGKILL" : "SIGTERM"); // its process group (it was started detached)
  } catch {
    try {
      process.kill(pid, hard ? "SIGKILL" : "SIGTERM");
    } catch {}
  }
}

async function healthy(def: HelperService): Promise<boolean> {
  if (!def.url) return false;
  try {
    const r = await fetch(def.url.replace(/\/+$/, "") + (def.healthPath ?? "/"), { signal: AbortSignal.timeout(3000) });
    await r.arrayBuffer().catch(() => {});
    return r.ok;
  } catch {
    return false;
  }
}

function rotate(file: string) {
  try {
    if (fs.statSync(file).size > LOG_CAPS.helper) fs.renameSync(file, file + ".1");
  } catch {}
}

function lastLines(file: string, n: number): string {
  try {
    const fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, 4096));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    return buf.toString("utf8").trim().split(/\r?\n/).slice(-n).join(" | ").slice(-400);
  } catch {
    return "";
  }
}
