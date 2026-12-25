// The coordinator's SQLite: Node's own node:sqlite, so Maison ships no native module and nothing is
// compiled or downloaded per OS, architecture or Node version. This is the small part of better-sqlite3's interface
// the coordinator was written against (prepare/run/get/all, exec, pragma, transaction, close), over DatabaseSync.
//
// node:sqlite has needed no flag since Node 22.13; on 22 it prints an ExperimentalWarning, which is dropped here
// (Maison knows; it isn't the user's concern). On 24 it is a release candidate and says nothing.
import fs from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncT, StatementSync, SQLInputValue } from "node:sqlite";

/**
 * Whether a warning is node:sqlite's own notice that it is experimental, and nothing else: an ExperimentalWarning
 * whose message is exactly Node's ("SQLite is an experimental feature and might change at any time"). Every other
 * warning, other experimental ones included, still prints.
 */
export function isSqliteExperimentalWarning(w: string | Error, typeOrOptions?: unknown): boolean {
  const type = typeof w === "string" ? (typeof typeOrOptions === "string" ? typeOrOptions : (typeOrOptions as { type?: string } | undefined)?.type) : w.name;
  const text = typeof w === "string" ? w : w.message;
  return type === "ExperimentalWarning" && /^SQLite is an experimental feature( and might change at any time)?\.?$/.test(text);
}

