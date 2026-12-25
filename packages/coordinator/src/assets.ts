// Assets, coordinator side: big binary inputs (.blend files, textures) sent once and kept by content hash,
// apart from git bundles (whose 200 MB guard stays) and from artifacts (outputs, kept per job).
//   <data>/assets/blobs/<sha256>        one file each, written once (verified against its name)
//   <data>/assets/manifests/<sha256>.json  [{path, sha256, size, mode}], named by the hash of its canonical JSON
// A blob's or manifest's mtime is when it was last sent or used; the maintenance pass deletes those unused for
// assetRetentionDays. One that lists copies of jobs' outputs (<sha256>.copy beside it) goes after
// artifactRetentionDays, as those outputs do.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { onDisk, safeRelative, skippedPath } from "@maison/shared";
import { uploadFile } from "./artifacts.js";

export type { AssetEntry } from "@maison/shared";
import type { AssetEntry } from "@maison/shared";

export const SHA256 = /^[0-9a-f]{64}$/;
const EMPTY = crypto.createHash("sha256").digest("hex");
/** A reader of a file still being sent gives up after this long without a new byte. */
export const STALL_MS = 30 * 60_000;

type Upload = { sha: string; total: number; written: number; hash: crypto.Hash; busy: boolean; failed?: string; wake: Set<() => void>; ready?: Promise<void> };
export const MAX_ASSET_FILES = 20_000;

export class AssetStore {
  readonly blobs: string;
  readonly manifests: string;
  /** Files being sent, by hash. A partial file (.upload-<sha>) and its size (.upload-<sha>.json) outlive a restart. */
  private uploads = new Map<string, Upload>();
  /** Sends whose content did not match its hash, for a while: readers waiting on them are told why. */
  private failed = new Map<string, { why: string; at: number }>();
  /** Called when a send ends wrong (the content did not match its hash): jobs using it can't run. */
  onFailed?: (sha: string, why: string) => void;

  /** Written in here.json: a worker that reads the same id there is on this machine (and reads files from here). */
  readonly id: string;

  constructor(readonly dir: string) {
    this.blobs = path.join(dir, "blobs");
    this.manifests = path.join(dir, "manifests");
    fs.mkdirSync(this.blobs, { recursive: true });
    fs.mkdirSync(this.manifests, { recursive: true });
    const here = path.join(dir, "here.json");
    let id: string | undefined;
    try {
      id = JSON.parse(fs.readFileSync(here, "utf8")).id;
    } catch {}
    if (!id) fs.writeFileSync(here, JSON.stringify({ id: (id = crypto.randomBytes(16).toString("hex")) }));
    this.id = id;
  }

  blobPath(sha: string): string {
    if (!SHA256.test(sha)) throw Object.assign(new Error(`bad hash ${sha}`), { status: 400 });
    return path.join(this.blobs, sha);
  }

  /** Whether it is stored. An empty file under another name is what a power cut left of one: it is asked for again. */
  has(sha: string): boolean {
    const size = fs.statSync(this.blobPath(sha), { throwIfNoEntry: false })?.size;
    return size !== undefined && (size > 0 || sha === EMPTY);
  }

  /** The hashes of `shas` neither stored nor being sent. */
  missing(shas: string[]): string[] {
    return [...new Set(shas)].filter((s) => !this.has(s) && !this.upload(s));
  }

  /** Of `shas`, those being sent: how far each has come (an interrupted send continues from there). */
  partial(shas: string[]): Record<string, { written: number; total: number; busy: boolean }> {
    const out: Record<string, { written: number; total: number; busy: boolean }> = {};
    for (const s of new Set(shas)) {
      const u = !this.has(s) && this.upload(s);
      if (u) out[s] = { written: u.written, total: u.total, busy: u.busy };
    }
    return out;
  }

  touch(file: string) {
    const now = new Date();
    try {
      fs.utimesSync(file, now, now);
    } catch {}
  }

  private partPath(sha: string) {
    return path.join(this.blobs, `.upload-${sha}`);
  }

