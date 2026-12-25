// A backup every night, made by the pool itself (backup.ts writes the file). The owner turns it on in the dashboard's
// settings with a folder and a passphrase. The passphrase isn't kept: config/backup.json holds the key made from it,
// which opens these backups and nothing else, and whoever can read that file can read the pool's other keys beside it
// already. `maison coordinator restore` takes the passphrase, so a new machine needs only the file and the passphrase.
//
// Each backup runs in a process of its own, so a large database never holds the pool up, and is read back whole before
// it counts. A night the computer was off is caught up when it starts. A backup that fails is tried again every hour,
// and the dashboard says so until one works.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildInfo, maisonHome, selfCommand, writeSecretJson } from "@maison/shared";
import { BackupError, copyDatabase, MIN_PASSPHRASE, newBackupKey, restoreInto, writeBackup, type BackupKey } from "./backup.js";
import { log } from "./log.js";

export type BackupSettings = { on: boolean; folder: string; at: string; keep: number; key: BackupKey };
type Run = { at: number; ok: boolean; file?: string; bytes?: number; error?: string };
type State = { last?: Run; lastOk?: Run };

const HOUR = 3_600_000;
const TIMEOUT_MS = 2 * HOUR;
const SEND = ["on", "folder", "at", "keep", "passphrase"];

/** The settings file of the nightly backup, in a coordinator's data folder. */
export const backupSettingsFile = (home: string) => path.join(home, "config", "backup.json");
const read = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

/**
 * What the process of one backup does (`coordinator nightly-backup FILE`, started below and never by hand): write it with
 * the kept key, and read it back whole. Gives the exit code.
 */
export async function nightlyBackup(file: string): Promise<number> {
  try {
    const home = maisonHome();
    const { key } = JSON.parse(fs.readFileSync(backupSettingsFile(home), "utf8")) as { key: BackupKey };
    try {
      await writeBackup({ home, out: file, passphrase: key, commit: buildInfo().commit });
      await restoreInto(file, key, undefined);
    } catch (e) {
      fs.rmSync(file, { force: true });
      throw e;
    }
    return 0;
  } catch (e: any) {
    console.error(`backup failed: ${e.message}`);
    return 1;
  }
}

/** What the process of a copy of the database does (`coordinator copy-database FROM TO`, started by updates.ts). */
export function copyDatabaseCommand(from: string, to: string): number {
  try {
    copyDatabase(from, to);
    return 0;
  } catch (e: any) {
    console.error(`backup failed: ${e.message}`);
    return 1;
  }
}

/** Run one of the two above in a process of its own: a big database takes a while, and the pool goes on meanwhile. */
export function ownProcess(command: string[], home: string, signal?: AbortSignal): Promise<void> {
  const [node, args] = selfCommand("coordinator", () => fileURLToPath(new URL("./index.js", import.meta.url)));
  return new Promise((resolve, reject) => {
    execFile(node, [...args, ...command], { env: { ...process.env, MAISON_HOME: home }, signal, timeout: TIMEOUT_MS, windowsHide: true }, (e, _out, err) => {
      if (!e) return resolve();
      const said = err.split("\n").find((l) => l.startsWith("backup failed: "))?.slice("backup failed: ".length);
      reject(new BackupError(said ?? (e.killed ? "It took longer than two hours and was stopped." : `It stopped without saying why (${e.code ?? e.message}).`)));
    });
  });
}

