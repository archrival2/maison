// Tool installs, found and checked as the tool definitions (plugins/tools/...) say: every install on
// PATH and in the usual folders, plus those the worker's config adds by path, each with its version, a build
// fingerprint and the capabilities its probes proved by running it (as this account: LocalSystem for the Windows
// service). Nothing here knows any particular tool.
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { emptyStandIn, defRegex, expand, globPaths, type Definitions, type Loaded, type ToolDef, type ToolInstall, toolEnv } from "@maison/shared";
import { NOT_NOW } from "./oci.js";
import { killTree, ownGroup } from "./own-programs.js";
import { probeService } from "./service.js";
import { shippedFile } from "@maison/shared";
import { fileStamp, keptLabel, keyOf, KEPT_HOURS, KeptResults } from "@maison/shared/kept";

/** worker.json "tools": installs added by path, e.g. { "blender": [{ "path": "D:\\\\b54\\\\blender.exe", "name": "blender@nightly" }] }. */
export type ToolInstallConfig = { path: string; name?: string; preferred?: boolean };

type CachedCap = { ok: boolean; detail?: string; provides?: string; at: number };
/**
 * Results of tool probes, kept in the machine's file of kept results (@maison/shared's KeptResults) across
 * restarts. A capability probe with cacheHours (a real build) is kept that long, keyed by the install's path and
 * build and the capability's definition. The version and inventory runs, and the capabilities that proved true, are
 * kept for a day while the program's file looks the same. A refusal is checked again each time.
 */
export class ProbeCache extends KeptResults {
  static key(def: Loaded<ToolDef>, inst: ToolInstall, cap: string): string {
    return crypto.createHash("sha256").update(JSON.stringify([def.name, inst.path, inst.fingerprint, cap, def.capabilities[cap], programHash(inst.path)])).digest("hex").slice(0, 24);
  }
  get(key: string, hours: number): CachedCap | undefined {
    const k = this.kept<Omit<CachedCap, "at">>(`cap:${key}`, hours);
    return k ? { ...k.v, at: k.at } : undefined;
  }
  set(key: string, v: CachedCap): void {
    const { at: _at, ...rest } = v;
    this.keep(`cap:${key}`, rest);
  }
  /** Forgets the tool probes and the toolchains' versions: kept GPUs, benchmarks and prerequisites stay. */
  clearTools(): void {
    this.clear("cap:");
    this.clear("run:");
    this.clear("sh:");
  }
}

/** A program's run, kept while its file looks the same: the version and inventory probes. */
async function keptRun(cache: ProbeCache | undefined, exe: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv, ok: (r: RunResult) => boolean): Promise<RunResult & { at?: number }> {
  const stamp = cache ? fileStamp(exe) : "";
  const key = `run:${keyOf(exe, args)}`;
  if (cache && stamp) {
    const k = cache.kept<{ code: number | null; out: string }>(key, KEPT_HOURS, stamp);
    if (k) return { ...k.v, ms: 0, at: k.at };
  }
  const r = await runProgram(exe, args, timeoutMs, undefined, env);
  if (cache && stamp && ok(r)) cache.keep(key, { code: r.code, out: r.out }, stamp);
  return r;
}
export type ToolsConfig = {
  tools?: Record<string, ToolInstallConfig[]>;
  /** Look on PATH and in the usual folders (default true); false: only the installs listed in "tools". */
  findTools?: boolean;
  /** Run the capability probes (default true); without them no capability (e.g. GPU rendering) is reported. */
  probeCapabilities?: boolean;
};

export type RunResult = { code: number | null; out: string; ms: number; timedOut?: boolean };

/**
 * Start a program without a shell. A Windows batch wrapper (.cmd/.bat: some tools install one) can only start under
 * cmd.exe: its arguments are quoted for it, and refused if cmd could read them as anything but text.
 */
