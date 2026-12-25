// Scheduled and triggered jobs. Definitions and their history live in the database (schedules,
// schedule_runs). Every TICK_MS the coordinator looks at each enabled schedule: is it due (its cron time came, its
// polled branch has a new commit, its webhook was called), may it start now (quiet hours; the machines it needs not
// busy with other programs past the placement rules' back-off threshold; "only when idle": nobody at them), and if
// so it submits the job as its own, on the schedule's source: the latest snapshot pushed for a repository, or a
// branch fetched from a remote the owner trusts. A run that may not start is deferred and tried again each tick,
// until deferMaxMin, then recorded as skipped with why. Every outcome is a row in schedule_runs; the jobs' results
// come from the jobs themselves.
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import type { Db } from "./sqlite.js";
import { REDACTED, ScheduleDef, inQuietHours, nextCron, stopChild, verdictOf, type SubmitInput } from "@maison/shared";
import { groupState, groupView, jobView, type Coordinator, type LiveWorker } from "./core.js";
import { resolveSubmit, submitResolved, withRepoItems } from "./api.js";
import { repoTrusted } from "./sandbox.js";
import { log } from "./log.js";

export const TICK_MS = 30_000;

type Row = { name: string; def_json: string; created_at: number; created_by: string; next_at: number | null; last_sha: string | null; polled_at: number | null; pending_json: string | null };
/** A run waiting for its chance: when it fell due, why (a cron time, a commit, a webhook), and why it waits. */
type Pending = { dueAt: number; cause: string; sha?: string; reason?: string; deferredRow?: number; /** Fetches that failed, and when to try again. */ tries?: number; retryAt?: number };
export type RunRow = { id: number; name: string; due_at: number; at: number; outcome: "submitted" | "deferred" | "skipped" | "error"; reason: string | null; cause: string; sha: string | null; job_id: string | null; group_id: string | null };

/** A schedule that uses a secret is the owner's (see put), and so are its jobs. */
/** A branch that can't be fetched is tried this often, a minute apart. */
const FETCH_TRIES = 3;
const OWNERS = { id: "schedule", owner: true };

export class ScheduleError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

class FetchError extends Error {}

export class Schedules {
  /** For tests: the clock. */
  now = () => Date.now();
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(
    private c: Coordinator,
    private db: Db,
    /** The coordinator's own quiet hours (scheduling.quietHours). */
    private global: () => { quietHours?: string } = () => ({}),
  ) {}

  start(): void {
    this.timer ??= setInterval(() => void this.tick().catch((e) => log.warn(`schedules: ${e.message}`)), TICK_MS);
    this.timer.unref();
  }
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  // ---- definitions ---------------------------------------------------------------------------------------------

  list(): { def: ScheduleDef; createdBy: string; createdAt: number; nextAt?: number; pending?: Pending; lastSha?: string }[] {
    return (this.db.prepare("SELECT * FROM schedules ORDER BY name").all() as Row[]).map((r) => ({
      def: JSON.parse(r.def_json),
      createdBy: r.created_by,
      createdAt: r.created_at,
      ...(r.next_at ? { nextAt: r.next_at } : {}),
      ...(r.pending_json ? { pending: JSON.parse(r.pending_json) } : {}),
      ...(r.last_sha ? { lastSha: r.last_sha } : {}),
    }));
  }

  get(name: string) {
    return this.list().find((s) => s.def.name === name);
  }

