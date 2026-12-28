// maison plugin run / maison render: send a plugin's input files (by content hash: only what the
// coordinator lacks), run it, split into pieces across every worker that can, and gather the outputs into one folder.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import { configDir, parseDefinition, parseFrames, skippedDir, skippedFile, readJsonFile, repoNameOf, writeSecretJson, DEFAULT_WAIT_SEC, MAX_WAIT_SEC, type PluginDef } from "@maison/shared";
import { fourAtOnce, pluginsListText } from "@maison/shared";
import { api, apiTry, getArtifacts, groupOutcome, MaisonError, outcomeOf, pushDir, settledGroup, stillThere, Unreachable, withOutputs, resolveUrl, type Outcome } from "./core.js";

export const MAX_FILES = 20_000;
const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;

type Entry = { path: string; abs: string; size: number; mode: number; mtimeMs: number; sha256?: string };

/**
 * Files under `root` to send: everything but version control, editor/Blender backups (.blend1), the output folder, and
 * hidden files and folders (.env: often passwords), which `hidden` is told of; without it they are sent too. Links are
 * never followed, because they can lead anywhere; `link` is told of them.
 */
export function assetFiles(root: string, skip: string[] = [], hidden?: (path: string) => void, link?: (path: string) => void): Entry[] {
  const out: Entry[] = [];
  const skipAbs = skip.map((s) => path.resolve(s));
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (skipAbs.some((s) => abs === s || abs.startsWith(s + path.sep))) continue;
      if (e.isDirectory() ? skippedDir(e.name) : skippedFile(e.name)) continue;
      if (hidden && e.name.startsWith(".")) {
        hidden(path.relative(root, abs));
        continue;
      }
      if (e.isDirectory()) walk(abs);
      else if (e.isSymbolicLink() && !skippedDir(e.name)) link?.(path.relative(root, abs));
      else if (e.isFile()) {
        const st = fs.statSync(abs);
        out.push({ path: path.relative(root, abs).split(path.sep).join("/"), abs, size: st.size, mode: st.mode & 0o777, mtimeMs: st.mtimeMs });
        if (out.length > MAX_FILES) throw new MaisonError(`more than ${MAX_FILES} files under ${root}; point --inputs at a smaller folder`);
      }
    }
  };
  walk(root);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** sha256 of each file, reusing earlier results for files whose size and mtime are unchanged. */
async function hashAll(files: Entry[]): Promise<void> {
  const file = path.join(configDir(), "asset-hashes.json");
  let cache: Record<string, { size: number; mtimeMs: number; sha256: string }> = {};
  try {
    cache = readJsonFile<typeof cache>(file) ?? {};
  } catch {} // damaged (a full disk): only a cache, written anew below
  for (const f of files) {
    const c = cache[f.abs];
    if (c && c.size === f.size && c.mtimeMs === f.mtimeMs) {
      f.sha256 = c.sha256;
      continue;
    }
    const h = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(f.abs)) h.update(chunk as Buffer);
    f.sha256 = h.digest("hex");
    cache[f.abs] = { size: f.size, mtimeMs: f.mtimeMs, sha256: f.sha256 };
  }
  // Keep the newest 20000 entries.
  const keys = Object.keys(cache);
  for (const k of keys.slice(0, Math.max(0, keys.length - 20_000))) delete cache[k];
  try {
    writeSecretJson(file, cache);
  } catch {}
}

export type SentAssets = { manifestId: string; files: number; bytes: number; sent: number; sentBytes: number; had: number; hadBytes: number; rest?: Promise<void>; /** The send isn't done yet. */ going?: boolean; /** Links among them, which weren't sent. */ links?: string[] };

/** A send goes in pieces of this size; a broken connection costs at most the piece it was on. (Env: for tests.) */
export const PIECE_BYTES = Number(process.env.MAISON_SEND_PIECE_BYTES) || 1 << 30;
/** Bigger than this in all, a job starts while its files are still being sent (workers read them as they come). */
export const EARLY_BYTES = Number(process.env.MAISON_SEND_EARLY_BYTES) || 256 << 20;

/**
 * While another connection sends this file, wait. Then: undefined when it is all there, or how far it came. A sender
 * that went away (a laptop that fell asleep) is noticed by the coordinator after about a minute.
 */
