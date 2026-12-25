// Encrypted backup and restore of a coordinator's state, for disaster recovery and to move the coordinator to
// another machine. A backup holds a consistent snapshot of the database, the coordinator's settings and keys (TLS CA
// key included: the key workers pin, so a restored coordinator is still trusted) and the bare repositories; input files
// and artifacts only when asked (artifacts expire anyway).
//
// File format (version 1):
//   "MAISONBK" 0x01, a u32 (big-endian) header length, the header (JSON: key derivation, salt, nonce prefix, ...),
//   then frames: a u32 ciphertext length and AES-256-GCM ciphertext with its 16-byte tag. Each frame encrypts up to
//   1 MiB of a compressed tar; its nonce is the header's 7-byte prefix, a 4-byte frame counter and a final-frame flag,
//   and the header is authenticated with every frame, so a changed header, reordered, dropped or truncated frames
//   are all refused. The key is scrypt(passphrase, salt): a lost passphrase means the backup can't be restored.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { Db } from "./sqlite.js";
import { compressor, decompressor, onDisk, readTar, safeRelative, tarStream, type Encoding, type TarFile } from "@maison/shared";
import { SCHEMA_VERSION } from "./db.js";

const MAGIC = Buffer.from("MAISONBK\x01", "latin1");
const CHUNK = 1 << 20;
const TAG = 16;
export const MIN_PASSPHRASE = 12;

export interface BackupHeader {
  v: 1;
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
  nonce: string;
  encoding: Encoding;
  createdAt: string;
  host: string;
  schema: number;
}

/** What a backup says about itself (inside the encryption, first in the archive). */
export interface BackupManifest {
  v: 1;
  createdAt: string;
  host: string;
  commit?: string;
  schema: number;
  includes: string[];
}

export class BackupError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

function deriveKey(passphrase: string, h: Pick<BackupHeader, "N" | "r" | "p" | "salt">): Buffer {
  return crypto.scryptSync(passphrase.normalize("NFC"), Buffer.from(h.salt, "base64"), 32, { N: h.N, r: h.r, p: h.p, maxmem: 256 * 1048576 });
}

/** A passphrase's key, kept so that backups can be made without asking for it: the same salt gives restore the same key. */
export type BackupKey = Pick<BackupHeader, "N" | "r" | "p" | "salt"> & { key: string };
export function newBackupKey(passphrase: string, N = 1 << 17): BackupKey {
  const h = { N, r: 8, p: 1, salt: crypto.randomBytes(16).toString("base64") };
  return { ...h, key: deriveKey(passphrase, h).toString("base64") };
}
/** The key of a backup: from the passphrase, or the kept one if this backup was made with it. */
function keyOf(secret: string | BackupKey, h: BackupHeader): Buffer {
  if (typeof secret === "string") return deriveKey(secret, h);
  if (secret.salt !== h.salt) throw new BackupError("this backup was made with another passphrase");
  return Buffer.from(secret.key, "base64");
}

function nonceFor(prefix: Buffer, i: number, final: boolean): Buffer {
  const n = Buffer.alloc(12);
  prefix.copy(n, 0, 0, 7);
  n.writeUInt32BE(i, 7);
  n[11] = final ? 1 : 0;
  return n;
}

/** Encrypt a byte stream into frames (see the format above); the last frame carries the final flag. */
async function* encryptFrames(src: AsyncIterable<Buffer>, key: Buffer, prefix: Buffer, aad: Buffer): AsyncGenerator<Buffer> {
  let i = 0;
  const frame = (plain: Buffer, final: boolean) => {
    const c = crypto.createCipheriv("aes-256-gcm", key, nonceFor(prefix, i++, final));
    c.setAAD(aad);
    const body = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    return Buffer.concat([len, body]);
  };
  let buf = Buffer.alloc(0);
  for await (const chunk of src) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    // Strictly more than a frame: what is left at the end goes into the final frame.
    while (buf.length > CHUNK) {
      yield frame(buf.subarray(0, CHUNK), false);
      buf = buf.subarray(CHUNK);
    }
  }
  yield frame(buf, true);
}

