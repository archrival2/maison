// Settings on the dashboard. The files stay the source of truth: a change made here is validated against the
// same schema, written to coordinator.json (or sent to the worker, which writes its worker.json), applied without a
// restart where it can be, and recorded with the old value so it can be undone. A hand edit of the file shows up here
// within seconds and is recorded too. Security settings (auth, TLS, allowed hosts and origins) are shown but changed
// only in the file; tokens are never shown.
import crypto from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { CoordinatorConfigFile, WorkerConfigFile, loadConfigFile, writeSecretJson, CONFIG_SCHEMA_VERSION, profileToolProblems, secretHash } from "@maison/shared";
import type { DB } from "./db.js";
import { DEFAULTS, type CoordinatorConfig } from "./config.js";
import type { Coordinator } from "./core.js";
import { log } from "./log.js";

/** live: takes effect at once; restart: written now, used after a restart; file: shown, changed only by hand. */
export type Edit = "live" | "restart" | "file";

export class SettingsError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

type Ctx = { c: Coordinator; cfg: CoordinatorConfig };
/** A key with a dot is one field of an object in the file. */
type Def = { edit: Edit; owner?: true; apply?: (v: any, x: Ctx) => void };
const opt = (name: string, f: (v: any) => unknown = (v) => v): Def => ({ edit: "live", apply: (v, x) => x.c.updateOptions({ [name]: f(v) } as any) });

/** The coordinator's settings that the dashboard shows. Anything else (tokens, the schema version) is never shown. */
export const COORDINATOR_SETTINGS: Record<string, Def> = {
  defaultTimeoutSec: opt("defaultTimeoutSec"),
  pinnedOfflineGraceSec: opt("pinnedOfflineGraceMs", (v) => v * 1000),
  retentionDays: opt("retentionDays"),
  artifactMaxMB: opt("artifactMaxMB"),
  artifactRetentionDays: opt("artifactRetentionDays"),
  artifactMinFreeMB: opt("artifactMinFreeMB"),
  assetRetentionDays: opt("assetRetentionDays"),
  approvedPlugins: opt("approvedPlugins", (v) => v ?? []),
  // Whether projects nobody trusted yet run in the sandbox (off by default), and which are trusted.
  "sandbox.untrustedRepos": { edit: "live", apply: (_v, x) => x.c.updateOptions({ sandbox: x.cfg.sandbox }) },
  "sandbox.trustedRepos": { edit: "live", apply: (_v, x) => x.c.updateOptions({ sandbox: x.cfg.sandbox }) },
  perfBaselines: { edit: "live" },
  disabledPlugins: opt("disabledPlugins", (v) => v ?? []),
  // The limits of keys: one of them doesn't widen itself.
  profiles: { edit: "live", owner: true },
  clientProfiles: { edit: "live", owner: true },
  aiSummaries: { edit: "live", apply: (v, x) => x.c.updateOptions({ aiSummaries: { ...x.c.options.aiSummaries, enabled: !!v } }) },
  aiSummaryWorkers: { edit: "live", apply: (v, x) => x.c.updateOptions({ aiSummaries: { enabled: !!x.c.options.aiSummaries?.enabled, ...x.c.options.aiSummaries, workers: v ?? [] } }) },
  models: { edit: "live", apply: (v, x) => (x.c.updateOptions({ models: v ?? {} }), x.c.models.reload()) },
  maxBundleMB: { edit: "live" },
  scheduling: { edit: "live" },
  sessionHours: { edit: "live" },
  checkForUpdates: { edit: "live" },
  llmConcurrency: { edit: "restart" },
  host: { edit: "restart" },
  port: { edit: "restart" },
  // Sign-in and setup links lead there, with their one-time secret.
  publicUrl: { edit: "restart", owner: true },
  mdns: { edit: "restart" },
  // What the pool runs and gives out: plugins with their commands, and the code that machines update to.
  definitions: { edit: "restart", owner: true },
  gitRepos: { edit: "restart", owner: true },
  // Protections: changed by the owner in the file, never through a key.
  requireAuth: { edit: "file" },
  tls: { edit: "file" },
  graceUntil: { edit: "file" },
  legacyTokens: { edit: "file" },
  plainHttp: { edit: "file" },
  allowedHosts: { edit: "file" },
  allowedOrigins: { edit: "file" },
};

