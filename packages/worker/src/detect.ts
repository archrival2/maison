import { exec } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emptyStandIn, type Capability, type OsFamily } from "@maison/shared";
import { builtinAdapters, detectAdapters, type Adapters, type InstallsConfig } from "./adapters.js";
import { fileStamp, KEPT_HOURS, keyOf, type KeptResults } from "@maison/shared/kept";

export function sh(cmd: string, timeoutMs = 15_000): Promise<{ code: number; out: string }> {
  // A Mac's stand-in for a program that isn't installed would open a window.
  if (process.platform === "darwin" && /^[\w.+-]+(\s|$)/.test(cmd) && emptyStandIn(`/usr/bin/${cmd.split(/\s/)[0]}`) && !onPath(cmd))
    return Promise.resolve({ code: 127, out: `${cmd.split(/\s/)[0]} is not installed` });
  return new Promise((resolve) => {
    exec(cmd, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as any).code ?? 1) : 0, out: `${stdout}${stderr ? "\n" + stderr : ""}${err?.killed ? "\ntimed out" : ""}`.trim() });
    });
  });
}

async function version(cmd: string): Promise<string | undefined> {
  const r = await sh(cmd);
  if (r.code !== 0) return undefined;
  return r.out.match(/\d+\.\d+(\.\d+)?([-.][\w.]+)?/)?.[0];
}

export function osFamily(): OsFamily {
  switch (process.platform) {
    case "darwin":
      return "macos";
    case "linux":
      return "linux";
    case "win32":
      return "windows";
    default:
      return "other";
  }
}

export async function osVersion(): Promise<string> {
  if (process.platform === "darwin") return (await sh("sw_vers -productVersion")).out || os.release();
  if (process.platform === "linux") {
    try {
      const rel = fs.readFileSync("/etc/os-release", "utf8");
      return rel.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? os.release();
    } catch {
      return os.release();
    }
  }
  return os.version?.() ? `${os.version()} (${os.release()})` : os.release();
}

export function diskFreeMB(dir: string): number {
  try {
    const s = fs.statfsSync(dir);
    return Math.round((s.bavail * s.bsize) / 1024 / 1024);
  } catch {
    return 0;
  }
}

/** Where a program named in a command is: the first word, looked up on PATH (with PATHEXT on Windows). */
export function onPath(cmd: string): string | undefined {
  const name = cmd.trim().match(/^"([^"]+)"|^(\S+)/)?.slice(1).find(Boolean);
  if (!name) return undefined;
  if (path.isAbsolute(name)) return fs.existsSync(name) ? name : undefined;
  const exts = process.platform === "win32" ? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")] : [""];
  for (const d of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean))
    for (const e of exts) {
      const f = path.join(d, name + e);
      try {
        if (fs.statSync(f).isFile() && !emptyStandIn(f)) return f;
      } catch {}
    }
  return undefined;
}

/**
 * What a command's answer depends on: the folders on PATH (installing a program changes its folder) and the program
 * it runs. A kept answer is used only while these look the same.
 */
export function commandStamp(cmd: string): string {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => `${d}=${fileStamp(d)}`).join("|");
  const exe = onPath(cmd);
  return `${dirs}#${exe ? `${exe}=${fileStamp(exe)}` : "none"}`;
}

/** sh, with each command's answer kept for a day while commandStamp is the same. */
export function keptSh(cache: KeptResults | undefined, o: { fresh?: boolean; oldest?: { at?: number } } = {}) {
  return async (cmd: string, timeoutMs?: number): Promise<{ code: number; out: string }> => {
    if (!cache) return sh(cmd, timeoutMs);
    const key = `sh:${keyOf(cmd)}`;
    const stamp = commandStamp(cmd);
    const k = o.fresh ? undefined : cache.kept<{ code: number; out: string }>(key, KEPT_HOURS, stamp);
    if (k) {
      if (o.oldest && (o.oldest.at === undefined || k.at < o.oldest.at)) o.oldest.at = k.at;
      return k.v;
    }
    const r = await sh(cmd, timeoutMs);
    // A command that timed out says nothing about the program: asked again next time.
    if (!(r.code !== 0 && /timed? ?out|ETIMEDOUT|SIGTERM/i.test(r.out))) cache.keep(key, r, stamp);
    return r;
  };
}

/**
 * git's version, and a capability per build adapter whose toolchain answers, then shell. With a cache, each
 * answer from the last day is used while PATH and the program look the same; `at` is the oldest one used.
 */
