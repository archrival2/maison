import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parseJsonc } from "./format.js";
import { inRelease } from "./runtime.js";

/**
 * Root of all maison runtime data (config + tokens, DB, bundles, warm clones, job dirs, caches, logs).
 * Resolution order:
 *  1. $MAISON_HOME
 *  2. a `maison-data` folder next to this checkout
 *  3. OS default: ~/.local/share/maison, ~/Library/Application Support/maison, %LOCALAPPDATA%\maison
 */
export function maisonHome(): string {
  if (process.env.MAISON_HOME) return path.resolve(process.env.MAISON_HOME);
  // this file is <checkout>/packages/shared/dist/config.js (a release has no checkout)
  if (!inRelease()) {
    const parent = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
    if (fs.existsSync(path.join(parent, "maison-data"))) return path.join(parent, "maison-data");
  }
  const base =
    process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support")
      : process.platform === "win32"
        ? (process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
        : (process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"));
  return path.join(base, "maison");
}

/**
 * Where each kind of data lives. Small things (config with tokens, the database, logs) and bulky, re-creatable work
 * (warm clones, job folders, caches, the asset cache, bundles) are kept apart: everything bulky is under `work`, so
 * splitting the two onto different disks only changes where `work` points.
 */
export function homePaths(home = maisonHome()) {
  const work = workFolder(home);
  return {
    home,
    work,
    /** Worker-side bulky data: input-file cache, workspaces, probe scratch. */
    workerWork: path.join(work, "worker"),
    /** Coordinator-side input files (content-hash store). The coordinator's data stays in the data folder. */
    assets: path.join(home, "assets"),
    config: path.join(home, "config"),
    db: path.join(home, "db"),
    bundles: path.join(home, "bundles"),
    repos: path.join(work, "worker", "repos"),
    jobs: path.join(work, "worker", "jobs"),
    /** Each job's temp folder (TMPDIR, TEMP, TMP), <work>/t/<job id>: short, so Unix sockets fit under it. */
    jobTmp: path.join(work, "t"),
    cache: path.join(work, "cache"),
    logs: path.join(home, "logs"),
  };
}

/** The worker's bulky folders, relative to the work folder: what `move-data` moves. */
export const WORK_FOLDERS = ["worker/ws", "worker/repos", "worker/jobs", "worker/slots", "worker/assets", "worker/probe-tmp", "cache"];

/** Where the folders file is: <data>/config/folders.json, {"work": "<absolute path>"} (written by move-data). */
export const foldersFile = (home: string) => path.join(home, "config", "folders.json");

/**
 * The work folder: the worker's bulky, re-creatable data (workspaces, clones, job folders, caches) can
 * live on another disk than the data folder (config, keys, database, logs). $MAISON_WORK, else "work" in
 * <data>/config/folders.json, else the data folder itself.
 */
export function workFolder(home: string): string {
  if (process.env.MAISON_WORK) return path.resolve(process.env.MAISON_WORK);
  try {
    const w = JSON.parse(fs.readFileSync(foldersFile(home), "utf8")).work;
    if (typeof w === "string" && path.isAbsolute(w)) return w;
  } catch {}
  return home;
}

export const configDir = () => homePaths().config;

/** Read a JSON file (comments and trailing commas allowed, as in Maison's config files); undefined if missing. */
export function readJsonFile<T>(file: string): T | undefined {
  try {
    return parseJsonc(fs.readFileSync(file, "utf8")) as T;
  } catch (e: any) {
    if (e.code === "ENOENT") return undefined;
    throw new Error(`Cannot read ${file}: ${e.message}`);
  }
}

/**
 * Wait until a written file is on the disk itself. One that is renamed into place without it can be there and be empty
 * after a power cut.
 */
export async function onDisk(file: string): Promise<void> {
  const h = await fs.promises.open(file, "r+");
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}

/**
 * Rename, retrying for a while on Windows: a virus scanner or indexer that has just opened the new file (or a
 * reader of the old one) makes the rename fail with EPERM, EACCES or EBUSY for a moment. `from` is a temporary file,
 * deleted when it can't be renamed, unless `keep` is set.
 */
export function renameRetrying(from: string, to: string, forMs = 10_000, keep = false): void {
  const end = Date.now() + forMs;
  for (let wait = 10; ; wait = Math.min(wait * 2, 500)) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e: any) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(e?.code) || Date.now() > end) {
        try {
          if (!keep) fs.rmSync(from, { force: true });
        } catch {}
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

/** Write a JSON file readable only by the current user (0600; on Windows relies on the profile ACL). */
export function writeSecretJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flush: true });
  renameRetrying(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

export function newToken(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(32).toString("base64url")}`;
}

export function safeEqual(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function bearer(header: string | string[] | undefined): string | undefined {
  const h = Array.isArray(header) ? header[0] : header;
  const m = h?.match(/^Bearer\s+(.+)$/i);
  return m?.[1].trim();
}

/** Repo names are used as directory names on workers: keep them tame. */
export function sanitizeRepoName(name: string): string {
  const s = name.replace(/\.git$/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, 100);
  if (!s) throw new Error(`Invalid repo name: ${name}`);
  return s;
}

/**
 * The most each log of Maison's grows to before it moves to <name>.1 (replacing the one before), so each takes at
 * most twice this. Every service's own log, the helper's, the update log, and on Windows the service
 * wrapper's. MAISON_LOG_MAX_BYTES lowers the service logs' cap (tests).
 */
export const LOG_CAPS = { service: 20 * 1024 * 1024, helper: 5 * 1024 * 1024, deploys: 1024 * 1024, wrapper: 10 * 1024 * 1024 } as const;

/** Moves `file` to `file.1` once it is over `max` bytes; true when it did. */
export function rotateIfOver(file: string, max: number): boolean {
  try {
    if (fs.statSync(file).size <= max) return false;
    fs.renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false;
  }
}

/** Appends to a log, first moving it aside once it is over `max` bytes. */
export function appendCapped(file: string, text: string, max: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  rotateIfOver(file, max);
  fs.appendFileSync(file, text);
}

/**
 * Used under launchd/systemd: append our own stdout/stderr to MAISON_LOG_FILE (rotating at LOG_CAPS.service)
 * and chdir into the data dir. Doing this in node rather than in the shell wrapper means only the
 * node binary needs macOS "removable volume" / Full Disk Access permission, not /bin/sh.
 */
export function setupProcessLogging(): void {
  const file = process.env.MAISON_LOG_FILE;
  if (!file) return;
  let fd: number;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fd = fs.openSync(file, "a");
  } catch (e: any) {
    // Typically macOS privacy (TCC) refusing the volume to this node binary. Say so in the system log
    // and back off for 5 minutes instead of crash-looping under launchd.
    const msg = `cannot open ${file}: ${e.code ?? e.message}. On macOS grant ${process.execPath} access (System Settings > Privacy & Security > Full Disk Access, or allow the "removable volume" prompt).`;
    spawnSync("logger", ["-t", "maison", msg]);
    console.error(msg);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300_000);
    process.exit(78);
  }
  let written = 0;
  try {
    written = fs.fstatSync(fd).size;
  } catch {}
  const MAX = Number(process.env.MAISON_LOG_MAX_BYTES) || LOG_CAPS.service;
  const write = (chunk: unknown, encoding?: unknown, cb?: unknown): boolean => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, (typeof encoding === "string" ? encoding : "utf8") as BufferEncoding) : Buffer.from(chunk as Uint8Array);
    if (written + buf.length > MAX) {
      written = 0;
      // Closed only once the new one is open: a rename that fails (Windows, another program holds the file) must not
      // leave a closed number behind, which the next file opened gets. The log then goes on, and is tried again later.
      try {
        try {
          fs.renameSync(file, `${file}.1`);
        } catch (e: any) {
          if (e.code !== "ENOENT") throw e; // (someone deleted it, or it was moved and the new one couldn't be opened)
        }
        const full = fd;
        fd = fs.openSync(file, "a");
        fs.closeSync(full);
      } catch {}
    }
    try {
      fs.writeSync(fd, buf);
      written += buf.length;
    } catch {}
    const done = typeof encoding === "function" ? encoding : cb;
    if (typeof done === "function") done();
    return true;
  };
  process.stdout.write = write as typeof process.stdout.write;
  process.stderr.write = write as typeof process.stderr.write;
  try {
    process.chdir(path.dirname(path.dirname(file)));
  } catch {}
}
