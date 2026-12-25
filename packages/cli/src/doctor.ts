// maison doctor. Checks this machine's setup and, when a coordinator answers, the pool's health, and says what
// to fix. It only reads: it changes no file, service or setting (config files are parsed here, not loaded, since
// loading one upgrades it).
import fs from "node:fs";
import path from "node:path";
import { CoordinatorConfigFile, FORMAT_VERSION, inRelease, LOG_CAPS, nodeSupported, parseJsonc, releaseRoot, WorkerConfigFile } from "@maison/shared";
import * as folders from "../../../scripts/folders.mjs";
import { apiTry, coordinatorUrl } from "./core.js";
import { verifyTree } from "./install.js";
import { askCoordinator, defaultData, manifestInfo, serviceState, type Io } from "./setup.js";
import type { Role } from "./setup-service.js";

/** `plain`: the same for the setup page, which has no commands and doesn't say coordinator or worker. */
export type Check = { area: "machine" | "pool"; status: "ok" | "warn" | "fail"; what: string; fix?: string; plain?: Plain };
export type Plain = { what: string; fix?: string };

const MB = 1024 * 1024;
const LOW_MB = 1024;
const FULL_MB = 256;
/** A job queued longer than this, with no worker able to take it, is worth a look. */
const STUCK_MIN = 10;
const SKEW_SEC = 60;
/** A worker's last jobs that are looked at, within a day, and how many must have ended in error to say so. */
const RECENT_JOBS = 10;

/** A first error line that is the machine's, not the job's: it couldn't start a process, ran out of memory or space. */
const MACHINE_ERROR = /\bspawn \S+ E[A-Z]+\b|\b(EAGAIN|ENOMEM|EMFILE|ENFILE|ENOSPC)\b|ran out of space/;
const firstError = (j: any) => String(j.error ?? j.summary?.errors?.[0] ?? "").split("\n")[0]!.trim().slice(0, 160);

/**
 * Workers that are online but whose recent jobs mostly end in error: the job's status is error, or it failed with an
 * error of the machine's (spawn ... EAGAIN, out of memory or space). "To check", with the error seen most: it may be
 * the jobs, not the machine.
 */
export function erroringWorkers(jobs: any[], now = Date.now()): { worker: string; errors: number; of: number; first?: string }[] {
  const by = new Map<string, any[]>();
  for (const j of jobs)
    if (j.workerId && j.finishedAt && now - Number(j.finishedAt) < 86_400_000 && ["passed", "failed", "error", "timeout"].includes(j.status)) by.set(j.workerId, [...(by.get(j.workerId) ?? []), j]);
  const out: { worker: string; errors: number; of: number; first?: string }[] = [];
  for (const [worker, list] of by) {
    const recent = list.sort((a, b) => Number(b.finishedAt) - Number(a.finishedAt)).slice(0, RECENT_JOBS);
    const errs = recent.filter((j) => j.status === "error" || MACHINE_ERROR.test(firstError(j)));
    if (recent.length < 3 || errs.length * 2 <= recent.length) continue;
    const firsts = new Map<string, number>();
    for (const j of errs) {
      const line = firstError(j);
      if (line) firsts.set(line, (firsts.get(line) ?? 0) + 1);
    }
    const first = [...firsts].sort((a, b) => b[1] - a[1])[0]?.[0];
    out.push({ worker, errors: errs.length, of: recent.length, ...(first ? { first } : {}) });
  }
  return out;
}

/** Free space where `dir` is (or its nearest existing parent), in MB. */
function freeMB(dir: string): number | undefined {
  const bytes = folders.freeAt(dir);
  return bytes === undefined ? undefined : Math.floor(bytes / MB);
}

