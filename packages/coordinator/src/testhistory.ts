// What the pool remembers of each test: the last runs it passed in and failed in, per repository, system and way of
// running it. A failure then says whether it is new, failed before, or both passes and fails on the same code. It is
// always measured against commits: the many uncommitted states an agent tries in between never make a failure "old".
import crypto from "node:crypto";
import { plural, type JobSummary } from "@maison/shared";
import type { DB, Job } from "./db.js";
import type { RepoStore } from "./store.js";

export type HistoryLine = NonNullable<JobSummary["failures"][number]["history"]>;
/** `code`: what ran. `base`: the commit it is, or that its uncommitted changes (`dirty`) are on. */
type Run = { id: number; worker: string; code: string; base: string; dirty: number; whole: number };
/** A run's place in the history. `scope`: only runs of the same repository, system, arguments, folder and environment compare. */
type Place = Omit<Run, "id" | "whole"> & { scope: string; os: string };

const DAYS = 90;
/** Runs a test points to, passed and failed each. */
const KEEP = 10;
/** Commits looked back over. */
const MAX_COMMITS = 5000;

/** What a pushed commit is: a commit of the project, or a snapshot of uncommitted changes on one (`base`). */
export function codeOf(store: RepoStore, repo: string, sha: string): { code: string; base: string; dirty: boolean } | undefined {
  const said = store.gitNow(repo, ["log", "-1", "--format=%P%n%s", sha, "--"]);
  if (said === undefined) return undefined;
  const [parents, subject] = said.split("\n");
  const snapshot = !!subject?.startsWith("maison snapshot");
  const dirty = snapshot && subject!.includes("with uncommitted changes");
  // (A snapshot without them holds only what Git LFS or submodules need: the same code as its commit.)
  const base = (snapshot && parents!.split(" ")[0]) || sha;
  return { code: dirty ? sha : base, base, dirty };
}

type Way = Pick<Job, "repoName" | "type" | "action" | "command" | "args" | "cwd" | "env" | "requirements">;
function scopeOf(j: Way, os: string): string {
  const env = Object.entries(j.env).sort(([a], [b]) => (a < b ? -1 : 1));
  const way = [j.repoName, os, j.type, j.action, j.command, j.args, j.cwd, env, j.requirements.version];
  return crypto.createHash("sha256").update(JSON.stringify(way)).digest("hex").slice(0, 16);
}

export class TestHistory {
  constructor(
    private db: DB,
    private store: RepoStore,
    private osOf: (workerId: string) => string | undefined,
  ) {}

  /**
   * A test run's result, before it is stored: its failures get their history, then the run becomes part of it. The
   * names of its tests are taken out (Coordinator.finish).
   */
  take(job: Job, workerId: string, status: string, summary: JobSummary): JobSummary {
    if (!["passed", "failed"].includes(status) || job.type === "agent" || job.bisect || (job.shard && !job.shard.tests) || !summary.tests?.total) return summary;
    const at = this.place(job, workerId);
    if (!at) return summary;
    const lines = this.lines(job.repoName, at, summary);
    this.record(job, at, status, summary);
    return lines.size ? { ...summary, failures: summary.failures.map((f) => (f.id && lines.has(f.id) ? { ...f, history: lines.get(f.id) } : f)) } : summary;
  }

  /** The newest commit before `sha` where a test (or, without one, the whole run) passed; `dirty`: only with uncommitted changes. */
  lastGood(job: Way, os: string, sha: string, is?: (id: string) => boolean): { sha: string; dirty: boolean } | undefined {
    const code = codeOf(this.store, job.repoName, sha);
    if (!code) return undefined;
    const at: Place = { ...code, dirty: code.dirty ? 1 : 0, os, worker: "", scope: scopeOf(job, os) };
    const runs = this.runs(at.scope);
    const names = is ? (this.db.prepare("SELECT test FROM test_results WHERE scope=?").all(at.scope) as { test: string }[]).map((r) => r.test) : [];
    const cases = names.filter(is!).map((id) => this.results(at.scope, id, runs));
    const failed = new Set(cases.flatMap((r) => r.failed.map((x) => x.id)));
    const passed = names.length ? cases.flatMap((r) => r.passed).filter((r) => !failed.has(r.id)) : [...runs.values()].filter((r) => r.whole);
    const [near] = this.nearest(at, passed, this.ancestors(job.repoName, at.base));
    return near && { sha: near.base, dirty: !!near.dirty };
  }