/** Read and check the header of a backup file; the rest of the file is returned as a stream position. */
function readHeader(fd: number): { header: BackupHeader; raw: Buffer; offset: number } {
  const head = Buffer.alloc(MAGIC.length + 4);
  if (fs.readSync(fd, head, 0, head.length, 0) !== head.length || !head.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError("not a Maison backup (or from a newer Maison)");
  const len = head.readUInt32BE(MAGIC.length);
  if (len > 65536) throw new BackupError("damaged backup: header too long");
  const raw = Buffer.alloc(len);
  if (fs.readSync(fd, raw, 0, len, head.length) !== len) throw new BackupError("damaged backup: header cut short");
  let header: BackupHeader;
  try {
    header = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new BackupError("damaged backup: header unreadable");
  }
  if (header.v !== 1 || header.kdf !== "scrypt") throw new BackupError(`backup format ${header.v} is from a newer Maison`);
  return { header, raw, offset: head.length + len };
}

/** Decrypt frames from `fd` at `offset`; throws BackupError on a wrong passphrase, damage or truncation. */
async function* decryptFrames(fd: number, offset: number, key: Buffer, prefix: Buffer, aad: Buffer): AsyncGenerator<Buffer> {
  let pos = offset;
  let i = 0;
  const lenBuf = Buffer.alloc(4);
  for (;;) {
    const got = fs.readSync(fd, lenBuf, 0, 4, pos);
    if (got === 0) throw new BackupError("damaged backup: it ends before its last part (cut short?)");
    if (got !== 4) throw new BackupError("damaged backup: cut short");
    const len = lenBuf.readUInt32BE(0);
    if (len < TAG || len > CHUNK + TAG) throw new BackupError("damaged backup: bad frame");
    const body = Buffer.alloc(len);
    if (fs.readSync(fd, body, 0, len, pos + 4) !== len) throw new BackupError("damaged backup: cut short");
    pos += 4 + len;
    // A frame decrypts under the final flag it was written with: try "not final" first, then "final".
    let plain: Buffer | undefined;
    let final = false;
    for (const f of [false, true]) {
      try {
        const d = crypto.createDecipheriv("aes-256-gcm", key, nonceFor(prefix, i, f));
        d.setAAD(aad);
        d.setAuthTag(body.subarray(len - TAG));
        plain = Buffer.concat([d.update(body.subarray(0, len - TAG)), d.final()]);
        final = f;
        break;
      } catch {}
    }
    if (!plain) throw new BackupError(i === 0 ? "wrong passphrase (or a damaged backup)" : "damaged backup: a part failed its check");
    i++;
    if (plain.length) yield plain;
    if (final) {
      if (fs.readSync(fd, lenBuf, 0, 1, pos) !== 0) throw new BackupError("damaged backup: data after its last part");
      return;
    }
  }
}

/** Files that git and uploads have for a moment only: gone, or half there, when their turn comes. */
const PASSING = /\/(\.upload-|\.out-)[^/]*$|\/objects\/([^/]+\/)*tmp_[^/]*$|\.(lock|keep)$/;

/**
 * Every file under `dir` (relative names under `relBase`), skipping what `skip` says. A repository's objects come last:
 * what a branch listed before them points to is among them.
 */
function walk(dir: string, relBase: string, out: TarFile[], skip: (rel: string) => boolean = (rel) => PASSING.test(rel)) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries.sort((a, b) => Number(a.name === "objects") - Number(b.name === "objects"))) {
    const abs = path.join(dir, e.name);
    const rel = `${relBase}/${e.name}`;
    if (skip(rel)) continue;
    if (e.isDirectory()) walk(abs, rel, out, skip);
    else if (e.isFile()) {
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (st) out.push({ abs, rel, size: st.size, mode: st.mode & 0o777, mtimeMs: st.mtimeMs });
    }
  }
}

export interface BackupOptions {
  home: string;
  out: string;
  /** Or the key kept for the nightly backup. */
  passphrase: string | BackupKey;
  withAssets?: boolean;
  withArtifacts?: boolean;
  commit?: string;
  /** scrypt cost (tests use a lower one); default 2^17. */
  N?: number;
}

/**
 * One consistent copy of a database, in a single read transaction, while the coordinator keeps writing (SQLite's online
 * backup starts over whenever another process writes, which a busy coordinator does all the time).
 */