/** A config file as it is: parsed and checked, never upgraded or written. */
function readConfig(file: string, kind: "coordinator" | "worker"): { ok: true; data: any } | { ok: false; why: string } | undefined {
  if (!fs.existsSync(file)) return undefined;
  let data: any;
  try {
    data = parseJsonc(fs.readFileSync(file, "utf8"));
  } catch (e: any) {
    return { ok: false, why: `isn't valid JSON (${e.message})` };
  }
  const current = FORMAT_VERSION[kind === "coordinator" ? "coordinator-config" : "worker-config"];
  // An older file is upgraded when its program starts; its fields are checked then.
  if (typeof data?.schemaVersion === "number" && data.schemaVersion > current)
    return { ok: false, why: `is from a newer Maison (schemaVersion ${data.schemaVersion}; this one reads up to ${current})` };
  if ((data?.schemaVersion ?? 0) < current) return { ok: true, data };
  const p = (kind === "coordinator" ? CoordinatorConfigFile : WorkerConfigFile).safeParse(data);
  if (!p.success) return { ok: false, why: p.error.issues.map((i) => `${i.path.join(".") || "(top)"}: ${i.message}`).join("; ") };
  return { ok: true, data };
}

const SILENT: Plain = { what: "The pool isn't responding.", fix: "Check that the machine that runs it is on and on this network." };

/** This machine: Node, the install, folders and space, config, services, logs, and its worker as the coordinator sees it. */
export async function machineChecks(io: Io, data = defaultData(io)): Promise<Check[]> {
  const out: Check[] = [];
  const add = (status: Check["status"], what: string, fix?: string, plain?: Plain) => out.push({ area: "machine", status, what, ...(fix ? { fix } : {}), ...(plain ? { plain } : {}) });
  const setUp: Plain = { what: "Maison isn't set up here.", fix: "Set it up on this page." };

  if (nodeSupported()) add("ok", `Node ${process.versions.node}`);
  else add("fail", `Node ${process.versions.node} is too old for Maison`, "install Node 22.19.0 or newer (on Node 24, 24.5.0 or newer), then run maison setup service again", { what: `Node ${process.versions.node} is too old for Maison.`, fix: "Install Node 24." });

  const tree = manifestInfo();
  if (inRelease()) {
    try {
      verifyTree(releaseRoot()!);
      add("ok", `maison ${tree.version ?? "?"} (${tree.commit ?? "?"}), its files match the release`);
    } catch (e: any) {
      add("fail", `the installed release is damaged: ${e.message}`, "install it again, or run maison update to move to a good release", { what: "Some of Maison's own files are damaged.", fix: "Install Maison again. Your settings stay." });
    }
  } else add("ok", `maison ${tree.version ?? "?"} (${tree.commit ?? "?"}) from a git checkout`);

  const cfgDir = path.join(data, "config");
  const roles: Role[] = [];
  for (const kind of ["coordinator", "worker"] as const) {
    const file = path.join(cfgDir, `${kind}.json`);
    const r = readConfig(file, kind);
    if (!r) continue;
    roles.push(kind);
    if (r.ok) add("ok", `${kind}.json reads`);
    else add("fail", `${file} ${r.why}`, `fix the file, or restore the copy beside it (${kind}.json.v*.bak)`, { what: `Maison can't read ${file}.`, fix: "Correct the file, or restore the copy next to it." });
  }
  if (!fs.existsSync(data)) {
    add("warn", `this machine isn't set up: there is no data folder at ${data}`, "run maison setup", setUp);
    return out;
  }
  if (!roles.length) add("warn", `this machine is neither a coordinator nor a worker yet (no config in ${cfgDir})`, "run maison setup", setUp);

  const work = folders.recordedWork(data) ?? data;
  for (const [name, dir] of [["data", data], ...(roles.includes("worker") && work !== data ? [["work", work]] : [])] as [string, string][]) {
    const free = freeMB(dir);
    if (free === undefined) continue;
    const where = `the ${name} folder's disk (${dir})`;
    const plain = { what: `The disk with Maison's files has ${free} MB free.`, fix: "Free some space, or move Maison's files." };
    if (free < FULL_MB) add("fail", `${where} has ${free} MB free`, "free some space on it: jobs fail and the coordinator stops storing results when it is full", plain);
    else if (free < LOW_MB) add("warn", `${where} has ${free} MB free`, "free some space on it, or move the folder to a bigger disk (maison worker move-data)", plain);
    else add("ok", `${where} has ${(free / 1024).toFixed(1)} GB free`);
  }

  for (const role of roles) {
    const s = serviceState(role, io);
    const plain = { what: "Maison isn't running.", fix: "Choose Repair." };
    if (!s.installed) add("fail", `the ${role} service isn't installed`, `maison setup service --role ${role} --start`, plain);
    else if (!s.active) add("fail", `the ${role} service (${s.unit}) isn't running: ${s.detail}`, `start it with maison setup service --role ${role} --start, and read ${path.join(data, "logs", `${role}.log`)} if it stops again`, plain);
    else add("ok", `the ${role} service (${s.unit}) is running`);
  }

  // Logs: each is capped, so a big one is from something else, or from before the caps.
  const logs = path.join(data, "logs");
  const cap = 2 * Math.max(...Object.values(LOG_CAPS));
  let total = 0;
  for (const f of fs.existsSync(logs) ? fs.readdirSync(logs) : []) {
    let size = 0;
    try {
      size = fs.statSync(path.join(logs, f)).size;
    } catch {
      continue;
    }
    total += size;
    if (size > cap) add("warn", `${path.join(logs, f)} is ${Math.round(size / MB)} MB, more than Maison keeps of any log`, "it is from an older version or another program: remove it once you don't need it", { what: `The log ${path.join(logs, f)} is ${Math.round(size / MB)} MB.`, fix: "Delete it once you don't need it." });
  }
  if (fs.existsSync(logs)) add("ok", `the logs take ${Math.round(total / MB)} MB (${logs})`);

  const w = roles.includes("worker") ? readConfig(path.join(cfgDir, "worker.json"), "worker") : undefined;
  if (w?.ok) {
    const name = w.data.workerId ?? "this worker";
    const refused = { what: "The pool doesn't accept this machine.", fix: "Leave the pool, then join it again." };
    let s: Awaited<ReturnType<typeof askCoordinator>>;
    try {
      s = await askCoordinator(w.data);
    } catch (e: any) {
      // A coordinatorCa that isn't a certificate, for one.
      add("fail", `${name} can't check its coordinator: ${e.message}`, "join again with maison setup join, which writes the coordinator's certificate anew", refused);
      return out;
    }
    if (s.state === "online") add("ok", `${name} is online`);
    else if (s.state === "no-address") add("ok", `${name} finds its coordinator by mDNS`);
    else if (s.state === "waiting") add("warn", `${name} is waiting for the owner's approval`, "approve it on the coordinator's Access page", { what: "This machine is waiting for approval.", fix: "Approve it on the dashboard, in Access." });
    else if (s.state === "refused") add("fail", `the coordinator refused ${name}'s key`, "join again with maison setup join", refused);
    else if (s.state === "unreachable") add("fail", `${name} can't reach its coordinator at ${w.data.coordinatorUrl}: ${s.why}`, "check that the coordinator runs and that this machine can reach it (maison discover)", SILENT);
    else add("warn", `${name} is ${s.state === "offline" ? "offline" : "not connected yet"} by the coordinator's account`, `start it with maison setup service --role worker --start`, { what: "The pool shows this machine as offline.", fix: "Choose Repair." });
  }
  return out;
}

