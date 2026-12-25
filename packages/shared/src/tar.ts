// Artifacts: a small streaming tar (ustar, with PAX records for long or non-ASCII names) and zstd
// compression from node:zlib (gzip where zstd isn't available). Only regular files and directories; written by
// the worker, listed by the coordinator, unpacked by the CLI.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { Transform } from "node:stream";
import { openInside } from "./job-files.js";

/** `root`: the folder it must still be in when it is read, for files that a job can change meanwhile. */
export type TarFile = { abs: string; rel: string; size: number; mode: number; mtimeMs: number; root?: string };
/** A file's content; the stream closes it. */
export const contentOf = (f: Pick<TarFile, "abs" | "root">, highWaterMark?: number) => fs.createReadStream(f.abs, { ...(f.root ? { fd: openInside(f.root, f.abs) } : {}), ...(highWaterMark ? { highWaterMark } : {}) });
export type TarEntry = { path: string; size: number; mode: number; mtime: number; type: "file" | "dir" | "other" };

const BLOCK = 512;

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name: string, size: number, mode: number, mtimeSec: number, type: string): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, "utf8");
  h.write(octal(mode & 0o7777, 8), 100, "ascii");
  h.write(octal(0, 8), 108, "ascii");
  h.write(octal(0, 8), 116, "ascii");
  h.write(octal(size, 12), 124, "ascii");
  h.write(octal(Math.max(0, Math.floor(mtimeSec)), 12), 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write(type, 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + " ", 148, "ascii");
  return h;
}

/** A PAX record "<len> path=<name>\n", where <len> counts itself. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}

const pad = (n: number) => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);

/** The tar stream of `files` (each read as it is written); paths use "/" and stay relative. */
export async function* tarStream(files: TarFile[]): AsyncGenerator<Buffer> {
  for (const f of files) {
    const name = f.rel.split(path.sep).join("/");
    if (Buffer.byteLength(name) > 100 || /[^\x20-\x7e]/.test(name)) {
      const rec = Buffer.from(paxRecord("path", name));
      yield header("PaxHeader", rec.length, 0o644, f.mtimeMs / 1000, "x");
      yield rec;
      yield pad(rec.length);
    }
    yield header(name.slice(0, 100), f.size, f.mode || 0o644, f.mtimeMs / 1000, "0");
    let n = 0;
    for await (const chunk of contentOf(f)) {
      const b = chunk as Buffer;
      // A file that grew since it was listed: only the listed size goes in, so the archive stays valid.
      const take = b.subarray(0, Math.max(0, f.size - n));
      n += take.length;
      if (take.length) yield take;
      if (n >= f.size) break;
    }
    if (n < f.size) yield Buffer.alloc(f.size - n); // shrank: pad with zeros
    yield pad(f.size);
  }
  yield Buffer.alloc(BLOCK * 2);
}

function parseOctal(b: Buffer): number {
  const s = b.toString("ascii").replace(/\0.*$/s, "").trim();
  return s ? parseInt(s, 8) : 0;
}

/** An extended (PAX) header is kept in memory to read a long name: never more than this. */
export const MAX_PAX_BYTES = 64 * 1024;
/** Entries in one archive, at most (each is listed in memory). */
export const MAX_TAR_ENTRIES = 1_000_000;

/**
 * Read a tar stream entry by entry. `onEntry` returns a sink for the file's bytes (a function, awaited per chunk),
 * or nothing to skip them. Returns the entries seen. An archive that would take more than `o.maxBytes` once
 * unpacked (every entry's data counted, names and links too) is refused as soon as that is known, not after
 * reading it all: a small compressed upload can declare a great deal.
 */
