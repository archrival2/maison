// Numbered schema migrations (PRAGMA user_version), run in a transaction, idempotent.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { Db as Database } from "../../packages/coordinator/dist/sqlite.js";
import { openDb, SCHEMA_VERSION } from "../../packages/coordinator/dist/db.js";
import { tmpDir, rmQuiet } from "../helpers.mjs";

/** The schema as the very first release created it (no last_worker_id, no user_version). */
const V0 = `
CREATE TABLE workers (id TEXT PRIMARY KEY, info_json TEXT NOT NULL, status TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);
CREATE TABLE bundles (id TEXT PRIMARY KEY, repo_name TEXT NOT NULL, head_sha TEXT NOT NULL, prereqs_json TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE jobs (id TEXT PRIMARY KEY, repo_name TEXT NOT NULL, source_json TEXT NOT NULL, type TEXT NOT NULL, action TEXT NOT NULL, command TEXT,
  args_json TEXT NOT NULL, cwd TEXT, env_json TEXT NOT NULL, requirements_json TEXT NOT NULL, timeout_sec INTEGER NOT NULL, status TEXT NOT NULL,
  worker_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, exit_code INTEGER,
  duration_ms INTEGER, summary_json TEXT, error TEXT, log_lines INTEGER NOT NULL DEFAULT 0);
CREATE TABLE logs (job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, seq INTEGER NOT NULL, ts INTEGER NOT NULL, stream TEXT NOT NULL, line TEXT NOT NULL, PRIMARY KEY (job_id, seq)) WITHOUT ROWID;
CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, repo_name TEXT NOT NULL, type TEXT NOT NULL, action TEXT NOT NULL, worker_id TEXT NOT NULL, duration_ms INTEGER NOT NULL, status TEXT NOT NULL, finished_at INTEGER NOT NULL);
INSERT INTO jobs (id, repo_name, source_json, type, action, args_json, env_json, requirements_json, timeout_sec, status, created_at)
  VALUES ('j-old', 'r', '{}', 'shell', 'run', '[]', '{}', '{}', 60, 'passed', 1);
`;

test("a database from the first release is migrated, data kept", () => {
  const dir = tmpDir("bm-db-");
  for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name));
  const legacy = new Database(path.join(dir, "maison.db"));
  legacy.exec(V0);
  legacy.close();
  const db = openDb(dir);
  assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);
  const cols = db.prepare("PRAGMA table_info(jobs)").all().map((c) => c.name);
  assert.ok(cols.includes("last_worker_id"));
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j-old'").get().status, "passed");
  db.close();
  // Re-opening is a no-op.
  const again = openDb(dir);
  assert.equal(again.pragma("user_version", { simple: true }), SCHEMA_VERSION);
  again.close();
  rmQuiet(dir);
});

test("a fresh database starts at the current schema version; :memory: works for tests", () => {
  const db = openDb(":memory:");
  assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);
  db.close();
});

test("before upgrading a database it keeps a copy (maison.db.v<old>.bak); a database newer than the code is refused untouched", () => {
  const dir = tmpDir("bm-db-");
  for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name));
  const old = new Database(path.join(dir, "maison.db"));
  old.exec(V0);
  old.pragma("user_version = 3");
  old.close();
  openDb(dir).close();
  const bak = path.join(dir, "maison.db.v3.bak");
  assert.ok(fs.existsSync(bak), fs.readdirSync(dir).join(", "));
  if (process.platform !== "win32") {
    // The backup and its folder are the coordinator account's alone.
    assert.equal(fs.statSync(bak).mode & 0o777, 0o600, "backup readable by the coordinator's account only");
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, "database folder closed to other accounts");
  }
  const copy = new Database(bak, { readonly: true });
  assert.equal(copy.pragma("user_version", { simple: true }), 3);
  assert.equal(copy.prepare("SELECT id FROM jobs").get().id, "j-old");
  copy.close();
  // Opening again at the current version makes no new copy.
  openDb(dir).close();
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".bak")), ["maison.db.v3.bak"]);

  const newer = new Database(path.join(dir, "maison.db"));
  newer.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
  newer.close();
  assert.throws(() => openDb(dir), /newer Maison \(schema \d+; this version knows up to \d+\)/);
  const after = new Database(path.join(dir, "maison.db"), { readonly: true });
  assert.equal(after.pragma("user_version", { simple: true }), SCHEMA_VERSION + 1);
  after.close();
});
