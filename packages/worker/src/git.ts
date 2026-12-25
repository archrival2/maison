import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { GIT_FSYNC, mendGitStore, stopChild, whileAway, LEGACY_REFS_LIST, legacyRefMoves, REF_PREFIX, type SourceSpec } from "@maison/shared";

/**
 * Settings for every git the worker runs, above any system or user config:
 * - safe.directory=*: workers may run as a service account (e.g. LocalSystem) while the data dir was created by a
 *   user, which otherwise trips git's "dubious ownership" check.
 * - core.autocrlf=false: files are checked out with the line endings they were committed with on every OS;
 *   Git for Windows' default (true) would turn LF into CRLF. The repo's own .gitattributes (text, eol=crlf, ...)
 *   still applies, as it would on a developer's machine.
 * - core.longpaths=true: paths over 260 characters check out on Windows (with LongPathsEnabled).
 */
export const GIT_SAFE_ENV = {
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "*",
  GIT_CONFIG_KEY_1: "core.autocrlf",
  GIT_CONFIG_VALUE_1: "false",
  GIT_CONFIG_KEY_2: "core.longpaths",
  GIT_CONFIG_VALUE_2: "true",
};

/**
 * The worker's own git (never a job's) also runs no hooks and no fsmonitor command: a job
 * can write its workspace, and nothing it leaves there may run outside that job.
 */
export const WORKER_GIT_ENV = {
  ...GIT_SAFE_ENV,
  GIT_CONFIG_COUNT: "6",
  GIT_CONFIG_KEY_3: "core.hooksPath",
  GIT_CONFIG_VALUE_3: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_KEY_4: "core.fsmonitor",
  GIT_CONFIG_VALUE_4: "false",
  GIT_CONFIG_KEY_5: "core.fsync",
  GIT_CONFIG_VALUE_5: GIT_FSYNC,
};

/**
 * For an address that a job's sender named: https only, whatever it is redirected or rewritten to, and with none of
 * this user's sign-ins (git's config and its credential helpers, ~/.netrc).
 */