  forget(before: number) {
    this.db.prepare("DELETE FROM test_runs WHERE at < ?").run(before);
    // (Written with each run of the test: older than that, all its runs are gone.)
    this.db.prepare("DELETE FROM test_results WHERE at < ?").run(before);
  }
  retention() {
    this.forget(Date.now() - DAYS * 86400_000);
  }

  private place(job: Job, worker: string): Place | undefined {
    const os = this.osOf(worker);
    if (job.source.kind !== "bundle" || !os) return undefined;
    const c = codeOf(this.store, job.repoName, job.source.headSha);
    return c && { ...c, dirty: c.dirty ? 1 : 0, scope: scopeOf(job, os), os, worker };
  }

  private runs(scope: string): Map<number, Run> {
    return new Map((this.db.prepare("SELECT id, worker, code, base, dirty, whole FROM test_runs WHERE scope=? ORDER BY id DESC").all(scope) as Run[]).map((r) => [r.id, r]));
  }

  private results(scope: string, test: string, runs: Map<number, Run>): { passed: Run[]; failed: Run[] } {
    const row = this.db.prepare("SELECT passed, failed FROM test_results WHERE scope=? AND test=?").get(scope, test) as { passed: string; failed: string } | undefined;
    const of = (list: string | undefined) => (JSON.parse(list ?? "[]") as number[]).flatMap((id) => runs.get(id) ?? []);
    return { passed: of(row?.passed), failed: of(row?.failed) };
  }

  /** The commits up to and including this one, newest first. */
  private ancestors(repo: string, sha: string): Map<string, number> {
    const out = this.store.gitNow(repo, ["rev-list", `--max-count=${MAX_COMMITS}`, sha, "--"]) ?? "";
    return new Map(out.split("\n").map((s, i) => [s, i]));
  }

  /** The runs at the nearest commit before this code that has any; those without uncommitted changes if there are some. */
  private nearest(at: Place, runs: Run[], ancestors: Map<string, number>): Run[] {
    // At the same commit only a clean run is "before", and only for code with changes on top.
    const before = runs.filter((r) => (r.base === at.base ? at.dirty && !r.dirty : ancestors.has(r.base)));
    const first = Math.min(...before.map((r) => ancestors.get(r.base) ?? 0));
    const there = before.filter((r) => (ancestors.get(r.base) ?? 0) === first);
    const clean = there.filter((r) => !r.dirty);
    return clean.length ? clean : there;
  }

  private lines(repo: string, at: Place, summary: JobSummary): Map<string, HistoryLine> {
    const out = new Map<string, HistoryLine>();
    const ids = [...new Set(summary.failures.flatMap((f) => f.id ?? []))];
    if (!ids.length) return out;
    const runs = this.runs(at.scope);
    if (!runs.size) return out;
    const ancestors = this.ancestors(repo, at.base);
    const byName = summary.outcomes?.from === "report";
    const wholes = [...runs.values()].filter((r) => r.whole);
    for (const id of ids) {
      const { passed, failed } = byName ? this.results(at.scope, id, runs) : { passed: wholes, failed: [] };
      const line = this.line(at, passed, failed, byName ? "it" : "the whole run", ancestors, repo);
      if (line) out.set(id, line);
    }
    return out;
  }