  /** The send of `sha` in progress, from memory or (after a restart) from its partial file on disk. */
  upload(sha: string): Upload | undefined {
    if (!SHA256.test(sha)) return undefined;
    const u = this.uploads.get(sha);
    if (u) return u;
    let total: number;
    try {
      total = JSON.parse(fs.readFileSync(`${this.partPath(sha)}.json`, "utf8")).total;
    } catch {
      return undefined;
    }
    let written = 0;
    try {
      written = fs.statSync(this.partPath(sha)).size;
    } catch {}
    const r: Upload = { sha, total, written, hash: crypto.createHash("sha256"), busy: false, wake: new Set() };
    // The hash so far, read back from the partial file before the next piece goes on.
    r.ready = (async () => {
      if (!written) return;
      for await (const chunk of fs.createReadStream(this.partPath(sha), { end: written - 1 })) r.hash.update(chunk as Buffer);
    })();
    this.uploads.set(sha, r);
    return r;
  }

  private wake(u: Upload) {
    for (const f of [...u.wake]) f();
  }

  /**
   * Take one piece of a file: `body` holds bytes `offset`.. of a file of `total` bytes. Pieces come in order; an
   * interrupted send continues from where the coordinator got to (`partial`). When the last byte is in, the content
   * must match its hash; then it is stored. Readers (workers) can read the file while it comes in (`read`).
   */
  async putPiece(sha: string, total: number, offset: number, body: AsyncIterable<Buffer>): Promise<{ written: number; total: number; done: boolean; existed: boolean }> {
    const dest = this.blobPath(sha);
    if (!Number.isSafeInteger(total) || total < 0) throw Object.assign(new Error("say the file's size in x-maison-bytes"), { status: 400 });
    if (this.has(sha)) {
      for await (const _ of body); // drain
      return { written: total, total, done: true, existed: true };
    }
    let u = this.upload(sha);
    if (u && u.total !== total) {
      if (u.busy) throw Object.assign(new Error(`being sent already, as ${u.total} bytes`), { status: 409 });
      this.drop(u);
      u = undefined;
    }
    if (!u) {
      u = { sha, total, written: 0, hash: crypto.createHash("sha256"), busy: false, wake: new Set() };
      fs.writeFileSync(`${this.partPath(sha)}.json`, JSON.stringify({ total }));
      fs.writeFileSync(this.partPath(sha), "");
      this.uploads.set(sha, u);
      this.failed.delete(sha);
    }
    await u.ready; // before looking at busy: two senders can wait here for the same file
    if (u.busy) throw Object.assign(new Error("being sent already by another connection"), { status: 409, written: u.written });
    if (offset !== u.written) throw Object.assign(new Error(`the coordinator has ${u.written} bytes of it; send from there`), { status: 409, written: u.written });
    u.busy = true;
    const out = uploadFile(this.partPath(sha), "a");
    // A write that failed (a full disk) may have written a part, so nothing can go on after it.
    let broken: Error | undefined;
    const failed = (e: Error) => {
      throw (broken = Object.assign(new Error(`the coordinator couldn't store it: ${e.message}`), { status: 507 }));
    };
    try {
      for await (const chunk of body) {
        if (u.written + chunk.length > total) throw Object.assign(new Error(`more than the ${total} bytes declared`), { status: 400 });
        // Counted once it is in the file: a reader may read up to `written` at once.
        await out.write(chunk).catch(failed);
        u.hash.update(chunk);
        u.written += chunk.length;
        this.wake(u);
      }
      if (u.written === total) {
        await out.end().catch(failed);
        await onDisk(this.partPath(sha)).catch(failed);
      }
    } finally {
      try {
        if (!broken) await out.end().catch(failed);
      } finally {
        u.busy = false;
        if (broken) {
          await out.abandon();
          this.drop(u);
        } else this.wake(u);
      }
    }
    if (u.written < total) return { written: u.written, total, done: false, existed: false };
    const got = u.hash.digest("hex");
    if (got !== sha) {
      const why = `its content's hash is ${got.slice(0, 12)}..., not ${sha.slice(0, 12)}... (did it change while being sent?)`;
      u.failed = why;
      this.failed.set(sha, { why, at: Date.now() });
      this.drop(u);
      this.onFailed?.(sha, why);
      throw Object.assign(new Error(why), { status: 400 });
    }
    fs.renameSync(this.partPath(sha), dest);
    fs.rmSync(`${this.partPath(sha)}.json`, { force: true });
    this.uploads.delete(sha);
    this.wake(u);
    return { written: total, total, done: true, existed: false };
  }