async function othersSend(sha: string): Promise<number | undefined> {
  for (let answered = Date.now(); ; ) {
    let r: { missing: string[]; partial?: Record<string, { written: number; busy: boolean }> };
    try {
      r = await api("POST", "/api/assets/missing", { hashes: [sha] });
    } catch (e) {
      if (!(e instanceof Unreachable) || Date.now() - answered > 60_000) throw e;
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    answered = Date.now();
    const { missing, partial } = r;
    const p = partial?.[sha];
    if (!p?.busy) return p ? p.written : missing.includes(sha) ? 0 : undefined;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/**
 * Send one file to the coordinator from `offset`, a piece at a time; after a broken connection, ask how far it got
 * and go on from there (a few tries, waiting longer each time).
 */
async function sendFile(f: Entry, offset: number, url: string, token: string | undefined, progress?: (line: string) => void, piece = PIECE_BYTES) {
  let tries = 0;
  const auth = token ? { authorization: `Bearer ${token}` } : {};
  while (true) {
    const end = Math.min(f.size, offset + piece);
    try {
      const res = await fetch(`${url}/api/assets/blobs/${f.sha256}`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream", "x-maison-bytes": String(f.size), "x-maison-offset": String(offset), ...auth },
        body: end > offset ? (Readable.toWeb(fs.createReadStream(f.abs, { start: offset, end: end - 1 })) as any) : "",
        duplex: "half",
      } as any);
      const b: any = await res.json().catch(() => ({}));
      if (res.status === 409 && typeof b.written === "number") {
        if (++tries > 6) throw new MaisonError(`sending ${f.path}: ${b.error}`);
        const from = await othersSend(f.sha256!);
        if (from === undefined) return;
        if (from > offset) tries = 0; // (others get on with it)
        offset = from;
        continue;
      }
      if (!res.ok) throw new MaisonError(`sending ${f.path} refused: HTTP ${res.status} ${b.error ?? ""}`.trim());
      if (b.done || res.status === 200 || res.status === 201) return;
      offset = b.written ?? end;
      tries = 0;
      if (f.size > piece) progress?.(`sending ${f.path}: ${mb(offset)} of ${mb(f.size)}`);
      if (end === offset && end === 0) return; // an empty piece only opens the send
    } catch (e: any) {
      if (e instanceof MaisonError || ++tries > 6) throw e instanceof MaisonError ? e : new MaisonError(`sending ${f.path} failed: ${e.cause?.message ?? e.message}`);
      progress?.(`sending ${f.path}: the connection broke (${e.cause?.code ?? e.message}); going on from where the coordinator got to`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** tries));
      const { partial } = await api<{ partial?: Record<string, { written: number }> }>("POST", "/api/assets/missing", { hashes: [f.sha256] }).catch(() => ({ partial: undefined }));
      offset = partial?.[f.sha256!]?.written ?? offset;
    }
  }
}

/**
 * Send what the coordinator lacks of `files`, then their manifest. With `only`, just those files (paths from root).
 * With `early`, and more than EARLY_BYTES to send, the files are only opened before the manifest; the rest of the send
 * runs on in `rest` (a job can start meanwhile: workers read the files as they arrive, checked at the end). Hidden files
 * go only with `hidden`, or when `only` or `named` has them.
 */
export async function sendAssets(root: string, skip: string[], progress?: (line: string) => void, only?: string[], o: { early?: boolean; hidden?: boolean; named?: string[] } = {}): Promise<SentAssets> {
  const left: string[] = [];
  const links: string[] = [];
  const entry = (rel: string): Entry => {
    const abs = path.join(root, ...rel.split("/"));
    const st = fs.statSync(abs);
    return { path: rel, abs, size: st.size, mode: st.mode & 0o777, mtimeMs: st.mtimeMs };
  };
  const files = only ? only.map(entry) : assetFiles(root, skip, o.hidden ? undefined : (p) => left.push(p), (p) => links.push(p));
  // (Named by the user: sent although it is hidden, or a link.)
  if (left.length || links.length)
    for (const n of new Set(o.named)) {
      if (!files.some((f) => f.path === n)) files.push(entry(n));
      if (links.includes(n)) links.splice(links.indexOf(n), 1);
    }
  if (left.length) progress?.(`left out ${left.length} hidden file(s) or folder(s): ${left.slice(0, 5).join(", ")}${left.length > 5 ? ", ..." : ""}`);
  if (!files.length) throw new MaisonError(`no files under ${root}`);
  await hashAll(files);
  const { missing, partial = {} } = await api<{ missing: string[]; partial?: Record<string, { written: number; busy: boolean }> }>("POST", "/api/assets/missing", { hashes: files.map((f) => f.sha256) });
  const need = new Set(missing);
  // Not on the coordinator, or an earlier send of it broke off (not one another connection is busy with).
  const offsets = new Map<string, number>();
  const toSend = files.filter((f) => {
    const s = f.sha256!;
    if (offsets.has(s)) return false;
    if (need.has(s)) offsets.set(s, 0);
    else if (partial[s] && !partial[s].busy) offsets.set(s, partial[s].written);
    return offsets.has(s);
  });
  const { url, token } = await resolveUrl();
  const sentBytes = toSend.reduce((a, f) => a + f.size, 0);
  const sendAll = async () => {
    await fourAtOnce(toSend, async (f) => {
      const from = offsets.get(f.sha256!)!;
      progress?.(`sending ${f.path} (${mb(f.size)}${from ? `, from ${mb(from)}` : ""})`);
      await sendFile(f, from, url, token, progress);
    });
  };
  let rest: Promise<void> | undefined;
  if (o.early && sentBytes > EARLY_BYTES) {
    // Open each send (an empty first piece), so the manifest can name them; the bytes follow.
    await fourAtOnce(toSend.filter((f) => !offsets.get(f.sha256!)), (f) => sendFile(f, 0, url, token, undefined, 0));
    rest = sendAll();
    rest.catch(() => {}); // the caller awaits it; this only keeps an early failure from being "unhandled"
  } else await sendAll();
  // Those another connection is busy with: watched, and sent from here when it stops.
  const others = files.filter((f, i) => partial[f.sha256!]?.busy && files.findIndex((x) => x.sha256 === f.sha256) === i);
  if (others.length) {
    const finish = async () => {
      for (const f of others) {
        const from = await othersSend(f.sha256!);
        if (from !== undefined) await sendFile(f, from, url, token, progress);
      }
    };
    if (o.early) (rest = Promise.all([rest, finish()]).then(() => {})), rest.catch(() => {});
    else await finish();
  }
  const m = await apiTry<any>("POST", "/api/assets/manifests", { files: files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size, mode: f.mode })) });
  if (!m.ok) throw new MaisonError(`the coordinator refused the file list: ${m.error}`);
  const bytes = files.reduce((a, f) => a + f.size, 0);
  const sentShas = new Set(toSend.map((f) => f.sha256));
  const had = files.filter((f) => !sentShas.has(f.sha256));
  return { manifestId: m.data.manifestId, files: files.length, bytes, sent: toSend.length, sentBytes, had: had.length, hadBytes: had.reduce((a, f) => a + f.size, 0), ...(rest ? { rest } : {}), ...(links.length ? { links } : {}) };
}

