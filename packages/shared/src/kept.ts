// Results that are slow to find and rarely change: tool versions and inventories, capability probes, GPUs,
// the CPU benchmark and the setup prerequisites. One file per machine, shared by the CLI and the worker, so a
// worker restart with unchanged tools, or a second `maison gpus`, doesn't check again.
//
// An entry is used while it's younger than its limit (24 hours unless its definition says otherwise) and the
// programs it came from look the same: same path, size, modification time and hash.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The longest an entry is used for, unless a definition sets its own (cacheHours). */
export const KEPT_HOURS = 24;

export type Kept<T = unknown> = { at: number; stamp?: string; v: T };

const stamps = new Map<string, { key: string; stamp: string }>();

/**
 * What a program's file looks like now: its size, modification time and a hash of its first and last MiB ("" when it
 * can't be read). Hashing the ends rather than the whole file keeps this quick for a 300 MB program, and an update
 * changes the size, the time or the header in practice.
 */
export function fileStamp(p: string): string {
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    return "";
  }
  if (!st.isFile()) return `${st.size}:${st.mtimeMs}`;
  const key = `${st.size}:${st.mtimeMs}`;
  const was = stamps.get(p);
  if (was?.key === key) return was.stamp;
  const h = crypto.createHash("sha256");
  let fd: number | undefined;
  try {
    fd = fs.openSync(p, "r");
    const n = Math.min(st.size, 1 << 20);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, 0);
    h.update(buf);
    if (st.size > n) {
      const tail = Math.min(st.size - n, 1 << 20);
      const b2 = Buffer.alloc(tail);
      fs.readSync(fd, b2, 0, tail, st.size - tail);
      h.update(b2);
    }
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const stamp = `${key}:${h.digest("hex").slice(0, 16)}`;
  stamps.set(p, { key, stamp });
  return stamp;
}

/** Several programs' stamps as one ("" when any is missing, so nothing is kept for them). */
export function filesStamp(paths: (string | undefined)[]): string {
  const parts = paths.map((p) => (p ? `${p}=${fileStamp(p)}` : "none"));
  return parts.some((s) => s.endsWith("=")) ? "" : parts.join("|");
}

/** The machine's file of kept results, in the worker's work folder (homePaths().workerWork). */
export const keptFile = (p: { workerWork: string }) => path.join(p.workerWork, "probe-cache.json");

export const keyOf = (...parts: unknown[]) => crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);

/**
 * The file of kept results. Saving reads the file again first and changes only this process's entries, so the CLI
 * and the worker can both write to it. A file that can't be read or written only costs checking again.
 */
export class KeptResults {
  protected m: Record<string, Kept> = {};
  private mine = new Map<string, Kept | null>();
  constructor(protected file?: string) {
    this.m = this.read();
  }
  private read(): Record<string, Kept> {
    try {
      if (this.file) {
        const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
        if (j && typeof j === "object" && !Array.isArray(j)) return j;
      }
    } catch {}
    return {};
  }
  /** The entry, if it's younger than `hours` and was kept with the same stamp. */
  kept<T>(key: string, hours: number, stamp?: string): Kept<T> | undefined {
    const c = this.m[key] as Kept<T> | undefined;
    if (!c || typeof c.at !== "number" || !("v" in c)) return undefined;
    if (Date.now() - c.at >= hours * 3600_000 || c.at > Date.now() + 60_000) return undefined;
    if ((c.stamp ?? "") !== (stamp ?? "")) return undefined;
    return c;
  }
  keep<T>(key: string, v: T, stamp?: string): void {
    const e: Kept<T> = { at: Date.now(), ...(stamp ? { stamp } : {}), v };
    this.m[key] = e;
    this.mine.set(key, e);
    this.save();
  }
  forget(key: string): void {
    delete this.m[key];
    this.mine.set(key, null);
    this.save();
  }
  /** Forgets every entry (prefix: those whose key starts with it). */
  clear(prefix = ""): void {
    for (const k of Object.keys({ ...this.m, ...this.read() })) if (k.startsWith(prefix)) {
      delete this.m[k];
      this.mine.set(k, null);
    }
    this.save();
  }
  protected save(): void {
    if (!this.file) return;
    try {
      const now = this.read();
      for (const [k, v] of this.mine) if (v) now[k] = v;
      else delete now[k];
      // Entries without a version, and any a month old, are dropped.
      for (const [k, v] of Object.entries(now)) if (!v || typeof v.at !== "number" || !("v" in v) || Date.now() - v.at > 30 * 86400_000) delete now[k];
      this.m = { ...now };
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(now));
      fs.renameSync(tmp, this.file);
    } catch {
      // checked again next time
    }
  }
}

/** "from the cache, 3 h old" / "checked now": how a kept result is labelled in output. */
export function keptLabel(at: number | undefined): string {
  if (at === undefined) return "checked now";
  const min = Math.max(0, Math.round((Date.now() - at) / 60_000));
  return `from the cache, ${min < 1 ? "less than a minute" : min < 60 ? `${min} min` : `${Math.round(min / 60)} h`} old`;
}

/** Runs `find` once per `hours`, while `stamp` stays the same; `fresh` checks again and keeps the new result. */
export async function keptOr<T>(cache: KeptResults | undefined, key: string, o: { hours?: number; stamp?: string; fresh?: boolean; keepIf?: (v: T) => boolean }, find: () => Promise<T> | T): Promise<{ v: T; at?: number }> {
  const hours = o.hours ?? KEPT_HOURS;
  if (cache && !o.fresh) {
    const k = cache.kept<T>(key, hours, o.stamp);
    if (k) return { v: k.v, at: k.at };
  }
  const v = await find();
  if (cache && o.stamp !== "" && (o.keepIf?.(v) ?? true)) cache.keep(key, v, o.stamp);
  return { v };
}