  /** Store an upload in one go (tests, small files): one piece of the whole file. */
  async put(sha: string, body: AsyncIterable<Buffer>, total: number): Promise<{ size: number; existed: boolean }> {
    const r = await this.putPiece(sha, total, 0, body);
    if (!r.done) throw Object.assign(new Error(`only ${r.written} of ${total} bytes came`), { status: 400 });
    return { size: total, existed: r.existed };
  }

  private drop(u: Upload) {
    this.uploads.delete(u.sha);
    fs.rmSync(this.partPath(u.sha), { force: true });
    fs.rmSync(`${this.partPath(u.sha)}.json`, { force: true });
    u.failed ??= "the send was abandoned";
    this.wake(u);
  }

  /** Why the last send of `sha` failed, when it did lately (kept an hour). */
  failure(sha: string): string | undefined {
    const f = this.failed.get(sha);
    if (f && f.at < Date.now() - 3_600_000) this.failed.delete(sha);
    return f && f.at >= Date.now() - 3_600_000 ? f.why : undefined;
  }

  /** The size of `sha`, stored or being sent. */
  size(sha: string): { total: number; written: number } | undefined {
    if (this.has(sha)) {
      const n = fs.statSync(this.blobPath(sha)).size;
      return { total: n, written: n };
    }
    const u = this.upload(sha);
    return u ? { total: u.total, written: u.written } : undefined;
  }

