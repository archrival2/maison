// `maison bisect`: which commit broke a test, a command or a build. A group (g-...) of ordinary jobs that the
// coordinator continues by itself: first both ends, then rounds of commits between them, as many at once as there are
// machines of the system, and at the end the found commit and its parent again, to be sure. What to try next and what a
// run says is decided in bisect-search.ts. Each job's row says which commit it is for, and the state is in the database,
// so a restarted coordinator goes on where it was.
import crypto from "node:crypto";
import { plural, type BisectInput, type JobSummary, type JobStatus, type OsFamily, type SubmitInput } from "@maison/shared";
import { ApiError, cantRun, resolveSubmit, withRepoItems } from "./api.js";
import { answer, bareName as bare, judge, matcherIn, nextCommits, range, testMatcher, type Known, type Want } from "./bisect-search.js";
import { jobView, type Coordinator, type SubmitParams } from "./core.js";
import type { Job } from "./db.js";
import { log } from "./log.js";
import type { Sender } from "./secrets.js";
import { codeOf } from "./testhistory.js";

/** On a job: the commit it is for (its place in the list), and the only test units it runs. `test`: it must name its tests. */
export type BisectJob = { at: number; stage: "search" | "sure"; test?: true; only?: string[] };
type Commit = { sha: string; parents: string[]; date: string; subject: string };
/** lost: the machine's problem, so it's tried once more. tests: the ids that failed and match. */
type Result = { is: Known; why?: string; lost?: true; tests?: string[] };
type End = { state: "passed" | "failed" | "error" | "cancelled"; headline: string; lines: string[] };
type State = {
  repo: string;
  /** What each job is submitted with, but for its commit and machine. */
  input: SubmitInput;
  by?: Sender;
  origin: string;
  want: Want;
  label: string;
  os: OsFamily;
  /** Where the job that is being looked into failed. */
  machine?: string;
  /** Runs per commit; 1 without --runs. */
  runs: number;
  /** The last commit is one with uncommitted changes, and what runs for it. */
  dirty: boolean;
  code: string;
  only?: string[];
  rounds: number;
  notes: string[];
  results: Record<string, Result>;
  /** Commits that no job could be made for. */
  refused: { at: number; why: string }[];
  /** Runs that don't count any more. */
  dropped: string[];
  sureOn?: string;
  moved?: true;
  end?: End;
};

const TERMINAL = ["passed", "failed", "error", "cancelled", "timeout"];
const MAX_COMMITS = 5000;
/** Runs of the found commit and of its parent, to be sure. */
const SURE = 3;
const OS_NAMES = ["windows", "macos", "linux"] as const;
/** Arguments that already choose which tests run, beyond leaving some out. */
const CHOOSES = /^(--?filter(?!-not)|-k|--tests|--?run\b|-Dtest|-Dsurefire|--test-name-pattern)/;

const short = (sha: string) => sha.slice(0, 7);
const count = (n: number, unit = "commit") => `${n.toLocaleString("en")} ${plural(unit, n)}`;
const named = (id: string) => id.slice(id.indexOf("\t") + 1);

export class Bisects {
  private busy = new Set<string>();
  private again = new Set<string>();
  private timer: NodeJS.Timeout;

  constructor(private c: Coordinator) {
    c.changes.on("job", (id: string) => {
      const r = c.db.prepare("SELECT group_id FROM jobs WHERE id=? AND bisect_json IS NOT NULL").get(id) as { group_id: string } | undefined;
      if (r) this.advance(r.group_id);
    });
    this.timer = setInterval(() => c.guarded("the bisects", () => this.sweep()), 30_000);
    this.timer.unref?.();
  }
  stop() {
    clearInterval(this.timer);
  }

  /** The ones not over: moved on (after a restart, or when a step couldn't be stored). */
  sweep() {
    for (const { group_id } of this.c.db.prepare("SELECT group_id FROM bisects WHERE ended=0").all() as { group_id: string }[]) this.advance(group_id);
  }

  private load(groupId: string): { s: State; commits: Commit[] } | undefined {
    const r = this.c.db.prepare("SELECT state, commits FROM bisects WHERE group_id=?").get(groupId) as { state: string; commits: string } | undefined;
    return r && { s: JSON.parse(r.state), commits: JSON.parse(r.commits) };
  }
  private save(groupId: string, s: State) {
    this.c.db.prepare("UPDATE bisects SET state=?, ended=? WHERE group_id=?").run(JSON.stringify(s), s.end ? 1 : 0, groupId);
  }

  // ---------------- the start ----------------