export function spawnProgram(exe: string, args: string[], opts: SpawnOptions = {}): ChildProcess {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(exe)) {
    for (const a of [exe, ...args]) if (/["%!\r\n^]/.test(a)) throw new Error(`can't pass ${JSON.stringify(a)} to the batch file ${exe}`);
    return spawn([exe, ...args].map((a) => `"${a}"`).join(" "), { windowsHide: true, ...opts, shell: true });
  }
  return spawn(exe, args, { windowsHide: true, ...opts });
}

/**
 * A program that ships with Maison changes with Maison, not with its version (oci, apple: the tool's version is the
 * tools they drive): its content is part of a kept result's key, so an update probes it again (a fixed dmg check
 * kept the old refusal for a week).
 */
const programHashes = new Map<string, string>();
export function programHash(p: string): string {
  if (!/\.m?js$/i.test(p) || path.resolve(path.dirname(p)) !== path.dirname(maisonProgram("x"))) return "";
  let h = programHashes.get(p);
  if (h === undefined) {
    try {
      h = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").slice(0, 16);
    } catch {
      h = "";
    }
    programHashes.set(p, h);
  }
  return h;
}

/** A program that ships with the worker (find.maison), as a path. */
export function maisonProgram(name: string): string {
  return shippedFile(`lib/worker/${name}`, () => path.join(path.dirname(fileURLToPath(import.meta.url)), name));
}

/** A program to start and its first arguments: a script that ships with Maison runs with the worker's own runtime. */
export function programArgs(exe: string, args: string[]): [string, string[]] {
  return /\.m?js$/i.test(exe) ? [process.execPath, [exe, ...args]] : [exe, args];
}

/** Run a program without a shell; stdout and stderr together, at most 2 MB kept. */
export async function runProgram(exe0: string, args0: string[], timeoutMs: number, cwd?: string, env?: NodeJS.ProcessEnv): Promise<RunResult> {
  // A program that ships with the worker runs inside it for probes (starting another runtime for each would slow
  // every worker's start, Windows' most); jobs still start it as a program of its own.
  if (/\.m?js$/i.test(exe0) && path.resolve(path.dirname(exe0)) === path.dirname(maisonProgram("x"))) {
    const t = performance.now();
    try {
      const m = (await import(pathToFileURL(exe0).href)) as { run?: (argv: string[]) => { code: number; out: string } | Promise<{ code: number; out: string }> };
      if (m.run) {
        const r = await m.run(args0);
        return { code: r.code, out: r.out, ms: performance.now() - t };
      }
    } catch (e: any) {
      return { code: 1, out: e.message, ms: performance.now() - t };
    }
  }
  return spawned(exe0, args0, timeoutMs, cwd, env);
}

function spawned(exe0: string, args0: string[], timeoutMs: number, cwd?: string, env?: NodeJS.ProcessEnv): Promise<RunResult> {
  const [exe, args] = programArgs(exe0, args0);
  const t0 = performance.now();
  return new Promise((resolve) => {
    let out = "";
    let p;
    try {
      // (detached: a process group of its own, so everything it starts can be ended with it)
      p = spawnProgram(exe, args, { stdio: ["ignore", "pipe", "pipe"], cwd, detached: process.platform !== "win32", ...(env ? { env } : {}) });
    } catch (e: any) {
      resolve({ code: 127, out: e.message, ms: 0 });
      return;
    }
    const add = (d: Buffer) => {
      if (out.length < 2_000_000) out += d.toString();
    };
    p.stdout!.on("data", add);
    p.stderr!.on("data", add);
    ownGroup(p);
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      out += `\n(killed after ${Math.round(timeoutMs / 1000)} s)`;
      killTree(p);
    }, timeoutMs);
    p.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: 127, out: `${out}\n${e.message}`, ms: performance.now() - t0 });
    });
    // Not only on "close": a program it left behind can hold its output for ever. It gets 2 s to drain.
    const done = (code: number | null) => {
      clearTimeout(t);
      resolve({ code, out, ms: performance.now() - t0, ...(timedOut ? { timedOut } : {}) });
    };
    p.on("exit", (code) => setTimeout(() => done(code), 2000).unref());
    p.on("close", done);
  });
}

/** Every file called `name` on PATH (with PATHEXT on Windows). */
export function onPath(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const exts = process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT").toLowerCase().split(";").filter(Boolean)] : [""];
  const out: string[] = [];
  for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try {
        if (fs.statSync(p).isFile() && !emptyStandIn(p)) out.push(p);
      } catch {}
    }
  }
  return out;
}