export type PluginInfo = {
  name: string;
  description: string;
  tool: string;
  hash?: string;
  params: Record<string, { type: string; description: string; required?: boolean; default?: unknown; values?: string[]; ext?: string[] }>;
  expose?: { command: string; summary: string; description?: string; positional?: string; rest?: string; out?: string; pictures?: boolean; passthrough?: string };
  idempotent?: boolean;
  /** false: send only the files the parameters name, not the rest of their folder. */
  sendFolder?: boolean;
  ownFolder?: boolean;
  /** repo: the plugin works on a repository: its items are the repository's files, picked by the coordinator. */
  split?: { by: string[]; unit: string; units: string; repo?: boolean; param?: string };
  /** Sets of parameters of which a job gives exactly one. */
  oneOf?: string[][];
  runsOn: string[];
  notOn: string[];
  /** "repository": brought by the repository here (runs once the owner approved it). */
  from?: string;
};

/** A plugin the repository here brings with it: <repo>/.maison/plugins/<folder>/plugin.jsonc. */
export type RepoPlugin = { repo: string; dir: string; def: PluginDef; info: PluginInfo };

/** The plugins of the git repository containing `cwd` (none outside a repository). */
export function repoPlugins(cwd = process.cwd()): RepoPlugin[] {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { windowsHide: true, cwd, encoding: "utf8" });
  if (top.status !== 0) return [];
  const root = path.join(path.resolve(top.stdout.trim()), ".maison", "plugins");
  if (!fs.existsSync(root)) return [];
  const out: RepoPlugin[] = [];
  for (const n of fs.readdirSync(root).sort()) {
    const dir = path.join(root, n);
    const file = ["plugin.jsonc", "plugin.json"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
    if (!file) continue;
    const r = parseDefinition(fs.readFileSync(file, "utf8"), file);
    if (r.problem) throw new MaisonError(r.problem);
    if (r.def?.kind !== "plugin") continue;
    const d = r.def;
    out.push({
      repo: repoNameOf(top.stdout.trim()),
      dir,
      def: d,
      info: { name: d.name, description: d.description, tool: d.tool, params: d.params, ...(d.oneOf.length ? { oneOf: d.oneOf } : {}), ...(d.expose ? { expose: d.expose } : {}), idempotent: d.idempotent, sendFolder: d.sendFolder, ownFolder: d.ownFolder, ...(d.split ? { split: { by: d.split.by, unit: d.split.unit, units: d.split.units, ...(d.split.repoFiles || d.split.repo ? { repo: true } : {}), ...(d.split.param ? { param: d.split.param } : {}) } } : {}), runsOn: [], notOn: [], from: "repository" },
    });
  }
  return out;
}

/** A plugin parameter as a CLI option: engine -> --engine, frame_step -> --frame-step. */
export const paramOption = (name: string) => `--${name.replace(/_/g, "-")}`;