  /** Check what is asked for and queue both ends; the group's id. `narrow`: what the sender's profile makes of a job. */
  async start(input: BisectInput, o: { by?: Sender; origin: string; narrow?: (i: SubmitInput) => SubmitInput }): Promise<string> {
    const c = this.c;
    if (input.test && input.command) throw new ApiError(400, "say what to test: a test, or a command, not both");
    const from = input.job ? this.failedJob(input) : undefined;
    // It may run on any machine of its system, not only where it failed (one that takes only jobs sent to it by name stays).
    const pin = from?.job.requirements.workerId;
    const workerId = pin && c.workers.get(pin)?.info.placement === "on-request" ? pin : undefined;
    const base: SubmitInput = from
      ? { type: from.job.type, action: from.job.action, command: input.command ?? from.job.command, args: input.command ? [] : from.job.args, cwd: from.job.cwd, env: from.job.env, requirements: { ...from.job.requirements, workerId, sdk: undefined } as SubmitInput["requirements"], timeoutSec: input.timeoutSec ?? from.job.timeoutSec }
      : { type: input.type, action: input.action, command: input.command, args: input.args, cwd: input.cwd, env: input.env, requirements: input.requirements, timeoutSec: input.timeoutSec };
    const job = JSON.parse(JSON.stringify(o.narrow?.(base) ?? base)) as SubmitInput; // (without the undefined ones)
    const bundle = from ? undefined : input.bundleId ? c.getBundle(input.bundleId) : undefined;
    if (!from && !bundle) throw new ApiError(input.bundleId ? 404 : 400, input.bundleId ? `unknown bundleId ${input.bundleId}` : "name a failed job (j-...), or send the files (maison bisect does)");
    if (!from && !input.test && !input.command) throw new ApiError(400, "say what to test: --test NAME or --command");
    const repo = from ? from.job.repoName : bundle!.repo_name;
    const os = from?.os ?? this.oneOs(input.os ?? job.requirements?.os, job);
    const sha = from ? from.sha : bundle!.head_sha;
    if (!(await c.store.has(repo, sha))) throw new ApiError(409, `the code of ${input.job ?? sha} isn't kept any more: run it again, then look for the commit`);

    const code = codeOf(c.store, repo, sha);
    if (!code) throw new ApiError(409, `can't read ${short(sha)}`);
    const want = this.want(input, from);
    const known = "test" in want ? testMatcher(want.test) : undefined;
    const seen = input.good ? undefined : c.testHistory.lastGood({ repoName: repo, type: job.type!, action: job.action!, command: job.command, args: job.args ?? [], cwd: job.cwd, env: job.env ?? {}, requirements: job.requirements ?? {} }, os, sha, known);
    const good = input.good ? await this.commit(repo, input.good) : seen?.sha;
    if (!good) throw new ApiError(400, `no earlier run is known where it passed on ${os}: name a commit where it worked (--good)`);
    const { commits, note } = this.between(repo, good, code, input.good);

    const label = "test" in want ? named(want.test) : "command" in want ? `"${(job.command ?? "").split("\n")[0]!.slice(0, 100)}"` : `the ${job.type} ${"suite" in want ? "test run" : "build"}`;
    const s: State = {
      repo, input: job, ...(o.by ? { by: o.by } : {}), origin: o.origin, want, label, os,
      ...(from?.job.workerId ? { machine: from.job.workerId } : {}),
      runs: input.runs ?? 1, dirty: code.dirty, code: sha, rounds: 0, notes: [...(note ? [note] : []), ...this.leftOut(repo, code.base)], results: {}, refused: [], dropped: [],
    };
    s.only = this.unitsOf(s, commits, from?.location);
    const groupId = "g-" + crypto.randomBytes(5).toString("hex");
    const last = commits.length - 1;
    // Refused here (no machine, an older one, a secret): nothing is started.
    const jobs = [await this.params(groupId, s, commits, last, "search", this.free(s, s.machine)), await this.params(groupId, s, commits, 0, "search")];
    c.db.prepare("INSERT INTO bisects (group_id, commits, state, ended) VALUES (?,?,?,0)").run(groupId, JSON.stringify(commits), JSON.stringify(s));
    try {
      c.submitJobs(jobs.flatMap((j) => Array.from({ length: s.runs }, () => j)));
    } catch (e) {
      c.db.prepare("DELETE FROM bisects WHERE group_id=?").run(groupId);
      throw e;
    }
    log.info(`group ${groupId}: looking for the commit that broke ${label} in ${repo}, ${commits.length - 1} commits`);
    return groupId;
  }

