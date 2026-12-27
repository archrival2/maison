import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { GIT_FSYNC, LEGACY_REFS_LIST, legacyRefMoves, mendGitStore, REF_PREFIX, stopChild } from "@maison/shared";
import { ApiError } from "./api.js";
import { log } from "./log.js";

/** How long a fetch from a remote may take: a big repository's first one is slow, and a silent server ends it. */
const FETCH_MS = 30 * 60_000;
/** A clean-up that hangs would keep the backup waiting. */
const GC_MS = 60 * 60_000;
/** The lock (withLock) of the clean-up of all repositories and of a backup; no repository has this name. */
export const UPKEEP = "/upkeep";

const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*", GIT_CONFIG_KEY_1: "core.fsync", GIT_CONFIG_VALUE_1: GIT_FSYNC });

/**
 * One bare git repository per repo name on the coordinator. Every push is fetched into it (which also
 * validates the upload); workers get a single bundle made for them: `want ^have1 ^have2 ...`.
 * Uploaded bundle files are deleted after ingest, so the store is just git objects plus one ref per
 * pushed head (refs/maison/h/<sha>), and garbage collection is "delete refs, git gc".
 */
export class RepoStore {
  private locks = new Map<string, Promise<unknown>>();

  constructor(readonly root: string) {
    fs.mkdirSync(root, { recursive: true });
  }

  dir(repo: string) {
    return path.join(this.root, `${repo}.git`);
  }

  static headRef(sha: string) {
    return `${REF_PREFIX}h/${sha}`;
  }

