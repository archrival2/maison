// Warm workspaces: a checkout per (repo, slot) at a stable path, reused job after job. Git rewrites only the
// files that changed, and ignored build outputs (bin/, obj/, node_modules/, target/) are kept, so incremental
// builds and installs work. A job may ask for a clean one; a workspace a job was cancelled or timed out in gets a
// clean one next time; with every slot of a repo busy, or when reusing fails, a job falls back to a fresh worktree.
import fs from "node:fs";
import path from "node:path";
import { readInside } from "@maison/shared";
import { git, longPath, removeTree, settleLfs, withLock, worktreeAdd } from "./git.js";

export type WorkspaceKind = "warm" | "clean" | "fresh";

export interface Lease {
  dir: string;
  /** Its slot number. */
  slot: number;
  kind: WorkspaceKind;
  /** Call when the job is done; `dirty` when it was cut short (the next job gets a clean workspace). */
  release(dirty: boolean): void;
}

interface SlotState {
  lastUsed: number;
  needsClean?: boolean;
  /** The repository its files are from (repoIdentity), and which secrets its jobs had: other jobs get none of them. */
  project?: string;
  /** The checkout policy its files were written under (EOL_POLICY); older workspaces get their files rewritten once. */
  eol?: number;
}

/** 1: core.autocrlf=false. */
const EOL_POLICY = 1;

const stateFile = (dir: string) => `${dir}.json`;
function readState(dir: string): SlotState | undefined {
  try {
    return JSON.parse(fs.readFileSync(stateFile(dir), "utf8"));
  } catch {
    return undefined;
  }
}
function writeState(dir: string, s: SlotState) {
  try {
    fs.writeFileSync(stateFile(dir), JSON.stringify(s));
  } catch {
    /* only a hint */
  }
}

/** git in a workspace, with the git folder given: its .git file is the job's to change, even while this runs. */
async function gitIn(dir: string, gitDir: string, args: string[], signal?: AbortSignal) {
  const r = await git(["-C", dir, "--git-dir", gitDir, "--work-tree", dir, ...args], { signal });
  signal?.throwIfAborted();
  if (r.code !== 0) throw new Error(`git ${args.find((a) => /^[a-z-]+$/.test(a) && !a.startsWith("-"))} failed: ${r.out.slice(-500)}`);
}

/**
 * The git folder of the worktree in `dir`: the one in `bare`'s worktrees folder that belongs to it. Undefined when its
 * .git file is anything but the one line git writes there.
 */
export function worktreeGitDir(dir: string, bare: string): string | undefined {
  try {
    if (!fs.lstatSync(path.join(dir, ".git")).isFile()) return undefined;
    const m = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readInside(dir, path.join(dir, ".git"), 1).toString("utf8"));
    // Only a path already in its shortest form: "a/../b" is somewhere else when the job made "a" a link.
    if (!m || path.normalize(m[1]!) !== m[1]!.replaceAll("/", path.sep)) return undefined;
    const target = path.resolve(dir, m[1]!);
    const norm = (x: string) => (process.platform === "win32" || process.platform === "darwin" ? x.toLowerCase() : x);
    if (norm(path.dirname(target)) !== norm(path.resolve(bare, "worktrees"))) return undefined;
    // The other direction too: that folder is this worktree's, not another one's.
    const back = path.resolve(target, fs.readFileSync(path.join(target, "gitdir"), "utf8").trim());
    return norm(fs.realpathSync.native(path.dirname(back))) === norm(fs.realpathSync.native(dir)) ? target : undefined;
  } catch {
    return undefined;
  }
}

export class Workspaces {
  /** "<repo>/<slot>" of workspaces in use by a job. */
  private busy = new Set<string>();

  constructor(
    readonly root: string,
    private slots: () => number,
  ) {}

  /** "<repo>/<slot>" of the workspaces in use right now. */
  inUse(): Set<string> {
    return new Set(this.busy);
  }

  /** Take a workspace out of use (for maintenance); false when a job has it. */
  reserve(repo: string, slot: string): boolean {
    const key = `${repo}/${slot}`;
    if (this.busy.has(key)) return false;
    this.busy.add(key);
    return true;
  }
  unreserve(repo: string, slot: string) {
    this.busy.delete(`${repo}/${slot}`);
  }