  /** The failed job that is meant: itself, or the one of a group on the system (and with the test) asked for. */
  private failedJob(input: BisectInput): { job: Job; os: OsFamily; sha: string; location?: string; failure?: { name: string; id?: string } } {
    const c = this.c;
    const id = input.job!;
    let jobs = id.startsWith("g-") ? c.groupJobs(id) : [c.getJob(id)].filter((j): j is Job => !!j);
    if (!jobs.length) throw new ApiError(404, `no job ${id}`);
    if (jobs[0]!.bisect) throw new ApiError(400, `${id} is itself a search for a commit`);
    jobs = jobs.filter((j) => !j.dupOf);
    if (jobs.some((j) => !TERMINAL.includes(j.status))) throw new ApiError(409, `${id} is still running: wait until it has failed`);
    if (jobs.every((j) => j.status === "passed")) throw new ApiError(400, `${id} passed: there is no failure to look into`);
    const bad = jobs.filter((j) => (j.status === "failed" || j.status === "timeout") && j.workerId);
    if (!bad.length) throw new ApiError(400, `${id} didn't run to an end (${jobs.map((j) => j.status).join(", ")}): only a failure can be looked into`);
    const osOf = (j: Job) => c.workers.get(j.workerId!)?.info.os.family;
    const all = [...new Set(bad.map(osOf))];
    if (!input.os && all.length > 1) throw new ApiError(400, `${id} failed on ${all.join(" and ")}: say which with --os`);
    const os = input.os ?? all[0];
    const here = bad.filter((j) => osOf(j) === os);
    if (!os || !here.length) throw new ApiError(400, `${id} didn't fail on ${os ?? "a machine that is known"}`);
    if (here.some((j) => j.type === "plugin" || j.type === "agent" || (j.shard && !j.shard.tests && !j.shard.list) || j.source.kind !== "bundle")) throw new ApiError(400, `${id} isn't a test, command or build of a pushed project`);

    const failures = here.flatMap((j) => (j.summary?.failures ?? []).map((f) => ({ j, f })));
    const is = input.test ? testMatcher(input.test) : () => true;
    const mine = input.command ? [] : failures.filter(({ f }) => (f.id ? is(f.id) : is(`\t${f.name}`)) || f.name === input.test);
    const tests = [...new Set(mine.map(({ f }) => bare(f.id ?? f.name)))];
    if (tests.length > 1)
      throw new ApiError(400, `${input.test ? `${input.test} is the name of ${tests.length} failed tests` : `${tests.length} tests failed in ${id}`}: say which with --test, such as ${[...new Set(mine.map(({ f }) => (input.test ? named(f.id ?? f.name) : f.name)))].slice(0, 5).join(", ")}`);
    const job = mine[0]?.j ?? here[0]!;
    return { job, os, sha: (job.source as { headSha: string }).headSha, ...(mine[0] ? { location: mine[0].f.location, failure: mine[0].f } : {}) };
  }

  private want(input: BisectInput, from?: ReturnType<Bisects["failedJob"]>): Want {
    const late = from?.job.status === "timeout" ? { timedOut: true } : {};
    if (input.command) return { command: true, ...late };
    // All cases of a test with arguments: another of them may fail in an earlier commit. Or the one that was named.
    if (from?.failure) return { test: this.whole(from.failure.id ?? from.failure.name, input.test), ...late };
    if (input.test) return { test: input.test, ...late };
    if (from?.job.command) return { command: true, ...late };
    return from?.job.summary?.tests?.total ? { suite: true, ...late } : { build: true, ...late };
  }
  /** The test without its arguments, unless `asked` has some. */
  private whole(id: string, asked = ""): string {
    return /\(.*\)(\[\d+\])?$/s.test(asked) ? id : bare(id);
  }

  private oneOs(os: string | undefined, job: SubmitInput): OsFamily {
    if (os) return os as OsFamily;
    const have = [...new Set([...this.c.workers.values()].filter((w) => w.info.capabilities.some((x) => x.type === job.type)).map((w) => w.info.os.family))];
    if (have.length === 1) return have[0]!;
    throw new ApiError(400, `say on which system: --os ${OS_NAMES.filter((x) => have.includes(x)).join(" or --os ") || "windows, macos or linux"}`);
  }