/** The latest moment at or before `now` when the clock said `at` ("03:30"). */
export function lastDue(now: number, at: string): number {
  const [h, m] = at.split(":").map(Number);
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

export class Backups {
  private settings?: BackupSettings;
  private state: State;
  private running?: { at: number; stop: AbortController; done: Promise<void> };
  private timer: NodeJS.Timeout;
  private first: NodeJS.Timeout;
  private host = os.hostname().split(".")[0].replace(/[^\w-]/g, "-");

  constructor(
    private home: string,
    private now: () => number = Date.now,
    /** Waits for the clean-up of the repositories, and keeps it waiting: it deletes files that a backup is about to read. */
    private alone: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
  ) {
    this.settings = read<BackupSettings>(backupSettingsFile(home));
    this.state = read<State>(this.stateFile) ?? {};
    this.timer = setInterval(() => this.tick(), 60_000);
    this.timer.unref();
    this.first = setTimeout(() => this.tick(), 5000); // a missed night, once the start is over
    this.first.unref();
  }

  private get stateFile() {
    return path.join(this.home, "coordinator", "backup-state.json");
  }

  /** Start one when it's time: the last try was before the last time it was due, or it failed over an hour ago. */
  tick() {
    const s = this.settings;
    if (!s?.on || this.running) return;
    const last = this.state.last, now = this.now();
    if (!last || last.at < lastDue(now, s.at) || (!last.ok && now - last.at >= HOUR)) void this.run();
  }

  /** Make one now. Resolves when it is done, well or not; the outcome is in view(). */
  run(): Promise<void> {
    const s = this.settings;
    if (!s) return Promise.reject(new BackupError("backups aren't set up yet"));
    if (this.running) return this.running.done;
    const at = this.now(), stop = new AbortController();
    const d = new Date(at), two = (n: number) => String(n).padStart(2, "0");
    const file = path.join(s.folder, `maison-${this.host}-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}.mbak`);
    const done = this.alone(() => this.make(file, stop.signal)).then(() => fs.statSync(file).size).then(
      (bytes): Run => ({ at, ok: true, file, bytes }),
      (e: Error): Run => ({ at, ok: false, error: e.message }),
    ).then((run) => {
      this.running = undefined;
      if (stop.signal.aborted) return; // the pool is stopping: it is tried again when it starts
      this.state = { last: run, ...(run.ok ? { lastOk: run } : this.state.lastOk ? { lastOk: this.state.lastOk } : {}) };
      try {
        fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
        fs.writeFileSync(this.stateFile, JSON.stringify(this.state));
        if (run.ok) this.prune(s);
      } catch (e: any) {
        log.warn(`backup: ${e.message}`);
      }
      if (run.ok) log.info(`backup written and checked: ${file} (${((run.bytes ?? 0) / 1e6).toFixed(1)} MB)`);
      else log.error(`backup failed: ${run.error}`);
    });
    this.running = { at, stop, done };
    return done;
  }

  private async make(file: string, signal: AbortSignal): Promise<void> {
    const folder = path.dirname(file);
    if (!fs.existsSync(folder)) throw new BackupError(`The folder ${folder} isn't there. If it's on another disk, check that the disk is connected.`);
    // What an earlier try left behind when the computer went off in the middle of it.
    for (const n of fs.readdirSync(folder)) if (this.mine(n.replace(/\.partial$/, "")) && n.endsWith(".partial")) fs.rmSync(path.join(folder, n), { force: true });
    for (const n of fs.readdirSync(this.home)) if (/^\.backup-\w{6}$/.test(n)) fs.rmSync(path.join(this.home, n), { recursive: true, force: true });
    await ownProcess(["nightly-backup", file], this.home, signal);
  }

  private mine = (name: string) => name.startsWith(`maison-${this.host}-`) && /-\d{4}-\d\d-\d\d-\d{6}\.mbak$/.test(name);

  /** Its own backups in the folder, newest first (the names sort by time). */
  private files(s: BackupSettings): string[] {
    try {
      return fs.readdirSync(s.folder).filter(this.mine).sort().reverse();
    } catch {
      return [];
    }
  }

  private prune(s: BackupSettings) {
    for (const n of this.files(s).slice(s.keep)) fs.rmSync(path.join(s.folder, n), { force: true });
  }

  /**
   * Change some of the settings; `passphrase` makes a new key, and is needed the first time. Where backups go and what
   * opens them is the owner's: a backup holds every key and secret of the pool.
   */
  set(b: Record<string, unknown>, owner = false): void {
    const odd = Object.keys(b).find((k) => !SEND.includes(k));
    if (odd) throw new BackupError(`there is no backup setting ${odd}`);
    const was = this.settings;
    const s = { on: true, folder: "", at: "03:30", keep: 7, ...was, ...Object.fromEntries(Object.entries(b).filter(([k]) => k !== "passphrase")) } as BackupSettings;
    if (typeof s.on !== "boolean") throw new BackupError("on is true or false");
    if (typeof s.at !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.at)) throw new BackupError("The time is hours and minutes, such as 03:30.");
    if (!Number.isInteger(s.keep) || s.keep < 1 || s.keep > 365) throw new BackupError("Keep between 1 and 365 backups.");
    if (typeof s.folder !== "string" || !path.isAbsolute(s.folder)) throw new BackupError("Give the folder's whole path on the computer that runs the pool.");
    s.folder = path.normalize(s.folder);
    if (!owner && (!was || s.folder !== was.folder || b.passphrase !== undefined)) throw new BackupError("Only the owner sets a backup's folder and passphrase. Sign in as the owner.", 403);
    if (s.folder !== was?.folder) this.checkFolder(s.folder);
    if (b.passphrase !== undefined || !was) {
      if (typeof b.passphrase !== "string" || b.passphrase.length < MIN_PASSPHRASE) throw new BackupError(`The passphrase needs at least ${MIN_PASSPHRASE} characters.`);
      s.key = newBackupKey(b.passphrase);
    }
    writeSecretJson(backupSettingsFile(this.home), s);
    this.settings = s;
    // Seeing it work now beats finding out tomorrow: a new folder or passphrase gets a backup straight away.
    if (s.on && (s.folder !== was?.folder || s.key !== was?.key || !was?.on)) void this.run();
  }

  private checkFolder(folder: string) {
    try {
      // Only its last part may be new: a disk that isn't connected shouldn't become a folder on this one.
      if (!fs.existsSync(folder)) fs.mkdirSync(folder, { mode: 0o700 });
      const probe = path.join(folder, `.maison-${process.pid}`);
      fs.writeFileSync(probe, "");
      fs.rmSync(probe);
    } catch (e: any) {
      if (e.code === "ENOENT") throw new BackupError(`${path.dirname(folder)} isn't there. Check the path, and that its disk is connected.`);
      throw new BackupError(`Maison can't write to ${folder} (${e.code ?? e.message}).`);
    }
  }

  /** What the settings page shows. */
  view() {
    const s = this.settings;
    let sameDisk: boolean | undefined;
    try {
      if (s) sameDisk = fs.statSync(s.folder).dev === fs.statSync(this.home).dev;
    } catch {}
    return {
      ready: !!s,
      on: !!s?.on,
      folder: s?.folder ?? path.join(this.home, "backups"),
      at: s?.at ?? "03:30",
      keep: s?.keep ?? 7,
      minPassphrase: MIN_PASSPHRASE,
      ...(sameDisk !== undefined ? { sameDisk } : {}),
      ...(this.running ? { runningSince: this.running.at } : {}),
      ...this.state,
      kept: s ? this.files(s).length : 0,
    };
  }

  /** What the main page needs: whether they are on, the last good one, and what is wrong. */
  brief() {
    const { last, lastOk } = this.state, on = !!this.settings?.on;
    return { on, ...(lastOk ? { lastOk: lastOk.at } : {}), ...(on && last && !last.ok ? { failed: { at: last.at, error: last.error } } : {}) };
  }

  async close() {
    clearInterval(this.timer);
    clearTimeout(this.first);
    this.running?.stop.abort();
    await this.running?.done;
  }
}
