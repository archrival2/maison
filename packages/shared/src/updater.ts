// What the worker, the coordinator and `maison update` share when the dashboard updates a machine. The program that
// is told to update can't do it itself, because it is restarted on the way: it starts `maison update` as a program of
// its own, and reads how that went from a file once it is back.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { indicatorHome } from "./helper.js";
import { layoutOf } from "./install.js";
import { releaseRoot, selfCommand } from "./runtime.js";
import { buildInfo } from "./version.js";

export type ServiceRole = "coordinator" | "worker";

const readJson = (file: string): any => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};
function writeJson(file: string, v: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.new`, JSON.stringify(v), { flush: true });
  fs.renameSync(`${file}.new`, file);
}
const short = (c: string) => c.slice(0, 7);

// ------------------------------------------------------------------------------------------ "it runs"

const startedFile = (data: string, role: ServiceRole) => path.join(data, "service", `${role}.started`);
/** A service says so once it does its work: the coordinator listens, the worker is registered. */
export function noteStarted(data: string, role: ServiceRole): void {
  try {
    writeJson(startedFile(data, role), { commit: buildInfo().commit, at: Date.now() });
  } catch {}
  if (!followed) followIndicator(data, role);
  followed = true;
}
let followed = false;
/**
 * This user's desktop indicator, if it is on, changes to this version too (setup-indicator.ts). The service that starts
 * sees to it, and not only the update: the version that ran the update may be older than this. Where both roles run, it
 * is the worker.
 */
function followIndicator(data: string, role: ServiceRole): void {
  // Not for a release that is only being tried out, in a folder of its own.
  if (!canUpdate() || !fs.existsSync(path.join(indicatorHome(), "connection.json"))) return;
  if (role === "coordinator" && fs.existsSync(path.join(data, "config", "worker.json"))) return;
  try {
    const [node, first] = selfCommand("cli", () => "");
    const out = fs.openSync(path.join(data, "logs", "update.log"), "a");
    spawn(node, [...first, "indicator", "follow"], { cwd: data, windowsHide: true, stdio: ["ignore", out, out] }).on("error", () => {}).unref();
    fs.closeSync(out);
  } catch {}
}
export function startedOn(data: string, role: ServiceRole, commit: string | undefined, since: number): boolean {
  const s = readJson(startedFile(data, role));
  return !!s && s.at >= since && (commit === undefined || (!!commit && short(String(s.commit)) === short(commit)));
}

// ------------------------------------------------------------------------------------------ how it went

export interface UpdateResultFile {
  /** What was asked for: a release's id, or "back". */
  id: string;
  ok: boolean;
  /** What went wrong, as a sentence. */
  reason?: string;
  /** The last line of the log of the version that didn't start. */
  line?: string;
  at: number;
}
const resultFile = (data: string) => path.join(data, "service", "update.result");
export const writeUpdateResult = (data: string, r: UpdateResultFile) => writeJson(resultFile(data), r);
export const readUpdateResult = (data: string): UpdateResultFile | undefined => readJson(resultFile(data));
export const clearUpdateResult = (data: string) => fs.rmSync(resultFile(data), { force: true });

// ------------------------------------------------------------------------------------------ starting it

/** Whether this program can be updated from the dashboard: a release, installed so that its version can change. */
export function canUpdate(): boolean {
  const l = layoutOf(releaseRoot());
  return l.kind === "package" || (l.kind === "tree" && !!l.current);
}

/** Where a machine keeps the archive it is about to update to. */
export const updateArchive = (data: string, id: string) => path.join(data, "service", `update-${id}.tar.gz`);
export function sha256Of(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * Starts `maison update` for this machine and leaves it to it. `archive` is the release's .tar.gz; without one it goes
 * back to the version before.
 */
export function startUpdater(data: string, o: { id: string; archive?: string; restoreDatabase?: boolean }): void {
  clearUpdateResult(data);
  const [node, first] = selfCommand("cli", () => {
    throw new Error("docs/checkout.md says how to update a git checkout");
  });
  const args = [...first, "update", ...(o.archive ? [o.id, "--archive", o.archive] : ["--rollback"]), "--data", data, "--service", ...(o.restoreDatabase ? ["--restore-database"] : [])];
  const logs = path.join(data, "logs");
  fs.mkdirSync(logs, { recursive: true });
  const out = fs.openSync(path.join(logs, "update.log"), "a");
  // systemd ends everything a service started when it restarts it, so there this needs a unit of its own.
  const own = process.platform === "linux" && !!process.env.INVOCATION_ID;
  const env = { ...process.env };
  delete env.MAISON_LOG_FILE;
  const pass = ["MAISON_VERSIONS", "PATH"].filter((k) => env[k]).map((k) => `--setenv=${k}=${env[k]}`);
  const [cmd, argv] = own ? ["systemd-run", ["--user", "--collect", "--quiet", `--unit=maison-update-${Date.now()}`, `--property=StandardOutput=append:${path.join(logs, "update.log")}`, `--property=StandardError=append:${path.join(logs, "update.log")}`, ...pass, node, ...args]] : [node, args];
  const c = spawn(cmd, argv, { cwd: data, env, detached: true, windowsHide: true, stdio: ["ignore", out, out] });
  fs.closeSync(out);
  const failed = (why: string) => writeUpdateResult(data, { id: o.id, ok: false, reason: `The update couldn't be started: ${why}.`, at: Date.now() });
  c.on("error", (e) => failed(e.message));
  if (own) c.on("exit", (code) => (code ? failed(`systemd-run ended with ${code}`) : undefined));
  c.unref();
}