/** The options of a plugin's own command (`maison <expose.command>`), generated from the plugin. */
export function pluginCommandSpec(r: PluginInfo) {
  const e = r.expose!;
  const pos = e.positional;
  const params = Object.entries(r.params).filter(([k]) => k !== pos && k !== e.rest);
  const split = r.split?.by ?? [];
  const repo = !!r.split?.repo;
  // A split over a parameter's values (such as its machines) is asked for with that parameter's own option.
  const byParam = !!r.split?.param;
  const rangeOpt = !repo && !byParam && (split.includes("range") || split.includes("list")) ? `--${r.split!.units.replace(/[^a-z0-9-]/gi, "-").toLowerCase()}` : undefined;
  const vals = [
    ...params.filter(([, p]) => p.type !== "bool").map(([k]) => paramOption(k)),
    ...(rangeOpt ? [rangeOpt] : []),
    ...(split.includes("list") && !byParam && rangeOpt !== "--items" ? ["--items"] : []),
    ...(split.includes("files") ? ["--files"] : []),
    "--param", "--out", "-o", "--inputs", ...(takesFrom(r) ? ["--from"] : []), "--chunk", "--worker", "--needs", "--timeout", "--wait", ...(e.pictures ? ["--sheet", "--compare"] : []),
  ];
  const bools = [...params.filter(([, p]) => p.type === "bool").map(([k]) => paramOption(k)), "--no-download", "--force", "--json"];
  const posName = pos ? pos.toUpperCase() + (r.params[pos]?.type === "file" ? "_FILE" : "") : repo ? "PATH" : "";
  const usage = [
    `Usage: maison ${e.command}${pos ? ` ${posName}` : ""}${rangeOpt ? ` ${rangeOpt} 1-120` : ""}${params.length ? " [options]" : ""}${e.rest ? " [-- ARGS...]" : ""}`,
    `  ${e.summary} (plugin ${r.name}; the same as maison plugin run ${r.name} ...).`,
    ...(pos ? [`  ${posName}: ${r.params[pos].description}`] : repo
        ? // A split over an option's values (godot-export's targets, container-image's platforms): the option picks them.
          r.split!.param && r.params[r.split!.param]
          ? [`  PATH: the project folder, in a git repository (default: here); it is pushed, and each of the ${r.split!.units} (--${r.split!.param}) is a piece`]
          : [`  PATH: the project folder, in a git repository (default: here); it is pushed and the ${r.split!.units} are picked from it`, `  --items A,B: only these ${r.split!.units} (paths from the repository top)`]
        : []),
    ...(rangeOpt ? [`  ${rangeOpt} RANGE: the ${r.split!.units} to do, e.g. 1-120 or 1,5,10-20; cut into small pieces across the pool`] : []),
    ...params.map(([k, p]) => `  ${paramOption(k)}${p.type === "bool" ? "" : ` ${p.values ? p.values.join("|") : p.type.toUpperCase()}`}: ${p.description}${p.default !== undefined ? ` (default ${p.default})` : ""}`),
    ...(e.rest ? [`  ARGS: ${r.params[e.rest]!.description}`] : []),
    repo
      ? `  --out DIR: download the outputs there (only when given: the run is in your project, among its sources; maison artifacts GROUP -o DIR later)`
      : `  --out DIR: where the outputs go (default ./${e.out ?? `${r.name}-out`}); --inputs DIR: the folder whose files are sent`,
    ...(takesFrom(r) ? [`  --from ID: use the files that a run kept instead of sending any; the ${Object.keys(r.params).find((k) => r.params[k]!.type === "file")} is then a path among them`] : []),
    ...(e.pictures ? ["  --sheet FILE: also the PNG pictures as one, for a quick look (12 of them at most); --compare ID: with those of an earlier run above them"] : []),
    `  --needs FACT, --chunk N, --timeout SEC, --wait SEC, --no-download, --json: as for maison plugin run`,
    `  No machine needs naming (--worker only when you must have that one). Exit code: 0 passed, 1 a piece failed, 2 error, 3 still running.`,
  ].join("\n");
  return { vals, bools, positional: pos || repo ? 1 : 0, posName, rangeOpt, usage };
}

/** Whether a plugin can start from the files that an earlier run kept: one that is given a file, and only reads it. */
export const takesFrom = (r: PluginInfo) => !r.ownFolder && !r.expose?.passthrough && !r.split?.repo && Object.values(r.params).some((p) => p.type === "file");

/** --from: the files that a run kept, after checking that they hold each file named. */
async function keptBy(from: string, def: PluginInfo, p: PluginParams): Promise<{ manifestId: string; files: string[] }> {
  if (!takesFrom(def)) throw new MaisonError(`${def.name} can't use the files of an earlier run (--from)`);
  if (p.inputs || p.files?.length) throw new MaisonError(`--from and ${p.inputs ? "--inputs" : "--files"} can't be used together: the files come from the run`);
  const r = await apiTry<any>("POST", "/api/assets/manifests", { from });
  if (!r.ok) throw new MaisonError(r.error);
  const kept = r.data as { manifestId: string; files: string[] };
  for (const [k, d] of Object.entries(def.params)) {
    if (d.type !== "file" || p.params[k] === undefined) continue;
    const want = (p.params[k] = path.posix.normalize(p.params[k]!.replaceAll("\\", "/")));
    if (kept.files.includes(want)) continue;
    const like = kept.files.filter((f) => !d.ext?.length || d.ext.includes(path.posix.extname(f).toLowerCase()));
    throw new MaisonError(like.length ? `no ${want} among the files that ${from} kept. It has: ${like.slice(0, 20).join(", ")}${like.length > 20 ? ` and ${like.length - 20} more` : ""}` : `${from} kept no ${d.ext?.join(" or ") ?? ""} file`);
  }
  return kept;
}