/** The pool, as the coordinator this CLI uses sees it: its storage, its clock, workers and stuck jobs. */
export async function poolChecks(): Promise<Check[]> {
  const out: Check[] = [];
  const add = (status: Check["status"], what: string, fix?: string, plain?: Plain) => out.push({ area: "pool", status, what, ...(fix ? { fix } : {}), ...(plain ? { plain } : {}) });
  let url: string;
  try {
    url = await coordinatorUrl();
  } catch (e: any) {
    add("warn", `no coordinator to ask: ${e.message}`, "give this CLI one with maison login, or --url", { what: "This machine has no pool to send jobs to.", fix: "Leave the pool, then join it again." });
    return out;
  }
  let health: any;
  let skew: number | undefined;
  try {
    const r = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(5000) });
    const date = Date.parse(r.headers.get("date") ?? "");
    if (Number.isFinite(date)) skew = Math.round((Date.now() - date) / 1000);
    health = await r.json();
  } catch (e: any) {
    add("fail", `the coordinator at ${url} doesn't answer: ${e?.cause?.message ?? e.message}`, "start it (maison setup service --role coordinator --start on its machine), or check the network", SILENT);
    return out;
  }
  add("ok", `the coordinator at ${url} answers${health.version ? ` (maison ${health.version}, ${health.commit ?? "?"})` : ""}`);
  if (health.problem) add("fail", health.problem);
  if (skew !== undefined && Math.abs(skew) > SKEW_SEC)
    add("warn", `this machine's clock is ${Math.abs(skew)} s ${skew > 0 ? "ahead of" : "behind"} the coordinator's`, "turn on automatic time on both machines: schedules, keys and certificates need the right time");

  const ws = await apiTry<any>("GET", "/api/workers?all=1");
  if (!ws.ok) {
    add("warn", `can't read the pool (${ws.status === 401 || ws.status === 403 ? "this key may not read it" : ws.error})`, "use a key with read access, such as the owner's, to check the workers and jobs", { what: "The pool doesn't accept this machine.", fix: "Leave the pool, then join it again." });
    return out;
  }
  const workers: any[] = Array.isArray(ws.data) ? ws.data : (ws.data.workers ?? []);
  const online = workers.filter((w) => w.online);
  if (!workers.length) add("warn", "no worker has joined", "on each machine that should run jobs: maison setup");
  else add(online.length ? "ok" : "fail", `${online.length} of ${workers.length} workers are online`, online.length ? undefined : "start a worker's service: maison setup service --role worker --start");
  for (const w of workers) {
    if (!w.online) add("warn", `${w.workerId} is offline${w.lastSeen ? `, last seen ${w.lastSeen}` : ""}`, `check its service on that machine (maison doctor there), or forget it with maison worker forget ${w.workerId}`);
    else if (w.healthy === false) add("warn", `${w.workerId} refuses jobs: ${w.problem ?? "it says it is unhealthy"}`, `read its worker.log, or run maison doctor on it`);
    if (w.online && w.upToDate === false) add("warn", `${w.workerId} runs ${w.version ?? "another version"}, not the coordinator's`, `update it: maison update on that machine`);
    if (w.online && typeof w.diskFreeMB === "number" && w.diskFreeMB < LOW_MB) add("warn", `${w.workerId} has ${w.diskFreeMB} MB free in its work folder`, "free some space there; maison worker move-data moves it to a bigger disk");
  }

  const qs = await apiTry<any>("GET", "/api/jobs?limit=500");
  if (qs.ok) {
    const jobs: any[] = Array.isArray(qs.data) ? qs.data : (qs.data.jobs ?? []);
    for (const e of erroringWorkers(jobs))
      add("warn", `${e.worker} ended ${e.errors} of its last ${e.of} jobs in error${e.first ? ` (${e.first})` : ""}`, `read its worker.log, or run maison doctor on it: online isn't the same as able to run jobs`);
    const old = jobs.filter((j) => j.status === "queued" && Date.now() - Number(j.createdAt ?? Date.now()) > STUCK_MIN * 60_000);
    for (const j of old.slice(0, 5)) {
      const v = await apiTry<any>("GET", `/api/jobs/${j.id}`);
      const why = v.ok ? v.data.waitingBecause : undefined;
      add("warn", `job ${j.id} has waited more than ${STUCK_MIN} minutes${why ? `: ${why}` : ""}`, `cancel it with maison cancel ${j.id}, or bring up a worker that can take it`);
    }
    if (old.length > 5) add("warn", `${old.length - 5} more jobs have waited more than ${STUCK_MIN} minutes`);
  }
  return out;
}

/** The report: problems first, each with what to do, then what is fine. */
export function doctorText(checks: Check[]): string {
  const rank = { fail: 0, warn: 1, ok: 2 } as const;
  const word = { fail: "problem", warn: "check  ", ok: "ok     " } as const;
  const sorted = [...checks].sort((a, b) => rank[a.status] - rank[b.status]);
  const lines = sorted.map((c) => `${word[c.status]}  ${c.area === "pool" ? "pool: " : ""}${c.what}${c.fix ? `\n         fix: ${c.fix}` : ""}`);
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  const head = fails ? `${fails} problem${fails > 1 ? "s" : ""} to fix${warns ? `, ${warns} to check` : ""}.` : warns ? `Nothing broken; ${warns} to check.` : "Everything checked is fine.";
  return [head, "", ...lines].join("\n");
}
