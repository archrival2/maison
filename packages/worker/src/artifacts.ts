// Artifacts: after a job, passed or failed, the files matching the job's globs (in the checkout, and in
// its results folder under "results/") are packed (tar + zstd) and uploaded to the coordinator. Over the cap,
// nothing is uploaded and the coordinator is told why. Runs after the verdict was sent.
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { compressor, contentOf, globToRegExp, SAME_MAX, tarStream, type Redactor, type SameFiles, type TarFile } from "@maison/shared";

export { globToRegExp } from "@maison/shared";

export type Collected = { files: TarFile[]; bytes: number; skipped: number; notes?: string[] };

/**
 * Replace secrets in the text files about to be sent. The cleaned copy goes into `into` (a folder of the worker's
 * own) and is what is sent: the job's files are never written, so a link the job left can't lead the worker to
 * rewrite a file elsewhere. A binary file that contains a secret can't be cleaned: it is left out, and the job says so.
 */
export async function redactFiles(c: Collected, r: Redactor, into: string): Promise<{ changed: number; leftOut: string[] }> {
  let changed = 0;
  const leftOut: string[] = [];
  const keep: TarFile[] = [];
  for (const f of c.files) {
    // In pieces, as latin1, which gives every byte back as it was: a file can be larger than memory. Each piece is
    // looked at with the end of the one before it, for a secret (64 KB at most) cut in two.
    let binary: boolean | undefined;
    let found = false;
    let end = "";
    for await (const b of contentOf(f, 1024 * 1024)) {
      binary ??= (b as Buffer).subarray(0, 8000).includes(0);
      const s = end + (b as Buffer).toString("latin1");
      if ((found = r.redact(s) !== s)) break;
      end = s.slice(-64 * 1024);
    }
    if (!found) {
      keep.push(f);
      continue;
    }
    changed++;
    if (binary) {
      c.bytes -= f.size;
      leftOut.push(f.rel);
      continue; // binary with a secret in it: not sent
    }
    const copy = path.join(into, String(changed));
    const clean = async function* () {
      for await (const b of contentOf(f, 1024 * 1024)) yield Buffer.from(r.push((b as Buffer).toString("latin1")), "latin1");
      yield Buffer.from(r.end(), "latin1");
    };
    await pipeline(clean, fs.createWriteStream(copy, { flags: "wx", mode: 0o600 }));
    const size = fs.statSync(copy).size;
    c.bytes += size - f.size;
    keep.push({ ...f, abs: copy, root: into, size });
  }
  c.files = keep;
  return { changed, leftOut };
}

const MAX_FILES = 200_000;

/**
 * Files under the roots matching any glob; .git folders skipped, symlinks not followed. A root that is itself a link
 * (or a junction), or that resolves anywhere but where it stands, is left out: a job can replace its results folder
 * with a link to the worker's home, and the worker, reading as itself after the job, must not follow it.
 */
export function collect(roots: { dir: string; prefix: string }[], globs: string[]): Collected {
  const res = globs.map((g) => globToRegExp(g));
  const files: TarFile[] = [];
  const notes: string[] = [];
  let bytes = 0;
  let skipped = 0;
  for (const root of roots) {
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(root.dir);
    } catch {
      continue;
    }
    let real = "";
    let where = "";
    try {
      real = fs.realpathSync.native(root.dir);
      where = path.join(fs.realpathSync.native(path.dirname(root.dir)), path.basename(root.dir));
    } catch {}
    if (st.isSymbolicLink() || !st.isDirectory() || !real || real !== where) {
      notes.push(`${root.prefix || "the checkout"} is ${st.isSymbolicLink() ? "a link" : !st.isDirectory() ? "not a folder" : "not where it should be"}: nothing from it is kept`);
      skipped++;
      continue;
    }
    const stack = [""];
    while (stack.length) {
      const rel = stack.pop()!;
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(path.join(root.dir, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of ents) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (e.name !== ".git") stack.push(r);
          continue;
        }
        if (!e.isFile()) continue;
        const shown = root.prefix + r;
        if (!res.some((re) => re.test(shown))) continue;
        if (files.length >= MAX_FILES) {
          skipped++;
          continue;
        }
        const abs = path.join(root.dir, r);
        try {
          const st = fs.statSync(abs);
          files.push({ abs, root: real, rel: shown, size: st.size, mode: st.mode, mtimeMs: st.mtimeMs });
          bytes += st.size;
        } catch {
          skipped++;
        }
      }
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, bytes, skipped, ...(notes.length ? { notes } : {}) };
}

type Roots = Parameters<typeof collect>[0];

const written = (f: TarFile) => `${f.mtimeMs} ${f.size} `;
/** How a file looks. Its change time (ctime) also moves when a copy keeps the source's own time. */
const look = (f: TarFile) => `${written(f)}${fs.statSync(f.abs, { throwIfNoEntry: false })?.ctimeMs}`;