/** The plugin whose own command is `command`, if the coordinator has one. */
export async function pluginForCommand(command: string): Promise<PluginInfo | undefined> {
  const all = await plugins();
  return all.plugins.find((r) => r.expose?.command === command) ?? repoPlugins().find((r) => r.info.expose?.command === command)?.info;
}

/** One the coordinator has, or else one of this repository's. */
export async function pluginNamed(name: string): Promise<PluginInfo | undefined> {
  return (await pluginsData()).plugins.find((r) => r.name === name);
}

export async function plugins(): Promise<{ plugins: PluginInfo[]; problems?: string[] }> {
  return api("GET", "/api/plugins");
}

/** maison plugin list: one block per plugin (parameters, how it splits, where it runs). */
/** The coordinator's plugins, with this repository's own (.maison/plugins) that it doesn't have. */
export async function pluginsData() {
  const r = await plugins();
  for (const x of repoPlugins()) if (!r.plugins.some((y) => y.name === x.info.name)) r.plugins.push(x.info);
  return r;
}

export async function pluginsText(): Promise<string> {
  return pluginsListText(await pluginsData());
}

export type PluginParams = {
  plugin: string;
  /** name=value; file parameters are local paths (sent with the input files). */
  params: Record<string, string>;
  /** Split: a range/list of numbers, items, or local input files (one piece each, or `chunk` per piece). */
  frames?: string;
  items?: string[];
  files?: string[];
  /** Folder whose files are sent (default: the folder of the first file parameter or input file). */
  inputs?: string;
  /** The run whose kept files to use, instead of sending any. */
  from?: string;
  /** Where the outputs go (default ./<plugin>-out); undefined with download false. */
  out?: string;
  /** Replace files already in `out` (default: refuse to overwrite them). */
  force?: boolean;
  download?: boolean;
  worker?: string;
  needs?: string[];
  chunk?: number;
  timeoutSec?: number;
  /** Seconds to wait (default: until it is done). */
  waitSec?: number;
  /** Progress lines while waiting (the CLI prints them on stderr). */
  progress?: (line: string) => void;
  /** This program goes on after the answer (maison mcp), and with it a send that isn't done when the wait is over. */
  stays?: boolean;
  /** A pass-through command's arguments (expose.passthrough), as typed: local files among them are sent. */
  passthrough?: string[];
  /** Where a relative path in the arguments points (default: from here). */
  resolvePath?: (p: string) => string;
  /** A plugin on a repository (split.repo): the project folder to push and run in (default "."). */
  dir?: string;
};

/** Every file under each folder given (sorted, hidden files, links and backups left out); files as they are. */
export function expandFiles(list: string[], link?: (path: string) => void): string[] {
  const out: string[] = [];
  for (const f of list) {
    if (!fs.existsSync(f) || !fs.statSync(f).isDirectory()) {
      out.push(f);
      continue;
    }
    const root = path.resolve(f);
    out.push(...assetFiles(root, [], () => {}, link).map((e) => e.abs));
  }
  return out;
}

/** The deepest folder holding every path; on Windows they can be on two drives, which have none. */
export function commonDir(files: string[]): string {
  let dir = path.dirname(path.resolve(files[0]));
  for (const f of files.slice(1))
    while (!(path.resolve(f) + path.sep).startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)) {
      if (path.dirname(dir) === dir) throw new MaisonError(`${path.resolve(files[0])} and ${path.resolve(f)} are on different drives: put the files on one drive`);
      dir = path.dirname(dir);
    }
  return dir;
}

/**
 * A plugin on a repository (e.g. mutation testing): the project folder is pushed like maison run; the
 * coordinator picks the items (the repository's files the plugin names) unless given, and the job runs in that folder.
 */