export async function detectCapabilities(adapters: Adapters = builtinAdapters(), o: { cache?: KeptResults; fresh?: boolean } & InstallsConfig = {}): Promise<{ caps: Capability[]; gitVersion?: string; at?: number }> {
  const oldest: { at?: number } = {};
  const run = keptSh(o.cache, { fresh: o.fresh, oldest });
  const g = await run("git --version");
  const gitVersion = g.code === 0 ? g.out.match(/\d+\.\d+(\.\d+)?([-.][\w.]+)?/)?.[0] : undefined;
  const caps = await detectAdapters(adapters, run, { ...o, now: sh });
  return { caps, gitVersion, ...(oldest.at !== undefined ? { at: oldest.at } : {}) };
}

// ---------------- facts ----------------

/**
 * A probe from worker.json: run `command`; the fact is the first capture group of `regex` (or the whole match)
 * in its output, or "true" when there is no regex and it exits 0. No match or a failure: no fact.
 */
export type Probe = { fact: string; command: string; regex?: string; timeoutSec?: number };

const FACT_NAME = /^[A-Za-z0-9][\w.+-]*$/;

export async function runProbes(probes: Probe[]): Promise<{ facts: Record<string, string>; notes: string[] }> {
  const facts: Record<string, string> = {};
  const notes: string[] = [];
  await Promise.all(
    probes.map(async (p) => {
      if (!p || typeof p.fact !== "string" || !FACT_NAME.test(p.fact) || typeof p.command !== "string") {
        notes.push(`probe ${JSON.stringify(p)} ignored: it needs a fact name (letters, digits, . _ + -) and a command`);
        return;
      }
      let re: RegExp | undefined;
      try {
        re = p.regex ? new RegExp(p.regex, "m") : undefined;
      } catch (e: any) {
        notes.push(`probe ${p.fact}: bad regex: ${e.message}`);
        return;
      }
      const r = await sh(p.command, Math.max(1, p.timeoutSec ?? 15) * 1000);
      if (!re) {
        if (r.code === 0) facts[p.fact.toLowerCase()] = "true";
        else notes.push(`probe ${p.fact}: exit ${r.code}, so no ${p.fact}`);
        return;
      }
      const m = r.out.match(re);
      if (m) facts[p.fact.toLowerCase()] = (m[1] ?? m[0]).trim();
      else notes.push(`probe ${p.fact}: no match for /${p.regex}/ (exit ${r.code}), so no ${p.fact}`);
    }),
  );
  return { facts, notes };
}

/** Is the file system under `dir` case-sensitive? (Linux usually; macOS and Windows usually not.) */
export function caseSensitive(dir: string): boolean | undefined {
  const f = path.join(dir, `.maison-CaseProbe-${process.pid}`);
  try {
    fs.writeFileSync(f, "");
    return !fs.existsSync(path.join(dir, `.maison-caseprobe-${process.pid}`));
  } catch {
    return undefined;
  } finally {
    fs.rmSync(f, { force: true });
  }
}

/** "yes", or "no: why" when no program's window could show on this machine. */
export function desktopFact(container: string): string {
  // Said outright (tests; a machine this can't tell about): "yes", or "no: why".
  if (process.env.MAISON_DESKTOP) return process.env.MAISON_DESKTOP;
  if (container) return "no: a container";
  if (process.platform !== "linux") return "yes";
  try {
    if (/microsoft/i.test(fs.readFileSync("/proc/version", "utf8"))) return "no: WSL; its desktop is the Windows host's";
  } catch {}
  const has = (dir: string, re: RegExp) => {
    try {
      return fs.readdirSync(dir).some((n) => re.test(n));
    } catch {
      return false;
    }
  };
  let wayland = false;
  try {
    wayland = fs.readdirSync("/run/user").some((u) => has(`/run/user/${u}`, /^wayland-\d+$/));
  } catch {}
  return has("/tmp/.X11-unix", /^X\d+$/) || wayland ? "yes" : "no: no X11 or Wayland session running";
}

/** Facts the worker measures about itself: git version, case-sensitive work dir, Windows long paths. */
export async function builtinFacts(workDir: string, gitVersion?: string): Promise<Record<string, string>> {
  const f: Record<string, string> = {};
  if (gitVersion) f.git = gitVersion;
  const cs = caseSensitive(workDir);
  if (cs !== undefined) f.casesensitive = String(cs);
  // A worker in a container says so: podman and docker each leave a file at the root.
  const container = process.env.MAISON_CONTAINER || (fs.existsSync("/run/.containerenv") ? "podman" : fs.existsSync("/.dockerenv") ? "docker" : "");
  if (container) f.container = container;
  // Whether a desktop could show a program's window here (desktop screenshots, through the per-user helper).
  f.desktop = desktopFact(container);
  if (process.platform === "win32") {
    const r = await sh('reg query "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem" /v LongPathsEnabled');
    f.longpaths = String(/LongPathsEnabled\s+REG_DWORD\s+0x1\b/.test(r.out));
  }
  return f;
}