export async function readTar(
  source: AsyncIterable<Buffer>,
  onEntry: (e: TarEntry) => ((chunk: Buffer) => unknown) | undefined | Promise<((chunk: Buffer) => unknown) | undefined>,
  o: { maxBytes?: number } = {},
): Promise<TarEntry[]> {
  const entries: TarEntry[] = [];
  let total = 0;
  let buf: Buffer = Buffer.alloc(0);
  let state: { kind: "header" } | { kind: "data"; left: number; padding: number; sink?: (c: Buffer) => unknown; pax?: Buffer[] } = { kind: "header" };
  let paxPath: string | undefined;
  let done = false;
  const iter = source[Symbol.asyncIterator]();
  const more = async () => {
    const r = await iter.next();
    if (r.done) return false;
    buf = buf.length ? Buffer.concat([buf, r.value]) : Buffer.from(r.value);
    return true;
  };
  while (!done) {
    if (state.kind === "header") {
      while (buf.length < BLOCK) if (!(await more())) return entries;
      const h = buf.subarray(0, BLOCK);
      buf = buf.subarray(BLOCK);
      if (h.every((x) => x === 0)) {
        done = true;
        break;
      }
      const size = parseOctal(h.subarray(124, 136));
      const type = String.fromCharCode(h[156] || 48);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("tar: a header with a bad size");
      total += size;
      if (o.maxBytes !== undefined && total > o.maxBytes) throw Object.assign(new Error(`the archive unpacks to more than ${Math.round(o.maxBytes / 1048576)} MB`), { status: 413 });
      if (entries.length >= MAX_TAR_ENTRIES) throw Object.assign(new Error(`the archive has more than ${MAX_TAR_ENTRIES} entries`), { status: 413 });
      const name = h.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
      const prefix = h.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
      const padding = (BLOCK - (size % BLOCK)) % BLOCK;
      if (type === "x" || type === "g") {
        if (size > MAX_PAX_BYTES) throw Object.assign(new Error(`tar: an extended header of ${size} bytes (at most ${MAX_PAX_BYTES})`), { status: 400 });
        state = { kind: "data", left: size, padding, ...(type === "x" ? { pax: [] } : {}) };
        continue;
      }
      const full = paxPath ?? (prefix ? `${prefix}/${name}` : name);
      paxPath = undefined;
      const e: TarEntry = { path: full, size, mode: parseOctal(h.subarray(100, 108)), mtime: parseOctal(h.subarray(136, 148)), type: type === "0" || type === "\0" ? "file" : type === "5" ? "dir" : "other" };
      entries.push(e);
      const sink = e.type === "file" ? await onEntry(e) : (await onEntry(e), undefined);
      state = { kind: "data", left: size, padding, sink };
    } else {
      while (state.left > 0) {
        if (!buf.length && !(await more())) throw new Error("tar stream ends inside a file");
        const take = buf.subarray(0, Math.min(state.left, buf.length));
        buf = buf.subarray(take.length);
        state.left -= take.length;
        if (state.pax) state.pax.push(Buffer.from(take));
        else if (state.sink) await state.sink(take);
      }
      while (buf.length < state.padding) if (!(await more())) throw new Error("tar stream ends inside padding");
      buf = buf.subarray(state.padding);
      if (state.pax) {
        const text = Buffer.concat(state.pax).toString("utf8");
        const m = text.match(/(?:^|\n)\d+ path=([^\n]*)\n/);
        if (m) paxPath = m[1];
      }
      state = { kind: "header" };
    }
  }
  return entries;
}

export type Encoding = "zstd" | "gzip";

/** zstd when this Node has it (22.15+/23.8+), else gzip. */
export function compressor(): { stream: Transform; encoding: Encoding } {
  const z = zlib as any;
  if (typeof z.createZstdCompress === "function") return { stream: z.createZstdCompress(), encoding: "zstd" };
  return { stream: zlib.createGzip({ level: 6 }), encoding: "gzip" };
}

export function decompressor(encoding: Encoding): Transform {
  const z = zlib as any;
  if (encoding === "zstd") {
    if (typeof z.createZstdDecompress !== "function") throw new Error(`this Node (${process.version}) can't read zstd; use Node 22.15+ or 23.8+`);
    return z.createZstdDecompress();
  }
  return zlib.createGunzip();
}

export const archiveExt = (e: Encoding) => (e === "zstd" ? "tar.zst" : "tar.gz");

/**
 * Folders and files a job's output never writes, at any depth and in any letter case: version control (a hook runs on the
 * next commit), Maison's own repository plugins, and the configuration that AI agents, editors and CI run from.
 */
export const PROTECTED_DIRS = [".git", ".hg", ".svn", ".maison", ".claude", ".codex", ".cursor", ".gemini", ".copilot", ".vscode", ".idea", ".github", ".husky", ".devcontainer", ".opencode", "opencode.json", "opencode.jsonc", ".mcp.json", ".circleci", ".gitlab-ci.yml"];

/**
 * The protected folder or file in a relative path, if any. Names Windows would read as another file count too: a
 * stream (".git::$INDEX_ALLOCATION" is the .git folder), a short name ("GIT~1"), trailing dots or spaces (".git."). And names macOS would: it
 * compares letters by their Unicode case folding ("ſ" is "s") and some disks skip characters that don't show.
 */
export function protectedDir(rel: string): string | undefined {
  for (const part of rel.split("/")) {
    if (part.includes(":") || /~\d/.test(part)) return part;
    const name = part.replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFKC").toLowerCase().replace(/[. ]+$/, "");
    if (PROTECTED_DIRS.includes(name)) return part;
  }
  return undefined;
}

/** A relative path from an archive that is safe to write under a folder: no absolute paths, no "..". */
export function safeRelative(p: string): string | undefined {
  const parts = p.replace(/\\/g, "/").split("/").filter((x) => x && x !== ".");
  if (!parts.length || /^[A-Za-z]:/.test(parts[0]) || p.startsWith("/") || parts.includes("..")) return undefined;
  return parts.join("/");
}
