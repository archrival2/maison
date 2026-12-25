// Artifacts, coordinator side: one archive per job under <data>/artifacts/<job>/ (archive.tar.zst or
// .tar.gz, plus manifest.json listing its files), and what happened recorded on the job row (jobs.artifacts).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { archiveExt, decompressor, onDisk, readTar, type Encoding } from "@maison/shared";

export type ArtifactFile = { path: string; size: number };

/** What happened to a job's artifacts, as stored on the job row. */
export type ArtifactRecord = {
  status: "stored" | "none" | "over cap" | "failed" | "refused" | "expired" | "deleted";
  message?: string;
  files?: number;
  bytes?: number;
  archiveBytes?: number;
  /** Files the worker didn't send, and why (a secret in one that can't be cleaned). */
  leftOut?: string;
  encoding?: Encoding;
  storedAt?: number;
  largest?: ArtifactFile[];
};

export class ArtifactStore {
  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  private jobDir(id: string) {
    if (!/^j-[0-9a-f]+$/.test(id)) throw new Error(`bad job id ${id}`);
    return path.join(this.dir, id);
  }

  /** The stored archive of a job, if any. */
  archive(id: string): { file: string; encoding: Encoding; size: number } | undefined {
    for (const encoding of ["zstd", "gzip"] as Encoding[]) {
      const file = path.join(this.jobDir(id), `archive.${archiveExt(encoding)}`);
      try {
        return { file, encoding, size: fs.statSync(file).size };
      } catch {}
    }
    return undefined;
  }

  manifest(id: string): ArtifactFile[] {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.jobDir(id), "manifest.json"), "utf8"));
    } catch {
      return [];
    }
  }

  /**
   * Store an uploaded archive: written to a temp file (at most `maxArchiveBytes`), listed (which also checks it
   * unpacks and that its files total at most `maxBytes`), then moved into place.
   */
  async receive(id: string, body: AsyncIterable<Buffer>, o: { encoding: Encoding; maxArchiveBytes: number; maxBytes: number; stillWanted?: () => void }): Promise<{ files: ArtifactFile[]; bytes: number; archiveBytes: number }> {
    const dir = this.jobDir(id);
    const tmp = path.join(this.dir, `.upload-${id}-${crypto.randomBytes(4).toString("hex")}`);
    const out = uploadFile(tmp);
    let archiveBytes = 0;
    try {
      for await (const chunk of body) {
        archiveBytes += chunk.length;
        if (archiveBytes > o.maxArchiveBytes) throw Object.assign(new Error(`archive larger than ${Math.round(o.maxArchiveBytes / 1048576)} MB`), { status: 413 });
        await out.write(chunk);
      }
      await out.end();
      // Names and links count too, with room for a long name's extended header per file.
      const files = await listArchive(tmp, o.encoding, o.maxBytes + 64 * 1048576);
      const bytes = files.reduce((a, f) => a + f.size, 0);
      if (bytes > o.maxBytes) throw Object.assign(new Error(`files total ${Math.round(bytes / 1048576)} MB, over the cap`), { status: 413 });
      await onDisk(tmp);
      o.stillWanted?.(); // (throws when it isn't any more)
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(files), { flush: true });
      fs.renameSync(tmp, path.join(dir, `archive.${archiveExt(o.encoding)}`));
      return { files, bytes, archiveBytes };
    } catch (e) {
      await out.abandon();
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }

  remove(id: string): boolean {
    const dir = this.jobDir(id);
    const had = fs.existsSync(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    return had;
  }

  /** Job ids with a folder here. */
  jobs(): string[] {
    try {
      return fs.readdirSync(this.dir).filter((n) => /^j-[0-9a-f]+$/.test(n));
    } catch {
      return [];
    }
  }

  /** Bytes of all stored archives (for the disk figures). */
  totalBytes(): number {
    let n = 0;
    for (const id of this.jobs()) n += this.archive(id)?.size ?? 0;
    return n;
  }

  /** Free bytes on the volume holding the artifacts. */
  freeBytes(): number | undefined {
    try {
      const st = fs.statfsSync(this.dir);
      return st.bavail * st.bsize;
    } catch {
      return undefined;
    }
  }

  /** Clear temp files of uploads that broke off. */
  sweepTemp(maxAgeMs = 3600_000) {
    for (const f of fs.readdirSync(this.dir)) {
      const p = path.join(this.dir, f);
      if (f.startsWith(".upload-") && Date.now() - fs.statSync(p).mtimeMs > maxAgeMs) fs.rmSync(p, { force: true });
    }
  }
}

/** readTar over an archive on disk; the file is closed however the reading ends. */
export async function readArchive(file: string, encoding: Encoding, onEntry: Parameters<typeof readTar>[1], o?: Parameters<typeof readTar>[2]) {
  const src = fs.createReadStream(file);
  const tar = src.pipe(decompressor(encoding));
  src.on("error", (e) => tar.destroy(e));
  try {
    return await readTar(tar, onEntry, o);
  } finally {
    src.destroy();
    tar.destroy();
  }
}

/** The regular files in an archive, with sizes. */
export async function listArchive(file: string, encoding: Encoding, maxBytes?: number): Promise<ArtifactFile[]> {
  const entries = await readArchive(file, encoding, () => undefined, maxBytes === undefined ? {} : { maxBytes });
  return entries.filter((e) => e.type === "file").map((e) => ({ path: e.path, size: e.size }));
}

/** Stream one file out of an archive to `write`; false when it isn't there. */
export async function extractOne(file: string, encoding: Encoding, want: string, write: (c: Buffer) => unknown): Promise<boolean> {
  let found = false;
  const whole = new Error("the file is whole: the rest of the archive isn't read");
  await readArchive(file, encoding, (e) => {
    if (found) throw whole;
    if (e.path !== want) return undefined;
    found = true;
    return write;
  }).catch((e) => {
    if (e !== whole) throw e;
  });
  return found;
}

/**
 * A file an upload is written to, safe when the upload is cut or the disk fills: every write is waited for,
 * a write error is returned to the caller (not thrown later where nothing catches it), and abandon() waits for the
 * file to close before it is removed.
 */
export function uploadFile(file: string, flags = "w") {
  const out = fs.createWriteStream(file, { flags });
  let failed: Error | undefined;
  out.on("error", (e) => (failed ??= e));
  return {
    write: (chunk: Buffer) =>
      new Promise<void>((resolve, reject) => {
        if (failed) return reject(failed);
        out.write(chunk, (e) => (e ? reject(failed ?? e) : resolve()));
      }),
    end: () => new Promise<void>((resolve, reject) => (failed ? reject(failed) : out.end(() => (failed ? reject(failed) : resolve())))),
    abandon: () =>
      new Promise<void>((resolve) => {
        if (out.closed) return resolve();
        out.once("close", () => resolve());
        out.destroy();
      }),
  };
}