  /** Serialize operations per repo (fetch, bundle, gc). */
  withLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(repo) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(repo, next.catch(() => {}));
    return next;
  }

  git(repo: string, args: string[], input?: string, env?: Record<string, string>, timeout?: number): Promise<{ code: number; out: string; err: string }> {
    return new Promise((resolve) => {
      const p = spawn("git", ["--git-dir", this.dir(repo), ...args], {
        windowsHide: true,
        env: { ...gitEnv(), ...env },
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      // Answered at once, not when its pipes close: a helper of git's may hold them longer.
      const late = timeout && setTimeout(() => (stopChild(p), resolve({ code: 1, out, err: `stopped after ${Math.round(timeout / 1000)} s` })), timeout);
      p.on("error", (e) => (clearTimeout(late), resolve({ code: 127, out, err: String(e) })));
      p.on("close", (code) => (clearTimeout(late), resolve({ code: code ?? 1, out: out.trim(), err: err.trim() })));
      // git can exit before reading its input (a bad ref, a refused push). The write then fails with EPIPE, which
      // would be thrown from the stream; the exit code already says what happened.
      p.stdin.on("error", () => {});
      if (input !== undefined) p.stdin.end(input);
      else p.stdin.end();
    });
  }

  /** A quick look at a repository's history, waited for: its output, or undefined when git refuses. */
  gitNow(repo: string, args: string[]): string | undefined {
    const r = spawnSync("git", ["--git-dir", this.dir(repo), ...args], { windowsHide: true, env: gitEnv(), encoding: "utf8", timeout: 10_000, maxBuffer: 32 * 1024 * 1024 });
    return r.status === 0 ? r.stdout.trimEnd() : undefined;
  }

  private async gitOk(repo: string, args: string[], what: string, input?: string) {
    const r = await this.git(repo, args, input);
    if (r.code !== 0) throw new Error(`${what} failed: ${(r.err || r.out).slice(-600)}`);
    return r.out;
  }

  async ensure(repo: string) {
    if (fs.existsSync(path.join(this.dir(repo), "HEAD"))) return;
    fs.mkdirSync(this.dir(repo), { recursive: true });
    await this.gitOk(repo, ["init", "--bare", "-q"], "git init");
    await this.git(repo, ["config", "gc.auto", "0"]); // gc runs from gc(), under the lock
  }

  /** Which of `shas` are commits in the repo. */
  async present(repo: string, shas: string[]): Promise<Set<string>> {
    if (!shas.length || !fs.existsSync(this.dir(repo))) return new Set();
    const r = await this.git(repo, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], shas.join("\n") + "\n");
    return new Set(
      r.out
        .split("\n")
        .map((l) => l.split(" "))
        .filter(([, t]) => t === "commit")
        .map(([s]) => s),
    );
  }

  async has(repo: string, sha: string) {
    return (await this.present(repo, [sha])).has(sha);
  }

  /** Keep `sha` reachable (one ref per pushed head). */
  pin(repo: string, sha: string) {
    return this.withLock(repo, async () => {
      await this.gitOk(repo, ["update-ref", RepoStore.headRef(sha), sha], "update-ref");
      this.pinned(repo, sha);
    });
  }

  /**
   * Fetch an uploaded bundle into the repo. The bundle must contain `head` as a ref tip; its prerequisites must
   * already be here (else 409, and the client retries with a full bundle).
   */
  ingest(repo: string, file: string, head: string) {
    return this.withLock(repo, async () => {
      await this.ensure(repo);
      const hdr = readBundleHeader(file);
      const ref = hdr.refs.find((r) => r.sha === head);
      if (!ref) throw new ApiError(400, `bundle does not contain ${head} (refs: ${hdr.refs.map((r) => `${r.sha.slice(0, 12)} ${r.name}`).join(", ") || "none"})`);
      const have = await this.present(repo, hdr.prereqs);
      const missing = hdr.prereqs.filter((p) => !have.has(p));
      if (missing.length) throw new ApiError(409, `coordinator lacks ${missing.length} prerequisite commit(s) of this bundle (e.g. ${missing[0].slice(0, 12)}); push with --full`);
      const f = await this.git(repo, ["fetch", "-q", "--no-tags", file, `+${ref.name}:${RepoStore.headRef(head)}`]);
      // A bundle from a shallow clone names commits it doesn't carry: the push's fault, not the coordinator's.
      if (f.code !== 0)
        throw new ApiError(
          400,
          /Could not read|missing|bad object|did not send all necessary objects/i.test(f.err)
            ? `this push's history is incomplete (a shallow clone?): ${f.err.split("\n")[0].slice(0, 200)}. Fetch the whole history (git fetch --unshallow) and push again`
            : `the coordinator couldn't take this bundle: ${(f.err || f.out).slice(-300)}`,
        );
      this.pinned(repo, head);
      if (!(await this.has(repo, head))) throw new ApiError(400, `bundle did not provide ${head}`);
    });
  }

  /**
   * Fetch a branch from a remote into the repo (schedules on a trusted remote) and keep its head; the head's sha.
   * `env` may carry an Authorization header for git (from the secret store), never a token in the url.
   */
  fetchRemote(repo: string, url: string, branch: string, env?: Record<string, string>): Promise<string> {
    return this.withLock(repo, async () => {
      await this.ensure(repo);
      const r = await this.git(repo, ["fetch", "-q", "--no-tags", "--", url, `refs/heads/${branch}`], undefined, env, FETCH_MS);
      if (r.code !== 0) throw new Error(`git fetch ${url} ${branch} failed: ${(r.err || r.out).split("\n").filter(Boolean).pop() ?? `exit ${r.code}`}`);
      const sha = (await this.gitOk(repo, ["rev-parse", "FETCH_HEAD^{commit}"], "rev-parse")).trim();
      await this.gitOk(repo, ["update-ref", RepoStore.headRef(sha), sha], "update-ref");
      this.pinned(repo, sha);
      return sha;
    });
  }

  /**
   * A bundle with `want` that excludes everything reachable from `haves` (commits the worker already has).
   * Returns undefined when the worker needs nothing.
   */
  makeBundle(repo: string, want: string, haves: string[], dest: string) {
    return this.withLock(repo, async () => {
      if (!(await this.has(repo, want))) throw new ApiError(404, `commit ${want} is no longer on the coordinator (expired?); push again`);
      const known = [...(await this.present(repo, haves.slice(0, 200)))];
      const refName = RepoStore.headRef(want);
      // Revisions as arguments, not --stdin: before git 2.30 or so, refs read from --stdin don't become the bundle's
      // refs ("empty bundle"; found on Ubuntu 20.04's git 2.25). At most 200 haves: well inside any command line.
      const r = await this.git(repo, ["bundle", "create", "-q", dest, refName, ...known.map((h) => `^${h}`)]);
      if (r.code !== 0) {
        if (/empty bundle/i.test(r.err)) return undefined;
        throw new Error(`git bundle create failed: ${r.err.slice(-600)}`);
      }
      return { file: dest, ref: refName, excluded: known.length };
    });
  }

  /**
   * At the start, before anything else uses the repos: mend what a power cut left of them, and move the refs of those
   * written before the rename to refs/maison/ (once; see legacy.ts).
   */
  async migrateLegacyRefs() {
    for (const repo of this.repos()) {
      await this.withLock(repo, async () => {
        await mendGitStore(this.dir(repo), (args) => this.git(repo, args));
        const moves = legacyRefMoves((await this.git(repo, LEGACY_REFS_LIST)).out);
        if (moves) await this.gitOk(repo, ["update-ref", "--stdin"], "update-ref --stdin", moves);
      }).catch((e) => log.error(`repository ${repo} can't be read whole; the others go on`, e));
    }
  }

  /** Drop head refs not in `keep`, then let git prune what is no longer reachable. */
  /**
   * Heads pinned lately (by sha, per repo): a push's ref is written before its database row, so a gc between the two
   * (or one whose keep-list was read before the push) would drop it. Never dropped within an hour.
   */
  private recent = new Map<string, number>();
  private pinned(repo: string, sha: string) {
    this.recent.set(`${repo}\0${sha}`, Date.now());
  }

  /** Drop the head refs not in `keep` (read inside the repo's lock, so pushes before it are seen), then prune. */
  gc(repo: string, keep: Set<string> | (() => Set<string>)) {
    return this.withLock(repo, async () => {
      if (!fs.existsSync(this.dir(repo))) return { removed: 0 };
      const keepNow = typeof keep === "function" ? keep() : keep;
      const now = Date.now();
      for (const [k, at] of this.recent) if (now - at > 3600_000) this.recent.delete(k);
      const refs = (await this.gitOk(repo, ["for-each-ref", "--format=%(refname)", `${REF_PREFIX}h/`], "for-each-ref")).split("\n").filter(Boolean);
      const drop = refs.filter((r) => {
        const sha = r.slice(`${REF_PREFIX}h/`.length);
        return !keepNow.has(sha) && !this.recent.has(`${repo}\0${sha}`);
      });
      if (drop.length) await this.gitOk(repo, ["update-ref", "--stdin"], "update-ref --stdin", drop.map((r) => `delete ${r}`).join("\n") + "\n");
      await this.git(repo, ["gc", "--quiet", "--prune=now"], undefined, undefined, GC_MS);
      return { removed: drop.length };
    });
  }

  repos(): string[] {
    return fs
      .readdirSync(this.root)
      .filter((f) => f.endsWith(".git"))
      .map((f) => f.slice(0, -4));
  }
}

export interface BundleHeader {
  version: number;
  prereqs: string[];
  refs: { sha: string; name: string }[];
}

/** Parse the text header of a v2/v3 git bundle: `-<sha> comment` prerequisites, `<sha> <ref>` tips, blank line. */
export function readBundleHeader(file: string): BundleHeader {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString("latin1");
    const end = text.indexOf("\n\n");
    if (end < 0) throw new ApiError(400, "not a git bundle (no header end)");
    const lines = text.slice(0, end).split("\n");
    const m = lines[0].match(/^# v([23]) git bundle$/);
    if (!m) throw new ApiError(400, "not a git bundle");
    const out: BundleHeader = { version: Number(m[1]), prereqs: [], refs: [] };
    for (const l of lines.slice(1)) {
      if (l.startsWith("@")) continue; // v3 capabilities
      if (l.startsWith("-")) out.prereqs.push(l.slice(1).split(" ")[0]);
      else {
        const [sha, name] = l.split(" ");
        if (sha && name) out.refs.push({ sha, name });
      }
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

export const aliasBundleId = (repo: string, head: string) => crypto.createHash("sha256").update(`ref:${repo}:${head}`).digest("hex").slice(0, 24);