const asNobody = async (dir: string) => {
  // How this machine reaches the internet stays: its proxy, unless that has a password, and a company's certificates.
  const own = (await Promise.all(["http.proxy", "http.sslCAInfo"].map(async (k) => [k, (await git(["config", ...(k === "http.sslCAInfo" ? ["--type=path"] : []), "--get", k], { cwd: dir })).out.trim()]))).filter(([, v]) => v && !v.includes("@"));
  return {
    GIT_ALLOW_PROTOCOL: "https",
    GIT_CONFIG_GLOBAL: "/dev/null", // git for Windows knows it too
    HOME: path.join(dir, "no-home"),
    GIT_ASKPASS: "",
    GIT_CONFIG_COUNT: String(9 + own.length),
    GIT_CONFIG_KEY_6: "credential.helper",
    GIT_CONFIG_VALUE_6: "",
    GIT_CONFIG_KEY_7: "http.extraHeader",
    GIT_CONFIG_VALUE_7: "",
    // Nor the signed-in user's Kerberos ticket or Windows sign-in, which git offers by itself.
    GIT_CONFIG_KEY_8: "http.emptyAuth",
    GIT_CONFIG_VALUE_8: "false",
    ...Object.fromEntries(own.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${9 + i}`, k], [`GIT_CONFIG_VALUE_${9 + i}`, v]])),
  };
};

/**
 * On Windows, an absolute path in its \\?\ form, which file APIs accept past 260 characters even where the
 * system's long-path support doesn't reach; unchanged elsewhere and for short paths.
 */
export function longPath(p: string, platform: string = process.platform): string {
  if (platform !== "win32" || p.length < 240 || p.startsWith("\\\\?\\")) return p;
  const abs = path.win32.resolve(p);
  return abs.startsWith("\\\\") ? `\\\\?\\UNC\\${abs.slice(2)}` : `\\\\?\\${abs}`;
}

/**
 * macOS: deletes argument 2 in folder 1 by stepping into each folder. What it deletes is always a plain name in the folder
 * it is in, and it stops when that isn't the folder it saw. A program of its own, since it changes its current folder.
 */
const REMOVE = `
const fs = require("fs"), at = (p) => fs.lstatSync(p, { bigint: true });
const enter = (to, s) => {
  process.chdir(to);
  const here = at(".");
  if (here.ino !== s.ino || here.dev !== s.dev) throw new Error("a folder was swapped while it was deleted");
};
const gone = (f) => { try { return f(); } catch (e) { if (e.code !== "ENOENT") throw e; } };
const remove = (name) => {
  const s = gone(() => at(name));
  if (!s) return;
  if (!s.isDirectory()) return gone(() => fs.unlinkSync(name));
  if ((s.mode & 0o700n) !== 0o700n) require("child_process").execFileSync("/bin/chmod", ["-h", "700", "./" + name], { windowsHide: true }); // one that the job made read-only; -h follows no link
  const here = at(".");
  enter(name, s);
  fs.readdirSync(".").forEach(remove);
  enter("..", here);
  gone(() => fs.rmdirSync(name));
};
gone(() => (process.chdir(process.argv[1]), remove(process.argv[2])));
`;

/**
 * Delete a folder that a job could write. Not with Node's own function outside Windows, nor macOS's rm or find: they go by
 * names, so a program that the job left behind could swap a folder for a link and have them delete elsewhere. Linux's rm
 * doesn't.
 */
export async function removeTree(dir: string): Promise<void> {
  if (process.platform === "win32") {
    // Windows frees a stopped program's files a moment later, so it is tried again for some seconds: as a whole, as Node's
    // own retries multiply with each level of folders (one file that stays locked: many minutes).
    for (let tries = 1; ; tries++) {
      try {
        return await fs.promises.rm(longPath(dir), { recursive: true, force: true });
      } catch (e) {
        if (tries > 5) throw e;
        await new Promise((r) => setTimeout(r, tries * 500));
      }
    }
  }
  // In a process group of its own: Ctrl+C in a terminal goes to the whole group, and would leave half of the folder.
  const run = (file: string, ...args: string[]) =>
    new Promise<void>((resolve, reject) => {
      const p = spawn(file, args, { detached: true, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => (err = (err + d).slice(-500)));
      p.on("error", reject);
      p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`couldn't delete ${dir}: ${err.trim() || `exit ${code}`}`))));
    });
  if (process.platform === "darwin") return run(process.execPath, "-e", REMOVE, path.dirname(path.resolve(dir)), path.basename(dir));
  const rm = () => run("/bin/rm", "-rf", "--", dir);
  // Folders that a job made read-only can't be emptied until they are writable again.
  await rm().catch(() => run("/bin/chmod", "-R", "u+rwx", "--", dir).catch(() => {}).then(rm));
}

export function git(args: string[], opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal; input?: string; env?: Record<string, string> } = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted) return resolve({ code: 130, out: "aborted" });
    const p = spawn("git", args, {
      cwd: opts.cwd,
      windowsHide: true,
      env: { ...process.env, ...WORKER_GIT_ENV, GIT_TERMINAL_PROMPT: "0", ...opts.env },
      signal: opts.signal,
      killSignal: "SIGKILL",
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.stdin.on("error", () => {});
    p.stdin.end(opts.input);
    const t = setTimeout(() => stopChild(p, "SIGKILL"), opts.timeoutMs ?? 600_000);
    p.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: e.name === "AbortError" ? 130 : 127, out: String(e) });
    });
    p.on("close", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? 1, out: out.trim() });
    });
  });
}

async function gitOk(args: string[], what: string, cwd?: string, signal?: AbortSignal, env?: Record<string, string>) {
  const r = await git(args, { cwd, signal, env });
  signal?.throwIfAborted();
  if (r.code !== 0) throw new Error(`${what} failed: ${r.out.slice(-800)}`);
  return r.out;
}

