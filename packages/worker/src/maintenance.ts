// Worker disk hygiene. At startup, every 30 minutes while idle, and at once when disk runs low:
// - job folders no running job owns are deleted (kept failures: at most a day, at most 20);
// - workspaces unused for a week, set-aside broken ones, and (low disk) the least recently used ones are deleted;
// - warm clones unused for 30 days are deleted; the rest get `worktree prune`, old snapshot refs dropped and an
//   occasional repack;
// - package caches above cacheMaxMB (or with low disk) lose their least recently changed entries;
// - the sizes of all of these go into the heartbeat.
import fs from "node:fs";
import path from "node:path";
import { REF_PREFIX, type DiskUsage, readInside } from "@maison/shared";
import { git, removeTree, withLock } from "./git.js";
import type { Workspaces } from "./workspace.js";

const DAY = 24 * 3600_000;
export const LAST_USED = "maison-last-used";

export interface MaintenanceOpts {
  jobsDir: string;
  /** Jobs' temp folders (<work>/t/<job id without "j-">, job-tmp.ts): each goes with its job's folder. */
  jobTmpDir?: string;
  reposDir: string;
  cacheDir: string;
  workspaces: Workspaces;
  running: () => Set<string>;
  keepFailedJobDirs: boolean;
  cacheMaxMB: number;
  /** MB free on the data volume, and the level below which to free space. */
  diskFreeMB: () => number;
  lowDiskMB: number;
  log: (s: string) => void;
  now?: () => number;
  workspaceIdleDays?: number;
  repoIdleDays?: number;
}

/** Bytes under `p`, not following links (pnpm's node_modules is full of them). */
export async function sizeOf(p: string): Promise<number> {
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(p);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return st.size;
  let total = 0;
  let names: string[] = [];
  try {
    names = await fs.promises.readdir(p);
  } catch {
    return 0;
  }
  for (const n of names) total += await sizeOf(path.join(p, n));
  return total;
}

const MB = 1024 * 1024;
const rm = (p: string) => removeTree(p).then(() => true, () => false);
const dirs = (p: string) => {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
};

/** A job folder kept for inspection (keepOnFailure) holds this file with the time it may go (ISO). */
export const KEEP_MARKER = ".maison-keep-until";
export const KEEP_MS = DAY;

