// The coordinator's database is Node's own node:sqlite, through a small wrapper (packages/coordinator/src/
// sqlite.ts). Its transactions, parameters and rows behave as the code expects, and the one warning it drops is
// node:sqlite's own experimental notice on Node 22: every other warning still prints.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ROOT } from "../helpers.mjs";
import { Db, STATEMENT_CACHE, isSqliteExperimentalWarning } from "../../packages/coordinator/dist/sqlite.js";

test("sqlite: the dropped warning is exactly node:sqlite's experimental notice", () => {
  const msg = "SQLite is an experimental feature and might change at any time";
  assert.equal(isSqliteExperimentalWarning(msg, "ExperimentalWarning"), true);
  assert.equal(isSqliteExperimentalWarning(msg, { type: "ExperimentalWarning" }), true);
  const e = new Error(msg);
  e.name = "ExperimentalWarning";
  assert.equal(isSqliteExperimentalWarning(e), true);
  // Not the same type, not the same feature, not a longer message: kept.
  assert.equal(isSqliteExperimentalWarning(msg, "Warning"), false);
  assert.equal(isSqliteExperimentalWarning(msg), false);
  assert.equal(isSqliteExperimentalWarning("WASI is an experimental feature and might change at any time", "ExperimentalWarning"), false);
  assert.equal(isSqliteExperimentalWarning("Type Stripping is an experimental feature and might change at any time", "ExperimentalWarning"), false);
  assert.equal(isSqliteExperimentalWarning(`${msg}; also something else`, "ExperimentalWarning"), false);
  assert.equal(isSqliteExperimentalWarning("SQLite is slow", "DeprecationWarning"), false);
});

test("sqlite: after a database opens, other warnings (experimental ones too) still print", async () => {
  const mod = pathToFileURL(path.join(ROOT, "packages/coordinator/dist/sqlite.js")).href;
  const code = `
    const { Db } = await import(${JSON.stringify(mod)});
    const before = process.emitWarning;
    const db = new Db(":memory:");
    db.close();
    if (process.emitWarning !== before) throw new Error("emitWarning was not restored");
    process.emitWarning("Widgets is an experimental feature and might change at any time", "ExperimentalWarning");
    process.emitWarning("something else", "DeprecationWarning", "DEP_TEST");`;
  const out = await new Promise((resolve) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
    let o = "";
    c.stdout.on("data", (d) => (o += d));
    c.stderr.on("data", (d) => (o += d));
    c.on("close", (status) => resolve({ status, o }));
  });
  assert.equal(out.status, 0, out.o);
  assert.match(out.o, /ExperimentalWarning: Widgets is an experimental feature/);
  assert.match(out.o, /DeprecationWarning: something else/);
  assert.doesNotMatch(out.o, /SQLite is an experimental feature/);
});

test("sqlite: transactions (nested as savepoints), parameters, rows", () => {
  const db = new Db(":memory:");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, n INTEGER)");
  const ins = db.prepare("INSERT INTO t (name, n) VALUES (@name, @n)");
  assert.deepEqual(ins.run({ name: "a", n: 1 }), { changes: 1, lastInsertRowid: 1 });
  // undefined binds as NULL; positional parameters.
  db.prepare("INSERT INTO t (name, n) VALUES (?, ?)").run("b", undefined);
  assert.deepEqual(db.prepare("SELECT name, n FROM t WHERE name = ?").get("b"), { name: "b", n: null });
  // Rows are plain objects (deepStrictEqual against a literal holds).
  assert.deepEqual(db.prepare("SELECT name FROM t ORDER BY id").all(), [{ name: "a" }, { name: "b" }]);
  assert.equal(Object.getPrototypeOf(db.prepare("SELECT 1 AS x").get()), Object.prototype);
  // A failing inner transaction rolls back only itself; a failing outer one, everything.
  const outer = db.transaction(() => {
    ins.run({ name: "c", n: 3 });
    assert.throws(() =>
      db.transaction(() => {
        ins.run({ name: "d", n: 4 });
        throw new Error("inner");
      })(),
    );
    assert.equal(db.inTransaction, true);
  });
  outer();
  assert.deepEqual(db.prepare("SELECT name FROM t ORDER BY id").all().map((r) => r.name), ["a", "b", "c"]);
  assert.throws(() =>
    db.transaction(() => {
      ins.run({ name: "e", n: 5 });
      throw new Error("outer");
    })(),
  );
  assert.equal(db.inTransaction, false);
  assert.equal(db.prepare("SELECT count(*) AS c FROM t").get().c, 3);
  // pragma: rows, or the first value with simple.
  db.pragma("user_version = 7");
  assert.equal(db.pragma("user_version", { simple: true }), 7);
  assert.deepEqual(db.pragma("user_version"), [{ user_version: 7 }]);
  // Waits for another connection's lock, as better-sqlite3 did (5 s), instead of failing at once.
  assert.equal(db.pragma("busy_timeout", { simple: true }), 5000);
  db.close();
  assert.equal(db.open, false);
});

test("sqlite: prepared statements are kept by their SQL, at most STATEMENT_CACHE of them, and an iteration has its own", () => {
  const db = new Db(":memory:");
  db.exec("CREATE TABLE t (n INTEGER)");
  const sql = "SELECT n FROM t WHERE n > ? ORDER BY n";
  assert.equal(db.prepare(sql), db.prepare(sql), "the same statement");
  for (let i = 1; i <= 5; i++) db.prepare("INSERT INTO t VALUES (?)").run(i);
  // The same SQL runs inside the loop: the iteration carries on, since it isn't the cached statement.
  const seen = [];
  for (const r of db.prepare(sql).iterate(0)) {
    seen.push([r.n, db.prepare(sql).all(r.n).length]);
  }
  assert.deepEqual(seen, [[1, 4], [2, 3], [3, 2], [4, 1], [5, 0]]);
  // A schema change after a statement was kept: it sees the new column.
  const star = "SELECT * FROM t LIMIT 1";
  assert.deepEqual(Object.keys(db.prepare(star).get()), ["n"]);
  db.exec("ALTER TABLE t ADD COLUMN m TEXT");
  assert.deepEqual(Object.keys(db.prepare(star).get()), ["n", "m"]);
  // Built per call: the oldest go first, and the most recently used stays.
  const first = db.prepare(sql);
  for (let i = 0; i < STATEMENT_CACHE + 10; i++) {
    db.prepare(`SELECT ${i} AS x`).get();
    if (i % 50 === 0) db.prepare(sql);
  }
  assert.equal(db.prepare(sql), first, "used recently: kept");
  assert.equal(db.prepare("SELECT 0 AS x").get().x, 0, "dropped long ago: prepared again");
  db.close();
});

test("sqlite: after a commit that fails, as on a full disk, the next transactions work", () => {
  const db = new Db(":memory:");
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE a (id INTEGER PRIMARY KEY); CREATE TABLE b (a INTEGER REFERENCES a(id) DEFERRABLE INITIALLY DEFERRED)");
  const add = db.transaction((id) => db.prepare("INSERT INTO b VALUES (?)").run(id));
  assert.throws(() => add(1), /FOREIGN KEY/); // (looked at by the COMMIT itself)
  db.exec("INSERT INTO a VALUES (2)");
  db.transaction(() => add(2))();
  assert.deepEqual(db.prepare("SELECT a FROM b").all(), [{ a: 2 }]);
});