/** Per-repo async lock so concurrent jobs don't fetch into the same clone at once. */
const locks = new Map<string, Promise<unknown>>();
/** Warm clones whose refs from before the rename were checked this run. */
const refsMoved = new Set<string>();

export async function withLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = () => {
    signal?.throwIfAborted(); // gave up while waiting for the lock
    return fn();
  };
  const next = prev.then(run, run);
  locks.set(key, next.catch(() => {}));
  if (!signal) return next;
  // Stop waiting as soon as the job is cancelled or times out, even if another job holds the lock.
  return Promise.race([
    next,
    new Promise<never>((_, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error("aborted"));
      if (signal.aborted) onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      next.finally(() => signal.removeEventListener("abort", onAbort)).catch(() => {});
    }),
  ]);
}

export interface Fetcher {
  baseUrl: string;
  token?: string;
}
const authHeaders = (f: Fetcher): Record<string, string> => (f.token ? { authorization: `Bearer ${f.token}` } : {});

async function hasCommit(bare: string, sha: string) {
  return (await git(["--git-dir", bare, "cat-file", "-e", `${sha}^{commit}`])).code === 0;
}

/** A repository's name, address and first commit as one short word: a name alone may be another repository's too. */
export async function repoIdentity(job: { repoName: string; source: SourceSpec }, bare: string, sha: string): Promise<string> {
  const root = await git(["--git-dir", bare, "rev-list", "--first-parent", "--max-parents=0", sha]);
  const word = [job.repoName, job.source.kind === "git" ? job.source.url : "", root.code === 0 ? root.out.trim() : ""];
  return crypto.createHash("sha256").update(JSON.stringify(word)).digest("hex").slice(0, 12);
}

/**
 * Make sure the warm bare clone of `repo` has the commit `source` points to; fetch only missing bundles.
 * Returns the commit sha to check out.
 */
export async function ensureSource(
  reposDir: string,
  repo: string,
  source: SourceSpec,
  f: Fetcher,
  logLine: (s: string) => void,
  signal?: AbortSignal,
): Promise<{ bare: string; sha: string }> {
  const bare = path.join(reposDir, `${repo}.git`);
  // Tried again while the coordinator is away, with the lock free in between: jobs whose commit is here go on.
  const once = () => withLock(bare, async () => {
    // (Once per start. A ref that went is fetched again when a job needs it.)
    if (!refsMoved.has(bare) && fs.existsSync(bare)) await mendGitStore(bare, (args) => git(["--git-dir", bare, ...args])).catch((e) => logLine(`${bare} can't be read whole: ${e.message}`));
    if (!fs.existsSync(path.join(bare, "HEAD"))) {
      fs.mkdirSync(bare, { recursive: true });
      await gitOk(["init", "--bare", "-q", bare], "git init");
      await git(["--git-dir", bare, "config", "gc.auto", "0"]);
      logLine(`created warm clone ${bare}`);
    } else if (!refsMoved.has(bare)) {
      // A warm clone from before the rename: its refs move to refs/maison/ once (see legacy.ts).
      const moves = legacyRefMoves((await git(["--git-dir", bare, ...LEGACY_REFS_LIST])).out);
      if (moves) {
        const r = await git(["--git-dir", bare, "update-ref", "--stdin"], { input: moves });
        if (r.code !== 0) throw new Error(`moving old refs in ${bare} failed: ${r.out.slice(-400)}`);
      }
    }
    refsMoved.add(bare);
    if (source.kind === "git") {
      logLine(`fetching ${source.ref} from ${source.url}`);
      await gitOk(["--git-dir", bare, "fetch", "-q", "--no-tags", "--", source.url, `+${source.ref}:${REF_PREFIX}remote`], "git fetch", undefined, signal, /^https:/i.test(source.url) ? await asNobody(reposDir) : undefined);
      const sha = await gitOk(["--git-dir", bare, "rev-parse", `${REF_PREFIX}remote^{commit}`], "rev-parse");
      return { bare, sha };
    }
    if (source.kind !== "bundle") throw new Error(`source ${source.kind} is not a git source`);
    if (await hasCommit(bare, source.headSha)) {
      logLine(`commit ${source.headSha.slice(0, 12)} already in warm clone; nothing to download`);
      return { bare, sha: source.headSha };
    }
    const tmpDir = path.join(reposDir, `${repo}.incoming`);
    fs.mkdirSync(tmpDir, { recursive: true });
    // Tell the coordinator what we have; it sends one bundle with exactly the missing commits.
    const haves = (await git(["--git-dir", bare, "for-each-ref", "--sort=-committerdate", "--count=100", "--format=%(objectname)", REF_PREFIX], { signal })).out
      .split("\n")
      .filter((l) => /^[0-9a-f]{40,64}$/.test(l));
    const file = path.join(tmpDir, `${source.bundleId}-${process.pid}-${Date.now()}.bundle`);
    const get = async () => {
      const res = await fetch(`${f.baseUrl}/api/bundles/${source.bundleId}/fetch`, {
        method: "POST",
        headers: { ...authHeaders(f), "content-type": "application/json" },
        body: JSON.stringify({ haves }),
        signal,
      });
      if (res.status === 200 && res.body) await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(file), { signal });
      else if (res.status !== 204) throw Object.assign(new Error(`bundle ${source.bundleId}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`), { status: res.status });
      return res;
    };
    try {
      const res = await get();
      if (res.status === 200) {
        const ref = res.headers.get("x-maison-ref") || `${REF_PREFIX}h/${source.headSha}`;
        logLine(`downloaded ${(fs.statSync(file).size / 1024).toFixed(1)} KiB for ${source.headSha.slice(0, 12)} (${haves.length} known commit(s) excluded)`);
        await gitOk(["--git-dir", bare, "fetch", "-q", "--no-tags", file, `+${ref}:${REF_PREFIX}h/${source.headSha}`], "git fetch bundle", undefined, signal);
      }
    } finally {
      fs.rmSync(file, { force: true });
    }
    if (!(await hasCommit(bare, source.headSha))) throw new Error(`commit ${source.headSha} still missing after fetching from the coordinator`);
    return { bare, sha: source.headSha };
  }, signal);
  return whileAway(once, { signal });
}