function keptUntil(dir: string): number | undefined {
  try {
    const t = Date.parse(readInside(path.dirname(dir), path.join(dir, KEEP_MARKER)).toString("utf8").trim());
    return Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Job folders that no running job owns. Kept failures (keepOnFailure, or keepFailedJobDirs) stay until their
 * time (a day at most), 20 at most, newest first.
 */
export async function sweepJobDirs(o: Pick<MaintenanceOpts, "jobsDir" | "jobTmpDir" | "running" | "keepFailedJobDirs" | "log" | "now">): Promise<number> {
  const now = (o.now ?? Date.now)();
  const running = o.running();
  const stale = dirs(o.jobsDir)
    .filter((n) => !running.has(n.replace(/\.sandbox$/, "")))
    .map((n) => ({ n, mtime: fs.statSync(path.join(o.jobsDir, n)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  let removed = 0;
  let kept = 0;
  for (const d of stale) {
    const until = keptUntil(path.join(o.jobsDir, d.n));
    const keep = until !== undefined ? now < until && now - d.mtime < DAY : o.keepFailedJobDirs && now - d.mtime < DAY;
    if (keep && kept < 20) {
      kept++;
      continue;
    }
    if (await rm(path.join(o.jobsDir, d.n))) removed++;
  }
  if (removed) o.log(`maintenance: removed ${removed} stale job folder(s)`);
  // A temp folder stays while its job runs or its job folder is kept; then it goes.
  if (o.jobTmpDir) {
    let tmps = 0;
    for (const n of dirs(o.jobTmpDir)) {
      const id = `j-${n}`;
      if (running.has(id) || fs.existsSync(path.join(o.jobsDir, id))) continue;
      if (await rm(path.join(o.jobTmpDir, n))) tmps++;
    }
    if (tmps) o.log(`maintenance: removed ${tmps} job temp folder(s)`);
  }
  return removed;
}

/** Cache entries that can go one at a time: a package (NuGet, Go module, ...) or a whole small cache. */
function cacheUnits(cacheDir: string): string[] {
  const out: string[] = [];
  for (const top of dirs(cacheDir)) {
    const base = path.join(cacheDir, top);
    // sandboxed/<repository>: a whole cache each.
    if (top === "sandboxed") {
      for (const repo of dirs(base)) out.push(...cacheUnits(path.join(base, repo)));
      continue;
    }
    for (const sub of dirs(base)) {
      const p = path.join(base, sub);
      // nuget/packages/<id>, nuget/http-cache/<x>, go/mod/<host>, npm/_cacache, pip/http ...
      const inner = dirs(p);
      if (top === "nuget" || top === "go") for (const i of inner) out.push(path.join(p, i));
      else out.push(p);
    }
  }
  return out;
}

export async function maintain(o: MaintenanceOpts): Promise<DiskUsage> {
  const now = (o.now ?? Date.now)();
  const low = () => o.diskFreeMB() < o.lowDiskMB;
  await sweepJobDirs(o);

  // Workspaces: broken and idle ones; with low disk, the least recently used until there is room.
  const wsIdle = (o.workspaceIdleDays ?? 7) * DAY;
  for (const w of o.workspaces.list()) {
    if (w.lastUsed !== 0 && now - w.lastUsed < wsIdle && !low()) continue;
    if (w.slot.includes(".broken-")) {
      if (await rm(w.dir)) o.log(`maintenance: removed broken workspace ${w.dir}`);
    } else if (await o.workspaces.remove(w.repo, w.slot)) {
      o.log(`maintenance: removed workspace ${w.dir} (${now - w.lastUsed >= wsIdle ? `unused for ${Math.round((now - w.lastUsed) / DAY)} days` : "disk low"})`);
    }
  }

  // Warm clones: unused ones go; the rest are tidied.
  const repoIdle = (o.repoIdleDays ?? 30) * DAY;
  for (const name of dirs(o.reposDir).filter((n) => n.endsWith(".git"))) {
    const bare = path.join(o.reposDir, name);
    const repo = name.slice(0, -4);
    let used = 0;
    try {
      used = fs.statSync(path.join(bare, LAST_USED)).mtimeMs;
    } catch {
      used = fs.statSync(bare).mtimeMs;
    }
    await withLock(bare, async () => {
      const inUse = [...o.workspaces.inUse()].some((k) => k.startsWith(`${repo}/`)) || [...o.running()].length > 0;
      if (now - used > repoIdle && !inUse) {
        for (const w of o.workspaces.list().filter((x) => x.repo === repo)) await o.workspaces.remove(w.repo, w.slot);
        if (await rm(bare)) o.log(`maintenance: removed warm clone ${repo} (unused for ${Math.round((now - used) / DAY)} days)`);
        return;
      }
      await git(["--git-dir", bare, "worktree", "prune"]);
      // Snapshot refs: keep the newest 50, and anything younger than 30 days.
      const refs = (await git(["--git-dir", bare, "for-each-ref", "--sort=-committerdate", "--format=%(committerdate:unix) %(refname)", REF_PREFIX])).out
        .split("\n")
        .filter(Boolean)
        .map((l) => ({ at: Number(l.split(" ")[0]) * 1000, ref: l.slice(l.indexOf(" ") + 1) }));
      const old = refs.slice(50).filter((r) => now - r.at > 30 * DAY && !r.ref.endsWith("/remote"));
      for (const r of old) await git(["--git-dir", bare, "update-ref", "-d", r.ref]);
      if (old.length) o.log(`maintenance: ${repo}: dropped ${old.length} old snapshot ref(s)`);
      await git(["--git-dir", bare, "-c", "gc.auto=6700", "-c", "gc.autoPackLimit=50", "gc", "--auto", "--quiet"], { timeoutMs: 15 * 60_000 });
    });
  }

  // Package caches: above the cap (or with low disk), drop the entries changed longest ago.
  let cacheBytes = await sizeOf(o.cacheDir);
  if (cacheBytes > o.cacheMaxMB * MB || low()) {
    const target = low() ? 0 : o.cacheMaxMB * MB * 0.8;
    const units = cacheUnits(o.cacheDir)
      .map((p) => ({ p, mtime: fs.statSync(p).mtimeMs }))
      .sort((a, b) => a.mtime - b.mtime);
    let freed = 0;
    for (const u of units) {
      if (cacheBytes - freed <= target && !low()) break;
      if (o.running().size) break; // a job (one that came since this pass began, too) may be reading it; next pass
      const size = await sizeOf(u.p);
      if (await rm(u.p)) freed += size;
    }
    if (freed) o.log(`maintenance: trimmed package caches by ${Math.round(freed / MB)} MB`);
    cacheBytes -= freed;
  }

  return {
    cacheMB: Math.round(cacheBytes / MB),
    reposMB: Math.round((await sizeOf(o.reposDir)) / MB),
    workspacesMB: Math.round((await sizeOf(o.workspaces.root)) / MB),
    jobsMB: Math.round((await sizeOf(o.jobsDir)) / MB),
    measuredAt: new Date(now).toISOString(),
  };
}