  private line(at: Place, passed: Run[], failed: Run[], it: string, ancestors: Map<string, number>, repo: string): HistoryLine | undefined {
    const same = passed.filter((r) => r.code === at.code);
    if (same.length) {
      const good = [...new Set(same.map((r) => r.worker))];
      const bad = [...new Set([at.worker, ...failed.filter((r) => r.code === at.code).map((r) => r.worker)])];
      return good.some((w) => bad.includes(w))
        ? { state: "unsteady", text: `unsteady: on ${at.os} ${it} both passed and failed on this same code` }
        : { state: "machines", text: `differs by machine: passes on ${good.join(", ")}, fails on ${bad.join(", ")}, on this same code` };
    }
    const near = this.nearest(at, [...passed, ...failed], ancestors);
    if (!near.length) return undefined;
    const { base, dirty } = near[0]!;
    const back = base === at.base ? 0 : Number(this.store.gitNow(repo, ["rev-list", "--count", `${base}..${at.base}`, "--"]) ?? 0);
    const where = `at ${base === at.base ? "your last commit, " : ""}${base.slice(0, 7)}${dirty ? " with uncommitted changes" : ""}${back ? `, ${back} ${plural("commit", back)} back` : ""}`;
    const [good, bad] = [near.some((r) => passed.includes(r)), near.some((r) => failed.includes(r))];
    if (good && bad && !dirty) return { state: "unsteady", text: `unsteady: on ${at.os} ${it} both passed and failed ${where}`, commit: base };
    if (good) return { state: "new", text: `new: ${it} passed on ${at.os} ${where}`, commit: base, suspects: back + at.dirty };
    return { state: "before", text: `failed before: on ${at.os} ${where}`, commit: base };
  }

  private record(job: Job, at: Place, status: string, summary: JobSummary) {
    const now = Date.now();
    // A split run is whole once every piece passed.
    const others = job.shard ? this.db.prepare("SELECT shard_json, status FROM jobs WHERE group_id=? AND id<>? AND shard_json IS NOT NULL").all(job.groupId, job.id) as { shard_json: string; status: string }[] : [];
    const done = new Set(others.filter((o) => o.status === "passed").map((o) => JSON.parse(o.shard_json)).filter((s) => s.tests).map((s) => s.index as number)).add(job.shard?.index ?? 0);
    const whole = status === "passed" && done.size >= (job.shard?.count ?? 1);
    const names = summary.outcomes?.from === "report" ? summary.outcomes : undefined;
    if (!whole && !names) return;
    this.db.transaction(() => {
      const id = Number(this.db.prepare("INSERT INTO test_runs (scope, worker, code, base, dirty, whole, at) VALUES (?,?,?,?,?,?,?)").run(at.scope, at.worker, at.code, at.base, at.dirty, whole ? 1 : 0, now).lastInsertRowid);
      if (!names) return;
      const runs = this.runs(at.scope);
      const key = (r: Omit<Run, "id" | "whole">) => `${r.base} ${r.dirty} ${r.worker}`;
      // One run for each commit and machine, with changes and without: many tries on one commit keep what is older.
      const added = new Map<string, string>();
      const add = (list = "[]") => {
        if (!added.has(list)) added.set(list, JSON.stringify([id, ...(JSON.parse(list) as number[]).filter((r) => runs.has(r) && key(runs.get(r)!) !== key(at))].slice(0, KEEP)));
        return added.get(list)!;
      };
      const had = new Map((this.db.prepare("SELECT test, passed, failed FROM test_results WHERE scope=?").all(at.scope) as { test: string; passed: string; failed: string }[]).map((r) => [r.test, r]));
      const put = this.db.prepare("INSERT INTO test_results (scope, test, passed, failed, at) VALUES (?,?,?,?,?) ON CONFLICT DO UPDATE SET passed=excluded.passed, failed=excluded.failed, at=excluded.at");
      const [good, bad] = [new Set(names.passed), new Set(names.failed)];
      for (const t of new Set([...good, ...bad])) {
        const was = had.get(t);
        put.run(at.scope, t, good.has(t) ? add(was?.passed) : (was?.passed ?? "[]"), bad.has(t) ? add(was?.failed) : (was?.failed ?? "[]"), now);
      }
    })();
  }
}
