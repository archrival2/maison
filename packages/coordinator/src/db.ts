import { Db } from "./sqlite.js";
import fs from "node:fs";
import path from "node:path";
import type { JobSpec, JobStatus, JobSummary, JobRequirements, Shard, SourceSpec, WorkerInfo } from "@maison/shared";
import type { PluginSpec } from "./plugins.js";

export interface JobRow {
  id: string;
  repo_name: string;
  source_json: string;
  type: string;
  action: string;
  command: string | null;
  args_json: string;
  cwd: string | null;
  env_json: string;
  requirements_json: string;
  timeout_sec: number;
  status: JobStatus;
  worker_id: string | null;
  attempts: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  exit_code: number | null;
  duration_ms: number | null;
  summary_json: string | null;
  error: string | null;
  log_lines: number;
  /** The number of its worker's last stored `log` message, in this attempt. */
  log_n: number;
  /** Worker the job was most recently dispatched to (kept when it is requeued). */
  last_worker_id: string | null;
  /** Slot index on the worker (0..maxConcurrentJobs-1), for the dashboard's lanes. */
  slot: number | null;
  /** 1: the job asked for a clean workspace. */
  clean: number | null;
  /** AI failure summary (JSON AiSummary), attached after the verdict when a local model was available. */
  ai_summary: string | null;
  /** All-OS group (g-...) the job belongs to. */
  group_id: string | null;
  /** Artifact globs (JSON string[]) and the job's options for them. */
  artifact_globs: string | null;
  /** What happened to the artifacts (JSON ArtifactRecord); null while none were reported. */
  artifacts: string | null;
  /** --same (JSON Job.same). */
  same_json: string | null;
  /** Of a search for a commit (JSON BisectJob). */
  bisect_json: string | null;
  app_json: string | null;
  keep_on_failure: number | null;
  /** This job's piece of a sharded group (JSON Shard); render_json is unused. */
  shard_json: string | null;
  render_json: string | null;
  /** A plugin job (JSON PluginSpec); the job it is a copy of (a straggler run twice); why it went where it did. */
  plugin_json: string | null;
  agent_json?: string | null;
  dup_of: string | null;
  placement: string | null;
  /** Where it was submitted from: "<host>@<address>", for the desktop indicator's notifications. */
  origin: string | null;
}

export interface Job {
  id: string;
  repoName: string;
  source: SourceSpec;
  type: string;
  action: string;
  command?: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  requirements: JobRequirements;
  timeoutSec: number;
  status: JobStatus;
  workerId?: string;
  attempts: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  durationMs?: number;
  summary?: JobSummary;
  error?: string;
  logLines: number;
  slot?: number;
  clean?: boolean;
  aiSummary?: { text: string; model: string; workerId: string; ms: number; at: string };
  groupId?: string;
  artifacts?: string[];
  artifactRecord?: import("./artifacts.js").ArtifactRecord;
  /** An all-OS run whose systems must write the same files: which files, and the systems that couldn't run it. */
  same?: { globs: string[]; notRun: string[] };
  keepOnFailure?: boolean;
  /** One run of a search for the commit that broke something. */
  bisect?: import("./bisect.js").BisectJob;
  /** An app that stays open on this job's machine. */
  app?: import("./apps.js").AppJob;
  shard?: Shard;
  plugin?: PluginSpec;
  dupOf?: string;
  placement?: string;
  origin?: string;
  /** An agent job. */
  agent?: NonNullable<JobSpec["agent"]>;
}