/** A worker's settings the dashboard shows; the worker says which take effect at once. */
export const WORKER_SETTINGS = [
  "labels",
  "maxConcurrentJobs",
  "maxGpuJobs",
  "placement",
  "minDiskFreeMB",
  "keepFailedJobDirs",
  "warmWorkspaces",
  "cacheMaxMB",
  "assetCacheMB",
  "assetCacheDays",
  "backOff",
  "llmModel",
  "llmDetect",
  "llmServers",
  "probes",
  "tools",
  "findTools",
  "sharesHardwareWith",
] as const;

/** Worker settings that name programs, which the worker then runs. */
const OWNER_WORKER = ["probes", "tools"];

const SECRET = "(set)";
/** API keys inside a value are shown as "(set)"; sent back unchanged, the stored key is kept. */
function hideSecrets(key: string, v: any): any {
  if (key === "models" && v?.endpoints) return { ...v, endpoints: v.endpoints.map((e: any) => (e.apiKey ? { ...e, apiKey: SECRET } : e)) };
  return v;
}
function keepSecrets(key: string, v: any, old: any): any {
  if (key === "models" && Array.isArray(v?.endpoints))
    // Kept only for the same endpoint at the same address: a changed URL would send the stored key there.
    return {
      ...v,
      endpoints: v.endpoints.map((e: any) => {
        if (e.apiKey !== SECRET) return e;
        const was = old?.endpoints?.find((o: any) => o.name === e.name);
        if (was && was.url !== e.url) throw new SettingsError(400, `endpoint ${e.name}: its URL changed, so its API key isn't kept; enter the key again`);
        return { ...e, apiKey: was?.apiKey };
      }),
    };
  return v;
}

const shape = (s: z.ZodObject<any>, key: string): z.ZodTypeAny => {
  const [top, field] = key.split(".");
  let t = (s.shape as Record<string, z.ZodTypeAny>)[top];
  if (!field || !t) return t;
  while (!("shape" in t)) t = (t as any).unwrap();
  return (t.shape as Record<string, z.ZodTypeAny>)[field];
};
/** A setting's value in the file or the running config; `put` changes a copy's. */
const get = (o: Record<string, any>, key: string) => {
  const [top, field] = key.split(".");
  return field ? o[top]?.[field] : o[top];
};
function put(o: Record<string, any>, key: string, v: unknown) {
  const [top, field] = key.split(".");
  if (field) o[top] = { ...o[top], [field]: v };
  else if (v === undefined) delete o[top];
  else o[top] = v;
}
function jsonSchema(t: z.ZodTypeAny | undefined): unknown {
  try {
    return t ? z.toJSONSchema(t, { unrepresentable: "any" }) : {};
  } catch {
    return {};
  }
}

/** What is wrong with each profile's tool list, as "profile NAME: ...". */
export function profilesProblems(profiles: Record<string, { tools?: string[] }> | undefined): string[] {
  return Object.entries(profiles ?? {}).flatMap(([n, p]) => (p.tools ? profileToolProblems(p.tools).map((x) => `profile ${n}: ${x}`) : []));
}

/** Check one value against its field of the file's schema (null removes the key: the default). */
export function validate(kind: "coordinator" | "worker", key: string, value: unknown): unknown {
  const t = shape(kind === "coordinator" ? CoordinatorConfigFile : WorkerConfigFile, key);
  if (!t) throw new SettingsError(400, `${kind}.json has no setting "${key}"`);
  if (value === null) return undefined;
  const r = t.safeParse(value);
  if (!r.success) throw new SettingsError(400, `${key}: ${r.error.issues.map((i) => `${i.path.length ? i.path.join(".") + ": " : ""}${i.message}`).join("; ")}`);
  if (kind === "coordinator" && key === "profiles") {
    const problems = profilesProblems(r.data as Record<string, { tools?: string[] }>);
    if (problems.length) throw new SettingsError(400, `profiles: ${problems.join("; ")}`);
  }
  return r.data;
}