  /**
   * Add or replace a schedule (checked now: its cron, its source's trust and secret, what it runs). Only the owner
   * makes or changes one that uses a secret: a secret is bound to a repository's name, and whoever writes the schedule
   * picks the name, the address the secret is sent to, and the command that gets it. The same for one with an address:
   * the coordinator fetches it with its own user's sign-ins, or from a folder of its own.
   */
  put(input: unknown, by: string, owner = false): ScheduleDef {
    const parsed = ScheduleDef.safeParse(input);
    if (!parsed.success) throw new ScheduleError(400, parsed.error.issues.map((i) => `${i.path.join(".") || "schedule"}: ${i.message}`).join("; "));
    const def = parsed.data;
    if (!owner && (def.source.secret || def.job.requirements?.secrets?.length)) throw new ScheduleError(403, "only the owner adds or changes a schedule that uses a secret: use an owner's key, or leave the secret out");
    if (!owner && def.source.url) throw new ScheduleError(403, "only the owner adds or changes a schedule that fetches a git address: use an owner's key, or run what was pushed (source.repo)");
    if (def.when.cron) {
      try {
        if (nextCron(def.when.cron, this.now()) === undefined) throw new Error("cron: it never comes");
      } catch (e) {
        throw new ScheduleError(400, (e as Error).message);
      }
    }
    if ((def.when.pollMin || def.when.webhook) && !def.source.url && def.when.pollMin) throw new ScheduleError(400, "pollMin watches a remote branch: give source.url");
    if (def.source.url) {
      const repo = this.repoOf(def);
      // Triggers and fetched sources run code from elsewhere: only from repositories the owner marked trusted.
      if (!repoTrusted(this.c.options.sandbox, repo)) throw new ScheduleError(403, `repository ${repo} isn't among the trusted ones (sandbox.trustedRepos in the settings): a schedule fetches and runs it only once it is`);
      if (def.source.secret) {
        const why = this.c.secrets?.refuse([def.source.secret], { repo, by: OWNERS });
        if (!this.c.secrets) throw new ScheduleError(400, "this coordinator keeps no secrets (started without its config folder)");
        if (why) throw new ScheduleError(403, why);
      }
    }
    if (def.job.agent || def.job.flow) throw new ScheduleError(400, "a schedule runs builds, tests and plugins, not agents");
    const old = this.db.prepare("SELECT * FROM schedules WHERE name=?").get(def.name) as Row | undefined;
    if (old) this.dropPending(old, "the schedule was changed");
    const nextAt = def.when.cron ? (nextCron(def.when.cron, this.now()) ?? null) : null;
    this.db
      .prepare("INSERT INTO schedules (name, def_json, created_at, created_by, next_at, last_sha, polled_at, pending_json) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL) ON CONFLICT(name) DO UPDATE SET def_json=excluded.def_json, next_at=excluded.next_at, pending_json=NULL")
      .run(def.name, JSON.stringify(def), old?.created_at ?? this.now(), old?.created_by ?? by, nextAt, old?.last_sha ?? null);
    log.info(`schedule ${def.name} ${old ? "changed" : "added"} by ${by}${nextAt ? `; next ${new Date(nextAt).toISOString()}` : ""}`);
    return def;
  }

  remove(name: string): boolean {
    const old = this.db.prepare("SELECT * FROM schedules WHERE name=?").get(name) as Row | undefined;
    if (old) this.dropPending(old, "the schedule was removed");
    const n = this.db.prepare("DELETE FROM schedules WHERE name=?").run(name).changes;
    if (n) log.info(`schedule ${name} removed`);
    return n > 0;
  }

  runs(name?: string, limit = 50): RunRow[] {
    return (name ? this.db.prepare("SELECT * FROM schedule_runs WHERE name=? ORDER BY id DESC LIMIT ?").all(name, limit) : this.db.prepare("SELECT * FROM schedule_runs ORDER BY id DESC LIMIT ?").all(limit)) as RunRow[];
  }

