// Assets, worker side: files of a render cached by content hash, so a re-render after a small change
// fetches only the changed file.
//   <data>/worker/assets/blobs/<sha256>         one file each (fetched from the coordinator, checked)
//   <data>/worker/assets/scenes/<manifest>/      the files laid out under their paths, shared by the pieces of
//                                               the same render (Blender only reads them); ".complete" marks it ready
// Maintenance removes scene folders unused for a day and blobs unused for assetCacheDays or beyond assetCacheMB; with a
// nearly full disk, the ones unused longest until there is room. Never what a job uses.
import { once } from "node:events";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { onDisk, safeRelative, whileAway } from "@maison/shared";
import { removeTree } from "./git.js";

import type { AssetEntry } from "@maison/shared";

export const COMPLETE = ".complete";

const sizeOf = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.size;

export type Fetch = (p: string, signal?: AbortSignal, headers?: Record<string, string>) => Promise<Response>;

export class AssetCache {
  readonly blobs: string;
  readonly scenes: string;
  readonly manifests: string;

  constructor(readonly dir: string) {
    this.blobs = path.join(dir, "blobs");
    this.scenes = path.join(dir, "scenes");
    this.manifests = path.join(dir, "manifests");
  }

  /** Folders laid out, or looked at, since this start. */
  private seen = new Set<string>();

  /** What jobs use now (blobs and laid-out folders, by path), and how many of them: sweep() leaves it. */
  private held = new Map<string, number>();
  private hold(p: string) {
    this.held.set(p, (this.held.get(p) ?? 0) + 1);
  }
  /** Done with a folder that prepare() gave. */
  release(p: string) {
    const n = (this.held.get(p) ?? 1) - 1;
    if (n > 0) this.held.set(p, n);
    else this.held.delete(p);
  }

  private touch(p: string) {
    const now = new Date();
    try {
      fs.utimesSync(p, now, now);
    } catch {}
  }

  async manifest(id: string, fetchApi: Fetch, signal?: AbortSignal): Promise<AssetEntry[]> {
    const file = path.join(this.manifests, `${id}.json`);
    try {
      const m = JSON.parse(fs.readFileSync(file, "utf8"));
      this.touch(file);
      return m;
    } catch {}
    const { files } = await whileAway(async () => {
      const r = await fetchApi(`/api/assets/manifests/${id}`, signal);
      if (!r.ok) throw Object.assign(new Error(`asset manifest ${id.slice(0, 12)}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`), { status: r.status });
      return (await r.json()) as { files: AssetEntry[] };
    }, { signal });
    // Same hash as the coordinator computed: what we lay out is exactly what was sent.
    const got = crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
    if (got !== id) throw new Error(`asset manifest ${id.slice(0, 12)} does not match its id (got ${got.slice(0, 12)})`);
    fs.mkdirSync(this.manifests, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(files));
    return files;
  }

