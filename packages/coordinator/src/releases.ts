// Releases the pool updates from. The owner uploads a build's archives, and each machine's `maison update`
// downloads the one it needs from here: the coordinator is the only place a machine fetches code from. A build is
// named by its version and short commit, "0.2.0-3650cd5", because every test build of a version has the same
// version. Each lives in <data>/releases/<id>/ with its release.json (scripts/release/index.mjs) and archives. An
// archive is accepted only when its SHA-256 is the one release.json gives, so a release folder is all or nothing
// once complete.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Change } from "@maison/shared";

/** The subcommands of maison update: no release may have these names. */
export const UPDATE_COMMANDS = ["list", "upload", "rm"];

export class ReleaseError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ReleaseInfo {
  id: string;
  version: string;
  commit: string;
  tag?: string;
  testBuild?: boolean;
  builtAt?: string;
  nodeMin?: string;
  archives: { file: string; bytes: number; sha256: string; present: boolean }[];
  /** Every archive release.json names is here. */
  complete: boolean;
  uploadedAt: string;
}

/** A release id: version-commit7, such as 0.2.0-3650cd5. */
export const RELEASE_ID = /^\d+\.\d+\.\d+-[0-9a-f]{7}$/;
const ARCHIVE = /^maison-\d+\.\d+\.\d+\.(tar\.gz|zip)$/;
const MAX_INDEX = 2 * 1024 * 1024;

export const releaseId = (version: string, commit: string) => `${version}-${commit.slice(0, 7)}`;

export class Releases {
  constructor(readonly dir: string) {}

  private folder(id: string): string {
    if (!RELEASE_ID.test(id)) throw new ReleaseError(400, `${id} is not a release id: expected VERSION-COMMIT, such as 0.2.0-3650cd5`);
    return path.join(this.dir, id);
  }

  /** One release, or undefined. */
  get(id: string): ReleaseInfo | undefined {
    let index: any;
    try {
      index = JSON.parse(fs.readFileSync(path.join(this.folder(id), "release.json"), "utf8"));
    } catch {
      return undefined;
    }
    const archives = (Array.isArray(index.archives) ? index.archives : []).map((a: any) => ({ file: String(a.file), bytes: Number(a.bytes), sha256: String(a.sha256), present: fs.existsSync(path.join(this.folder(id), String(a.file))) }));
    return {
      id,
      version: String(index.version),
      commit: String(index.commit),
      ...(typeof index.tag === "string" && index.tag ? { tag: index.tag } : {}),
      ...(index.testBuild ? { testBuild: true } : {}),
      ...(typeof index.builtAt === "string" ? { builtAt: index.builtAt } : {}),
      ...(typeof index.nodeMin === "string" ? { nodeMin: index.nodeMin } : {}),
      archives,
      complete: archives.length > 0 && archives.every((a: { present: boolean }) => a.present),
      uploadedAt: fs.statSync(path.join(this.folder(id), "release.json")).mtime.toISOString(),
    };
  }

  /** What changed, from its release.json: each entry's first sentence, newest first. */
  changes(id: string): Change[] {
    try {
      const l = JSON.parse(fs.readFileSync(path.join(this.folder(id), "release.json"), "utf8")).changes;
      return Array.isArray(l) ? l.filter((c) => typeof c?.text === "string" && typeof c.version === "string") : [];
    } catch {
      return [];
    }
  }

  /** Every release, newest upload first. */
  list(): ReleaseInfo[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir).filter((n) => RELEASE_ID.test(n));
    } catch {}
    return names
      .map((n) => this.get(n))
      .filter((r): r is ReleaseInfo => !!r)
      .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt) || b.id.localeCompare(a.id));
  }

  /**
   * Store one file of release `id`: its release.json first (which names the archives and their SHA-256), then each
   * archive. A release.json must match the id, and an archive must match release.json.
   */
  put(id: string, file: string, body: Buffer): ReleaseInfo {
    const dir = this.folder(id);
    if (file === "release.json") {
      if (body.length > MAX_INDEX) throw new ReleaseError(413, "release.json is too large");
      let index: any;
      try {
        index = JSON.parse(body.toString("utf8"));
      } catch {
        throw new ReleaseError(400, "release.json is not JSON");
      }
      if (index?.name !== "maison" || typeof index.version !== "string" || typeof index.commit !== "string") throw new ReleaseError(400, "release.json is not a Maison release index (scripts/release/index.mjs writes it)");
      // maison update list, upload and rm are commands, so a release can't go by those names.
      const named = [index.tag, index.version].find((n) => typeof n === "string" && UPDATE_COMMANDS.includes(n));
      if (named) throw new ReleaseError(400, `a release can't be named ${named}: maison update ${named} is a command. Give it another tag or version.`);
      if (releaseId(index.version, index.commit) !== id) throw new ReleaseError(400, `release.json is for ${releaseId(index.version, index.commit)}, not ${id}`);
      const archives = Array.isArray(index.archives) ? index.archives : [];
      if (!archives.length || !archives.every((a: any) => ARCHIVE.test(String(a?.file)) && /^[0-9a-f]{64}$/.test(String(a?.sha256)))) throw new ReleaseError(400, "release.json names no archives, or one without its SHA-256");
      const had = this.get(id);
      // The same build again keeps what was uploaded; a different index for the same id is a different build.
      if (had && JSON.stringify(had.archives.map(({ present, ...a }) => a)) !== JSON.stringify(archives.map((a: any) => ({ file: String(a.file), bytes: Number(a.bytes), sha256: String(a.sha256) }))))
        throw new ReleaseError(409, `release ${id} is already here with other archives: remove it first (maison update rm ${id})`);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = path.join(dir, `.release.json.${process.pid}`);
      fs.writeFileSync(tmp, body, { flush: true });
      fs.renameSync(tmp, path.join(dir, "release.json"));
      return this.get(id)!;
    }
    if (!ARCHIVE.test(file)) throw new ReleaseError(400, `${file}: only release.json and maison-VERSION.tar.gz or .zip go in a release`);
    const r = this.get(id);
    if (!r) throw new ReleaseError(409, `send release ${id}'s release.json first: it names the archives`);
    const want = r.archives.find((a) => a.file === file);
    if (!want) throw new ReleaseError(400, `release.json for ${id} doesn't name ${file}`);
    const sha = crypto.createHash("sha256").update(body).digest("hex");
    if (sha !== want.sha256) throw new ReleaseError(400, `${file}: SHA-256 ${sha} is not the ${want.sha256} that release.json gives`);
    const tmp = path.join(dir, `.${file}.${process.pid}`);
    fs.writeFileSync(tmp, body, { flush: true });
    fs.renameSync(tmp, path.join(dir, file));
    fs.writeFileSync(path.join(dir, `${file}.sha256`), `${sha}  ${file}\n`);
    return this.get(id)!;
  }

  /** The path of one stored file (an archive or its .sha256), or undefined. */
  file(id: string, file: string): string | undefined {
    if (!ARCHIVE.test(file.replace(/\.sha256$/, "")) && file !== "release.json") return undefined;
    const p = path.join(this.folder(id), file);
    return fs.existsSync(p) ? p : undefined;
  }

  remove(id: string): boolean {
    const dir = this.folder(id);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
}