let DatabaseSync: typeof DatabaseSyncT | undefined;
function load(): typeof DatabaseSyncT {
  if (DatabaseSync) return DatabaseSync;
  const emit = process.emitWarning;
  // Only node:sqlite's own experimental notice, only while it loads.
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (isSqliteExperimentalWarning(w, rest[0])) return;
    return (emit as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    DatabaseSync = (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;
  } catch (e) {
    throw new Error(`Maison needs Node's built-in SQLite (node:sqlite, without a flag since Node 22.13); this is Node ${process.versions.node}: ${(e as Error).message}`);
  } finally {
    process.emitWarning = emit;
  }
  return DatabaseSync;
}

export type Param = unknown;
/** A value as node:sqlite binds it: undefined is NULL (node:sqlite refuses it). */
const value = (v: unknown): SQLInputValue => (v === undefined ? null : (v as SQLInputValue));
/** Parameters as node:sqlite takes them: a leading object of named ones, then positional ones. */
function bind(params: unknown[]): SQLInputValue[] {
  return params.map((p) =>
    p && typeof p === "object" && !ArrayBuffer.isView(p) ? (Object.fromEntries(Object.entries(p).map(([k, v]) => [k, value(v)])) as unknown as SQLInputValue) : value(p),
  );
}
export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

/** A row as a plain object: node:sqlite returns them without a prototype. They get one in place, since a copy takes longer than the query. */
const plain = <T>(r: unknown): T => (r && typeof r === "object" ? (Object.setPrototypeOf(r, Object.prototype) as T) : (r as T));

export class Statement {
  /** `own`: a statement of its own, for an iteration (a cached one is reset when the same SQL runs again). */
  constructor(
    readonly raw: StatementSync,
    private readonly own: () => StatementSync = () => raw,
  ) {}
  run(...params: Param[]): RunResult {
    const r = this.raw.run(...bind(params));
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }
  get<T = unknown>(...params: Param[]): T | undefined {
    const r = this.raw.get(...bind(params));
    return r === undefined ? undefined : plain<T>(r);
  }
  all<T = unknown>(...params: Param[]): T[] {
    return this.raw.all(...bind(params)).map((r) => plain<T>(r));
  }
  *iterate<T = unknown>(...params: Param[]): IterableIterator<T> {
    for (const r of this.own().iterate(...bind(params))) yield plain<T>(r);
  }
}

/** How many prepared statements a database keeps. */
export const STATEMENT_CACHE = 256;

export class Db {
  readonly raw: DatabaseSyncT;
  readonly name: string;
  private depth = 0;
  /**
   * Prepared statements by their SQL: compiling the same SQL on every call was most of a query's cost. A
   * statement's run, get and all finish before they return, so one statement serves every caller; at most
   * STATEMENT_CACHE are kept, the least recently used going first, since some SQL is built per call (IN lists).
   */
  private readonly statements = new Map<string, Statement>();
  constructor(file: string, o: { readonly?: boolean; fileMustExist?: boolean } = {}) {
    if (o.fileMustExist && file !== ":memory:" && !fs.existsSync(file)) throw new Error(`unable to open database file: ${file} does not exist`);
    const D = load();
    // Wait up to 5 s for a lock held by another connection (a backup, a second process), as better-sqlite3 did by
    // default; node:sqlite's own default is not to wait at all (SQLITE_BUSY at once).
    this.raw = new D(file, { readOnly: !!o.readonly, timeout: 5000 });
    this.name = file;
  }
  prepare(sql: string): Statement {
    const hit = this.statements.get(sql);
    if (hit) {
      this.statements.delete(sql);
      this.statements.set(sql, hit);
      return hit;
    }
    const st = new Statement(this.raw.prepare(sql), () => this.raw.prepare(sql));
    this.statements.set(sql, st);
    if (this.statements.size > STATEMENT_CACHE) this.statements.delete(this.statements.keys().next().value!);
    return st;
  }
  exec(sql: string): this {
    this.raw.exec(sql);
    return this;
  }
  /** `PRAGMA <text>`: its rows, or with simple, the first column of the first row. */
  pragma(text: string, o: { simple?: boolean } = {}): unknown {
    const rows = this.raw.prepare(`PRAGMA ${text}`).all().map((r) => plain<Record<string, unknown>>(r));
    return o.simple ? (rows[0] ? Object.values(rows[0])[0] : undefined) : rows;
  }
  /**
   * fn inside a transaction: committed when it returns, rolled back when it throws. Called inside another, it
   * becomes a savepoint of that one (as better-sqlite3 does).
   */
  transaction<A extends unknown[], R>(fn: (...a: A) => R): (...a: A) => R {
    return (...a: A) => {
      const sp = `maison_sp_${this.depth}`;
      this.raw.exec(this.depth === 0 ? "BEGIN" : `SAVEPOINT ${sp}`);
      this.depth++;
      try {
        const r = fn(...a);
        this.raw.exec(this.depth === 1 ? "COMMIT" : `RELEASE ${sp}`); // (may fail too: a full disk)
        this.depth--;
        return r;
      } catch (e) {
        this.depth--;
        try {
          this.raw.exec(this.depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
        } catch {}
        throw e;
      }
    };
  }
  get open(): boolean {
    return this.raw.isOpen;
  }
  get inTransaction(): boolean {
    return this.raw.isTransaction;
  }
  close(): void {
    this.statements.clear();
    if (this.raw.isOpen) this.raw.close();
  }
}

/** Opens like better-sqlite3's constructor did (`new Database(file, options)`). */
export default Db;

/**
 * What a storage error means for the people using the pool: the disk is full, another program holds the
 * database locked, or the database is damaged. Undefined for any other error. `status` is the HTTP answer.
 */
export function dbProblem(e: unknown, file?: string): { kind: "full" | "busy" | "corrupt"; status: number; message: string } | undefined {
  const err = e as { errcode?: number; code?: string; message?: string };
  const primary = typeof err?.errcode === "number" ? err.errcode & 0xff : undefined;
  const text = String(err?.message ?? "");
  const where = file ? ` (${file})` : "";
  // (4874: no room for the small file every open database has beside it)
  if (primary === 13 || err?.errcode === 4874 || err?.code === "ENOSPC" || /database or disk is full|ENOSPC|no space left on device/i.test(text))
    return { kind: "full", status: 507, message: `the coordinator's disk is full${where}: free some space on it. Nothing was lost; Maison carries on once there is room.` };
  if (primary === 5 || primary === 6 || /database is locked|database table is locked|SQLITE_BUSY/i.test(text))
    return { kind: "busy", status: 503, message: `the coordinator's database is locked by another program${where}: try again in a moment, or stop that program.` };
  if (primary === 11 || primary === 26 || /database disk image is malformed|file is not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(text))
    return { kind: "corrupt", status: 500, message: `the coordinator's database is damaged${where}. Restore a backup with maison coordinator restore, or see "Back up, restore, or move the coordinator" in the runbook.` };
  return undefined;
}
