// An upgrade from each earlier release, not only the last one, the database included. packaging/releases.json
// lists every release with the database schema and config file versions its code wrote, and a hash of each
// database migration as it was released. For each release this builds that release's database (this code's
// migrations up to its schema, the same ones, as the hashes show), with rows in every table. It upgrades it with
// this code, checks that every row is kept, and serves it from a real coordinator. Config files at the release's
// versions are read and upgraded the same way.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Db } from "../../packages/coordinator/dist/sqlite.js";
import { migrateTo, openDb, SCHEMA_VERSION } from "../../packages/coordinator/dist/db.js";
import { FORMAT_VERSION, readConfigFile } from "../../packages/shared/dist/index.js";
import { checkHistory, readHistory } from "../../scripts/release/history.mjs";
import { rmQuiet, startCoordinator, tmpDir, workerInfo } from "../helpers.mjs";

const history = readHistory();

test("the release history is whole: every released database migration is unchanged, and the last release is in it", () => {
  assert.deepEqual(checkHistory(history), []);
  assert.ok(history.releases.length >= 2);
  const schemas = history.releases.map((r) => r.database);
  assert.deepEqual(schemas, [...schemas].sort((a, b) => a - b), "in order, never going back");
  assert.ok(schemas.at(-1) <= SCHEMA_VERSION);
});

/** Columns of `table` now: name, type, whether NOT NULL without a default, and the table and column it refers to. */
function columns(db, table) {
  const fks = new Map(db.prepare(`PRAGMA foreign_key_list(${table})`).all().map((f) => [f.from, f]));
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => ({ ...c, fk: fks.get(c.name) }));
}

/** One row in every table, the jobs, workers and logs with what the coordinator reads; the rest from their types. */
function seed(db, tag) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name);
  const has = (t) => tables.includes(t);
  const insert = (table, row) => {
    const cols = new Set(columns(db, table).map((c) => c.name));
    const r = Object.fromEntries(Object.entries(row).filter(([k]) => cols.has(k)));
    db.prepare(`INSERT INTO ${table} (${Object.keys(r).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`).run(...Object.values(r));
  };
  const now = Date.now();
  insert("jobs", {
    id: "j-old", repo_name: "r", source_json: "{}", type: "shell", action: "run", command: "echo hi", args_json: "[]", env_json: "{}",
    requirements_json: "{}", timeout_sec: 60, status: "passed", worker_id: "w-old", attempts: 1, created_at: now - 60_000,
    started_at: now - 59_000, finished_at: now - 58_000, exit_code: 0, duration_ms: 1000, log_lines: 1,
  });
  insert("workers", { id: "w-old", info_json: JSON.stringify(workerInfo("w-old")), status: "offline", first_seen: now - 86_400_000, last_seen: now - 60_000 });
  insert("logs", { job_id: "j-old", seq: 1, ts: now - 58_500, stream: "stdout", line: `hi from ${tag}` });
  const done = new Set(["jobs", "workers", "logs"]);
  for (const t of tables.filter((t) => !done.has(t))) {
    const row = {};
    for (const c of columns(db, t)) {
      if (c.pk && /INTEGER/i.test(c.type) && !c.notnull) continue; // a rowid
      if (c.fk) row[c.name] = db.prepare(`SELECT ${c.fk.to ?? "rowid"} AS v FROM ${c.fk.table} LIMIT 1`).get()?.v;
      else if (/INT|REAL|NUM/i.test(c.type)) row[c.name] = 1;
      else if (/BLOB/i.test(c.type)) row[c.name] = Buffer.from("x");
      else row[c.name] = c.name.endsWith("_json") ? "{}" : `${t}-${c.name}`;
    }
    insert(t, row);
  }
  return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));
}

for (const r of history.releases) {
  test(`an upgrade from ${r.tag} (${r.version}, database schema ${r.database}) keeps every row, and a coordinator serves it`, async () => {
    const home = tmpDir("bm-upgrade-");
    try {
      // That release's database, as its code left it.
      fs.mkdirSync(path.join(home, "db"), { recursive: true });
      const file = path.join(home, "db", "maison.db");
      const old = new Db(file);
      old.pragma("journal_mode = WAL");
      old.pragma("foreign_keys = ON");
      migrateTo(old, r.database);
      assert.equal(old.pragma("user_version", { simple: true }), r.database);
      const before = seed(old, r.tag);
      old.close();

      // This code opens it: migrated, nothing lost, a copy kept from before.
      const db = openDb(path.join(home, "db"));
      assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      for (const [t, n] of Object.entries(before)) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, n, `${t} keeps its rows`);
      db.close();
      if (r.database < SCHEMA_VERSION) assert.ok(fs.existsSync(`${file}.v${r.database}.bak`), "the copy from before the upgrade");

      // The config files that release wrote, read and upgraded by this code.
      for (const [kind, name, body] of [["coordinator-config", "coordinator.json", { port: 7878, retentionDays: 14 }], ["worker-config", "worker.json", { workerId: "w-old", maxConcurrentJobs: 2 }]]) {
        const f = path.join(home, name);
        const v = r.formats[kind] ?? 0;
        fs.writeFileSync(f, JSON.stringify(v ? { schemaVersion: v, ...body } : body, null, 2));
        const got = readConfigFile(f, kind);
        assert.equal(got.data.schemaVersion, FORMAT_VERSION[kind], `${name} is upgraded`);
        for (const [k, x] of Object.entries(body)) assert.equal(got.data[k], x, `${name} keeps ${k}`);
      }

      // A coordinator on the upgraded database: its job, log and worker are there.
      const co = await startCoordinator({ home });
      try {
        const job = await (await fetch(`${co.url}/api/jobs/j-old`)).json();
        assert.equal(job.status, "passed");
        const logs = await (await fetch(`${co.url}/api/jobs/j-old/logs?download=1`)).text();
        assert.match(logs, new RegExp(`hi from ${r.tag.replace(/\./g, "\\.")}`));
        const workers = await (await fetch(`${co.url}/api/workers?all=1`)).json();
        assert.ok((Array.isArray(workers) ? workers : workers.workers).some((w) => (w.workerId ?? w.id) === "w-old"), "the worker is listed");
        assert.equal((await fetch(`${co.url}/api/status`)).status, 200);
      } finally {
        await co.close({ keep: true });
      }
    } finally {
      rmQuiet(home);
    }
  });
}