export function rowToJob(r: JobRow): Job {
  return {
    id: r.id,
    repoName: r.repo_name,
    source: JSON.parse(r.source_json),
    type: r.type,
    action: r.action,
    command: r.command ?? undefined,
    args: JSON.parse(r.args_json),
    cwd: r.cwd ?? undefined,
    env: JSON.parse(r.env_json),
    requirements: JSON.parse(r.requirements_json),
    timeoutSec: r.timeout_sec,
    ...(r.clean ? { clean: true } : {}),
    status: r.status,
    workerId: r.worker_id ?? undefined,
    attempts: r.attempts,
    createdAt: r.created_at,
    startedAt: r.started_at ?? undefined,
    finishedAt: r.finished_at ?? undefined,
    exitCode: r.exit_code,
    durationMs: r.duration_ms ?? undefined,
    summary: r.summary_json ? JSON.parse(r.summary_json) : undefined,
    ...(r.ai_summary ? { aiSummary: JSON.parse(r.ai_summary) } : {}),
    ...(r.group_id ? { groupId: r.group_id } : {}),
    ...(r.artifact_globs ? { artifacts: JSON.parse(r.artifact_globs) } : {}),
    ...(r.artifacts ? { artifactRecord: JSON.parse(r.artifacts) } : {}),
    ...(r.same_json ? { same: JSON.parse(r.same_json) } : {}),
    ...(r.bisect_json ? { bisect: JSON.parse(r.bisect_json) } : {}),
    ...(r.app_json ? { app: JSON.parse(r.app_json) } : {}),
    ...(r.keep_on_failure ? { keepOnFailure: true } : {}),
    ...(r.shard_json ? { shard: JSON.parse(r.shard_json) } : {}),
    ...(r.plugin_json ? { plugin: JSON.parse(r.plugin_json) } : {}),
    ...(r.agent_json ? { agent: JSON.parse(r.agent_json) } : {}),
    ...(r.dup_of ? { dupOf: r.dup_of } : {}),
    ...(r.placement ? { placement: r.placement } : {}),
    ...(r.origin ? { origin: r.origin } : {}),
    error: r.error ?? undefined,
    logLines: r.log_lines,
    slot: r.slot ?? undefined,
  };
}

export interface BundleRow {
  id: string;
  repo_name: string;
  head_sha: string;
  prereqs_json: string;
  size: number;
  created_at: number;
}

export interface WorkerRow {
  id: string;
  info_json: string;
  status: "online" | "offline";
  first_seen: number;
  last_seen: number;
}

export type DB = ReturnType<typeof openDb>;

/**
 * Numbered schema migrations (PRAGMA user_version). Each runs once, inside a transaction; never edit a released
 * one, add a new one. Steps must also tolerate databases created before versioning existed (user_version 0 but
 * some tables or columns already present).
 */