const osKey = (): "windows" | "macos" | "linux" => (process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux");

export function realKey(p: string): string {
  let r = p;
  try {
    r = fs.realpathSync(p);
  } catch {}
  return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
}

/** The named groups of a match as "a, b" (or the first group, or the whole match). */
function details(m: RegExpMatchArray): string {
  const g = Object.values(m.groups ?? {}).filter(Boolean);
  return (g.length ? g.join(", ") : (m[1] ?? m[0])).trim().slice(0, 300);
}

/** At most n characters, cut after the last whole sentence that fits, else at a word with "…". */
export function clip(s: string, n = 200): string {
  if (s.length <= n) return s;
  const head = s.slice(0, n);
  const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (end > n / 3) return head.slice(0, end + 1);
  const sp = head.lastIndexOf(" ");
  return `${head.slice(0, sp > n / 3 ? sp : n).trimEnd()}…`;
}

/** Why a probe's output doesn't count: the definition's explain pattern, else the last line that looks like an error. */
function whyNot(out: string, explain: string | undefined, code: number | null): string {
  if (explain) {
    const m = out.match(defRegex(explain, "m"));
    // The tool's own reason, as it said it.
    if (m) return clip((m[1] ?? m[0]).trim());
  }
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const err = [...lines].reverse().find((l) => /error|fail|out of memory|not found|denied/i.test(l));
  return `${code === 0 ? "the output did not show it working" : `exit code ${code}`}${err ? `: ${clip(err)}` : ""}`;
}

/** At a worker's start: costly probes run until this time, and `checks` names the ones left for later. */
export type Later = { until: number; checks: string[] };

/** Version, fingerprint and capabilities of one install; undefined (with a note) when it doesn't run. */
export async function probeInstall(def: Loaded<ToolDef>, exe: string, o: { name?: string; preferred?: boolean; custom?: boolean; probeCapabilities?: boolean; tmp?: string; log?: (l: string) => void; env?: NodeJS.ProcessEnv; cache?: ProbeCache; later?: Later }): Promise<ToolInstall | undefined> {
  const env = toolEnv(def, o.env ?? process.env, exe);
  const log = o.log ?? (() => {});
  const tmp = o.tmp ?? os.tmpdir();
  const vars = { tool: exe, def: def.dir, tmp };
  if (!def.version) return undefined;
  const v = await keptRun(o.cache, exe, expand(def.version.args, vars), def.version.timeoutSec * 1000, env, (r) => defRegex(def.version!.match, "m").test(r.out));
  const vm = v.out.match(defRegex(def.version.match, "m"));
  const version = vm?.groups?.version ?? vm?.[1];
  if (!version) {
    log(`${def.name}: ${exe} did not report a version (${whyNot(v.out, undefined, v.code)})`);
    return undefined;
  }
  // A long build identity (a configuration line) is shortened to a hash of it.
  const fp = def.version.fingerprint
    .map((re) => v.out.match(defRegex(re, "m")))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => {
      const g = Object.values(m.groups ?? {}).filter(Boolean);
      const d = (g.length ? g.join(", ") : (m[1] ?? m[0])).trim();
      return d.length > 40 ? crypto.createHash("sha256").update(d).digest("hex").slice(0, 12) : d;
    });
  const inst: ToolInstall = {
    tool: def.name,
    name: o.name ?? `${def.name}@${version}`,
    path: exe,
    version,
    fingerprint: [version, ...fp].join("+"),
    ...(o.preferred ? { preferred: true } : {}),
    ...(o.custom ? { custom: true } : {}),
    caps: {},
  };
  log(`${def.name}: ${inst.name} at ${exe} (fingerprint ${inst.fingerprint}${v.at !== undefined ? `; ${keptLabel(v.at)}` : ""})`);
  if (o.probeCapabilities === false) return inst;
  // What the install was built with: capabilities it doesn't list aren't tried.
  const inv = def.inventory ? await keptRun(o.cache, exe, expand(def.inventory.args, vars), def.inventory.timeoutSec * 1000, env, (r) => r.code === 0) : undefined;
  const absent: string[] = [];
  for (const [cap, c] of Object.entries(def.capabilities)) {
    if (c.listed && inv && !defRegex(c.listed, "m").test(inv.out)) {
      inst.caps[cap] = { ok: false, detail: c.unlisted ?? "not built in" };
      absent.push(cap);
      continue;
    }
    // A probe with cacheHours is kept that long; any other for a day, while the program's file looks the same.
    // Refusals are kept too (a costly build that fails on this machine isn't repeated at every start), except a
    // probe that was stopped for taking too long, or that ended with NOT_NOW: that says nothing about the program.
    const stamp = o.cache && !c.cacheHours ? fileStamp(exe) : "";
    const key = o.cache && (c.cacheHours || stamp) ? ProbeCache.key(def, inst, cap) + (c.cacheHours ? "" : `:${stamp}`) : "";
    const kept = key ? o.cache!.get(key, c.cacheHours ?? KEPT_HOURS) : undefined;
    if (kept) {
      inst.caps[cap] = { ok: kept.ok, ...(kept.detail ? { detail: kept.detail } : {}) };
      if (kept.ok && kept.provides) (inst.provides ??= {})[c.provides!] = kept.provides;
      log(`${def.name}: ${inst.name} ${cap}: ${kept.ok ? "ok" : "REFUSED"}: ${kept.detail ?? ""} (probed ${new Date(kept.at).toISOString().slice(0, 16)}Z, kept: ${keptLabel(kept.at)})`);
      continue;
    }
    // A costly one may take minutes the first time: what isn't done in time waits until the worker is in the pool.
    const left = c.cacheHours && o.later ? o.later.until - Date.now() : Infinity;
    const postpone = () => {
      inst.caps[cap] = { ok: false, detail: "still being checked" };
      o.later!.checks.push(`${inst.name} ${cap}`);
    };
    if (left <= 0) {
      postpone();
      continue;
    }
    // copy: the probe gets its own copy of a folder of the definition (a project the tool writes into).
    let copy: string | undefined;
    if (c.copy) {
      try {
        fs.mkdirSync(tmp, { recursive: true });
        copy = fs.mkdtempSync(path.join(tmp, `${def.name}-${cap}-`));
        fs.cpSync(path.join(def.dir, c.copy), copy, { recursive: true });
      } catch (e: any) {
        // (a full disk) Not kept: it is checked again at the next look.
        if (copy) fs.rmSync(copy, { recursive: true, force: true });
        inst.caps[cap] = { ok: false, detail: `couldn't be checked: ${e.message}` };
        continue;
      }
    }
    const r = await runProgram(exe, expand(c.args, copy ? { ...vars, copy } : vars), Math.min(c.timeoutSec * 1000, left), copy ?? tmp, env);
    if (copy)
      try {
        fs.rmSync(copy, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    if (r.timedOut && left < c.timeoutSec * 1000) {
      postpone();
      continue;
    }
    const m = r.out.match(defRegex(c.expect, "m"));
    inst.caps[cap] = m ? { ok: true, detail: details(m) } : { ok: false, detail: whyNot(r.out, c.explain, r.code) };
    if (m && c.provides) (inst.provides ??= {})[c.provides] = m.groups?.version ?? "true";
    if (key && r.code !== NOT_NOW && (c.cacheHours || m || (r.code !== null && !r.timedOut))) o.cache!.set(key, { ok: !!m, detail: inst.caps[cap].detail, ...(m && c.provides ? { provides: inst.provides![c.provides] } : {}), at: Date.now() });
    log(`${def.name}: ${inst.name} ${cap} (${c.description}): ${m ? "ok" : "REFUSED"}: ${inst.caps[cap].detail} (${(r.ms / 1000).toFixed(1)} s)`);
  }
  if (absent.length) log(`${def.name}: ${inst.name} not built with: ${absent.join(", ")}`);
  return inst;
}

/** A service tool: at its default port on this machine, and at the URLs worker.json's tools gives. */
export async function findServices(def: Loaded<ToolDef>, cfg: ToolsConfig, log: (l: string) => void): Promise<ToolInstall[]> {
  const urls: ToolInstallConfig[] = [...(cfg.tools?.[def.name] ?? []).map((c) => ({ ...c, path: c.path.replace(/\/+$/, "") }))];
  if (cfg.findTools !== false && def.service!.probeByDefault && !urls.some((u) => u.path === `http://127.0.0.1:${def.service!.port}`)) urls.push({ path: `http://127.0.0.1:${def.service!.port}` });
  const found: ToolInstall[] = [];
  for (const u of urls) {
    const i = await probeService(def, u.path, { name: u.name, preferred: u.preferred, custom: (cfg.tools?.[def.name] ?? []).some((c) => c.path.replace(/\/+$/, "") === u.path), log });
    if (i) found.push(i);
  }
  if (found.length && !found.some((f) => f.preferred)) found[0].preferred = true;
  return found;
}

/**
 * Services come and go (ComfyUI started or stopped by its user): every MAISON_SERVICE_CHECK_MS (30 s) each service
 * tool is asked again, a GET or two, and `changed` is called when what answers differs from `current()`.
 */
export function watchServices(defs: Definitions, cfg: ToolsConfig, current: () => ToolInstall[], idle: () => boolean, changed: () => void): void {
  if (![...defs.tools.values()].some((d) => d.service)) return;
  const key = (ts: ToolInstall[]) =>
    ts
      .filter((t) => defs.tools.get(t.tool)?.service)
      .map((t) => `${t.name}=${t.fingerprint}:${Object.entries(t.caps).map(([k, v]) => `${k}${v.ok ? "+" : "-"}`).join(",")}`)
      .sort()
      .join(" ");
  let checking = false;
  setInterval(async () => {
    if (checking || !idle()) return;
    checking = true;
    try {
      const now: ToolInstall[] = [];
      for (const d of defs.tools.values()) if (d.service) now.push(...(await findServices(d, cfg, () => {})));
      if (key(now) !== key(current())) changed();
    } finally {
      checking = false;
    }
  }, Number(process.env.MAISON_SERVICE_CHECK_MS) || 30_000).unref();
}

/** Every install of every defined tool on this machine. */
/** Find every install of each tool and run its probes (with `env`: the variables plugin jobs get, so a probe proves what a job will find). */
export async function probeTools(defs: Definitions, cfg: ToolsConfig, log: (l: string) => void, tmp = os.tmpdir(), env?: NodeJS.ProcessEnv, cache?: ProbeCache, later?: Later): Promise<ToolInstall[]> {
  const out: ToolInstall[] = [];
  for (const def of defs.tools.values()) {
    // A tool the per-user helper provides is the coordinator's to report, from what the helper found.
    if (def.helper) continue;
    if (def.service) {
      out.push(...(await findServices(def, cfg, log)));
      continue;
    }
    const seen = new Set<string>();
    const cands: { path: string; name?: string; preferred?: boolean; custom?: boolean }[] = [];
    const add = (c: (typeof cands)[number]) => {
      if (emptyStandIn(c.path)) return;
      const k = realKey(c.path);
      if (seen.has(k)) return;
      seen.add(k);
      cands.push(c);
    };
    for (const c of cfg.tools?.[def.name] ?? []) {
      if (!fs.existsSync(c.path)) {
        log(`${def.name}: configured install ${c.path} does not exist`);
        continue;
      }
      add({ ...c, custom: true });
    }
    // Programs that ship with Maison are on every machine, found or not (their probes still decide).
    for (const n of def.find.maison) add({ path: maisonProgram(n) });
    if (cfg.findTools !== false) {
      for (const n of def.find.names) for (const p of onPath(n)) add({ path: p });
      for (const pat of def.find[osKey()]) for (const p of globPaths(pat)) add({ path: p });
    }
    const found: ToolInstall[] = [];
    for (const c of cands) {
      const i = await probeInstall(def, c.path, { ...c, probeCapabilities: cfg.probeCapabilities, tmp, log, env, cache, later });
      if (!i) continue;
      // Two installs of one version: tell them apart by number.
      if (found.some((f) => f.name === i.name)) i.name = `${i.name}#${found.filter((f) => f.name.startsWith(i.name)).length + 1}`;
      found.push(i);
    }
    // One preferred install per tool: the configured one, else the newest version.
    if (found.length && !found.some((f) => f.preferred)) {
      const best = [...found].sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0];
      best.preferred = true;
    }
    out.push(...found);
  }
  return out;
}