  /** Every workspace on disk with when it was last used (oldest first); set-aside broken ones as lastUsed 0. */
  list(): { repo: string; slot: string; dir: string; lastUsed: number }[] {
    const out: { repo: string; slot: string; dir: string; lastUsed: number }[] = [];
    let repos: string[] = [];
    try {
      repos = fs.readdirSync(this.root);
    } catch {
      return out;
    }
    for (const repo of repos) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(path.join(this.root, repo), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const dir = path.join(this.root, repo, e.name);
        const broken = e.name.includes(".broken-");
        out.push({ repo, slot: e.name, dir, lastUsed: broken ? 0 : (readState(dir)?.lastUsed ?? fs.statSync(dir).mtimeMs) });
      }
    }
    return out.sort((a, b) => a.lastUsed - b.lastUsed);
  }

  /** Delete a workspace no job is using (and its git registration goes at the next prune). */
  async remove(repo: string, slot: string): Promise<boolean> {
    if (!this.reserve(repo, slot)) return false;
    const dir = path.join(this.root, repo, slot);
    try {
      await removeTree(dir);
      await fs.promises.rm(stateFile(dir), { force: true });
      return true;
    } catch {
      return false;
    } finally {
      this.unreserve(repo, slot);
    }
  }

  /** The slot a job of `repo` should take, among the free ones: one holding a warm copy, else the first free one. */
  preferredSlot(repo: string, project?: string): number | undefined {
    const n = Math.max(1, this.slots());
    const free = [...Array(n).keys()].filter((i) => !this.busy.has(`${repo}/${i}`));
    const dir = (i: number) => path.join(this.root, repo, String(i));
    const used = free.filter((i) => fs.existsSync(path.join(dir(i), ".git")));
    // This project's own, else one that nobody's files are in yet, rather than clean out another's.
    return used.find((i) => readState(dir(i))?.project === project) ?? free.find((i) => !used.includes(i)) ?? free[0];
  }

  /**
   * A workspace of `repo` at `sha`: a free slot, checked out and cleaned (ignored files kept unless `clean`).
   * Undefined when every slot is busy or the slot could not be prepared: use a fresh worktree then.
   */
  async acquire(bare: string, repo: string, sha: string, opts: { clean?: boolean; conf?: string[]; project?: string; signal?: AbortSignal; log: (s: string) => void }): Promise<Lease | undefined> {
    const slot = this.preferredSlot(repo, opts.project) ?? -1;
    if (slot < 0) {
      opts.log(`every workspace of ${repo} is in use; using a fresh checkout`);
      return undefined;
    }
    const key = `${repo}/${slot}`;
    this.busy.add(key);
    const dir = path.join(this.root, repo, String(slot));
    const release = (dirty: boolean) => {
      writeState(dir, { lastUsed: Date.now(), eol: EOL_POLICY, project: opts.project, ...(dirty ? { needsClean: true } : {}) });
      this.busy.delete(key);
    };
    try {
      const state = readState(dir);
      const reuse = fs.existsSync(path.join(dir, ".git"));
      // A job can write its workspace, .git file included: never follow one that no longer points into
      // this repo's own worktree folder (its config and hooks would run as the worker).
      const gitDir = reuse ? worktreeGitDir(dir, bare) : undefined;
      if (reuse && !gitDir) throw new Error("its .git file was changed");
      if (gitDir) {
        const other = state?.project !== opts.project;
        const clean = !!opts.clean || !!state?.needsClean || other;
        // Only changed files are rewritten (timestamps of the rest stay), then untracked files go; ignored files
        // (build outputs, node_modules) stay unless a clean workspace was asked for.
        await gitIn(dir, gitDir, [...(opts.conf ?? []), "checkout", "-q", "--force", "--detach", sha], opts.signal);
        if (state?.eol !== EOL_POLICY) {
          // Written under an older checkout policy (e.g. autocrlf=true on Windows): rewrite every tracked file once,
          // so line endings are as committed. Ignored build outputs stay.
          await gitIn(dir, gitDir, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "."], opts.signal);
          await gitIn(dir, gitDir, [...(opts.conf ?? []), "reset", "-q", "--hard", sha], opts.signal);
          opts.log(`workspace ${dir}: files rewritten once with line endings as committed`);
        }
        await gitIn(dir, gitDir, ["clean", "-q", "-ff", "-d", ...(clean ? ["-x"] : [])], opts.signal);
        if (opts.conf) await settleLfs(dir);
        // Until the job ends and release says otherwise: a worker that dies first leaves half-written outputs.
        writeState(dir, { lastUsed: Date.now(), eol: EOL_POLICY, project: opts.project, needsClean: true });
        opts.log(
          clean
            ? `workspace ${dir} cleaned${opts.clean ? "" : other ? " (its files were from another project, from jobs with other secrets, or from before Maison noted that)" : " (the last job in it was cut short)"}; checked out ${sha.slice(0, 12)}`
            : `warm workspace ${dir}: checked out ${sha.slice(0, 12)}, build outputs and packages kept`,
        );
        return { dir, slot, kind: clean ? "clean" : "warm", release };
      }
      await removeTree(dir);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await withLock(bare, async () => {
        await git(["--git-dir", bare, "worktree", "prune"]);
        const r = await git(worktreeAdd(bare, dir, sha, opts.conf), { signal: opts.signal });
        if (r.code !== 0) throw new Error(`git worktree add failed: ${r.out.slice(-500)}`);
      }, opts.signal);
      if (opts.conf) await settleLfs(dir);
      writeState(dir, { lastUsed: Date.now(), eol: EOL_POLICY, project: opts.project, needsClean: true });
      opts.log(`new workspace ${dir}: checked out ${sha.slice(0, 12)}`);
      return { dir, slot, kind: "clean", release };
    } catch (e: any) {
      this.busy.delete(key);
      if (opts.signal?.aborted) throw e;
      // A workspace git cannot update (files held open on Windows, a broken checkout): set it aside for
      // maintenance to remove, and run this job in a fresh checkout.
      opts.log(`workspace ${dir} unusable (${String(e.message).split("\n")[0]}); using a fresh checkout`);
      writeState(dir, { lastUsed: Date.now(), needsClean: true });
      try {
        fs.renameSync(dir, `${dir}.broken-${Date.now()}`);
        fs.rmSync(stateFile(dir), { force: true });
      } catch {
        /* removed later */
      }
      return undefined;
    }
  }
}