async function repoPluginTask(p: PluginParams, def: PluginInfo): Promise<Outcome & { download?: string }> {
  const dir = path.resolve(p.dir ?? ".");
  if (p.files?.length || p.frames) throw new MaisonError(`${def.name} picks its ${def.split!.units} from the repository: give the project folder (and --items to narrow it)`);
  const pushed = await pushDir(dir, {});
  const base = fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? dir : path.dirname(dir);
  const rel = path.relative(pushed.top, fs.realpathSync(base)).split(path.sep).join("/");
  const body: any = {
    plugin: def.name,
    params: p.params,
    bundleId: pushed.bundleId,
    ...(rel ? { cwd: rel } : {}),
    ...(p.items?.length || p.chunk ? { shards: { ...(p.items?.length ? { items: p.items } : {}), ...(p.chunk ? { size: p.chunk } : {}) } } : {}),
    ...(p.timeoutSec ? { timeoutSec: p.timeoutSec } : {}),
  };
  const req: any = {};
  if (p.worker) req.workerId = p.worker;
  if (p.needs?.length) req.needs = p.needs;
  if (Object.keys(req).length) body.requirements = req;
  const sub = await apiTry<any>("POST", "/api/jobs", body);
  if (!sub.ok) throw new MaisonError(`the coordinator refused it: ${sub.error}`);
  const id: string = sub.data.groupId ?? sub.data.jobId;
  p.progress?.(`pushed ${pushed.repoName} @ ${pushed.headSha.slice(0, 12)}; ${id}${sub.data.jobs ? `: ${sub.data.jobs.length} pieces` : ""}`);
  const isGroup = !!sub.data.groupId;
  const deadline = p.waitSec === undefined ? Infinity : Date.now() + p.waitSec * 1000;
  let g = sub.data;
  const finished = (x: any) => (isGroup ? x.done : ["passed", "failed", "error", "cancelled", "timeout"].includes(x.status));
  let last = "";
  while (!finished(g) && Date.now() < deadline) {
    const left = Math.max(1, Math.min(MAX_WAIT_SEC, Math.floor((Math.min(deadline, Date.now() + 10_000) - Date.now()) / 1000)));
    g = await stillThere(id, `/api/${isGroup ? "groups" : "jobs"}/${id}?wait=${left}`, deadline === Infinity ? undefined : deadline - Date.now());
    const line = isGroup ? progressLine(g) : g.status;
    if (line !== last) p.progress?.(line);
    last = line;
  }
  // Outputs come back only when asked for (-o DIR): a repository plugin runs in the project, where a default
  // folder would land among its sources.
  const out = p.out && p.download !== false ? path.resolve(p.out) : undefined;
  if (isGroup) g = await settledGroup(id, g);
  const hint = (x: string) => `still running: maison job ${x} --wait ${DEFAULT_WAIT_SEC}${out ? `; then maison artifacts ${x} -o ${path.relative(process.cwd(), out) || "."}` : ""}`;
  const o = isGroup ? groupOutcome(g, { continueHint: hint }) : await outcomeOf(g, { continueHint: hint });
  if (pushed.note) o.text += `\n${pushed.note}`;
  return out && finished(g) ? withOutputs(o, await getArtifacts(id, out, 120, p.force)) : o;
}