  /**
   * Bytes `start`..`end` (inclusive) of `sha`, stored or still coming in: a reader of a file being sent gets each
   * byte as it arrives, so a job can start before the send ends. Throws when the send fails or stalls.
   */
  async *read(sha: string, start: number, end: number): AsyncGenerator<Buffer> {
    const dest = this.blobPath(sha);
    let u = this.has(sha) ? undefined : this.upload(sha);
    let file = u ? this.partPath(sha) : dest;
    let fh: fs.promises.FileHandle;
    try {
      fh = await fs.promises.open(file, "r");
    } catch {
      // Finished between the check and the open.
      if (!u || !fs.existsSync(dest)) throw new Error(`no file ${sha}`);
      (u = undefined), (file = dest);
      fh = await fs.promises.open(dest, "r");
    }
    try {
      let pos = start;
      const buf = Buffer.alloc(1 << 20);
      while (pos <= end) {
        if (u?.failed) throw new Error(`the send of this file failed: ${u.failed}`);
        // While it is being sent, the last byte is held back until the whole has matched its hash: a reader that got
        // all of it knows it is right.
        const avail = (u && this.uploads.get(sha) === u ? Math.min(u.written, u.total - 1) : end + 1) - pos;
        if (avail > 0) {
          const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, avail, end + 1 - pos), pos);
          if (!bytesRead) throw new Error("the file ended early");
          pos += bytesRead;
          yield Buffer.from(buf.subarray(0, bytesRead));
          continue;
        }
        if (u?.failed) throw new Error(`the send of this file failed: ${u.failed}`);
        // Wait for more of the send (its open file keeps reading the same bytes after it is renamed into place).
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => (u!.wake.delete(f), reject(new Error(`the send of this file stalled: nothing new for ${STALL_MS / 60_000} minutes`))), STALL_MS).unref();
          const f = () => (clearTimeout(t), u!.wake.delete(f), resolve());
          u!.wake.add(f);
        });
        if (u!.failed) throw new Error(`the send of this file failed: ${u!.failed}`);
        if (this.uploads.get(sha) !== u) u = undefined; // stored now: the rest is there
      }
    } finally {
      await fh.close();
    }
  }

  /**
   * Record a manifest; every file in it must already be stored. Returns its id (the hash of its canonical form)
   * and the blobs it lacks (then nothing is recorded). `copies`: it lists copies of jobs' outputs (stages.ts).
   */
  putManifest(files: AssetEntry[], copies = false): { id?: string; missing: string[]; bytes: number } {
    if (!Array.isArray(files) || !files.length) throw Object.assign(new Error("a manifest needs at least one file"), { status: 400 });
    if (files.length > MAX_ASSET_FILES) throw Object.assign(new Error(`more than ${MAX_ASSET_FILES} files`), { status: 413 });
    const seen = new Set<string>();
    const norm = files
      .map((f) => {
        const rel = safeRelative(String(f.path ?? ""));
        if (!rel) throw Object.assign(new Error(`bad path ${JSON.stringify(f.path)}: must be relative, inside the folder`), { status: 400 });
        // Never sent by Maison, and left out of a plugin's hash: a file there would run unapproved.
        if (skippedPath(rel)) throw Object.assign(new Error(`${rel}: files in ${["node_modules", "__pycache__", ".git", ".svn"].join(", ")} and backups or OS files aren't sent`), { status: 400 });
        const key = rel.toLowerCase(); // Windows workers: two names differing only in case would collide
        if (seen.has(key)) throw Object.assign(new Error(`${rel} is listed twice (names differing only in case count as the same)`), { status: 400 });
        seen.add(key);
        if (!SHA256.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 0) throw Object.assign(new Error(`bad entry for ${rel}`), { status: 400 });
        return { path: rel, sha256: f.sha256, size: f.size, mode: (f.mode ?? 0o644) & 0o777 };
      })
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const missing = this.missing(norm.map((f) => f.sha256));
    const bytes = norm.reduce((a, f) => a + f.size, 0);
    if (missing.length) return { missing, bytes };
    const text = JSON.stringify(norm);
    const id = crypto.createHash("sha256").update(text).digest("hex");
    const file = path.join(this.manifests, `${id}.json`);
    const mark = path.join(this.manifests, `${id}.copy`);
    if (!copies) fs.rmSync(mark, { force: true });
    else if (!this.manifest(id)) fs.writeFileSync(mark, "");
    if (!this.manifest(id)) fs.writeFileSync(file, text, { flush: true });
    this.use(id, norm);
    return { id, missing: [], bytes };
  }

  manifest(id: string): AssetEntry[] | undefined {
    if (!SHA256.test(id)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(path.join(this.manifests, `${id}.json`), "utf8"));
    } catch {
      return undefined;
    }
  }

  /** Mark a manifest and its blobs as used now (so retention counts from the last render, not the first upload). */
  use(id: string, files = this.manifest(id) ?? []) {
    this.touch(path.join(this.manifests, `${id}.json`));
    for (const f of files) this.touch(this.blobPath(f.sha256));
  }

  /**
   * Delete manifests and blobs unused since `before` (ms), copies of outputs unused since `copiesBefore`; blobs a kept
   * manifest lists stay, and so do the manifests in `needed`. Returns what went.
   */
  async sweep(before: number, copiesBefore = before, needed = new Set<string>()): Promise<{ manifests: number; blobs: number; bytes: number }> {
    const out = { manifests: 0, blobs: 0, bytes: 0 };
    const copies = new Set<string>();
    const keep = new Set<string>();
    // (Others get their turn in between. A file that a new list names meanwhile was marked as used, so it stays.)
    let n = 0;
    const turn = () => (++n % 50 ? undefined : new Promise((next) => setImmediate(next)));
    for (const name of fs.readdirSync(this.manifests)) {
      await turn();
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      const file = path.join(this.manifests, name);
      const mark = path.join(this.manifests, `${id}.copy`);
      try {
        const copy = fs.existsSync(mark);
        const files = this.manifest(id) ?? [];
        if (!needed.has(id) && fs.statSync(file).mtimeMs < (copy ? copiesBefore : before)) {
          fs.rmSync(file, { force: true });
          fs.rmSync(mark, { force: true });
          out.manifests++;
          if (copy) for (const f of files) copies.add(f.sha256);
          continue;
        }
        for (const f of files) keep.add(f.sha256);
      } catch {}
    }
    for (const name of fs.readdirSync(this.blobs)) {
      await turn();
      const file = path.join(this.blobs, name);
      try {
        const st = fs.statSync(file);
        // Leftover partial uploads go after a day.
        const stale = name.startsWith(".upload-") ? st.mtimeMs < Date.now() - 86_400_000 && !this.uploads.get(name.slice(8, 72))?.busy : st.mtimeMs < (copies.has(name) ? copiesBefore : before) && !keep.has(name);
        if (stale) {
          if (name.startsWith(".upload-")) this.uploads.delete(name.slice(8, 72));
          fs.rmSync(file, { force: true });
          out.blobs++;
          out.bytes += st.size;
        }
      } catch {}
    }
    return out;
  }

  totalBytes(): number {
    let n = 0;
    for (const name of fs.readdirSync(this.blobs)) {
      try {
        n += fs.statSync(path.join(this.blobs, name)).size;
      } catch {}
    }
    return n;
  }
}