export function copyDatabase(from: string, to: string) {
  const live = new Db(from, { readonly: true, fileMustExist: true });
  try {
    live.pragma("busy_timeout = 10000");
    live.prepare("VACUUM INTO ?").run(to);
  } finally {
    live.close();
  }
}

/**
 * Write an encrypted backup of the coordinator in `home` to `out` (written to out.partial, then renamed). The database
 * is copied with VACUUM INTO (one consistent snapshot), so the coordinator may keep running.
 */
export async function writeBackup(o: BackupOptions): Promise<{ bytes: number; files: number; includes: string[] }> {
  if (typeof o.passphrase === "string" && o.passphrase.length < MIN_PASSPHRASE) throw new BackupError(`the passphrase needs at least ${MIN_PASSPHRASE} characters`);
  const dbFile = path.join(o.home, "db", "maison.db");
  if (!fs.existsSync(dbFile)) throw new BackupError(`no coordinator database in ${o.home} (db/maison.db)`);
  const tmp = fs.mkdtempSync(path.join(o.home, ".backup-"));
  try {
    const snap = path.join(tmp, "maison.db");
    copyDatabase(dbFile, snap);
    const includes = ["database", "settings and keys", "repositories"];
    const files: TarFile[] = [];
    const manifest: BackupManifest = { v: 1, createdAt: new Date().toISOString(), host: os.hostname(), commit: o.commit, schema: SCHEMA_VERSION, includes };
    const mf = path.join(tmp, "manifest.json");
    // Settings and keys: the coordinator's files in config/ (not a worker's that shares the data folder).
    const cfgFiles: TarFile[] = [];
    walk(path.join(o.home, "config"), "config", cfgFiles, (rel) => /^config\/(worker\.json|launcher\.json|setup-link\.txt)/.test(rel) || /\.bak$/.test(rel) || /^config\/tls\/ext-/.test(rel));
    walk(path.join(o.home, "coordinator", "repos"), "coordinator/repos", files);
    if (fs.existsSync(path.join(o.home, "bundles"))) walk(path.join(o.home, "bundles"), "bundles", files);
    if (o.withAssets) {
      walk(path.join(o.home, "assets"), "assets", files);
      includes.push("input files");
    }
    if (o.withArtifacts) {
      walk(path.join(o.home, "artifacts"), "artifacts", files);
      includes.push("artifacts");
    }
    fs.writeFileSync(mf, JSON.stringify(manifest, null, 2) + "\n");
    const st = (abs: string, rel: string): TarFile => {
      const s = fs.statSync(abs);
      return { abs, rel, size: s.size, mode: 0o600, mtimeMs: s.mtimeMs };
    };
    const all = [st(mf, "manifest.json"), st(snap, "db/maison.db"), ...cfgFiles, ...files];

    const header: BackupHeader = {
      v: 1,
      kdf: "scrypt",
      ...(typeof o.passphrase === "string" ? { N: o.N ?? 1 << 17, r: 8, p: 1, salt: crypto.randomBytes(16).toString("base64") } : { N: o.passphrase.N, r: o.passphrase.r, p: o.passphrase.p, salt: o.passphrase.salt }),
      nonce: crypto.randomBytes(7).toString("base64"),
      encoding: "gzip",
      createdAt: manifest.createdAt,
      host: manifest.host,
      schema: SCHEMA_VERSION,
    };
    const z = compressor();
    header.encoding = z.encoding;
    const raw = Buffer.from(JSON.stringify(header));
    const key = keyOf(o.passphrase, header);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(raw.length);
    const partial = `${o.out}.partial`;
    // pipeline, not pipe: a file that can't be read fails the backup instead of stalling it.
    const packing = pipeline(Readable.from(tarStream(all)), z.stream).catch((e) => z.stream.destroy(e));
    const compressed = z.stream;
    async function* whole() {
      yield Buffer.concat([MAGIC, lenBuf, raw]);
      yield* encryptFrames(compressed, key, Buffer.from(header.nonce, "base64"), raw);
    }
    try {
      await pipeline(Readable.from(whole()), fs.createWriteStream(partial, { mode: 0o600 }));
      await packing;
    } catch (e) {
      fs.rmSync(partial, { force: true });
      throw e;
    }
    await onDisk(partial);
    fs.renameSync(partial, o.out);
    return { bytes: fs.statSync(o.out).size, files: all.length, includes };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Restore a backup into `home` (an empty install: no database, no coordinator config). Files go to a staging folder
 * first and move into place only once the whole backup decrypted and checked. With `home` undefined, only checks.
 */
export async function restoreInto(file: string, passphrase: string | BackupKey, home: string | undefined, onManifest?: (m: BackupManifest) => void): Promise<{ files: number; manifest: BackupManifest }> {
  const fd = fs.openSync(file, "r");
  const stage = home ? fs.mkdtempSync(path.join(home, ".restore-")) : undefined;
  try {
    const { header, raw, offset } = readHeader(fd);
    const key = keyOf(passphrase, header);
    const dz = decompressor(header.encoding);
    // A wrong passphrase or damage ends the decompressor with that error, which readTar then throws.
    const unpacking = pipeline(Readable.from(decryptFrames(fd, offset, key, Buffer.from(header.nonce, "base64"), raw)), dz).catch((e) => dz.destroy(e));
    let manifest: BackupManifest | undefined;
    let mf = "";
    const modes: [string, number][] = [];
    const entries = await readTar(dz, (e) => {
      if (e.type !== "file") return undefined;
      if (e.path === "manifest.json") return (c: Buffer) => void (mf += c.toString("utf8"));
      if (!manifest) {
        manifest = JSON.parse(mf);
        onManifest?.(manifest!);
      }
      const rel = safeRelative(e.path);
      if (!rel || !/^(db\/maison\.db|config\/|coordinator\/repos\/|bundles\/|assets\/|artifacts\/)/.test(rel)) throw new BackupError(`damaged backup: unexpected entry ${e.path}`);
      if (!stage) return () => {};
      const dest = path.join(stage, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      // Written as owner-writable; the recorded mode (git's read-only packs, 444) is set once the backup checked out.
      fs.writeFileSync(dest, "", { mode: 0o600 });
      if (!rel.startsWith("config/") && !rel.startsWith("db/")) modes.push([dest, e.mode & 0o777 || 0o644]);
      return (c: Buffer) => fs.appendFileSync(dest, c);
    });
    // Read to the end: the last frame must be there and pass its check (a cut-short file is refused).
    for await (const _ of dz) {
    }
    await unpacking;
    if (!manifest && mf) {
      manifest = JSON.parse(mf);
      onManifest?.(manifest!);
    }
    if (!manifest) throw new BackupError("damaged backup: no manifest");
    if (manifest.schema > SCHEMA_VERSION) throw new BackupError(`this backup is from a newer Maison (database schema ${manifest.schema}; this version knows up to ${SCHEMA_VERSION}): update Maison first`);
    for (const [f, m] of modes) fs.chmodSync(f, m);
    // A backup holds files only; a repository whose refs are all packed has an empty refs folder, and git needs it.
    const repos = stage && path.join(stage, "coordinator", "repos");
    if (repos && fs.existsSync(repos)) for (const r of fs.readdirSync(repos).filter((n) => n.endsWith(".git"))) for (const d of ["refs", "objects"]) fs.mkdirSync(path.join(repos, r, d), { recursive: true });
    if (stage && home) {
      const clash = existing(stage, home);
      if (clash) throw new BackupError(`${clash} already exists: restore goes into an empty install (move it away first)`);
      for (const top of fs.readdirSync(stage)) moveMerge(path.join(stage, top), path.join(home, top));
    }
    return { files: entries.filter((e) => e.type === "file").length, manifest };
  } finally {
    fs.closeSync(fd);
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** The first file of `stage` that already exists under `home`. */
function existing(stage: string, home: string, rel = ""): string | undefined {
  for (const e of fs.readdirSync(path.join(stage, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) {
      const x = existing(stage, home, r);
      if (x) return x;
    } else if (fs.existsSync(path.join(home, r))) return path.join(home, r);
  }
  return undefined;
}

/** Move `src` into `dest`, merging folders (restore never overwrites a file that is already there). */
function moveMerge(src: string, dest: string) {
  if (fs.statSync(src).isDirectory()) {
    fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const n of fs.readdirSync(src)) moveMerge(path.join(src, n), path.join(dest, n));
  } else {
    if (fs.existsSync(dest)) throw new BackupError(`${dest} already exists: restore goes into an empty install`);
    fs.renameSync(src, dest);
  }
}