  /** A run's row with its job's or group's result now. Once that is a minute old it no longer changes, and is kept. */
  runView(r: RunRow): ReturnType<Schedules["viewOfRun"]> {
    const had = this.over.get(r.id);
    if (had) return had;
    const v = this.viewOfRun(r);
    const last = r.group_id || r.job_id ? (this.db.prepare("SELECT MAX(finished_at) at FROM jobs WHERE group_id=? OR id=?").get(r.group_id, r.job_id) as { at: number | null }).at : null;
    if (last && Date.now() - last > 60_000 && v.result && !["queued", "running"].includes(v.result)) {
      if (this.over.size >= 2000) this.over.delete(this.over.keys().next().value!);
      this.over.set(r.id, v);
    }
    return v;
  }
  private over = new Map<number, ReturnType<Schedules["viewOfRun"]>>();
  private viewOfRun(r: RunRow) {
    let result: { status: string; text?: string } | undefined;
    try {
      if (r.group_id) {
        result = { status: verdictOf(groupState(this.c, this.c.groupJobs(r.group_id))) };
      } else if (r.job_id) {
        const j = this.c.getJob(r.job_id);
        if (j) result = { status: (jobView(this.c, j) as any).status };
      }
    } catch {
      result = { status: "gone" };
    }
    return { id: r.id, schedule: r.name, dueAt: new Date(r.due_at).toISOString(), at: new Date(r.at).toISOString(), outcome: r.outcome, cause: r.cause, ...(r.reason ? { reason: r.reason } : {}), ...(r.sha ? { sha: r.sha } : {}), ...(r.job_id ? { jobId: r.job_id } : {}), ...(r.group_id ? { groupId: r.group_id } : {}), ...(result ? { result: result.status } : {}), ...(result && ["failed", "error", "timeout"].includes(result.status) ? { why: this.whyFailed(r) } : {}) };
  }

  // ---- running -------------------------------------------------------------------------------------------------

  /** Run it now (or check its branch first, for a webhook on a url source); returns the run row. */
  async fire(name: string, cause: string): Promise<ReturnType<Schedules["runView"]> | { waiting: string }> {
    const row = this.db.prepare("SELECT * FROM schedules WHERE name=?").get(name) as Row | undefined;
    if (!row) throw new ScheduleError(404, `no schedule ${name}`);
    const def: ScheduleDef = JSON.parse(row.def_json);
    if (!def.enabled) throw new ScheduleError(409, `schedule ${name} is turned off: turn it on to run it`);
    let sha: string | undefined;
    if (def.source.url && cause === "webhook") {
      sha = await this.remoteHead(def);
      if (sha === row.last_sha) return { waiting: `no new commit on ${def.source.branch ?? "main"} (still ${sha.slice(0, 12)})` };
    }
    this.dropPending(this.db.prepare("SELECT * FROM schedules WHERE name=?").get(name) as Row, `started again (${cause})`);
    const before = this.runs(name, 1)[0]?.id ?? 0;
    this.setPending(name, { dueAt: this.now(), cause, ...(sha ? { sha } : {}) });
    await this.tick(name);
    const last = this.runs(name, 1)[0];
    // Never an earlier run: whoever asked would take its verdict for this one's.
    return last && last.id > before ? this.runView(last) : { waiting: "another schedule is being started; this one follows within a minute" };
  }