export interface SettingItem {
  key: string;
  value: unknown;
  /** Set in the file (otherwise the default is in effect). */
  inFile: boolean;
  edit: Edit;
  description: string;
  schema: unknown;
}

export interface HistoryRow {
  id: number;
  at: number;
  target: string;
  key: string;
  old: unknown;
  new: unknown;
  by: string;
  origin: string;
  status: string;
  note: string;
}

const parse = (s: string | null) => (s === null || s === undefined ? undefined : JSON.parse(s));

export class Settings {
  private fileData: Record<string, unknown> = {};
  private written = "";
  private timer?: NodeJS.Timeout;

  constructor(
    private o: {
      db: DB;
      file: string;
      ctx: Ctx;
      /** Send a worker a settings change; false if it is offline (then it waits). */
      sendWorker?: (workerId: string, change: { id: number; key: string; value: unknown }) => boolean;
      /** What a worker reported: its settings and which take effect at once. */
      workerReport?: (workerId: string) => { values: Record<string, unknown>; live: string[]; folders?: { data: string; work: string; dataFreeMB: number; workFreeMB: number } } | undefined;
    },
  ) {
    this.fileData = this.readFile();
  }

  private readFile(): Record<string, unknown> {
    try {
      const raw = fs.readFileSync(this.o.file, "utf8");
      const { data } = loadConfigFile(this.o.file, "coordinator");
      if (!this.written) this.written = secretHash(raw);
      return { ...((data ?? {}) as Record<string, unknown>) };
    } catch {
      return {};
    }
  }

  /** The coordinator's settings: what is in effect, whether the file sets it, how it can be changed. */
  coordinator(): { file: string; items: SettingItem[] } {
    const cfg = this.o.ctx.cfg as unknown as Record<string, unknown>;
    const items = Object.entries(COORDINATOR_SETTINGS).map(([key, d]) => {
      const t = shape(CoordinatorConfigFile, key);
      return { key, value: hideSecrets(key, get(cfg, key)), inFile: get(this.fileData, key) !== undefined, edit: d.edit, description: t?.description ?? "", schema: jsonSchema(t) };
    });
    return { file: this.o.file, items };
  }

  /** A worker's settings as it last reported them, with changes still waiting for it. */
  worker(workerId: string): { items: SettingItem[]; pending: HistoryRow[]; reported: boolean; folders?: { data: string; work: string; dataFreeMB: number; workFreeMB: number } } {
    const r = this.o.workerReport?.(workerId);
    const pending = this.history({ target: `worker:${workerId}`, status: "pending" });
    const items = WORKER_SETTINGS.map((key) => {
      const t = shape(WorkerConfigFile, key);
      const p = pending.filter((h) => h.key === key).at(-1);
      return { key, value: p ? p.new : r?.values[key], inFile: !!r && key in r.values, edit: (r?.live.includes(key) ? "live" : "restart") as Edit, description: t?.description ?? "", schema: jsonSchema(t) };
    });
    return { items, pending, reported: !!r, ...(r?.folders ? { folders: r.folders } : {}) };
  }