const MIGRATIONS: { version: number; name: string; up: (db: Db) => void }[] = [
  {
    version: 1,
    name: "base schema",
    up: (db) => db.exec(`
    CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY,
      info_json TEXT NOT NULL,
      status TEXT NOT NULL,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bundles (
      id TEXT PRIMARY KEY,
      repo_name TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      prereqs_json TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bundles_repo ON bundles(repo_name, created_at);
    CREATE INDEX IF NOT EXISTS bundles_head ON bundles(repo_name, head_sha);
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      repo_name TEXT NOT NULL,
      source_json TEXT NOT NULL,
      type TEXT NOT NULL,
      action TEXT NOT NULL,
      command TEXT,
      args_json TEXT NOT NULL,
      cwd TEXT,
      env_json TEXT NOT NULL,
      requirements_json TEXT NOT NULL,
      timeout_sec INTEGER NOT NULL,
      status TEXT NOT NULL,
      worker_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      exit_code INTEGER,
      duration_ms INTEGER,
      summary_json TEXT,
      error TEXT,
      log_lines INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, created_at);
    CREATE TABLE IF NOT EXISTS logs (
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      ts INTEGER NOT NULL,
      stream TEXT NOT NULL,
      line TEXT NOT NULL,
      PRIMARY KEY (job_id, seq)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_name TEXT NOT NULL,
      type TEXT NOT NULL,
      action TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      finished_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS history_key ON history(repo_name, type, action, worker_id, finished_at);
`),
  },
  {
    version: 2,
    name: "jobs.last_worker_id",
    up: (db) => addColumn(db, "jobs", "last_worker_id", "TEXT"),
  },
  {
    version: 3,
    name: "jobs.slot",
    up: (db) => addColumn(db, "jobs", "slot", "INTEGER"),
  },
  {
    version: 4,
    name: "jobs.clean",
    up: (db) => addColumn(db, "jobs", "clean", "INTEGER"),
  },
  {
    version: 5,
    name: "history.job_key, history.workspace",
    up: (db) => {
      addColumn(db, "history", "job_key", "TEXT");
      addColumn(db, "history", "workspace", "TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS history_job ON history(repo_name, type, action, job_key, finished_at)");
    },
  },
  {
    version: 6,
    name: "jobs.ai_summary",
    up: (db) => addColumn(db, "jobs", "ai_summary", "TEXT"),
  },
  {
    version: 7,
    name: "jobs.group_id",
    up: (db) => {
      addColumn(db, "jobs", "group_id", "TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS jobs_group ON jobs(group_id)");
    },
  },
  {
    version: 8,
    name: "jobs.artifact_globs, jobs.artifacts, jobs.keep_on_failure",
    up: (db) => {
      addColumn(db, "jobs", "artifact_globs", "TEXT");
      addColumn(db, "jobs", "artifacts", "TEXT");
      addColumn(db, "jobs", "keep_on_failure", "INTEGER");
    },
  },
  {
    version: 9,
    name: "jobs.shard_json, jobs.render_json",
    up: (db) => {
      addColumn(db, "jobs", "shard_json", "TEXT");
      addColumn(db, "jobs", "render_json", "TEXT");
    },
  },
  {
    version: 10,
    name: "recipe jobs, copies of stragglers, placement reasons, learned footprints",
    up: (db) => {
      addColumn(db, "jobs", "recipe_json", "TEXT");
      addColumn(db, "jobs", "dup_of", "TEXT");
      addColumn(db, "jobs", "placement", "TEXT");
      db.exec(`CREATE TABLE IF NOT EXISTS footprints (
        job_key TEXT NOT NULL, worker_id TEXT NOT NULL, ram_mb REAL, vram_mb REAL, items INTEGER, duration_ms INTEGER, at INTEGER NOT NULL)`);
      db.exec("CREATE INDEX IF NOT EXISTS footprints_key ON footprints(job_key, at)");
    },
  },
  {
    version: 11,
    name: "footprints.oom: a piece ran out of GPU memory with vram_mb free",
    up: (db) => {
      addColumn(db, "footprints", "oom", "INTEGER");
    },
  },
  {
    version: 12,
    name: "keys (hashed) with scopes, dashboard sessions, one-time sign-in links",
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS keys (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, profile TEXT,
        created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER)`);
      db.exec(`CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY, key_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER)`);
      db.exec(`CREATE TABLE IF NOT EXISTS signin_links (
        hash TEXT PRIMARY KEY, key_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER)`);
    },
  },
  {
    version: 13,
    name: "first-run setup links, join codes",
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS setup_links (
        hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER)`);
      db.exec(`CREATE TABLE IF NOT EXISTS join_codes (
        id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL,
        uses_left INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, revoked_at INTEGER)`);
    },
  },
  {
    version: 14,
    name: "model evals (a model writes AI summaries only after it passes) and parameters servers refused",
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS model_evals (
        model_key TEXT NOT NULL, set_hash TEXT NOT NULL, named INTEGER NOT NULL, total INTEGER NOT NULL,
        contradictions INTEGER NOT NULL, passed INTEGER NOT NULL, ran_at INTEGER NOT NULL, detail_json TEXT,
        PRIMARY KEY (model_key, set_hash))`);
      db.exec(`CREATE TABLE IF NOT EXISTS refused_params (
        server_key TEXT NOT NULL, param TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (server_key, param))`);
    },
  },
  {
    version: 15,
    name: "settings history: every change to coordinator.json or a worker.json, with undo; worker changes wait while it is offline",
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS settings_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, target TEXT NOT NULL, key TEXT NOT NULL,
        old_json TEXT, new_json TEXT, by TEXT NOT NULL, origin TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '')`);
      db.exec(`CREATE INDEX IF NOT EXISTS settings_history_target ON settings_history (target, status)`);
    },
  },
  {
    version: 16,
    name: "job origin: the machine a job was submitted from, so its desktop indicator can say when it ends",
    up: (db) => {
      const cols = (db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes("origin")) db.exec("ALTER TABLE jobs ADD COLUMN origin TEXT");
    },
  },
  {
    version: 17,
    name: "test units: learned run time of each test class/file/package, to split test runs evenly",
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS test_units (
        repo_name TEXT NOT NULL,
        type TEXT NOT NULL,
        unit TEXT NOT NULL,
        ms REAL NOT NULL,
        runs INTEGER NOT NULL DEFAULT 1,
        at INTEGER NOT NULL,
        PRIMARY KEY (repo_name, type, unit)
      )`);
    },
  },
  {
    version: 18,
    name: "agent jobs: the agent, its mode and task",
    up: (db) => addColumn(db, "jobs", "agent_json", "TEXT"),
  },
  {
    version: 19,
    name: "test machines: each machine's learned speed on a repository's tests, to place a split's pieces",
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS test_machines (
        repo_name TEXT NOT NULL,
        type TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        factor REAL NOT NULL,
        runs INTEGER NOT NULL DEFAULT 1,
        at INTEGER NOT NULL,
        PRIMARY KEY (repo_name, type, worker_id)
      )`);
    },
  },
  {
    version: 20,
    name: "schedules: scheduled and triggered jobs and every run's outcome",
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS schedules (
        name TEXT PRIMARY KEY,
        def_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        next_at INTEGER,
        last_sha TEXT,
        polled_at INTEGER,
        pending_json TEXT
      );
      CREATE TABLE IF NOT EXISTS schedule_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        at INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        reason TEXT,
        cause TEXT NOT NULL,
        sha TEXT,
        job_id TEXT,
        group_id TEXT
      );
      CREATE INDEX IF NOT EXISTS schedule_runs_name ON schedule_runs (name, id);`);
    },
  },
  {
    version: 21,
    name: "a worker's or helper's key bound to the machine it serves",
    up: (db) => addColumn(db, "keys", "bound", "TEXT"),
  },
  {
    version: 22,
    name: "trusted repositories pinned to their first commit, and each push's first commit",
    up: (db) =>
      db.exec(`
      CREATE TABLE IF NOT EXISTS commit_roots (repo_name TEXT NOT NULL, head_sha TEXT NOT NULL, root TEXT, why TEXT, at INTEGER NOT NULL, PRIMARY KEY (repo_name, head_sha));
      CREATE TABLE IF NOT EXISTS trusted_roots (repo_name TEXT PRIMARY KEY, root TEXT NOT NULL, at INTEGER NOT NULL);`),
  },
  {
    version: 23,
    // The straggler check looks up a running split piece's duplicate on every scheduling pass.
    name: "an index of each job's duplicate",
    up: (db) => db.exec("CREATE INDEX IF NOT EXISTS jobs_dup_of ON jobs(dup_of) WHERE dup_of IS NOT NULL"),
  },
  {
    version: 24,
    name: "signed-in browsers: an id to end each one by, which browser it is, from where, and when it was last used",
    up: (db) => {
      for (const [c, type] of [["id", "TEXT"], ["browser", "TEXT"], ["address", "TEXT"], ["seen_at", "INTEGER"]] as const) addColumn(db, "sessions", c, type);
      db.exec("UPDATE sessions SET id = 'sb-' || lower(hex(randomblob(6))) WHERE id IS NULL");
    },
  },
  {
    version: 25,
    // sender: the key's id, "owner", or "" for the pushes from before this.
    name: "each key's latest push of a repository, for the schedules that run the latest push",
    up: (db) =>
      db.exec(`
      CREATE TABLE IF NOT EXISTS pushes (repo_name TEXT NOT NULL, sender TEXT NOT NULL, head_sha TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (repo_name, sender));
      INSERT OR IGNORE INTO pushes (repo_name, sender, head_sha, at) SELECT repo_name, '', head_sha, MAX(created_at) FROM bundles GROUP BY repo_name;`),
  },
  {
    version: 26,
    name: "output sent again after a break is stored once",
    up: (db) => addColumn(db, "jobs", "log_n", "INTEGER NOT NULL DEFAULT 0"),
  },
  {
    version: 27,
    name: "recipes are called plugins",
    up: (db) => {
      db.exec(`
      ALTER TABLE jobs RENAME COLUMN recipe_json TO plugin_json;
      UPDATE jobs SET type = 'plugin' WHERE type = 'recipe';
      UPDATE history SET type = 'plugin' WHERE type = 'recipe';
      UPDATE settings_history SET key = replace(key, 'Recipes', 'Plugins') WHERE key IN ('approvedRecipes', 'disabledRecipes');
      UPDATE settings_history SET key = 'pluginOutputMaxMB' WHERE key = 'recipeOutputMaxMB';
      UPDATE settings_history SET old_json = replace(old_json, '"recipe":', '"plugin":'), new_json = replace(new_json, '"recipe":', '"plugin":') WHERE key = 'approvedPlugins';`);
      const set = db.prepare("UPDATE schedules SET def_json = ? WHERE name = ?");
      for (const r of db.prepare("SELECT name, def_json FROM schedules").all() as { name: string; def_json: string }[]) {
        const def = JSON.parse(r.def_json);
        if (!def.job?.recipe) continue;
        const { recipe, recipeFrom, ...job } = def.job;
        set.run(JSON.stringify({ ...def, job: { ...job, plugin: recipe, ...(recipeFrom ? { pluginFrom: recipeFrom } : {}) } }), r.name);
      }
    },
  },
  {
    version: 28,
    name: "jobs.same_json",
    up: (db) => addColumn(db, "jobs", "same_json", "TEXT"),
  },
  {
    version: 29,
    name: "each test's last results (testhistory.ts)",
    up: (db) =>
      db.exec(`
      CREATE TABLE test_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, worker TEXT NOT NULL, code TEXT NOT NULL, base TEXT NOT NULL, dirty INTEGER NOT NULL, whole INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX test_runs_scope ON test_runs (scope, id);
      CREATE TABLE test_results (scope TEXT NOT NULL, test TEXT NOT NULL, passed TEXT NOT NULL, failed TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (scope, test)) WITHOUT ROWID;`),
  },
  {
    version: 30,
    name: "searches for the commit that broke something (bisect.ts)",
    up: (db) => {
      addColumn(db, "jobs", "bisect_json", "TEXT");
      db.exec("CREATE TABLE bisects (group_id TEXT PRIMARY KEY, commits TEXT NOT NULL, state TEXT NOT NULL, ended INTEGER NOT NULL)");
    },
  },
  {
    version: 31,
    name: "apps that stay open, and their steps (apps.ts)",
    up: (db) => {
      addColumn(db, "jobs", "app_json", "TEXT");
      db.exec("CREATE TABLE app_steps (group_id TEXT NOT NULL, n INTEGER NOT NULL, steps TEXT NOT NULL, results TEXT NOT NULL, PRIMARY KEY (group_id, n)) WITHOUT ROWID");
    },
  },
];
export const SCHEMA_VERSION = MIGRATIONS.at(-1)!.version;

function addColumn(db: Db, table: string, column: string, type: string) {
  const cols = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  if (!cols.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

/**
 * Bring the database up to this code's schema. A database newer than the code is refused (an older Maison would
 * misread it). Before changing a file database that already has data, a copy is kept next to it
 * (maison.db.v<old>.bak, the last three kept), so a failed or unwanted upgrade can be undone by hand.
 */
export function migrate(db: Db, file?: string) {
  const current = db.pragma("user_version", { simple: true }) as number;
  if (current > SCHEMA_VERSION)
    throw new Error(`the database${file ? ` ${file}` : ""} is from a newer Maison (schema ${current}; this version knows up to ${SCHEMA_VERSION}): update Maison, or restore a backup (maison.db.v*.bak)`);
  if (file && current > 0 && current < SCHEMA_VERSION) {
    const bak = `${file}.v${current}.bak`;
    fs.rmSync(bak, { force: true });
    db.exec(`VACUUM INTO '${bak.replace(/'/g, "''")}'`);
    // Only the coordinator's account may read a backup: it holds every key hash and job of the pool.
    try {
      fs.chmodSync(bak, 0o600);
    } catch {}
    const dir = path.dirname(file);
    const baks = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(path.basename(file) + ".v") && n.endsWith(".bak"))
      .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const b of baks.slice(3)) fs.rmSync(path.join(dir, b.n), { force: true });
  }
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
}

/**
 * Run the migrations up to `version` only, with no copy kept: the database an earlier release made, which the upgrade
 * test (test/state/upgrade.test.mjs) builds. packaging/releases.json holds each released migration's hash, so that
 * database is the same one that release made.
 */
export function migrateTo(db: Db, version: number) {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (const m of MIGRATIONS) {
    if (m.version <= current || m.version > version) continue;
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
}

/** Open (creating if needed) the coordinator database in `dataDir`, or an in-memory one for ":memory:". */
export function openDb(dataDir: string): Db {
  let file = ":memory:";
  if (dataDir !== ":memory:") {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    // The database and its backups are the coordinator account's alone; on Windows the installer sets the ACL.
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(dataDir, 0o700);
      } catch {}
    }
    file = path.join(dataDir, "maison.db");
  }
  const db = new Db(file);
  if (file !== ":memory:") db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  try {
    migrate(db, file === ":memory:" ? undefined : file);
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}