  /** Fetch one blob unless cached; checks the hash while writing. */
  private async blob(e: AssetEntry, fetchApi: Fetch, signal?: AbortSignal): Promise<boolean> {
    const dest = path.join(this.blobs, e.sha256);
    if (sizeOf(dest) === e.size) {
      this.touch(dest);
      return false;
    }
    fs.mkdirSync(this.blobs, { recursive: true });
    const tmp = `${dest}.part-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    const h = crypto.createHash("sha256");
    const out = fs.createWriteStream(tmp);
    // A full disk: this download fails, not the worker (an 'error' nobody listens to ends the process).
    let broken: Error | undefined;
    out.on("error", (err) => (broken = err));
    try {
      // A file still being sent to the coordinator comes as it arrives there. A broken connection goes on from the
      // byte it stopped at; the whole is checked against its hash at the end either way.
      let got = 0;
      const more = async () => {
        if (got && got === e.size) return; // (the connection broke after the last byte)
        const r = await fetchApi(`/api/assets/blobs/${e.sha256}`, signal, got ? { range: `bytes=${got}-` } : undefined);
        if (!r.ok || !r.body) {
          const why = await r.json().then((b: any) => b.error, () => undefined);
          throw Object.assign(new Error(`fetching ${e.path}: HTTP ${r.status}${why ? ` (${why})` : ""}`), { status: r.status });
        }
        if (got && r.status !== 206) throw new Error(`fetching ${e.path}: the coordinator did not continue from byte ${got}`);
        try {
          for await (const chunk of r.body as any as AsyncIterable<Uint8Array>) {
            if (broken) throw broken;
            h.update(chunk);
            got += chunk.length;
            if (!out.write(chunk)) await once(out, "drain"); // throws when the write failed
          }
          if (got < e.size) throw new Error(`only ${got} of ${e.size} bytes came`);
        } catch (err: any) {
          // Cut off on the way (tried again), unless it is this disk.
          throw Object.assign(new Error(`fetching ${e.path}: ${err.message}`), broken ? {} : { status: 502 });
        }
      };
      await whileAway(more, { signal, moved: () => got });
      await new Promise<void>((res, rej) => out.end((err?: Error | null) => (err ? rej(err) : res())));
      if (h.digest("hex") !== e.sha256) throw new Error(`fetched ${e.path} but its content does not match its hash`);
      await onDisk(tmp);
      try {
        fs.renameSync(tmp, dest);
      } catch (err: any) {
        // Two pieces fetched it at once: on Windows the second rename fails (EPERM, EBUSY or EACCES) while the first
        // one's file is open. Both hold what the hash says, so the one already there will do.
        if (sizeOf(dest) !== e.size) throw err;
        fs.rmSync(tmp, { force: true });
      }
      return true;
    } catch (err) {
      out.destroy();
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  /**
   * The folder holding the manifest's files under their paths, fetching the blobs this worker lacks. Returns it with
   * what was fetched and what was already here. The folder stays until release(dir). into: a folder of the job's own,
   * for a program that may write in it.
   */
  async prepare(id: string, fetchApi: Fetch, o: { signal?: AbortSignal; log?: (l: string) => void; only?: string[]; into?: string } = {}) {
    const all = await this.manifest(id, fetchApi, o.signal);
    // A piece that needs only some of the files (one input file per piece) gets only those.
    const only = o.only ? new Set(o.only.map((p) => safeRelative(p) ?? p)) : undefined;
    const files = only ? all.filter((e) => only.has(safeRelative(e.path) ?? e.path)) : all;
    if (only && files.length < only.size) throw new Error(`not among the files sent: ${[...only].filter((p) => !files.some((e) => (safeRelative(e.path) ?? e.path) === p)).slice(0, 5).join(", ")}`);
    const dir = o.into ?? path.join(this.scenes, only ? `${id.slice(0, 20)}-${crypto.createHash("sha256").update([...only].sort().join("\0")).digest("hex").slice(0, 11)}` : id.slice(0, 32));
    const blobs = files.map((e) => path.join(this.blobs, e.sha256));
    for (const p of [dir, ...blobs]) this.hold(p);
    try {
      return { dir, files, ...(await this.layOut(dir, files, fetchApi, o)) };
    } catch (err) {
      this.release(dir);
      throw err;
    } finally {
      for (const p of blobs) this.release(p);
    }
  }

  private async layOut(dir: string, files: AssetEntry[], fetchApi: Fetch, o: { signal?: AbortSignal; log?: (l: string) => void }) {
    const stats = { fetched: 0, fetchedBytes: 0, cached: 0, cachedBytes: 0 };
    // Bigger files first in parallel (a few at a time): the LAN is the limit, not the request count.
    const queue = [...files].sort((a, b) => b.size - a.size);
    const worker = async () => {
      for (let e = queue.shift(); e; e = queue.shift()) {
        o.signal?.throwIfAborted();
        const got = await this.blob(e, fetchApi, o.signal);
        if (got) (stats.fetched++, (stats.fetchedBytes += e.size));
        else (stats.cached++, (stats.cachedBytes += e.size));
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    // shortcut: after a power cut only the sizes tell (files are cut short, as a rule), as no job of this start used it
    // before; hash them when one turns up with the right size and other content.
    if (!this.seen.has(dir) && !files.every((e) => sizeOf(path.join(dir, ...(safeRelative(e.path) ?? "").split("/"))) === e.size)) fs.rmSync(dir, { recursive: true, force: true });
    this.seen.add(dir);
    if (fs.existsSync(path.join(dir, COMPLETE))) {
      this.touch(path.join(dir, COMPLETE));
      return stats;
    }
    // Built beside it and renamed into place, so a piece running at the same time never sees half a folder.
    const tmp = `${dir}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    try {
      fs.mkdirSync(tmp, { recursive: true }); // (no files: every input streamed)
      for (const e of files) {
        const rel = safeRelative(e.path);
        if (!rel) throw new Error(`bad path in manifest: ${e.path}`);
        const target = path.join(tmp, ...rel.split("/"));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        // A copy (a clone where the file system can), not a link: nothing a job does can change the cache.
        await fs.promises.copyFile(path.join(this.blobs, e.sha256), target, fs.constants.COPYFILE_FICLONE);
        if (process.platform !== "win32" && e.mode) fs.chmodSync(target, e.mode & 0o777);
      }
      fs.writeFileSync(path.join(tmp, COMPLETE), new Date().toISOString());
      try {
        fs.renameSync(tmp, dir);
      } catch (err: any) {
        // Another piece finished it first.
        if (!fs.existsSync(path.join(dir, COMPLETE))) throw err;
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    } catch (err) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
    o.log?.(`laid out ${files.length} file(s) in ${dir}`);
    return stats;
  }

  /**
   * Remove scene folders unused for `sceneMaxAgeMs`, then blobs unused for `blobMaxAgeMs` or beyond `maxBytes`, and
   * while the disk is `low` more of both: the ones unused longest first, never what a job uses.
   */
  async sweep(o: { now: number; sceneMaxAgeMs: number; blobMaxAgeMs: number; maxBytes: number; low: () => boolean; log?: (l: string) => void }) {
    const list = (dir: string, stat: (p: string) => fs.Stats) => {
      const out: { n: string; p: string; size: number; at: number }[] = [];
      for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        try {
          const st = stat(path.join(dir, n));
          out.push({ n, p: path.join(dir, n), size: st.size, at: st.mtimeMs });
        } catch {} // (gone meanwhile)
      }
      return out.sort((a, b) => a.at - b.at);
    };
    // (One being made or fetched is <name>.tmp-... or <name>.part-...)
    const inUse = (dir: string, n: string) => this.held.has(path.join(dir, n.replace(/\.(tmp|part)-.*/, "")));
    // An unfinished folder counts by its own age.
    for (const d of list(this.scenes, (p) => fs.statSync(path.join(p, COMPLETE), { throwIfNoEntry: false }) ?? fs.statSync(p))) {
      if (inUse(this.scenes, d.n) || (o.now - d.at <= o.sceneMaxAgeMs && !o.low())) continue;
      try {
        // Under another name first: a job that wants it meanwhile lays out its own.
        const gone = d.n.endsWith(".gone") ? d.p : `${d.p}.gone`;
        if (gone !== d.p) fs.renameSync(d.p, gone);
        await removeTree(gone);
        o.log?.(`assets: removed scene folder ${d.n} (${o.now - d.at > o.sceneMaxAgeMs ? "unused" : "disk low"})`);
      } catch (e: any) {
        o.log?.(`assets: could not remove scene folder ${d.n} yet: ${e.message}`);
      }
    }
    const blobs = list(this.blobs, fs.statSync);
    let total = blobs.reduce((a, b) => a + b.size, 0);
    let removed = 0;
    for (const b of blobs) {
      if (o.now - b.at <= o.blobMaxAgeMs && total <= o.maxBytes && !o.low()) break;
      if (inUse(this.blobs, b.n)) continue;
      try {
        fs.rmSync(b.p, { force: true });
        total -= b.size;
        removed++;
      } catch {}
    }
    if (removed) o.log?.(`assets: removed ${removed} cached file(s); ${Math.round(total / 1048576)} MB left`);
  }
}