  /** Look at every enabled schedule (or one): due ones start, or wait with why. */
  async tick(only?: string): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const { name } of this.db.prepare("SELECT name FROM schedules").all() as Row[]) {
        if (only && name !== only) continue;
        // As it is now: another one's fetch may have taken a while.
        const r = this.db.prepare("SELECT * FROM schedules WHERE name=?").get(name) as Row | undefined;
        if (!r) continue;
        const def: ScheduleDef = JSON.parse(r.def_json);
        if (!def.enabled) continue;
        try {
          await this.one(r, def);
        } catch (e) {
          log.warn(`schedule ${def.name}: ${(e as Error).message}`);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async one(r: Row, def: ScheduleDef): Promise<void> {
    const now = this.now();
    let pending: Pending | undefined = r.pending_json ? JSON.parse(r.pending_json) : undefined;
    // Due by the clock: the cron time passed (one run however many were missed while the coordinator was down).
    if (def.when.cron && r.next_at && r.next_at <= now) {
      const next = nextCron(def.when.cron, now) ?? null;
      this.db.prepare("UPDATE schedules SET next_at=? WHERE name=?").run(next, def.name);
      if (!pending) pending = { dueAt: r.next_at, cause: "cron" };
    }
    // Due by a commit: poll the branch.
    if (def.when.pollMin && def.source.url && (!r.polled_at || now - r.polled_at >= def.when.pollMin * 60_000)) {
      this.db.prepare("UPDATE schedules SET polled_at=? WHERE name=?").run(now, def.name);
      try {
        const sha = await this.remoteHead(def);
        if (sha !== r.last_sha && !pending) pending = { dueAt: now, cause: `commit ${sha.slice(0, 12)}`, sha };
      } catch (e) {
        this.record(def.name, { dueAt: now, cause: "poll" }, "error", (e as Error).message);
      }
    }
    if (!pending) return;
    // Two webhooks for one commit.
    if (pending.cause === "webhook" && pending.sha && pending.sha === r.last_sha) {
      this.dropPending(r, `${pending.sha.slice(0, 12)} has run already`);
      this.setPending(def.name, undefined);
      return;
    }
    this.setPending(def.name, pending);
    if (pending.retryAt && now < pending.retryAt) return;
    // May it start now?
    const wait = this.whyWait(def, now);
    if (wait) {
      if (now - pending.dueAt >= def.rules.deferMaxMin * 60_000) {
        this.record(def.name, pending, "skipped", `still waiting after ${def.rules.deferMaxMin} min: ${wait}`, undefined, pending.deferredRow);
        this.setPending(def.name, undefined);
        return;
      }
      // A new row and a log line when what it waits for changes, not each time the figures in it do.
      const gist = (x?: string) => x?.replace(/\d+(\.\d+)?/g, "#");
      if (gist(pending.reason) !== gist(wait)) {
        // One "deferred" row per run, updated while the reason changes.
        pending.deferredRow = this.record(def.name, pending, "deferred", wait, undefined, pending.deferredRow);
        pending.reason = wait;
        this.setPending(def.name, pending);
        log.info(`schedule ${def.name}: deferred (${wait})`);
      }
      return;
    }
    // Noted until its job is there: a coordinator that stops during the fetch starts it when it is back. One that was
    // asked for meanwhile stays.
    const noted = JSON.stringify(pending);
    const settled = () => this.db.prepare("UPDATE schedules SET pending_json=NULL WHERE name=? AND pending_json=?").run(def.name, noted);
    try {
      const { bundleId, sha, skipped } = await this.snapshot(def, pending.sha);
      const input = { ...def.job, bundleId } as SubmitInput;
      const resolved = await withRepoItems(this.c, input);
      const view = submitResolved(this.c, resolved, { ...resolveSubmit(this.c, resolved, OWNERS), by: OWNERS });
      this.db.prepare("UPDATE schedules SET last_sha=? WHERE name=?").run(sha, def.name);
      const ids = view.groupId ? { groupId: view.groupId as string } : { jobId: view.jobId as string };
      settled();
      this.record(def.name, { ...pending, sha }, "submitted", [pending.reason && !pending.tries && `waited: ${pending.reason}`, skipped].filter(Boolean).join("; ") || null, ids, pending.deferredRow);
      log.info(`schedule ${def.name}: ${pending.cause}: submitted ${ids.groupId ?? ids.jobId} on ${sha.slice(0, 12)}`);
    } catch (e) {
      const tries = (pending.tries ?? 0) + 1;
      const still = this.db.prepare("SELECT 1 FROM schedules WHERE name=? AND pending_json=?").get(def.name, noted);
      if (e instanceof FetchError && tries < FETCH_TRIES && still) {
        const reason = `${e.message}; try ${tries + 1} of ${FETCH_TRIES} in a minute`;
        const again: Pending = { ...pending, tries, retryAt: this.now() + 60_000, reason, deferredRow: this.record(def.name, pending, "deferred", reason, undefined, pending.deferredRow) };
        this.db.prepare("UPDATE schedules SET pending_json=? WHERE name=? AND pending_json=?").run(JSON.stringify(again), def.name, noted);
        log.warn(`schedule ${def.name}: ${reason}`);
        return;
      }
      this.record(def.name, pending, "error", (e as any).message ?? String(e), undefined, pending.deferredRow);
      settled();
      log.warn(`schedule ${def.name}: could not submit: ${(e as Error).message}`);
    }
  }

  /**
   * Why the run may not start now, or undefined: quiet hours; or, for each OS it needs (an all-OS run) or for the
   * job, no machine able to run it that is online, calm (not over the back-off threshold) and, with onlyWhenIdle,
   * unused for that long. Says what each able machine is doing.
   */
  whyWait(def: ScheduleDef, now = this.now()): string | undefined {
    for (const w of [def.rules.quietHours, this.global().quietHours]) {
      const q = inQuietHours(w, now);
      if (q.quiet) return `quiet hours ${w} (until ${new Date(q.until!).toTimeString().slice(0, 5)})`;
    }
    const minIdle = def.rules.onlyWhenIdle;
    const state = (w: LiveWorker): string | undefined => {
      if (w.status !== "online") return "offline";
      if (w.busy) return [w.busy.cpu, w.busy.gpu, w.busy.user].filter(Boolean).join("; ");
      if (minIdle && w.presence) {
        // The reading's age in real time (the heartbeat's clock), whatever clock the schedule keeps.
        const idle = w.presence.idleSec + Math.max(0, Math.floor((Date.now() - w.presence.at) / 1000));
        if (idle < minIdle * 60) return `in use (last input ${Math.round(idle / 60)} min ago, waiting for ${minIdle} min)`;
      }
      return undefined;
    };
    const probe = { ...(def.job as any), type: def.job.plugin ? "plugin" : def.job.type, action: def.job.plugin ?? def.job.action, repoName: this.repoOf(def), requirements: def.job.requirements ?? {} } as any;
    const groups: [string, LiveWorker[]][] = [];
    if (def.job.allOs) {
      const fams = new Set([...this.c.workers.values()].map((w) => w.info.os.family).filter((f) => f !== "other" && (!def.job.requirements?.os || def.job.requirements.os === f)));
      for (const f of [...fams].sort()) groups.push([f, this.able({ ...probe, requirements: { ...probe.requirements, os: f } })]);
    } else groups.push(["", this.able(probe)]);
    const waits: string[] = [];
    for (const [f, able] of groups) {
      if (!able.length) continue; // nothing could run it there anyway: the submission says so
      if (able.some((w) => !state(w))) continue;
      waits.push(`${f ? `${f}: ` : ""}${able.map((w) => `${w.info.workerId} ${state(w)}`).join(", ")}`);
    }
    return waits.length ? waits.join("; ") : undefined;
  }

  private able(probe: any): LiveWorker[] {
    try {
      return this.c.workersFor(probe);
    } catch {
      return [];
    }
  }

  // ---- sources -------------------------------------------------------------------------------------------------

  /** The repository name a schedule's snapshot is stored under. */
  repoOf(def: ScheduleDef): string {
    if (def.source.repo) return def.source.repo;
    return (def.source.url ?? "repo").replace(/[\\/]+$/, "").split(/[\\/:]/).pop()!.replace(/\.git$/, "") || "repo";
  }

  /** Why the key that pushed (its id, "owner", or "" when nobody noted it) couldn't run this schedule's job itself; set by the server. */
  refusesPusher?: (sender: string, def: ScheduleDef) => string | undefined;

  /**
   * A snapshot to run on: the remote branch fetched now, or for a repository the latest push. Not one from a key that
   * couldn't run this job itself: its code would get the schedule's secrets, and run outside the key's sandbox.
   */
  private async snapshot(def: ScheduleDef, sha?: string): Promise<{ bundleId: string; sha: string; skipped?: string }> {
    const repo = this.repoOf(def);
    if (!def.source.url) {
      let skipped: string | undefined;
      for (const p of this.db.prepare("SELECT sender, head_sha FROM pushes WHERE repo_name=? ORDER BY at DESC").all(repo) as { sender: string; head_sha: string }[]) {
        const why = this.refusesPusher?.(p.sender, def);
        if (why) skipped ??= `not the newest push (${p.head_sha.slice(0, 12)}): ${why}`;
        else {
          const b = await this.c.registerHead(repo, p.head_sha);
          if (b) return { bundleId: b.id, sha: p.head_sha, ...(skipped ? { skipped } : {}) };
        }
      }
      throw new Error(`no snapshot of ${repo} on the coordinator${skipped ? ` that this schedule may run; ${skipped}` : ""}: push it once (maison push)`);
    }
    if (!repoTrusted(this.c.options.sandbox, repo)) throw new Error(`repository ${repo} is no longer among the trusted ones`);
    const head = await this.c.store.fetchRemote(repo, def.source.url, def.source.branch ?? "main", this.gitEnv(def, repo)).catch((e) => {
      throw new FetchError(e.message);
    });
    if (sha && head !== sha) log.info(`schedule ${def.name}: the branch moved on to ${head.slice(0, 12)} since ${sha.slice(0, 12)}; running the newer`);
    const id = crypto.randomBytes(12).toString("hex");
    this.c.addBundle({ id, repo_name: repo, head_sha: head, prereqs_json: "[]", size: 0, created_at: this.now() } as any);
    return { bundleId: id, sha: head };
  }

  remoteMs = 60_000;
  /** The branch's head on the remote (git ls-remote). */
  private remoteHead(def: ScheduleDef): Promise<string> {
    const branch = def.source.branch ?? "main";
    return new Promise((res, rej) => {
      const p = spawn("git", ["ls-remote", "--", def.source.url!, `refs/heads/${branch}`], { windowsHide: true, env: { ...process.env, ...this.gitEnv(def, this.repoOf(def)) } });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      // One remote that never answers must not hold up every schedule.
      const late = setTimeout(() => (stopChild(p), rej(new Error(`git ls-remote ${def.source.url} ${branch}: no answer within ${this.remoteMs / 1000} s`))), this.remoteMs);
      p.on("error", (e) => (clearTimeout(late), rej(e)));
      p.on("close", (code) => {
        clearTimeout(late);
        const sha = out.match(/^([0-9a-f]{40,64})\s/m)?.[1];
        if (code === 0 && sha) res(sha);
        else rej(new Error(`git ls-remote ${def.source.url} ${branch}: ${code === 0 ? "no such branch" : this.scrub(def, err.trim().split("\n").pop() ?? `exit ${code}`)}`));
      });
    });
  }

  /** An https token from the secret store, as an Authorization header git sends (never on a command line). */
  private gitEnv(def: ScheduleDef, repo: string): Record<string, string> {
    const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0", GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "60" };
    if (!def.source.secret || !this.c.secrets) return env;
    if (this.c.secrets.refuse([def.source.secret], { repo, by: OWNERS })) return env;
    const token = this.c.secrets.values([def.source.secret])[def.source.secret];
    if (!token) return env;
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    return { ...env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*", GIT_CONFIG_KEY_1: "http.extraHeader", GIT_CONFIG_VALUE_1: `Authorization: Basic ${basic}` };
  }

  private scrub(def: ScheduleDef, s: string): string {
    const t = def.source.secret && this.c.secrets?.values([def.source.secret])[def.source.secret];
    return t ? s.split(t).join(REDACTED) : s;
  }

  // ---- bookkeeping ---------------------------------------------------------------------------------------------

  /** A waiting run that won't start: its row, if it has one, says why. */
  private dropPending(r: Row, why: string) {
    const p: Pending | undefined = r.pending_json ? JSON.parse(r.pending_json) : undefined;
    if (p?.deferredRow) this.record(r.name, p, "skipped", why, undefined, p.deferredRow);
  }

  private setPending(name: string, p: Pending | undefined) {
    this.db.prepare("UPDATE schedules SET pending_json=? WHERE name=?").run(p ? JSON.stringify(p) : null, name);
  }

  /** Write (or update, for a deferred run that now starts or is given up) a run row; its id. */
  private record(name: string, p: Pending, outcome: RunRow["outcome"], reason: string | null, ids?: { jobId?: string; groupId?: string }, updateId?: number): number {
    const at = this.now();
    if (updateId) {
      this.db.prepare("UPDATE schedule_runs SET at=?, outcome=?, reason=?, sha=?, job_id=?, group_id=? WHERE id=?").run(at, outcome, reason, p.sha ?? null, ids?.jobId ?? null, ids?.groupId ?? null, updateId);
      return updateId;
    }
    return Number(
      this.db
        .prepare("INSERT INTO schedule_runs (name, due_at, at, outcome, reason, cause, sha, job_id, group_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(name, p.dueAt, at, outcome, reason, p.cause, p.sha ?? null, ids?.jobId ?? null, ids?.groupId ?? null).lastInsertRowid,
    );
  }

  /** What a failed run's job or group says first: its verdict, and its first failing test (for the digest). */
  private whyFailed(r: RunRow): string | undefined {
    try {
      if (r.group_id) {
        const text: string = (groupView(this.c, r.group_id) as any)?.text ?? "";
        const lines = text.split("\n");
        const verdict = lines[0]?.replace(/^failed: /, "");
        const test = lines.find((l) => /^\s+- /.test(l) || /^\s*✖ /.test(l))?.trim().replace(/^(- |✖ )/, "");
        return [verdict, test && `first failure: ${test}`].filter(Boolean).join("; ").slice(0, 400) || undefined;
      }
      const j = r.job_id ? this.c.getJob(r.job_id) : undefined;
      if (!j) return undefined;
      const v = jobView(this.c, j) as any;
      const f = v.failures?.[0];
      return `${v.status} on ${v.worker ?? "?"}${f ? `; first failure: ${f.name}${f.location ? ` (${f.location})` : ""}` : ""}`.slice(0, 400);
    } catch {
      return undefined;
    }
  }

  /**
   * The last day of scheduled runs in a few lines (the morning digest): first how many ran and how many failed,
   * then each failure with what failed, then the rest per schedule.
   */
  digest(hours = 24): string {
    const since = this.now() - hours * 3600_000;
    const raw = this.db.prepare("SELECT * FROM schedule_runs WHERE at >= ? ORDER BY id").all(since) as RunRow[];
    if (!raw.length) return `No scheduled runs in the last ${hours} h.`;
    const rows = raw.map((r) => ({ row: r, view: this.runView(r) }));
    const bad = rows.filter(({ view }) => view.outcome === "error" || view.outcome === "skipped" || (view.outcome === "submitted" && ["failed", "error", "timeout"].includes(view.result ?? "")));
    const ran = rows.filter(({ view }) => view.outcome === "submitted").length;
    const passed = rows.filter(({ view }) => view.result === "passed").length;
    const still = rows.filter(({ view }) => view.result === "running" || view.outcome === "deferred").length;
    const head = `Scheduled runs in the last ${hours} h: ${ran} ran, ${passed} passed${bad.length ? `, ${bad.length} FAILED or not run` : ""}${still ? `, ${still} still going or waiting` : ""}.`;
    const lines = [head];
    for (const { row, view } of bad) {
      const what = view.outcome === "submitted" ? `${view.result} (${view.groupId ?? view.jobId}${view.sha ? ` on ${view.sha.slice(0, 7)}` : ""})${view.why ? `: ${view.why}` : ""}` : `${view.outcome}${view.reason ? `: ${view.reason}` : ""}`;
      lines.push(`! ${view.schedule} at ${new Date(row.at).toTimeString().slice(0, 5)}: ${what}`);
    }
    const by = new Map<string, typeof rows>();
    for (const r of rows) if (!bad.includes(r)) by.set(r.view.schedule, [...(by.get(r.view.schedule) ?? []), r]);
    for (const [name, rs] of by) {
      const parts = rs.map(({ view: r }) => (r.outcome === "submitted" ? `${r.result ?? "submitted"} (${r.groupId ?? r.jobId}${r.sha ? ` on ${r.sha.slice(0, 7)}` : ""})` : `${r.outcome}${r.reason ? `: ${r.reason}` : ""}`));
      lines.push(`- ${name}: ${parts.join("; ")}`);
    }
    return lines.join("\n");
  }
}