  private async commit(repo: string, name: string): Promise<string> {
    const r = /^[0-9a-f]{4,40}$/i.test(name) ? await this.c.store.git(repo, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]) : undefined;
    if (r?.code !== 0) throw new ApiError(400, `the pool doesn't have the commit ${name}: use one that came before the code that fails${r ? "" : ", by its id"}`);
    return r.out;
  }

  /** The commits of the main line from the good one to the bad one, oldest first. */
  private between(repo: string, good: string, code: { base: string; dirty: boolean }, name?: string): { commits: Commit[]; note?: string } {
    const git = (...args: string[]) => this.c.store.gitNow(repo, args);
    const line = (git("log", "--first-parent", `--max-count=${MAX_COMMITS + 1}`, "--format=%H%x1f%P%x1f%aI%x1f%s", code.base, "--") ?? "").split("\n").map((l): Commit => {
      const [sha, parents, date, subject] = l.split("\x1f");
      return { sha: sha!, parents: parents?.split(" ").filter(Boolean) ?? [], date: date ?? "", subject: subject ?? "" };
    });
    const shown = name && name !== good ? name : short(good);
    let at = line.findIndex((x) => x.sha === good);
    let note: string | undefined;
    if (at < 0) {
      if (git("merge-base", "--is-ancestor", good, code.base) === undefined) throw new ApiError(400, `${shown} doesn't come before ${short(code.base)}: pick a commit of the same branch`);
      // It came in through a merge: the commit of the main line that its branch started from.
      const before = new Set((git("rev-list", good, "--") ?? "").split("\n"));
      at = line.findIndex((x) => before.has(x.sha));
      if (at >= 0) note = `${shown} came in through a merge, so the search starts at ${short(line[at]!.sha)}, where its branch began`;
    }
    if (at < 0 || at + (code.dirty ? 1 : 0) > MAX_COMMITS) throw new ApiError(400, `more than ${MAX_COMMITS.toLocaleString("en")} commits lie between: pick a later good commit`);
    if (at === 0 && !code.dirty) throw new ApiError(400, `${shown} is the very commit that fails: pick an earlier one`);
    const commits = line.slice(0, at + 1).reverse();
    if (code.dirty) commits.push({ sha: "", parents: [code.base], date: "", subject: "" });
    return { commits, ...(note ? { note } : {}) };
  }

  /** What old commits come without. */
  private leftOut(repo: string, sha: string): string[] {
    const git = (...args: string[]) => this.c.store.gitNow(repo, args);
    const lfs = git("grep", "-l", "-e", "filter=lfs", sha, "--", ".gitattributes", "*/.gitattributes");
    return [...(lfs ? ["earlier commits get only the placeholders of Git LFS files"] : []), ...(git("ls-tree", "--name-only", sha, "--", ".gitmodules") ? ["earlier commits get empty submodule folders"] : [])];
  }

  /** The class, file or package of the test, for a run of only that; undefined when it isn't sure: the whole suite. */
  private unitsOf(s: State, commits: Commit[], location?: string): string[] | undefined {
    const unit = this.c.defs.adapters.get(s.input.type!)?.shard?.unit;
    if (!("test" in s.want) || !s.want.test.includes("\t") || s.input.command || s.input.action !== "test" || !unit || s.input.args?.some((a) => CHOOSES.test(a))) return undefined;
    const [where, name] = [s.want.test.slice(0, s.want.test.indexOf("\t")), named(bare(s.want.test))];
    if (unit === "package") return where ? [where] : undefined;
    const owner = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : "";
    if (unit === "class") return /^[\w.+`$]+$/.test(owner) ? [owner] : undefined;
    if (unit !== "file") return undefined;
    // Python: the module, or a class in it. Others: where the failure is, when that is a test's file.
    const parts = owner.split(".");
    const files = s.input.type === "python" ? parts.map((_, i) => `${parts.slice(0, parts.length - i).join("/")}.py`) : [location?.replace(/:\d+$/, "") ?? ""].filter((f) => /(^|[/._-])tests?[/._-]/.test(f));
    const at = s.dirty ? s.code : commits.at(-1)!.sha;
    const inside = s.input.cwd ? `${s.input.cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/` : "";
    const found = files.find((f) => /^[\w./-]+$/.test(f) && this.c.store.gitNow(s.repo, ["ls-tree", "--name-only", at, "--", inside + f]));
    return found ? [found] : undefined;
  }

  // ---------------- its jobs ----------------

  private machines(p: SubmitParams) {
    return [...this.c.workers.values()].filter((w) => this.c.eligible(p as Job, w));
  }
  /** The machine, when it's there. */
  private free(s: State, id: string | undefined): string | undefined {
    const w = id ? this.c.workers.get(id) : undefined;
    return w && w.status === "online" && w.healthy && w.info.os.family === s.os && w.info.placement !== "paused" && (!("test" in s.want) || w.features.has("testNames")) ? id : undefined;
  }

  /** One commit's job, as if it had been sent by itself: its own global.json, trust and tools decide. */
  private async params(groupId: string, s: State, commits: Commit[], at: number, stage: BisectJob["stage"], worker?: string): Promise<SubmitParams> {
    const c = this.c;
    const b = await c.registerHead(s.repo, at === commits.length - 1 ? s.code : commits[at]!.sha);
    if (!b) throw new ApiError(409, "its code isn't kept any more");
    const input = await withRepoItems(c, { ...s.input, bundleId: b.id, requirements: { ...s.input.requirements, os: s.os, ...(worker ? { workerId: worker } : {}) }, ...(stage === "sure" ? { clean: true } : {}) });
    const test = "test" in s.want;
    const p: SubmitParams = { ...resolveSubmit(c, input, s.by), origin: s.origin, ...(s.by ? { by: s.by } : {}), groupId, bisect: { at, stage, ...(test ? { test: true } : {}), ...(s.only ? { only: s.only } : {}) } };
    const unmet = cantRun(c, input, p);
    if (unmet) throw new ApiError(422, unmet.error);
    if (!this.machines(p).length) {
      const old = test ? this.machines({ ...p, bisect: undefined }).map((w) => w.info.workerId) : [];
      throw new ApiError(422, old.length ? `${old.join(" and ")} ${old.length > 1 ? "run" : "runs"} an older Maison that doesn't say which tests passed: update ${old.length > 1 ? "them" : "it"}` : c.sdkLack(p as Job, s.os) ? `no ${s.os} machine has ${c.sdkLack(p as Job, s.os)}` : `no ${s.os} machine can run ${p.type}/${p.action}`);
    }
    return p;
  }

  /** Queue `n` runs of each commit; one that no job can be made for can't be tested. */
  private async queue(groupId: string, s: State, commits: Commit[], runs: { at: number; n: number; worker?: string }[], stage: BisectJob["stage"]) {
    const jobs: SubmitParams[] = [];
    for (const { at, n, worker } of runs) {
      try {
        const p = await this.params(groupId, s, commits, at, stage, worker);
        jobs.push(...Array.from({ length: n }, () => p));
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        s.refused.push({ at, why: e.message });
      }
    }
    // Cancelled while they were being made; or more results came in.
    const now = this.load(groupId)?.s;
    if (!now || now.end) return;
    s.results = { ...now.results, ...s.results };
    this.save(groupId, s);
    if (!jobs.length) return void this.again.add(groupId);
    try {
      this.c.submitJobs(jobs);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      this.end(groupId, s, { state: "error", headline: `the search for what broke ${s.label} stopped`, lines: [`it stopped: ${e.message}`] });
    }
  }

  /** A machine's result for one of its jobs, before the names of the tests are taken out of it. */
  result(job: Job, r: { status: JobStatus; exitCode: number | null; summary: JobSummary }) {
    const b = this.load(job.groupId!);
    if (!b || b.s.end) return;
    b.s.results[job.id] = this.read(b.s, r);
    this.save(job.groupId!, b.s);
  }

  private read(s: State, r: { status: JobStatus; exitCode: number | null; summary: JobSummary }): Result {
    const lost = r.status !== "timeout" && (r.exitCode === null || !["passed", "failed"].includes(r.status));
    const is = "test" in s.want ? matcherIn(s.want.test, r.summary) : undefined;
    const tests = is && (r.summary.outcomes?.failed ?? r.summary.failures.flatMap((f) => f.id ?? [])).filter(is).slice(0, 20);
    return { ...judge(s.want, r), ...(lost ? { lost: true as const } : {}), ...(tests?.length ? { tests } : {}) };
  }

  // ---------------- going on ----------------

  private advance(groupId: string) {
    if (this.busy.has(groupId)) return void this.again.add(groupId);
    this.busy.add(groupId);
    this.again.delete(groupId);
    this.step(groupId)
      .catch((e) => log.warn(`bisect ${groupId}: ${e.message}`))
      .finally(() => {
        this.busy.delete(groupId);
        if (this.again.has(groupId)) this.advance(groupId);
      });
  }

  /** What the runs of one commit say together; `open`: some still run; `need`: runs that are missing. */
  private verdict(s: State, jobs: Job[], at: number, stage: BisectJob["stage"], runs = s.runs) {
    const mine = jobs.filter((j) => j.bisect!.at === at && j.bisect!.stage === stage && !s.dropped.includes(j.id));
    const open = mine.filter((j) => !s.results[j.id]);
    const done = mine.flatMap((j) => s.results[j.id] ?? []);
    const real = done.filter((r) => !r.lost);
    const [passed, failed] = [real.filter((r) => r.is === "passed").length, real.filter((r) => r.is === "failed").length];
    const refused = stage === "search" ? s.refused.find((r) => r.at === at) : undefined;
    const lost = done.length - real.length;
    const unknown = refused ?? real.find((r) => r.is === "unknown") ?? (lost > 1 ? done.find((r) => r.lost) : undefined);
    const is: Known | undefined = failed ? "failed" : passed >= runs ? "passed" : unknown && !open.length ? "unknown" : undefined;
    return { is, why: unknown?.why, open, passed, failed, lost, need: is || open.length ? 0 : runs - passed };
  }

  private async step(groupId: string) {
    const c = this.c;
    const b = this.load(groupId);
    if (!b || b.s.end) return;
    const { s, commits } = b;
    const jobs = c.groupJobs(groupId).filter((j) => j.bisect);
    if (!jobs.length) return;
    const last = commits.length - 1;
    // Ended without a machine's result: cancelled by hand, or no machine for it.
    for (const j of jobs) if (!s.results[j.id] && TERMINAL.includes(j.status)) s.results[j.id] = this.read(s, { status: j.status, exitCode: j.exitCode ?? null, summary: j.summary ?? { failures: [], errors: [j.error ?? j.status], steps: [] } });
    this.save(groupId, s);
    const drop = (js: Job[]) => {
      s.dropped.push(...js.map((j) => j.id));
      this.save(groupId, s);
      for (const j of js) if (!s.results[j.id]) c.cancelJob(j.id, "not needed for the search any more");
    };
    const at = (i: number) => this.verdict(s, jobs, i, "search");
    const queue = (runs: { at: number; n: number; worker?: string }[], stage: BisectJob["stage"] = "search") => this.queue(groupId, s, commits, runs, stage);

    // Both ends first.
    const [bad, good] = [at(last), at(0)];
    if (s.only && (bad.is === "unknown" || bad.is === "passed" || good.is === "unknown" || good.is === "failed")) {
      // The test isn't in what was thought to be its class, file or package, or needs the others to pass or to fail.
      drop(jobs);
      s.only = undefined;
      s.refused = [];
      return queue([{ at: last, n: s.runs, worker: this.free(s, s.machine) }, { at: 0, n: s.runs }]);
    }
    const [B, G] = [this.name(s, commits, last), short(commits[0]!.sha)];
    if (bad.is === "passed") return this.end(groupId, s, { state: "error", headline: `${s.label} passes now`, lines: [`it passes now at ${B}${s.runs > 1 ? ` (${s.runs} runs)` : ""}: there is nothing to look for`, ...(s.runs > 1 ? [] : ["if it fails only now and then, add --runs 10"])] });
    if (bad.is === "unknown") return this.end(groupId, s, { state: "error", headline: `${s.label} can't be tested`, lines: [`${B} can't be tested: ${bad.why}`] });
    if (bad.is === "failed" && "test" in s.want && !s.want.test.includes("\t")) {
      // Named by hand: which of the tests it is, now that one run has named them all.
      const ids = [...new Set(jobs.flatMap((j) => (j.bisect!.at === last ? (s.results[j.id]?.tests ?? []) : [])).map((id) => this.whole(id, "test" in s.want ? s.want.test : "")))];
      if (ids.length > 1) return this.end(groupId, s, { state: "error", headline: `${s.label} is the name of ${ids.length} tests`, lines: [`${s.label} is the name of ${ids.length} tests that fail: name one of them`, ...ids.slice(0, 10).map((id) => `  ${id.replace("\t", " ").trim()}`)] });
      if (ids[0]?.includes("\t")) {
        s.want = { ...s.want, test: ids[0] };
        s.label = named(ids[0]);
        s.only = this.unitsOf(s, commits);
      }
    }
    if (bad.is === "failed" && good.is === "failed") return this.end(groupId, s, { state: "error", headline: `${s.label} fails at ${G} too`, lines: [`it fails at ${G} too: name an earlier commit where it worked (--good)`] });
    if (good.is === "unknown") return this.end(groupId, s, { state: "error", headline: `${s.label} can't be tested at ${G}`, lines: [`${G} can't be tested: ${good.why}`, "name another commit where it worked (--good)"] });
    if (bad.is !== "failed" || good.is !== "passed") {
      const missing = [{ at: last, n: bad.need, worker: bad.lost ? undefined : this.free(s, s.machine) }, { at: 0, n: good.need }].filter((x) => x.n);
      return missing.length ? queue(missing) : undefined;
    }

    // Between them.
    const known = new Map<number, Known>();
    for (const i of new Set([...jobs.map((j) => j.bisect!.at), ...s.refused.map((r) => r.at)])) {
      const is = at(i).is;
      if (is) known.set(i, is);
    }
    const [lo, hi] = range(commits.length, known);
    const inside = [...known].filter(([i, k]) => i > lo && i < hi && k === "unknown").length;
    const open = jobs.filter((j) => j.bisect!.stage === "search" && !s.results[j.id] && !s.dropped.includes(j.id));
    // A commit outside what is still in question, or one that has failed once already.
    const idle = open.filter((j) => j.bisect!.at <= lo || j.bisect!.at >= hi);
    if (idle.length) drop(idle);
    const a = answer(commits.length, known, inside);
    if (!a) {
      if (open.length > idle.length) return;
      const next = nextCommits(commits.length, known, this.atOnce(s, jobs[0]!));
      s.rounds++;
      return queue(next.map((i) => ({ at: i, n: at(i).need || s.runs })));
    }
    if ("between" in a) return this.end(groupId, s, this.fewLeft(s, commits, a.between, known, at));

    // To be sure: both again, each from a clean checkout, on one machine.
    const f = a.found;
    const n = s.runs > 1 ? s.runs : SURE;
    const [mine, parent] = [this.verdict(s, jobs, f, "sure", n), this.verdict(s, jobs, f - 1, "sure", n)];
    const started = mine.passed + mine.failed + parent.passed + parent.failed + mine.lost + parent.lost + mine.open.length + parent.open.length > 0;
    if (!started && !s.refused.some((r) => r.at === f)) {
      const ran = jobs.filter((j) => j.workerId && (j.bisect!.at === f || j.bisect!.at === f - 1)).map((j) => j.workerId!);
      s.sureOn = [...(s.moved ? [] : [s.machine]), ...ran, ...this.machines(jobs[0] as SubmitParams & Job).map((w) => w.info.workerId)].find((w) => w && w !== s.sureOn && this.free(s, w)) ?? s.sureOn;
      return queue([{ at: f, n, worker: s.sureOn }, { at: f - 1, n, worker: s.sureOn }], "sure");
    }
    if (mine.open.length || parent.open.length) return;
    if (mine.lost + parent.lost && !s.moved) {
      // The machine went away: once more, on another.
      s.moved = true;
      drop(jobs.filter((j) => j.bisect!.stage === "sure"));
      this.again.add(groupId);
      return;
    }
    return this.end(groupId, s, this.found(s, commits, f, mine, parent, known.size - 1, [...new Set(jobs.filter((j) => j.bisect!.stage === "sure" && j.workerId && !s.dropped.includes(j.id)).map((j) => j.workerId!))].join(" and ")));
  }

  /** Commits to test at the same time: one on each machine of the system, or two on the only one if it takes several jobs. */
  private atOnce(s: State, j: Job): number {
    const on = this.machines({ ...j, requirements: { ...j.requirements, workerId: s.input.requirements?.workerId } } as SubmitParams).filter((w) => w.status === "online" && w.healthy);
    return on.length === 1 && on[0]!.info.maxConcurrentJobs > 1 ? 2 : Math.max(1, on.length);
  }

  /** A cancelled one ends here, also between two rounds. Whether there was one to end. */
  cancel(groupId: string): boolean {
    const b = this.load(groupId);
    if (!b || b.s.end) return false;
    this.end(groupId, b.s, { state: "cancelled", headline: `the search for what broke ${b.s.label} was cancelled`, lines: ["cancelled"] });
    return true;
  }

  private end(groupId: string, s: State, end: End) {
    s.end = end;
    this.save(groupId, s);
    log.info(`bisect ${groupId}: ${end.headline}`);
    const jobs = this.c.groupJobs(groupId);
    if (end.state === "cancelled") return; // (Coordinator.cancelGroup cancels them)
    for (const j of jobs) if (!TERMINAL.includes(j.status)) this.c.cancelJob(j.id, "the search is over");
    // For the tray icons and those waiting: it's over a moment after its last job, whose own message was too early.
    const last = jobs.at(-1);
    if (last) this.c.changes.emit("finished", last.id);
  }

  // ---------------- what it says ----------------

  private name(s: State, commits: Commit[], i: number): string {
    return s.dirty && i === commits.length - 1 ? `${short(commits.at(-1)!.parents[0]!)} with your uncommitted changes` : short(commits[i]!.sha);
  }
  /** `c4d5e6f "Tackles use leverage" (24 December)` */
  private title(s: State, commits: Commit[], i: number): string {
    if (s.dirty && i === commits.length - 1) return "your uncommitted changes";
    const { sha, subject, date } = commits[i]!;
    const d = new Date(date);
    const when = Number.isNaN(+d) ? "" : ` (${d.toLocaleDateString("en-GB", { day: "numeric", month: "long", ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) })})`;
    return `${short(sha)} "${subject.length > 100 ? `${subject.slice(0, 99)}…` : subject}"${when}`;
  }

  private found(s: State, commits: Commit[], f: number, mine: { passed: number; failed: number }, parent: { passed: number; failed: number }, tested: number, where: string): End {
    const [m, p] = [mine.passed + mine.failed, parent.passed + parent.failed];
    const mineOf = s.dirty && f === commits.length - 1 ? "with them it" : this.name(s, commits, f);
    const theirs = s.dirty && f === commits.length - 1 ? short(commits[f - 1]!.sha) : `its parent ${short(commits[f - 1]!.sha)}`;
    const how = `tested ${tested} of ${count(commits.length - 1)}${s.rounds ? ` in ${count(s.rounds, "round")}` : ""}`;
    if (!m || !p) return { state: "failed", headline: `${s.label}: probably ${this.title(s, commits, f)}`, lines: [`probably broken by ${this.title(s, commits, f)}`, "  no machine could run it again to be sure", `  ${how}`] };
    const steady = s.runs > 1 ? mine.failed > 0 && !parent.failed : !mine.passed && !parent.failed;
    if (!steady) {
      const odd = parent.failed ? `${short(commits[f - 1]!.sha)} failed ${parent.failed} of ${p} runs` : `${mineOf} failed ${mine.failed} of ${m} runs`;
      return { state: "failed", headline: `${s.label} is unsteady: no commit found`, lines: [`unsteady: ${odd}; try --runs ${Math.max(10, s.runs * 3)}`, `  the search had come to ${this.title(s, commits, f)}`, `  ${how}`] };
    }
    const both = s.runs > 1 ? `${theirs} failed 0 of ${p} runs, ${mineOf} failed ${mine.failed} of ${m}` : `${theirs} passed ${parent.passed} of ${p} runs, ${mineOf} failed ${mine.failed} of ${m}`;
    const parents = commits[f]!.parents;
    const start = parents.length > 1 ? this.c.store.gitNow(s.repo, ["merge-base", parents[0]!, parents[1]!]) : undefined;
    const what = "test" in s.want ? ` --test ${/^[\w.:/+-]+$/.test(s.label) ? s.label : JSON.stringify(s.label)}` : s.input.command ? ` --command ${JSON.stringify(s.input.command)}` : "";
    return {
      state: "passed",
      headline: `${s.label} was broken by ${this.title(s, commits, f)}`,
      lines: [
        `broken by ${this.title(s, commits, f)}`,
        `  ${both}, both on ${where}`,
        ...(start ? ["  it's a merge; to look inside it:", `  git switch --detach ${short(parents[1]!)}`, `  maison bisect --good ${short(start)} --os ${s.os}${what}`] : []),
        `  ${how}`,
      ],
    };
  }

  private fewLeft(s: State, commits: Commit[], [good, bad]: [number, number], known: Map<number, Known>, at: (i: number) => { why?: string }): End {
    const all = Array.from({ length: bad - good }, (_, k) => good + 1 + k);
    const cant = all.filter((i) => known.get(i) === "unknown");
    const whys = [...new Set(cant.map((i) => at(i).why ?? ""))].filter(Boolean);
    const untried = all.length - cant.length - 1;
    return {
      state: "failed",
      headline: `${s.label} was broken by one of ${count(all.length)}`,
      lines: [
        `broken by one of these ${count(all.length)}; ${cant.length} of them can't be tested${whys.length ? ` (${whys.slice(0, 2).join("; ").slice(0, 200)})` : ""}${untried ? `, and it stopped there` : ""}:`,
        ...all.slice(0, 10).map((i) => `  ${this.title(s, commits, i)}${known.get(i) === "unknown" ? ", can't be tested" : ""}`),
        ...(all.length > 10 ? [`  (+${all.length - 10} more, up to ${this.title(s, commits, bad)})`] : []),
      ],
    };
  }

  state(groupId: string): "running" | End["state"] {
    return this.load(groupId)?.s.end?.state ?? "running";
  }

  /** What it's about, for the lists and the pages. */
  about(groupId: string): { label: string; os: string; says?: string } | undefined {
    const s = this.load(groupId)?.s;
    return s && { label: s.label, os: s.os, ...(s.end ? { says: s.end.headline } : {}) };
  }

  view(groupId: string, jobs: Job[]) {
    const views = jobs.map((j) => jobView(this.c, j));
    const b = this.load(groupId);
    if (!b) return { groupId, kind: "bisect" as const, jobs: views, commits: [], done: true, text: `group ${groupId}: a search for a commit that isn't kept any more` };
    const { s, commits } = b;
    const last = commits.length - 1;
    const mine = (i: number) => jobs.filter((j) => j.bisect!.at === i && !(s.dropped.includes(j.id) && !s.results[j.id]));
    const known = new Map<number, Known>();
    const rows = commits.map((x, i) => {
      const js = mine(i);
      const v = js.length || s.refused.some((r) => r.at === i) ? this.verdict(s, jobs, i, "search") : undefined;
      if (v?.is) known.set(i, v.is);
      const running = js.some((j) => !TERMINAL.includes(j.status));
      return { sha: x.sha || s.code, subject: x.sha ? x.subject : "Your uncommitted changes", date: x.date, state: running ? "running" : (v?.is ?? "waiting"), ...(v?.is === "unknown" && v.why ? { why: v.why } : {}), jobs: js.map((j) => j.id) };
    });
    const [lo, hi] = range(commits.length, known);
    for (const [i, r] of rows.entries()) if (r.state === "waiting" && (s.end || i < lo || i > hi)) r.state = "skipped";
    const over = (i: number) => ({ passed: " (passed)", failed: " (failed)", unknown: "" })[known.get(i) ?? "unknown"];
    const head = `${s.label} on ${s.os}: ${count(last)} from ${short(commits[0]!.sha)}${over(0)} to ${this.name(s, commits, last)}${over(last)}${s.notes.map((n) => `; ${n}`).join("")}`;
    const ends = known.get(0) === "passed" && known.get(last) === "failed";
    const now = !ends
      ? "  checking both ends first"
      : jobs.some((j) => j.bisect!.stage === "sure" && !s.dropped.includes(j.id))
        ? `  probably ${this.title(s, commits, hi)}; running it and its parent again to be sure`
        : `  round ${s.rounds || 1}: ${count(hi - lo)} left in question`;
    // A long history: those that were tested, and those still in question.
    const shown = rows.length > 300 ? rows.filter((r, i) => r.jobs.length || (!s.end && i >= lo && i <= hi)).slice(0, 300) : rows;
    return { groupId, kind: "bisect" as const, jobs: views, commits: shown, total: last, label: s.label, os: s.os, done: !!s.end, verdict: s.end?.state ?? "running", ...(s.end ? { headline: s.end.headline } : {}), text: [s.end ? head : `running: ${head}`, ...(s.end?.lines ?? [now])].join("\n").slice(0, 2000) };
  }

  /** With the jobs it is made of. */
  forget() {
    this.c.db.prepare("DELETE FROM bisects WHERE ended=1 AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.group_id = bisects.group_id)").run();
  }
}