export async function pluginTask(p: PluginParams): Promise<Outcome & { sent?: SentAssets; download?: string }> {
  const all = await plugins();
  // An installed plugin, else one the repository here brings (sent with the job; the owner must have approved it).
  const fromRepo = all.plugins.some((r) => r.name === p.plugin) ? undefined : repoPlugins().find((r) => r.def.name === p.plugin);
  const def = fromRepo?.info ?? all.plugins.find((r) => r.name === p.plugin);
  if (!def) throw new MaisonError(`no plugin "${p.plugin}" on the coordinator (there are: ${all.plugins.map((r) => r.name).join(", ") || "none"}) or in this repository's .maison/plugins`);
  if (def.split?.repo) return repoPluginTask(p, def);
  // Enum values are matched without regard to case (--device optix).
  for (const [k, v] of Object.entries(p.params)) {
    const vs = def.params[k]?.values;
    const hit = vs?.find((x) => x.toLowerCase() === v.toLowerCase());
    if (hit) p.params[k] = hit;
  }
  // A pass-through command (maison ffmpeg -i in.mov ... out.mp4): local files in its arguments are sent, and the
  // last argument names the output, whether or not an earlier run already made it (but not in "maison ffmpeg -i in.mov").
  const pt = def.expose?.passthrough;
  let ptFiles: string[] = [];
  let ptOut: string | undefined;
  const at = p.resolvePath ?? ((x: string) => path.resolve(x));
  if (pt && p.passthrough) {
    if (!p.passthrough.length) throw new MaisonError(`maison ${def.expose!.command} needs the arguments to pass on`);
    const isFile = (a: string) => !a.startsWith("-") && fs.existsSync(at(a)) && fs.statSync(at(a)).isFile();
    const last = p.passthrough.at(-1)!;
    if (!last.startsWith("-") && p.passthrough.at(-2) !== "-i") ptOut = last;
    ptFiles = [...new Set((ptOut ? p.passthrough.slice(0, -1) : p.passthrough).filter(isFile).map(at))];
  }
  const links: string[] = [];
  p.files = p.files && expandFiles(p.files, (l) => links.push(l));
  const fileParams = Object.entries(p.params).filter(([k]) => def.params[k]?.type === "file");
  const start = Date.now();
  const kept = p.from ? await keptBy(p.from, def, p) : undefined;
  if (!kept) for (const [k, v] of fileParams) if (!fs.existsSync(v) || !fs.statSync(v).isFile()) throw new MaisonError(`${k}: no such file ${v}`);
  for (const f of p.files ?? []) if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new MaisonError(`no such file ${f}`);
  const first = p.from ? undefined : (fileParams[0]?.[1] ?? p.files?.[0]);
  const root = p.inputs ? path.resolve(p.inputs) : ptFiles.length ? commonDir(ptFiles) : p.files?.length ? commonDir(p.files) : first ? path.dirname(path.resolve(first)) : undefined;
  const rel = (f: string) => {
    const r = path.relative(root!, path.resolve(f));
    if (r.startsWith("..") || path.isAbsolute(r)) throw new MaisonError(`${f} is not inside the input folder ${root} (--inputs)`);
    return r.split(path.sep).join("/");
  };
  const params: Record<string, string> = { ...p.params };
  if (!kept) for (const [k, v] of fileParams) params[k] = rel(v);
  const files = p.files?.map(rel);
  if (pt && p.passthrough) {
    params[pt] = JSON.stringify(
      p.passthrough.map((a, i) => (i === p.passthrough!.length - 1 && a === ptOut ? `maison-out:${path.basename(a)}` : ptFiles.includes(at(a)) && !a.startsWith("-") ? `maison-in:${rel(at(a))}` : a)),
    );
  }
  if (p.frames) {
    try {
      parseFrames(p.frames);
    } catch (e: any) {
      throw new MaisonError(e.message);
    }
  }
  const out = path.resolve(p.out ?? (ptOut ? path.dirname(at(ptOut)) : (def.expose?.out ?? `${p.plugin}-out`)));
  // Only the files named: a pass-through command's, or a plugin's that doesn't want their folders.
  const only = p.inputs ? undefined : ptFiles.length ? ptFiles.map(rel) : def.sendFolder === false ? [...new Set([...fileParams.map(([, v]) => rel(v)), ...(files ?? [])])] : undefined;
  // Before sending any file: would the coordinator take it? (130 MB sent for a refusal.) An older coordinator
  // that doesn't know dryRun answers otherwise; then the send goes ahead as before.
  if (root) {
    const req0: any = { ...(p.worker ? { workerId: p.worker } : {}), ...(p.needs?.length ? { needs: p.needs } : {}) };
    const check = await apiTry<any>("POST", "/api/jobs", {
      dryRun: true,
      sends: true,
      plugin: p.plugin,
      params,
      ...(p.frames ? { shards: { frames: p.frames } } : p.items ? { shards: { items: p.items } } : {}),
      ...(Object.keys(req0).length ? { requirements: req0 } : {}),
    });
    if (!check.ok && (check.status === 409 || check.status === 422)) throw new MaisonError(`the coordinator refused it: ${check.error}`);
  }
  // Results that came back before aren't sent. But a script may read the folder that the user names for them.
  const skip = def.ownFolder && p.out ? [] : [out];
  const sent = root ? await sendAssets(root, skip, p.progress, only, { early: true, named: [...fileParams.map(([, v]) => rel(v)), ...(files ?? []), ...ptFiles.map(rel)] }) : undefined;
  if (sent && links.length) sent.links = links;
  const shards = p.frames ? { frames: p.frames } : p.items ? { items: p.items } : files ? { files } : undefined;
  const pluginSent = fromRepo ? await sendAssets(fromRepo.dir, [], p.progress, undefined, { hidden: true }) : undefined;
  const body: any = {
    plugin: p.plugin,
    ...(fromRepo ? { pluginFrom: { repo: fromRepo.repo, manifest: pluginSent!.manifestId } } : {}),
    params,
    ...(sent ? { assets: sent.manifestId } : kept ? { assets: kept.manifestId } : {}),
    ...(shards ? { shards: { ...shards, ...(p.chunk ? { size: p.chunk } : {}) } } : {}),
    ...(p.timeoutSec ? { timeoutSec: p.timeoutSec } : {}),
  };
  const req: any = {};
  if (p.worker) req.workerId = p.worker;
  if (p.needs?.length) req.needs = p.needs;
  if (Object.keys(req).length) body.requirements = req;
  const sub = await apiTry<any>("POST", "/api/jobs", body);
  if (!sub.ok) throw new MaisonError(`the coordinator refused it: ${sub.error}`);
  const id: string = sub.data.groupId ?? sub.data.jobId;
  // Still sending: the job has started on what has come so far. If the send fails, the job can't finish: cancel it.
  let sending = sent?.rest?.then(
    () => {
      sent.going = false;
      p.progress?.(`all sent (${mb(sent.sentBytes)})`);
    },
    async (e) => {
      await apiTry("POST", `/api/${sub.data.groupId ? "groups" : "jobs"}/${id}/cancel`, {});
      throw new MaisonError(`${e.message}; ${id} is cancelled (it could not get its input). Run the same command again to go on from where the send stopped.`);
    },
  );
  sending?.catch(() => {});
  const measuring = sub.data.stages?.some((s: any) => s.stage === "length") && !sub.data.jobs?.length;
  p.progress?.(`${sent ? `${sentLine(sent)}; ` : ""}${id}${measuring ? ": measuring the input first" : sub.data.jobs ? `: ${sub.data.jobs.length} pieces` : ""}${sub.data.note ? ` (${sub.data.note})` : ""}`);
  // Wait, a call at a time, printing progress when it changes.
  const deadline = p.waitSec === undefined ? Infinity : (kept ? start : Date.now()) + p.waitSec * 1000; // (keptBy may have waited for the files.)
  let g = sub.data;
  const isGroup = !!sub.data.groupId;
  const finished = (x: any) => (isGroup ? x.done : ["passed", "failed", "error", "cancelled", "timeout"].includes(x.status));
  let last = "";
  // Waiting from the start (every suitable slot taken): say so now, not at the first progress report.
  if (isGroup && g.waiting) p.progress?.((last = progressLine(g)));
  while (!finished(g) && Date.now() < deadline) {
    const left = Math.max(1, Math.min(MAX_WAIT_SEC, Math.round((Math.min(deadline, Date.now() + 10_000) - Date.now()) / 1000)));
    g = await stillThere(id, `/api/${isGroup ? "groups" : "jobs"}/${id}?wait=${left}`, deadline === Infinity ? undefined : deadline - Date.now());
    const line = isGroup ? progressLine(g) : `${g.status}${g.frames ? ` ${g.frames.done}/${g.frames.total}` : ""}`;
    if (line !== last) p.progress?.(line);
    last = line;
  }
  // The send goes on to its end even when the wait is over: the job needs it.
  if (p.stays && sent?.rest) sent.going ??= true;
  else if (sending) {
    p.progress?.("finishing the send (the job needs it)");
    await sending;
    sending = undefined;
  }
  const rel0 = path.relative(process.cwd(), out) || ".";
  if (isGroup) g = await settledGroup(id, g);
  const o = isGroup
    ? groupOutcome(g, { continueHint: (gid) => `still running: maison job ${gid} --wait ${DEFAULT_WAIT_SEC}; then maison artifacts ${gid} -o ${rel0}` })
    : await outcomeOf(g, { continueHint: (jid) => `still running: maison job ${jid} --wait ${DEFAULT_WAIT_SEC}; then maison artifacts ${jid} -o ${rel0}` });
  return { ...(finished(g) && p.download !== false ? withOutputs(o, await getArtifacts(id, out, 120, p.force), !!p.passthrough || !!def.expose?.rest) : o), ...(sent ? { sent } : {}) };
}