  private record(target: string, key: string, old: unknown, val: unknown, by: string, origin: string, status: string, note = ""): number {
    const r = this.o.db
      .prepare(`INSERT INTO settings_history (at, target, key, old_json, new_json, by, origin, status, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(Date.now(), target, key, old === undefined ? null : JSON.stringify(old), val === undefined ? null : JSON.stringify(val), by, origin, status, note);
    return Number(r.lastInsertRowid);
  }

  /**
   * A list is saved whole, so the page says what it showed (`was`): a change made meanwhile isn't dropped. Without
   * `was` (a script, a single value) the new value simply counts.
   */
  private sameAs(was: unknown, items: SettingItem[], key: string) {
    if (was === undefined) return;
    if (JSON.stringify(items.find((i) => i.key === key)?.value ?? null) !== JSON.stringify(was)) throw new SettingsError(409, "This was changed somewhere else a moment ago. Look at it again, then repeat your change.");
  }

  /** Change one coordinator setting: validated, written to the file, applied if it can be. */
  setCoordinator(key: string, value: unknown, by: string, origin = "", owner = false, was?: unknown): { id: number; restart: boolean } {
    const d = COORDINATOR_SETTINGS[key];
    if (!d) throw new SettingsError(400, `"${key}" is not a setting the dashboard changes`);
    if (d.owner && !owner) throw new SettingsError(403, `only the owner changes ${key}: sign in as the owner`);
    if (d.edit === "file") throw new SettingsError(403, `${key} protects the coordinator: change it in ${this.o.file} by hand`);
    this.sameAs(was, this.coordinator().items, key);
    // Written back whole: a file that can't be read (a typo in a hand edit) would lose its keys and protections.
    try {
      if (!loadConfigFile(this.o.file, "coordinator").data) throw new Error("the file isn't there");
    } catch (e) {
      throw new SettingsError(409, `The coordinator's settings file can't be read, so nothing was changed. Correct it by hand first. ${(e as Error).message}`);
    }
    const cur = this.readFile();
    const v = validate("coordinator", key, keepSecrets(key, value, get(cur, key)));
    const next: Record<string, unknown> = { ...cur, schemaVersion: CONFIG_SCHEMA_VERSION.coordinator };
    put(next, key, v);
    writeSecretJson(this.o.file, next);
    this.written = secretHash(fs.readFileSync(this.o.file, "utf8"));
    this.fileData = this.readFile();
    this.apply(key, v);
    const id = this.record("coordinator", key, get(cur, key), v, by, origin, d.edit === "live" ? "applied" : "restart");
    log.info(`settings: ${key} changed by ${by}${d.edit === "restart" ? " (takes effect after a restart)" : ""}`);
    return { id, restart: d.edit === "restart" };
  }

  private apply(key: string, v: unknown) {
    const d = COORDINATOR_SETTINGS[key];
    if (d?.edit !== "live") return;
    v ??= DEFAULTS[key as keyof typeof DEFAULTS];
    put(this.o.ctx.cfg as any, key, v);
    d.apply?.(v, this.o.ctx);
  }

  /** Change one worker setting: sent at once if the worker is online, otherwise kept as pending until it is. */
  setWorker(workerId: string, key: string, value: unknown, by: string, origin = "", owner = false, was?: unknown): { id: number; status: string } {
    if (!(WORKER_SETTINGS as readonly string[]).includes(key)) throw new SettingsError(400, `"${key}" is not a worker setting the dashboard changes`);
    if (OWNER_WORKER.includes(key) && !owner) throw new SettingsError(403, `only the owner changes ${key}: sign in as the owner`);
    this.sameAs(was, this.worker(workerId).items, key);
    const v = validate("worker", key, value);
    const old = this.o.workerReport?.(workerId)?.values[key];
    // A newer change replaces one still waiting.
    this.o.db.prepare(`UPDATE settings_history SET status = 'replaced' WHERE target = ? AND key = ? AND status = 'pending'`).run(`worker:${workerId}`, key);
    const id = this.record(`worker:${workerId}`, key, old, v, by, origin, "pending");
    const sent = this.o.sendWorker?.(workerId, { id, key, value: v ?? null }) ?? false;
    return { id, status: sent ? "sent" : "pending" };
  }

  /** Changes still waiting for a worker (sent again when it connects). */
  resendPending(workerId: string) {
    for (const h of this.history({ target: `worker:${workerId}`, status: "pending" })) this.o.sendWorker?.(workerId, { id: h.id, key: h.key, value: h.new ?? null });
  }

  /** The worker's answer to a change: applied (live or after its restart) or refused with the reason. */
  workerResult(workerId: string, r: { id: number; ok: boolean; restart?: boolean; error?: string }) {
    const status = !r.ok ? "failed" : r.restart ? "restart" : "applied";
    this.o.db.prepare(`UPDATE settings_history SET status = ?, note = ? WHERE id = ? AND target = ? AND status = 'pending'`).run(status, r.error ?? "", r.id, `worker:${workerId}`);
  }

  /** A worker's file changed by hand: record what changed. */
  workerFileChanged(workerId: string, before: Record<string, unknown>, after: Record<string, unknown>) {
    for (const key of WORKER_SETTINGS) {
      if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
      this.record(`worker:${workerId}`, key, before[key], after[key], `hand edit of ${workerId}'s worker.json`, "file", "applied");
    }
  }

