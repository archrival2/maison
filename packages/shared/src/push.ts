// push(): snapshot a working tree (HEAD + uncommitted changes, branch and index untouched) and upload only what
// the coordinator doesn't have. Used by `maison push`, `maison run` and the stdio MCP server.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeRepoName } from "./config.js";
import { REF_PREFIX } from "./legacy.js";

/** Snapshots bigger than this are refused (MAISON_PUSH_MAX_MB, or the `maxBytes` option). */
export const DEFAULT_PUSH_MAX_MB = 200;

export class PushError extends Error {}

export type ApiResult<T> = { ok: true; status: number; data: T } | { ok: false; status: number; error: string; body?: any };
/** How push() talks to the coordinator: method, path, JSON body or raw bytes. Network failures throw. */
export type Api = <T = any>(method: string, p: string, body?: unknown, raw?: Buffer) => Promise<ApiResult<T>>;

export type PushResult = { bundleId: string; repoName: string; headSha: string; dirty: boolean; size: number; deltaOf: number; reused: boolean; top: string; /** For the user: what the job gets differently. */ note?: string };

// Each git call costs ~40-80 ms on Windows: push keeps their number small.
const TRACE = !!process.env.MAISON_PUSH_TRACE;
let traceT0 = performance.now();
/** MAISON_PUSH_TRACE=1: how long each step of a push took, on stderr. */
function trace(what: string) {
  if (!TRACE) return;
  const now = performance.now();
  process.stderr.write(`push: ${what} ${(now - traceT0).toFixed(0)} ms\n`);
  traceT0 = now;
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): { ok: boolean; out: string; err: string } {
  if (TRACE) trace(`(before git ${args[0]})`);
  const r = spawnSync("git", args, { windowsHide: true, cwd, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, input });
  if (r.error) throw new PushError(`git: ${r.error.message}`);
  if (TRACE) trace(`git ${args.join(" ").slice(0, 60)}`);
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}
function gitOk(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const r = git(cwd, args, env);
  if (!r.ok) throw new PushError(`git ${args.join(" ")} failed: ${r.err || r.out}`);
  return r.out;
}