/**
 * For the checkout of a push, which has the content of its Git LFS files, or placeholders and a word about them: one
 * that this machine's Git LFS can't download stays a placeholder instead of ending the job.
 */
export const PUSHED = ["-c", "lfs.skipdownloaderrors=true", "-c", "filter.lfs.required=false"];

/**
 * After such a checkout: Git LFS would call a file that came with its content changed, but git only looks at files
 * written in the same second as its index or later. So the index gets a later second.
 * shortcut: only for LFS files named in the top .gitattributes, where git lfs track writes them.
 */
export async function settleLfs(dir: string) {
  const at = path.join(dir, ".gitattributes");
  if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isFile() || !fs.readFileSync(at, "utf8").includes("filter=lfs")) return;
  const index = (await gitOk(["-C", dir, "rev-parse", "--path-format=absolute", "--git-path", "index"], "git rev-parse")).trim();
  await new Promise((r) => setTimeout(r, 1010 - (Date.now() % 1000)));
  fs.utimesSync(index, new Date(), new Date());
}

/** Twice -f: one for a folder git still lists, two when that is locked, as a checkout that was stopped half way stays. */
export const worktreeAdd = (bare: string, dir: string, sha: string, conf: string[] = []) => [...conf, "--git-dir", bare, "worktree", "add", "-q", "--detach", "-f", "-f", dir, sha];

export async function addWorktree(bare: string, dir: string, sha: string, signal?: AbortSignal, conf?: string[]) {
  await withLock(bare, () => gitOk(worktreeAdd(bare, dir, sha, conf), "git worktree add", undefined, signal), signal);
  if (conf) await settleLfs(dir);
}

export async function removeWorktree(bare: string, dir: string) {
  await withLock(bare, async () => {
    await removeTree(dir);
    await git(["--git-dir", bare, "worktree", "prune"]);
  });
}