  history(f: { target?: string; status?: string; limit?: number } = {}): HistoryRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (f.target) where.push("target = ?"), args.push(f.target);
    if (f.status) where.push("status = ?"), args.push(f.status);
    const rows = this.o.db.prepare(`SELECT * FROM settings_history ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id ${f.limit ? "DESC LIMIT " + Math.trunc(f.limit) : "ASC"}`).all(...args) as any[];
    return rows.map((r) => ({ id: r.id, at: r.at, target: r.target, key: r.key, old: hideSecrets(r.key, parse(r.old_json)), new: hideSecrets(r.key, parse(r.new_json)), by: r.by, origin: r.origin, status: r.status, note: r.note }));
  }

  /** A secret added, changed or removed: its bindings, never its value. */
  recordSecret(name: string, old: unknown, val: unknown, by: string) {
    this.record("secrets", name, old, val, by, "", "applied");
  }

  /** Put back the value a change replaced (itself a change, so it can be undone too). */
  undo(id: number, by: string, origin = "", owner = false): { id: number } {
    const r = this.o.db.prepare(`SELECT * FROM settings_history WHERE id = ?`).get(id) as any;
    if (!r) throw new SettingsError(404, `no change ${id}`);
    if (r.target === "secrets") throw new SettingsError(400, "a secret's change can't be undone (its old value isn't kept): set it again");
    // Putting the old value back would drop a newer change too.
    const last = this.o.db.prepare(`SELECT new_json FROM settings_history WHERE target = ? AND key = ? AND status NOT IN ('failed', 'replaced') ORDER BY id DESC LIMIT 1`).get(r.target, r.key) as { new_json: string | null } | undefined;
    if (last && last.new_json !== r.new_json) throw new SettingsError(409, "This was changed again since. Undo the newer change first.");
    const old = parse(r.old_json) ?? null;
    if (r.target === "coordinator") return this.setCoordinator(r.key, old, by, origin || `undo of change ${id}`, owner);
    return this.setWorker(r.target.slice("worker:".length), r.key, old, by, origin || `undo of change ${id}`, owner);
  }

  /** Pick up hand edits of coordinator.json (every 2 s): valid ones are applied and recorded, invalid ones logged. */
  watch(ms = 2000) {
    this.timer = setInterval(() => this.checkFile(), ms);
    this.timer.unref();
  }
  close() {
    clearInterval(this.timer);
  }

  checkFile() {
    // By content, not by time: two writes within one clock tick (about 16 ms on Windows) can leave NTFS with the
    // same modified time, and a hand edit right after a dashboard change was then never seen.
    let raw: string;
    try {
      raw = fs.readFileSync(this.o.file, "utf8");
    } catch {
      return;
    }
    if (secretHash(raw) === this.written) return;
    this.written = secretHash(raw);
    let next: Record<string, unknown>;
    try {
      const { data } = loadConfigFile(this.o.file, "coordinator");
      next = { ...((data ?? {}) as Record<string, unknown>) };
    } catch (e: any) {
      log.warn(`settings: ${this.o.file} was edited but doesn't load (${e?.message}); the running coordinator keeps what it had`);
      return;
    }
    const before = this.fileData;
    this.fileData = next;
    for (const [key, d] of Object.entries(COORDINATOR_SETTINGS)) {
      const [was, now] = [get(before, key), get(next, key)];
      if (JSON.stringify(was) === JSON.stringify(now)) continue;
      this.apply(key, now);
      this.o.ctx.c.guarded("noting a hand edit of coordinator.json", () => this.record("coordinator", key, was, now, "hand edit of coordinator.json", "file", d.edit === "live" ? "applied" : "restart"));
      log.info(`settings: ${key} changed in coordinator.json${d.edit === "live" ? "" : " (takes effect after a restart)"}`);
    }
  }
}