export function pushMaxBytes(): number {
  const mb = Number(process.env.MAISON_PUSH_MAX_MB ?? DEFAULT_PUSH_MAX_MB);
  return Math.round((Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_PUSH_MAX_MB) * 1024 * 1024);
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;

/** Which of `shas` are commits in the repository at `top` (one git call for all of them). */
function localCommits(top: string, shas: string[]): string[] {
  if (!shas.length) return [];
  const r = git(top, ["cat-file", "--batch-check=%(objecttype)"], undefined, shas.map((s) => `${s}\n`).join(""));
  const types = r.out.split("\n");
  return shas.filter((_, i) => types[i] === "commit");
}

/** The repository a path is in (its top-level folder), or a PushError saying it is in none. */
export function repoTop(dir: string): string {
  if (!fs.existsSync(dir)) throw new PushError(`${dir} does not exist`);
  const d = fs.statSync(dir).isDirectory() ? dir : path.dirname(dir);
  const r = git(d, ["rev-parse", "--show-toplevel"]);
  if (!r.ok) throw new PushError(`${dir} is not inside a git repository; maison only pushes git repositories (run it in one, or pass its path)`);
  // Native form: git says C:/x/y on Windows, which is what users would then see.
  return path.resolve(r.out);
}

/**
 * Snapshot `dir`'s repository and upload it. Refuses (PushError) a path outside git, and a snapshot whose new
 * files, or whose upload, would exceed `maxBytes`. Safe to run concurrently in one repository (a temporary
 * index and a ref of its own per push).
 */
/** The working tree as git's tree id, its uncommitted and untracked (not ignored) files included; the index is left alone. */
function snapshotTree(top: string, tmpDir: string, maxBytes: number): string {
  // Guard before reading anything: the uncommitted and untracked (not ignored) files this snapshot would add.
  const changed = gitOk(top, ["ls-files", "-z", "--modified", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
  let adding = 0;
  const sizes: [string, number][] = [];
  for (const f of new Set(changed)) {
    try {
      const st = fs.lstatSync(path.join(top, f));
      if (st.isFile()) {
        adding += st.size;
        sizes.push([f, st.size]);
      }
    } catch {
      /* deleted */
    }
  }
  if (adding > maxBytes) {
    const biggest = sizes.sort((a, b) => b[1] - a[1]).slice(0, 5).map(([f, n]) => `${f} (${mb(n)})`).join(", ");
    throw new PushError(
      `refusing to push ${top}: its uncommitted and untracked files add ${mb(adding)}, over the ${mb(maxBytes)} limit. Biggest: ${biggest}. ` +
        `Add build output to .gitignore, or raise the limit with MAISON_PUSH_MAX_MB if this is really the repository you mean.`,
    );
  }

  const tmpIndex = path.join(tmpDir, "index");
  const realIndex = path.resolve(top, gitOk(top, ["rev-parse", "--git-path", "index"]));
  if (fs.existsSync(realIndex)) {
    // With its time: git takes a file as changed when it is as new as the index, which a newer copy would hide (an
    // edit of the same size in the second of the last commit).
    const at = Math.floor(fs.statSync(realIndex).mtimeMs / 1000);
    fs.copyFileSync(realIndex, tmpIndex);
    fs.utimesSync(tmpIndex, at, at);
  }
  const env = { GIT_INDEX_FILE: tmpIndex };
  gitOk(top, ["add", "-A"], env);
  return gitOk(top, ["write-tree"], env);
}

/**
 * The snapshot in `tmpDir`'s index with the content of its Git LFS files, which git keeps elsewhere: the job couldn't
 * fetch them and would find only their placeholders. Those are left when the files are too big for one upload.
 * shortcut: all of them count each time, also those an earlier push brought; send only new ones if projects near the limit need it.
 */
function withLfsFiles(top: string, tmpDir: string, maxBytes: number): { tree?: string; left: string[] } {
  const env = { GIT_INDEX_FILE: path.join(tmpDir, "index") };
  const here: { mode: string; path: string }[] = [];
  let bytes = 0;
  for (const l of gitOk(top, ["ls-files", "-s", "-z", "--", ":(attr:filter=lfs)"], env).split("\0")) {
    const m = l.match(/^(100\d+) [0-9a-f]+ 0\t([^\n]+)$/);
    const st = m && fs.lstatSync(path.join(top, m[2]), { throwIfNoEntry: false });
    // One that was never fetched is a placeholder here too.
    if (!m || !st?.isFile() || (st.size < 1024 && fs.readFileSync(path.join(top, m[2]), "utf8").startsWith("version https://git-lfs"))) continue;
    here.push({ mode: m[1], path: m[2] });
    bytes += st.size;
  }
  if (!here.length) return { left: [] };
  if (bytes > maxBytes) return { left: here.map((f) => f.path) };
  const hashed = git(top, ["hash-object", "-w", "--no-filters", "--stdin-paths"], undefined, here.map((f) => `${path.join(top, f.path)}\n`).join(""));
  const shas = hashed.out.split("\n");
  const r = hashed.ok && shas.length === here.length ? git(top, ["update-index", "-z", "--index-info"], env, here.map((f, i) => `${f.mode} ${shas[i]}\t${f.path}\0`).join("")) : hashed;
  if (!r.ok) throw new PushError(`can't read the Git LFS files of ${top}: ${r.err}`);
  return { tree: gitOk(top, ["write-tree"], env), left: here.map((f) => f.path) };
}

/** The uncommitted changes of the repository at `dir`, new files included, as push sends them. */
export function uncommittedDiff(dir: string): string {
  const top = repoTop(dir);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "maison-"));
  try {
    return execFileSync("git", ["-C", top, "diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "HEAD", snapshotTree(top, tmpDir, pushMaxBytes())], { windowsHide: true, encoding: "utf8", maxBuffer: 64 << 20, stdio: "pipe" });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** The name Maison gives the repository at `top`: the last part of its origin URL, else its folder's name. */
export function repoNameOf(top: string, override?: string): string {
  const origin = git(top, ["config", "--get", "remote.origin.url"]).out;
  return sanitizeRepoName(override ?? (origin ? origin.replace(/\/+$/, "").split(/[/:]/).pop()! : path.basename(top)));
}

export async function push(dir: string, api: Api, opts: { repo?: string; full?: boolean; note?: boolean; maxBytes?: number; lfs?: false } = {}): Promise<PushResult> {
  const top = repoTop(dir);
  const maxBytes = opts.maxBytes ?? pushMaxBytes();
  const repo = repoNameOf(top, opts.repo);
  const head = git(top, ["rev-parse", "--verify", "-q", "HEAD"]).out;

  // A snapshot holds only a submodule's commit id, so its folder would arrive empty. One not checked out here is empty
  // here too, and is no reason to stop.
  const listed = fs.existsSync(path.join(top, ".gitmodules")) ? git(top, ["config", "-z", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]).out : "";
  const modules = listed.split("\0").filter(Boolean).map((l) => l.slice(l.indexOf("\n") + 1)).filter((p) => fs.existsSync(path.join(top, p, ".git")));
  if (modules.length)
    throw new PushError(
      `can't send ${top}: Maison doesn't send git submodules, so ${modules.join(", ")} would arrive empty. If the job doesn't need ${modules.length > 1 ? "them" : "it"}, ` +
        `take ${modules.length > 1 ? "them" : "it"} out of this checkout (git submodule deinit ${modules[0]}) and run this again.`,
    );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "maison-"));
  try {
    const own = snapshotTree(top, tmpDir, maxBytes);
    const files = gitOk(top, ["ls-files", "-s", "-z"], { GIT_INDEX_FILE: path.join(tmpDir, "index") }).split("\0");
    // A project inside this one goes the same way as a submodule: git holds only its commit's id.
    const inner = files.filter((l) => l.startsWith("160000 ")).map((l) => l.slice(l.indexOf("\t") + 1)).filter((p) => fs.existsSync(path.join(top, p, ".git")));
    if (inner.length)
      throw new PushError(
        `can't send ${top}: ${inner.join(", ")} ${inner.length > 1 ? "are git projects of their own and" : "is a git project of its own and"} would arrive empty. If the job doesn't need ${inner.length > 1 ? "them" : "it"}, ` +
          `add ${inner.length > 1 ? "them" : "it"} to .gitignore (and run git rm --cached ${inner[0]} if git already tracks it), then run this again.`,
      );
    const lfs = files.some((l) => l.endsWith(".gitattributes")) || fs.existsSync(path.resolve(top, gitOk(top, ["rev-parse", "--git-path", "info/attributes"]))) ? withLfsFiles(top, tmpDir, opts.lfs === false ? -1 : maxBytes) : { left: [] };
    const tree = lfs.tree ?? own;
    const note =
      !lfs.tree && lfs.left.length
        ? `The job gets only placeholders for ${lfs.left.length} Git LFS file${lfs.left.length > 1 ? "s" : ""}, because with ${lfs.left.length > 1 ? "them" : "it"} the upload would be over the ${mb(maxBytes)} limit (MAISON_PUSH_MAX_MB): ${lfs.left.slice(0, 5).join(", ")}${lfs.left.length > 5 ? ", ..." : ""}`
        : undefined;
    let commit = head;
    let dirty = false;
    const [headTree, headDate] = head ? gitOk(top, ["show", "-s", "--format=%T%n%cI", head]).split("\n") : [];
    if (!head || headTree !== tree) {
      dirty = headTree !== own;
      // Deterministic snapshot commit: same HEAD + same changes => same sha => dedupe on the coordinator.
      const date = headDate ?? "2000-01-01T00:00:00Z";
      const who = { GIT_AUTHOR_NAME: "maison", GIT_AUTHOR_EMAIL: "maison@localhost", GIT_COMMITTER_NAME: "maison", GIT_COMMITTER_EMAIL: "maison@localhost", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
      commit = gitOk(top, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", `maison snapshot${head ? ` of ${head.slice(0, 12)}` : ""}${dirty ? " with uncommitted changes" : ""}`], who);
    }
    const result = (bundleId: string, size: number, deltaOf: number, reused: boolean): PushResult => ({ bundleId, repoName: repo, headSha: commit, dirty, size, deltaOf, reused, top, ...(note ? { note } : {}) });

    trace("snapshot done");
    const hr = await api<{ heads: { bundleId: string; sha: string }[] }>("GET", `/api/repos/${encodeURIComponent(repo)}/heads`);
    if (!hr.ok) throw new PushError(`coordinator: HTTP ${hr.status}: ${hr.error}`);
    const heads = hr.data.heads;
    const known = heads.find((h) => h.sha === commit);
    // A push of its own says it again: a schedule runs the latest push of a key that may run its job.
    if (known && opts.note) await api("POST", `/api/repos/${encodeURIComponent(repo)}/refs`, { head: commit });
    if (known) return result(known.bundleId, 0, 0, true);
    // The coordinator may have the commit without it being a pushed head (an ancestor of an earlier push, a commit
    // pushed from another clone): register it instead of uploading. Older coordinators answer 404 here.
    if (!opts.full) {
      const reg = await api<{ bundleId: string }>("POST", `/api/repos/${encodeURIComponent(repo)}/refs`, { head: commit });
      if (reg.ok) return result(reg.data.bundleId, 0, 0, true);
    }

    // Exclude commits the coordinator already has (that we also have locally) so only the delta is sent.
    const basis = opts.full ? [] : localCommits(top, [...new Set(heads.map((h) => h.sha))]).slice(0, 20);
    const bundleFile = path.join(tmpDir, "push.bundle");
    // A ref of its own per push: refs are shared by all worktrees of a repo, so a fixed name let two concurrent
    // pushes bundle each other's commit (or delete the ref under the other).
    const pushRef = `${REF_PREFIX}pushes/${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const bundle = (base: string[]) => {
      gitOk(top, ["update-ref", pushRef, commit]);
      try {
        return git(top, ["bundle", "create", "-q", bundleFile, pushRef, ...base.map((b) => `^${b}`)]);
      } finally {
        git(top, ["update-ref", "-d", pushRef]);
      }
    };
    let r = bundle(basis);
    if (!r.ok && /empty bundle/i.test(r.err) && basis.length) {
      basis.length = 0; // commit is already reachable from an earlier push: send it whole
      r = bundle(basis);
    }
    if (!r.ok) throw new PushError(`git bundle create failed: ${r.err}`);
    const tooBig = () => fs.statSync(bundleFile).size > maxBytes;
    const checkSize = () => {
      const n = fs.statSync(bundleFile).size;
      if (n > maxBytes) throw new PushError(`refusing to push ${top}: the upload would be ${mb(n)}, over the ${mb(maxBytes)} limit (MAISON_PUSH_MAX_MB)`);
    };
    if (lfs.tree && tooBig()) return await push(dir, api, { ...opts, lfs: false });
    checkSize();
    let data = fs.readFileSync(bundleFile);
    const upload = (b: Buffer, base: string[]) => api<{ bundleId: string }>("POST", `/api/bundles?${new URLSearchParams({ repo, head: commit, basis: base.join(",") })}`, undefined, b);
    trace("bundle ready");
    let up = await upload(data, basis);
    trace("uploaded");
    if (!up.ok && up.status === 409 && basis.length) {
      // The coordinator no longer has a commit the delta builds on (expired): send everything.
      basis.length = 0;
      r = bundle(basis);
      if (!r.ok) throw new PushError(`git bundle create failed: ${r.err}`);
      if (lfs.tree && tooBig()) return await push(dir, api, { ...opts, lfs: false });
      checkSize();
      data = fs.readFileSync(bundleFile);
      up = await upload(data, basis);
    }
    if (!up.ok) throw new PushError(`upload failed: HTTP ${up.status}: ${up.error}`);
    return result(up.data.bundleId, data.length, basis.length, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