/** The files that match before the job's steps start: which of them the run writes shows in how they look after it. */
export const noteFiles = (roots: Roots, globs: string[]) => new Map(collect(roots, globs).files.map((f) => [f.rel, look(f)]));

/** What a run with a folder of its own (ownFolder) wrote there and not to its results in `outDir`: a note, or nothing. */
export function leftBehind(roots: Roots, before: Map<string, string>, outDir: string): string | undefined {
  // One that it copied to its results too is kept: by name and size.
  const same = (f: TarFile) => `${path.posix.basename(f.rel)} ${f.size}`;
  const kept = new Set(collect([{ dir: outDir, prefix: "" }], ["**"]).files.map(same));
  // (Not by the change time: on Windows a virus scan can move it.)
  const left = collect(roots, ["**"]).files.filter((f) => !before.get(f.rel)?.startsWith(written(f)) && !/(^|\/)__pycache__\//.test(f.rel) && !kept.has(same(f))).map((f) => f.rel);
  if (!left.length) return undefined;
  return `not kept: ${left.slice(0, 5).join(", ")}${left.length > 5 ? ` (and ${left.length - 5} more)` : ""}. Write ${left.length > 1 ? "them" : "it"} to the folder in MAISON_OUT`;
}

/** --same: the hashes of the files that match after the job. */
export async function hashFiles(roots: Roots, globs: string[], before: Map<string, string>): Promise<SameFiles> {
  const { files, skipped } = collect(roots, globs);
  if (files.length > SAME_MAX) return { files: [], over: files.length };
  if (skipped) throw new Error(`${skipped} of the files or folders could not be read to compare them`);
  const out: SameFiles["files"] = [];
  for (const f of files) {
    const all = crypto.createHash("sha256");
    const lf = crypto.createHash("sha256");
    let cr = false; // the last piece ended in a \r: whether it goes depends on the next one
    try {
      for await (const b of contentOf(f, 1024 * 1024) as AsyncIterable<Buffer>) {
        all.update(b);
        if (cr && b[0] !== 10) lf.update("\r");
        cr = b.at(-1) === 13;
        let from = 0;
        for (let at; (at = b.indexOf("\r\n", from)) >= 0; from = at + 1) lf.update(b.subarray(from, at));
        lf.update(b.subarray(from, cr ? -1 : undefined));
      }
    } catch (e: any) {
      throw new Error(`could not read ${f.rel} to compare it: ${e.message}`);
    }
    if (cr) lf.update("\r");
    const [sha256, asLf] = [all.digest("hex"), lf.digest("hex")];
    out.push({ path: f.rel, size: f.size, sha256, ...(asLf !== sha256 ? { lf: asLf } : {}), ...(before.get(f.rel) === look(f) ? { old: true as const } : {}) });
  }
  return { files: out };
}

export const fmtMB = (b: number) => `${(b / 1024 / 1024).toFixed(b < 10 * 1024 * 1024 ? 1 : 0)} MB`;

/** How long an upload the coordinator can't take is tried again: it is away while it updates or restarts. */
const RETRY_MS = 5 * 60_000;

export type UploadResult = { status: "stored" | "none" | "over cap" | "failed"; message: string };

/**
 * Collect, then either upload the archive or tell the coordinator why there is none. `post` sends to
 * /api/jobs/:id/artifacts (JSON body for a status, a stream for an archive).
 */
export async function uploadArtifacts(o: {
  jobId: string;
  globs: string[];
  roots: { dir: string; prefix: string }[];
  maxMB: number;
  post: (body: { json: unknown } | { stream: Readable; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; text: string }>;
  log: (s: string) => void;
  /** A folder of the worker's own, for the copies without secrets: they can be large. */
  tmp: string;
  /** The job's secrets, as latin1 (see redactFiles): replaced in the text files before they are sent. */
  redact?: Redactor;
}): Promise<UploadResult> {
  let until = 0;
  /** Refused for its size or for the disk space left: the coordinator wrote that down. */
  const recorded = (r: { status: number; text: string }) => r.status === 413 || (r.status === 507 && r.text.includes("coordinator disk low"));
  /** post, again while the coordinator is away; `local` says that the trouble is on this machine. */
  const post = async (body: () => Parameters<typeof o.post>[0], local = () => false) => {
    for (let wait = 1000; ; wait = Math.min(wait * 2, 30_000)) {
      const b = body();
      const r = await o.post(b).catch((e) => ({ ok: false, status: 0, text: String(e.cause?.message ?? e.message) }));
      if ("stream" in b) b.stream.destroy(); // fetch leaves it as it is when nobody answers, with a file open
      // The answer to an earlier try was lost, not the files.
      if (wait > 1000 && r.status === 409 && r.text.includes("already stored")) return { ...r, ok: true };
      const full = r.status === 507 && !recorded(r);
      if (r.ok || local() || !(full || [0, 502, 503, 504].includes(r.status))) return r;
      until ||= Date.now() + RETRY_MS;
      // Once its disk has room again it has to hear that there are no files: a join waits for them.
      if (Date.now() + wait > until && !(full && "json" in b)) return r;
      o.log(`artifacts: the coordinator can't take them now (${r.status ? `HTTP ${r.status}` : r.text.slice(0, 200)}); trying again in ${wait / 1000} s`);
      await new Promise((res) => setTimeout(res, wait));
    }
  };
  const say = async (status: UploadResult["status"], message: string, extra: object = {}) => {
    const r = await post(() => ({ json: { status, message, ...extra } }));
    if (!r.ok) o.log(`artifacts: telling the coordinator "${status}" failed: HTTP ${r.status} ${r.text.slice(0, 200)}`);
    return { status, message };
  };
  let c: Collected;
  try {
    c = collect(o.roots, o.globs);
  } catch (e: any) {
    return say("failed", `collecting artifacts failed: ${e.message}`);
  }
  for (const n of c.notes ?? []) o.log(`artifacts: ${n}`);
  if (!c.files.length) return say("none", `no files matched ${o.globs.join(", ")}${c.notes?.length ? ` (${c.notes.join("; ")})` : ""}`);
  let scratch: string | undefined;
  try {
    return await send(c, () => (scratch ??= (fs.mkdirSync(o.tmp, { recursive: true }), fs.mkdtempSync(path.join(o.tmp, "redact-")))));
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }

  async function send(c: Collected, scratchDir: () => string): Promise<UploadResult> {
    const cap = o.maxMB * 1024 * 1024;
    if (c.bytes > cap) {
      const largest = [...c.files].sort((a, b) => b.size - a.size).slice(0, 5).map((f) => ({ path: f.rel, size: f.size }));
      return say(
        "over cap",
        `artifacts over cap: ${fmtMB(c.bytes)} in ${c.files.length} file${c.files.length === 1 ? "" : "s"} (cap ${o.maxMB} MB), nothing uploaded; largest: ${largest.map((f) => `${f.path} (${fmtMB(f.size)})`).join(", ")}`,
        { bytes: c.bytes, files: c.files.length, largest },
      );
    }
    let leftOut = "";
    if (o.redact?.active) {
      try {
        const r = await redactFiles(c, o.redact, scratchDir());
        if (r.changed > r.leftOut.length) o.log(`artifacts: secrets replaced in ${r.changed - r.leftOut.length} file(s)`);
        if (r.leftOut.length) {
          leftOut = `not sent, because a secret is in ${r.leftOut.length === 1 ? "it" : "them"} and only text files can be cleaned: ${r.leftOut.slice(0, 5).join(", ")}${r.leftOut.length > 5 ? `, and ${r.leftOut.length - 5} more` : ""}`;
          leftOut = o.redact.redact(leftOut); // (a name can hold one too)
          o.log(`artifacts: ${leftOut}`);
        }
        if (!c.files.length) return say("none", leftOut);
      } catch (e: any) {
        return say("failed", `checking artifacts for secrets failed: ${e.message}`);
      }
    }
    let unreadable = false;
    const archive = () => {
      const z = compressor();
      // A file that vanished or can't be read fails the upload (pipe() alone would leave the error unhandled).
      const src = Readable.from(tarStream(c.files));
      src.on("error", (e) => ((unreadable = true), z.stream.destroy(e)));
      const stream = src.pipe(z.stream);
      stream.on("error", () => {});
      stream.on("close", () => src.destroy());
      return { stream, headers: { ...(leftOut ? { "x-maison-left-out": encodeURIComponent(Buffer.from(leftOut.slice(0, 1000)).toString()) } : {}), "x-maison-encoding": z.encoding, "x-maison-files": String(c.files.length), "x-maison-bytes": String(c.bytes) } };
    };
    o.log(`artifacts: uploading ${c.files.length} files, ${fmtMB(c.bytes)}`);
    const r = await post(archive, () => unreadable);
    if (!r.ok) {
      // The coordinator refused (disk, cap) and recorded why, or the upload broke: say so if it can still hear it.
      const msg = `artifact upload failed: HTTP ${r.status} ${r.text.slice(0, 300)}`;
      if (!recorded(r)) await say("failed", msg);
      return { status: "failed", message: msg };
    }
    return { status: "stored", message: `${c.files.length} files, ${fmtMB(c.bytes)}${c.skipped ? ` (${c.skipped} skipped)` : ""}${leftOut ? `; ${leftOut}` : ""}` };
  }
}
