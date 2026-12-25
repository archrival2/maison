// The worker's side of dashboard settings. A change arrives over the worker's connection, is checked
// against worker.json's schema, written to the file (which stays the source of truth) and applied where it can be
// without a restart. Hand edits of worker.json are noticed and reported, so the dashboard shows them.
import fs from "node:fs";
import { loadConfigFile, writeSecretJson, WorkerConfigFile, CONFIG_SCHEMA_VERSION } from "@maison/shared";

/** The settings the dashboard can change (the coordinator's WORKER_SETTINGS). */
export const EDITABLE = [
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
/** Read whenever they are used: in effect at once. */
const LIVE = new Set(["minDiskFreeMB", "keepFailedJobDirs", "cacheMaxMB", "assetCacheMB", "assetCacheDays", "backOff"]);
/** Told to the coordinator at registration: in effect once the worker has registered again (it does so when idle). */
const REREGISTER = new Set(["labels", "maxConcurrentJobs", "placement", "sharesHardwareWith"]);

export class WorkerSettings {
  /** A change needs the worker to register again (done when no job runs). */
  needsReconnect = false;
  private snapshot: Record<string, unknown>;
  /** What the file held when last read or written here (compared by content: see check()). */
  private seen = "";
  private timer?: NodeJS.Timeout;

  constructor(
    private o: {
      file: string;
      /** The running configuration (changed in place for the settings that are live). */
      cfg: Record<string, any>;
      /** What it uses for settings the file doesn't have. */
      defaults?: Record<string, unknown>;
      send: (msg: unknown) => void;
      log: (s: string) => void;
      /** Where its data and work folders are (shown on the Machines page). */
      folders?: () => { data: string; work: string; dataFreeMB: number; workFreeMB: number };
    },
  ) {
    this.snapshot = this.values();
  }

  private fileData(): Record<string, unknown> {
    try {
      return { ...((loadConfigFile(this.o.file, "worker").data ?? {}) as Record<string, unknown>) };
    } catch {
      return {};
    }
  }

  /** The editable settings as the file has them. */
  values(): Record<string, unknown> {
    const d = this.fileData();
    return Object.fromEntries(EDITABLE.filter((k) => k in d).map((k) => [k, d[k]]));
  }

  report(before?: Record<string, unknown>) {
    // A full report reads the file. A hand edit not noticed yet goes first, as its own report with the old values, so
    // the coordinator's history has the edit before its view shows the new value (check() calls report(before)).
    if (!before) this.check();
    let folders;
    try {
      folders = this.o.folders?.();
    } catch {}
    this.o.send({ type: "settings_report", values: this.values(), live: [...LIVE, ...REREGISTER], ...(before ? { before } : {}), ...(folders ? { folders } : {}) });
  }

  /** Use a new value now; none means the default, which the worker fills in only when it starts. */
  private apply(key: string, value: unknown) {
    const v = value ?? this.o.defaults?.[key];
    if (v === undefined) delete this.o.cfg[key];
    else this.o.cfg[key] = v;
  }

  /** One change from the coordinator. */
  set(m: { id: number; key: string; value: unknown }) {
    // A hand edit made just before this change is reported as one first; this write would otherwise hide it.
    this.check();
    const reply = (r: { ok: boolean; restart?: boolean; error?: string }) => this.o.send({ type: "settings_result", id: m.id, ...r });
    if (!(EDITABLE as readonly string[]).includes(m.key)) return reply({ ok: false, error: `"${m.key}" can't be changed from the dashboard` });
    let cur: Record<string, unknown>;
    try {
      cur = (loadConfigFile(this.o.file, "worker").data ?? {}) as Record<string, unknown>;
    } catch (e: any) {
      // Written now, everything else in the file would be lost.
      return reply({ ok: false, error: `the machine's settings file can't be read, so nothing was changed: ${e.message}` });
    }
    const next: Record<string, unknown> = { ...cur, schemaVersion: CONFIG_SCHEMA_VERSION.worker };
    if (m.value === null || m.value === undefined) delete next[m.key];
    else next[m.key] = m.value;
    const r = WorkerConfigFile.safeParse(next);
    if (!r.success) return reply({ ok: false, error: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    try {
      writeSecretJson(this.o.file, next);
    } catch (e: any) {
      return reply({ ok: false, error: `couldn't write ${this.o.file}: ${e.message}` });
    }
    this.snapshot = this.values();
    // Its own write isn't a hand edit.
    try {
      this.seen = fs.readFileSync(this.o.file, "utf8");
    } catch {}
    const live = LIVE.has(m.key) || REREGISTER.has(m.key);
    if (live) {
      this.apply(m.key, m.value === null || m.value === undefined ? undefined : (r.data as any)[m.key]);
      if (REREGISTER.has(m.key)) this.needsReconnect = true;
    }
    this.o.log(`settings: ${m.key} changed from the dashboard${live ? "" : " (takes effect after a restart)"}`);
    reply({ ok: true, restart: !live });
    this.report();
  }

  /** Notice hand edits of worker.json (every 5 s). */
  watch(ms = 5000) {
    this.timer = setInterval(() => this.check(), ms);
    this.timer.unref();
  }

  check() {
    // By content, not by modified time: NTFS can give two writes within one clock tick the same time.
    let raw: string;
    try {
      raw = fs.readFileSync(this.o.file, "utf8");
    } catch {
      return;
    }
    if (raw === this.seen) return;
    this.seen = raw;
    const before = this.snapshot;
    let after: Record<string, unknown>;
    try {
      const d = (loadConfigFile(this.o.file, "worker").data ?? {}) as Record<string, unknown>;
      after = Object.fromEntries(EDITABLE.filter((k) => k in d).map((k) => [k, d[k]]));
    } catch (e: any) {
      this.o.log(`settings: worker.json was edited but doesn't load (${e.message}); keeping what is running`);
      return;
    }
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    this.snapshot = after;
    for (const k of EDITABLE) {
      if (JSON.stringify(before[k]) === JSON.stringify(after[k]) || !(LIVE.has(k) || REREGISTER.has(k))) continue;
      this.apply(k, after[k]);
      if (REREGISTER.has(k)) this.needsReconnect = true;
    }
    this.o.log("settings: worker.json changed by hand");
    this.report(before);
  }

  close() {
    clearInterval(this.timer);
  }
}