export const sentLine = (s: SentAssets) =>
  `${s.going ? "still sending" : "sent"} ${s.sent} file(s) (${mb(s.sentBytes)})${s.going ? ", which the job needs: it goes on while this server runs" : ""}${s.had ? `; ${s.had} unchanged file(s) (${mb(s.hadBytes)}) already on the coordinator` : ""}${s.links?.length ? `; ${s.links.length} link(s) not sent: ${s.links.slice(0, 5).join(", ")}${s.links.length > 5 ? ", ..." : ""}` : ""}`;

/** "frames 40/120 (33%): pc-2 25, pc-1 15; 1 min 2 s" (the plugin's own word for its items) */
export function progressLine(g: any): string {
  const by = new Map<string, number>();
  for (const j of g.jobs) if (j.worker && j.frames?.done) by.set(j.worker, (by.get(j.worker) ?? 0) + j.frames.done);
  const f = g.frames ?? { done: 0, total: 0 };
  const pct = f.total ? Math.floor((100 * f.done) / f.total) : 0;
  const t = g.elapsedSec != null ? `; ${Math.floor(g.elapsedSec / 60)} min ${Math.round(g.elapsedSec % 60)} s` : "";
  const st = (g.stages ?? []).find((s: any) => s.status === "running" || s.status === "queued");
  const stage = st ? `; ${({ length: "measuring the input", join: "joining", check: "checking the result" } as Record<string, string>)[st.stage] ?? st.stage}${st.worker ? ` on ${st.worker}` : ""}` : g.pending ? `; ${g.pending}` : "";
  const units = g.plugin?.units ?? g.units ?? "items";
  return `${units} ${f.done}/${f.total} (${pct}%)${by.size ? `: ${[...by].map(([w, n]) => `${w} ${n} ${n === 1 ? units.replace(/s$/, "") : units}`).join(", ")}` : ""}${t}${stage}${g.waiting ? `; ${g.waiting}` : ""}`;
}

