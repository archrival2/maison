#!/usr/bin/env node
// Does this build open a real coordinator's database, as an upgrade would (node:sqlite in place of
// better-sqlite3, with no data step)? Run it on a backup, never on the live file:
//
//   maison-coordinator backup FILE --passphrase-file P     (the version installed now; the coordinator keeps running)
//   node scripts/db-upgrade-check.mjs FILE --passphrase-file P   (this checkout, built)
//   node scripts/db-upgrade-check.mjs --db maison.db.v19.bak     (a database file kept from before a migration)
//
// With --db, it copies the file (never opens the original) and opens the copy as the coordinator does, which runs
// every migration from that file's schema up to this build's. Otherwise it restores the backup with this build into a temporary install and opens it as the coordinator does: WAL,
// migrations up to this build's schema, an integrity check. Then it backs that up with this build, restores it
// again and compares every table's row count. It prints counts only, never contents, and deletes what it made.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = (f) => pathToFileURL(path.join(root, "packages/coordinator/dist", f)).href;
const { restoreInto, writeBackup } = await import(dist("backup.js"));
const { openDb, SCHEMA_VERSION } = await import(dist("db.js"));

const args = process.argv.slice(2);
const rawDb = args.includes("--db") ? args[args.indexOf("--db") + 1] : undefined;
const file = args.find((a, i) => !a.startsWith("--") && !["--passphrase-file", "--db"].includes(args[i - 1]));
const pf = args.includes("--passphrase-file") ? args[args.indexOf("--passphrase-file") + 1] : undefined;
if (rawDb ? file : !file || !pf) {
  console.error("usage: node scripts/db-upgrade-check.mjs BACKUP --passphrase-file FILE | --db DATABASE-COPY");
  process.exit(2);
}
const pass = pf ? fs.readFileSync(pf, "utf8").trim() : "";
let failed = 0;
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed++;
};
const work = fs.mkdtempSync(path.join(os.tmpdir(), "maison-dbcheck-"));
const counts = (db) =>
  Object.fromEntries(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map(({ name }) => [name, db.prepare(`SELECT count(*) AS c FROM "${name.replace(/"/g, '""')}"`).get().c]),
  );
/** Open as the coordinator does (WAL, migrations), check it; returns its tables' row counts. */
function openAndCheck(dbDir, from) {
  const db = openDb(dbDir);
  try {
    const mode = db.pragma("journal_mode", { simple: true });
    check(mode === "wal", "WAL mode", String(mode));
    const v = db.pragma("user_version", { simple: true });
    check(v === SCHEMA_VERSION, "migrated to this build's schema", `from ${from ?? "?"} to user_version ${v}; this build ${SCHEMA_VERSION}`);
    const ic = db.pragma("integrity_check", { simple: true });
    check(ic === "ok", "integrity check", String(ic));
    const fk = db.pragma("foreign_key_check");
    check(fk.length === 0, "foreign keys", `${fk.length} problems`);
    const c = counts(db);
    const total = Object.values(c).reduce((s, n) => s + n, 0);
    check(total > 0, "it holds data", `${Object.keys(c).length} tables, ${total} rows`);
    // A write and a read back, through a transaction, as the coordinator's own code paths do.
    db.transaction(() => db.exec("CREATE TABLE maison_upgrade_probe (x INTEGER); INSERT INTO maison_upgrade_probe VALUES (1); DROP TABLE maison_upgrade_probe"))();
    check(true, "a write transaction");
    return c;
  } finally {
    db.close();
  }
}
try {
  if (rawDb) {
    const d = path.join(work, "db");
    fs.mkdirSync(d, { mode: 0o700 });
    fs.copyFileSync(rawDb, path.join(d, "maison.db"));
    const { DatabaseSync } = await import("node:sqlite");
    const peek = new DatabaseSync(path.join(d, "maison.db"), { readOnly: true });
    const from = peek.prepare("PRAGMA user_version").get().user_version;
    peek.close();
    openAndCheck(d, from);
    throw "done";
  }
  // 1. Restore with this build.
  const a = path.join(work, "a");
  fs.mkdirSync(a, { mode: 0o700 });
  const r = await restoreInto(path.resolve(file), pass, a);
  check(true, "the backup restores with this build", `${r.files} files; made by ${r.manifest.commit ?? "?"}, schema ${r.manifest.schema ?? "?"}`);
  // 2. Open as the coordinator does.
  const before = openAndCheck(fs.existsSync(path.join(a, "db", "maison.db")) ? path.join(a, "db") : a, r.manifest.schema);
  const total = Object.values(before).reduce((s, n) => s + n, 0);
  // 3. Round trip with this build: backup, restore, same counts.
  const out = path.join(work, "again.maison-backup");
  await writeBackup({ home: a, out, passphrase: pass, N: 2 ** 14 });
  const b = path.join(work, "b");
  fs.mkdirSync(b, { mode: 0o700 });
  await restoreInto(out, pass, b);
  const db2 = openDb(fs.existsSync(path.join(b, "db", "maison.db")) ? path.join(b, "db") : b);
  const after = counts(db2);
  db2.close();
  const diff = Object.keys({ ...before, ...after }).filter((t) => before[t] !== after[t]);
  check(diff.length === 0, "backup and restore with this build keep every row", diff.length ? diff.map((t) => `${t}: ${before[t]} → ${after[t]}`).join(", ") : `${total} rows`);
} catch (e) {
  if (e !== "done") check(false, "the check ran", e?.message ?? String(e));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `DB UPGRADE CHECK FAILED (${failed})` : "DB UPGRADE CHECK PASSED");
process.exit(failed ? 1 : 0);
