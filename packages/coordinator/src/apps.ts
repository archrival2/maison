// An app that stays open on some machines, for an agent to look at: a group with one job per machine. The machine's
// helper opens the app and takes the pictures (packages/worker/src/helper/apps.ts); its worker only holds the job, so
// that the slot is taken, `maison cancel` works and the job ends with the machine. What an app is doing is in memory
// only: when the coordinator restarts, the helpers lose their connection and close it.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { AppInput, MAX_APP_STEPS, NOT_CLOSED, parseStep, plural, type AppResult } from "@maison/shared";
import { ApiError } from "./api.js";
import type { Coordinator, LiveWorker, SubmitParams } from "./core.js";
import type { Job } from "./db.js";
import type { HelperResult } from "./helpers.js";
import { log } from "./log.js";

/** Kept with each job of the group (jobs.app_json). leftOut: the machines where it wasn't opened, and why. */
export type AppJob = { program: string; leftOut: { machine: string; why: string }[] };
type End = { status: "passed" | "failed" | "cancelled"; why: string };
type Live = { jobId: string; groupId: string; machine: string; helperId?: string; body: Record<string, unknown>; timer?: NodeJS.Timeout; begun?: true; open?: true; end?: End };
type StepRow = { n: number; steps: string; results: string };

/** The longest an app stays open, with the time to fetch and start it (the helper closes it after an hour). */
const TIMEOUT_SEC = 75 * 60;
const MAX_PICTURES = 500;
const MAX_PICTURE_BYTES = 64 << 20;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TERMINAL = ["passed", "failed", "error", "cancelled", "timeout"];
const file = (machine: string, n: number, full: boolean) => `${machine}-${n}${full ? "-full" : ""}.png`;

export class Apps {
  /** By job. An app is here from its job's start to its job's end. */
  private live = new Map<string, Live>();
  /** Steps that a helper is doing: "group n job". */
  private asked = new Set<string>();
  private changed = new EventEmitter().setMaxListeners(0);
  readonly dir: string;
  /** How long its machine has to start it. */
  startMs = 20_000;

  constructor(private c: Coordinator) {
    this.dir = path.join(path.dirname(c.bundlesDir), "apps");
  }

  /** The app that is open on this machine, or about to be. */
  on(machine: string): string | undefined {
    return [...this.live.values()].find((l) => l.machine === machine)?.groupId;
  }

  private whyNot(w: LiveWorker, sent: boolean, named: boolean): string | undefined {
    const id = w.info.workerId;
    if (w.status !== "online" || !w.ws) return "it's offline";
    if (w.info.placement === "paused") return "it's paused";
    if (w.info.placement === "on-request" && !named) return "it takes jobs only when it's named";
    if (!w.features.has("apps")) return "its Maison is older than this feature; update it";
    const feature = this.c.helpers?.find(id)?.features.find((f) => f.name === "apps");
    if (w.info.os.family === "linux" && !feature?.enabled) return "Maison can't keep an app open on Linux yet";
    const t = this.c.helpers?.toolFor(id, "apps", "apps", { sent }) ?? { why: "no helper is running there" };
    if ("why" in t) return t.why;
    const other = this.on(id);
    if (other) return `an app is open there already (${other})`;
    if ([...w.running].some((j) => this.c.usesDesktop(this.c.getJob(j)))) return "a screenshot is being taken there";
    if (this.c.holds.has(id)) return "it's updating";
    return this.c.slotFree({}, w) ? undefined : "it's busy with other jobs";
  }

  /** The machines that can open it now, and why the others can't. */
  private able(i: AppInput, kept?: Map<string, string>) {
    const able: LiveWorker[] = [];
    const leftOut: AppJob["leftOut"] = [];
    for (const w of [...this.c.workers.values()].sort((a, b) => a.info.workerId.localeCompare(b.info.workerId))) {
      const { workerId: machine, os } = w.info;
      if (i.machines ? !i.machines.includes(machine) : i.os?.length && !i.os.some((o) => o === os.family)) continue;
      const why = this.whyNot(w, !!(i.manifest || i.from), !!i.machines) ?? (kept && !kept.has(os.family) ? `${i.from} kept no files from ${os.family}` : undefined);
      if (why) leftOut.push({ machine, why });
      else able.push(w);
    }
    if (!able.length) throw new ApiError(409, `no machine can open it now${leftOut.length ? `: ${leftOut.map((l) => `${l.machine}: ${l.why}`).join("; ")}` : ""}`);
    return { able, leftOut };
  }

  async open(i: AppInput, by: Pick<SubmitParams, "by" | "origin">): Promise<string> {
    const c = this.c;
    if (i.manifest && !c.assets.manifest(i.manifest)) throw new ApiError(404, "the coordinator doesn't have these files; send them again");
    if (!i.manifest && !i.from && !path.posix.isAbsolute(i.program) && !path.win32.isAbsolute(i.program)) throw new ApiError(400, `${i.program}: without files, give the program's full path on the machine`);
    for (const m of i.machines ?? []) if (!c.workers.has(m)) throw new ApiError(404, `no machine is called ${m}`);
    const runs = i.from?.startsWith("g-") ? c.groupJobs(i.from) : [i.from && c.getJob(i.from)].filter((j) => !!j);
    if (i.from && !runs.length) throw new ApiError(404, `no run ${i.from}`);
    // The files are unpacked for the systems that need them. Meanwhile things may have changed, so then it looks again;
    // from there to the jobs nothing else gets a turn: of two that ask for one machine, the second hears about the first.
    const kept = i.from ? await this.keptBy(i.from, runs, new Set(this.able(i).able.map((w) => w.info.os.family))) : undefined;
    const { able, leftOut } = this.able(i, kept);
    const groupId = "g-" + crypto.randomBytes(5).toString("hex");
    const app: AppJob = { program: i.program, leftOut };
    c.db.prepare("INSERT INTO app_steps (group_id, n, steps, results) VALUES (?, 0, '[]', '{}')").run(groupId);
    const manifests = able.map((w) => i.manifest ?? kept?.get(w.info.os.family));
    const jobs = c.submitJobs(
      able.map((w, k) => ({
        ...by,
        repoName: path.posix.basename(i.program.replace(/\\/g, "/")),
        source: manifests[k] ? { kind: "assets", manifest: manifests[k]! } : { kind: "none" },
        type: "app",
        action: "open",
        args: i.args,
        requirements: { workerId: w.info.workerId, os: w.info.os.family as "linux" },
        timeoutSec: TIMEOUT_SEC,
        groupId,
        app,
      })),
    );
    jobs.forEach((j, k) => {
      const l: Live = { jobId: j.id, groupId, machine: able[k]!.info.workerId, body: { program: i.program, args: i.args, ...(manifests[k] ? { manifest: manifests[k] } : {}) } };
      this.asked.add(`${groupId} 0 ${j.id}`);
      l.timer = setTimeout(() => {
        const why = `${l.machine} didn't start it within ${Math.ceil(this.startMs / 1000)} s, and an app never waits its turn`;
        this.end(l, { status: "cancelled", why });
        c.guarded("an app that didn't start", () => void c.cancelJob(j.id, why));
      }, this.startMs).unref();
      this.live.set(j.id, l);
    });
    return groupId;
  }

  /** The files that a run kept, as a manifest for each of these systems. */
  private async keptBy(id: string, runs: Job[], systems: Set<string>): Promise<Map<string, string>> {
    const from = new Map<string, Job>();
    for (const j of runs) {
      const os = j.requirements?.os ?? (j.workerId ? this.c.workers.get(j.workerId)?.info.os.family : undefined);
      if (os && !from.has(os) && j.artifactRecord?.status === "stored") from.set(os, j);
    }
    if (!from.size) throw new ApiError(409, `${id} has no kept files (run it with --artifacts, and open the app before they're deleted)`);
    for (const os of from.keys()) if (!systems.has(os)) from.delete(os);
    try {
      this.c.stages.roomFor([...from.values()]);
    } catch (e) {
      throw new ApiError(409, (e as Error).message);
    }
    const out = new Map<string, string>();
    for (const [os, j] of from) {
      const m = this.c.assets.putManifest(await this.c.stages.toAssets(j.id, "", true), true);
      if (m.id) out.set(os, m.id);
    }
    return out;
  }

  /** The worker holds the job: answers after `ms`, or with the end when the app is closed. */
  async hold(jobId: string, ms: number): Promise<Partial<End>> {
    const l = this.live.get(jobId);
    if (!l) return { status: "cancelled", why: "the coordinator restarted, so the app was closed" };
    if (!l.begun && !l.end) {
      l.begun = true;
      clearTimeout(l.timer);
      l.helperId = this.c.helpers?.find(l.machine)?.helperId;
      void this.ask(l, 0, "app.open", l.body, 15 * 60_000);
    }
    await this.until(() => !!l.end, ms);
    return l.end ?? {};
  }

  private send(l: Live, action: "app.open" | "app.steps" | "app.close", body: Record<string, unknown>, ms: number): Promise<HelperResult> {
    return this.c.helpers?.find(l.machine, l.helperId) ? this.c.helpers.app(l.machine, action, l.jobId, body, ms, l.helperId) : Promise.resolve({ ok: false, error: `the helper on ${l.machine} isn't connected` });
  }

  /** Asks the helper for steps (0: to open the app), and keeps what came of them. */
  private async ask(l: Live, n: number, action: "app.open" | "app.steps", body: Record<string, unknown>, ms: number) {
    const key = `${l.groupId} ${n} ${l.jobId}`;
    this.asked.add(key);
    const r = await this.send(l, action, body, ms);
    this.c.guarded("an app's steps", () => {
      const res: AppResult = r.app ?? { pictures: [], printed: "", why: r.error ?? "the helper gave no answer" };
      const row = this.rows(l.groupId).find((x) => x.n === n);
      if (row) this.c.db.prepare("UPDATE app_steps SET results=? WHERE group_id=? AND n=?").run(JSON.stringify({ ...JSON.parse(row.results), [l.jobId]: res }), l.groupId, n);
      for (const p of res.pictures) this.note(l, `picture ${p.n}: ${p.w}x${p.h}, ${p.title}`);
      if (res.printed.trim()) this.note(l, `the app printed:\n${res.printed.trimEnd()}`);
      if (res.why && action === "app.steps") this.note(l, res.why);
    });
    if (action === "app.open" && r.ok) l.open = true;
    else if (action === "app.open") this.end(l, { status: r.notNow ? "cancelled" : "failed", why: r.error ?? "it didn't open" });
    this.asked.delete(key);
    this.changed.emit("change");
  }

  private note(l: Live, text: string) {
    if (this.live.has(l.jobId)) for (const line of text.split("\n")) this.c.appendSystemLog(l.jobId, line.slice(0, 4000));
  }

  /** The app is closed: the worker, which holds the job, hears it and ends the job. */
  private end(l: Live, end: End) {
    if (l.end) return;
    l.end = end;
    this.changed.emit("change");
  }

  /** The helper says that an app isn't open any more. */
  closed(machine: string, helperId: string, m: { jobId: string; ended: string; crash?: boolean; printed?: string }) {
    const l = this.live.get(m.jobId);
    if (l?.machine !== machine || l.helperId !== helperId) return;
    if (m.printed?.trim()) this.note(l, `the app printed:\n${m.printed.trimEnd()}`);
    this.end(l, { status: m.crash === undefined ? "cancelled" : m.crash ? "failed" : "passed", why: m.ended });
  }

  helperGone(machine: string, helperId: string, why: string) {
    for (const l of this.live.values()) if (l.machine === machine && l.helperId === helperId) this.end(l, { status: "cancelled", why: `the helper on ${machine} went away (${why}), so the app was closed` });
  }

  /** Its job is over, whatever ended it: nothing of it stays open. */
  finished(jobId: string, why: string) {
    const l = this.live.get(jobId);
    if (!l) return;
    clearTimeout(l.timer);
    this.live.delete(jobId);
    if (!l.begun) this.asked.delete(`${l.groupId} 0 ${jobId}`);
    if (!l.end && l.begun) void this.send(l, "app.close", { why }, 60_000).then((r) => r.ok || log.warn(`app of ${jobId}: ${r.error}`));
    l.end ??= { status: "cancelled", why };
    this.changed.emit("change");
  }

  private rows(groupId: string): StepRow[] {
    return this.c.db.prepare("SELECT n, steps, results FROM app_steps WHERE group_id=? ORDER BY n").all(groupId) as StepRow[];
  }

  /** The group's jobs; refuses what isn't an open app. */
  private jobs(groupId: string): Job[] {
    const jobs = this.c.groupJobs(groupId);
    if (!jobs[0]?.app) throw new ApiError(404, `${groupId} isn't an app that was opened`);
    return jobs;
  }

  /** Starts these steps, on every machine where the app is open or on those named; `wait` waits for them. */
  steps(groupId: string, steps: string[], on?: string[]) {
    const jobs = this.jobs(groupId);
    if (!steps.length || steps.length > MAX_APP_STEPS) throw new ApiError(400, `1 to ${MAX_APP_STEPS} steps at a time`);
    const parsed = steps.map(parseStep);
    for (const s of parsed) if ("why" in s) throw new ApiError(400, s.why);
    const machines = new Map(jobs.map((j) => [j.requirements.workerId!, j]));
    for (const m of on ?? []) if (!machines.has(m)) throw new ApiError(400, `${m}: not in ${groupId}, which has ${[...machines.keys()].join(", ")}`);
    const named = on?.length ? on : [...machines.keys()];
    const open = named.flatMap((m) => ((l) => (l && !l.end ? [l] : []))(this.live.get(machines.get(m)!.id)));
    const gone = named.filter((m) => !open.some((l) => l.machine === m));
    if (!open.length || (on?.length && gone.length)) throw new ApiError(409, `the app isn't open any more on ${gone.map((m) => `${m} (${this.whyClosed(machines.get(m)!)}; log: ${machines.get(m)!.id})`).join(", ")}`);
    const n = (this.c.db.prepare("SELECT MAX(n) AS n FROM app_steps WHERE group_id=?").get(groupId) as { n: number }).n;
    const busy = open.filter((l) => !l.open || [...this.asked].some((k) => k.startsWith(`${groupId} `) && k.endsWith(` ${l.jobId}`)));
    if (busy.length) throw new ApiError(409, `still at work on ${busy.map((l) => l.machine).join(", ")}; ask again when that's done`);
    this.c.db.prepare("INSERT INTO app_steps (group_id, n, steps, results) VALUES (?, ?, ?, '{}')").run(groupId, n + 1, JSON.stringify(steps));
    const waits = parsed.reduce((ms, s) => ms + ("do" in s && s.do === "wait" ? s.ms : 60_000), 60_000);
    for (const l of open) {
      this.note(l, `step ${n + 1}: ${steps.join(", ")}`);
      void this.ask(l, n + 1, "app.steps", { steps }, waits);
    }
  }

  private whyClosed(j: Job): string {
    return this.live.get(j.id)?.end?.why ?? j.summary?.note ?? "it was closed";
  }

  async close(groupId: string) {
    const open = this.jobs(groupId).flatMap((j) => this.live.get(j.id) ?? []);
    await Promise.all(
      open.map(async (l) => {
        if (!l.begun) return void this.c.cancelJob(l.jobId, "closed before it opened");
        const r: HelperResult = l.end ? { ok: true } : await this.send(l, "app.close", { why: "closed" }, 60_000);
        this.end(l, r.ok ? { status: "passed", why: "closed" } : { status: "failed", why: r.error?.includes(NOT_CLOSED) ? r.error : `${NOT_CLOSED}: ${r.error}` });
      }),
    );
    // Its machine is free for the next app when its job is over.
    await this.until(() => open.every((l) => !this.live.has(l.jobId)), 15_000);
  }

  /** Until nothing that was asked for is still being done, and the jobs of those that ended are over. */
  async wait(groupId: string, ms: number) {
    await this.until(() => ![...this.asked].some((k) => k.startsWith(`${groupId} `)) && ![...this.live.values()].some((l) => l.groupId === groupId && l.end), ms);
  }

  private until(done: () => boolean, ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (done() || ms <= 0) return resolve();
      const look = () => {
        if (!done()) return;
        clearTimeout(t);
        this.changed.off("change", look);
        resolve();
      };
      const t = setTimeout(() => (this.changed.off("change", look), resolve()), ms);
      this.changed.on("change", look);
    });
  }

  /** A picture from the helper that has this app open. */
  async picture(jobId: string, n: number, full: boolean, png: Buffer) {
    const l = this.live.get(jobId)!;
    if (n > MAX_PICTURES) throw new ApiError(409, `an app takes at most ${MAX_PICTURES} pictures; close it and open it again`);
    if (!png.subarray(0, 8).equals(PNG)) throw new ApiError(400, "not a PNG picture");
    const to = path.join(this.dir, l.groupId, file(l.machine, n, full));
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.writeFile(`${to}.part`, png);
    await fs.promises.rename(`${to}.part`, to);
  }

  readonly maxPictureBytes = MAX_PICTURE_BYTES;

  /** The helper whose pictures count for this job. */
  helperOf(jobId: string): string | undefined {
    const l = this.live.get(jobId);
    return l?.begun && l.helperId && !l.end ? `${l.helperId}@${l.machine}` : undefined;
  }

  pictureFile(groupId: string, name: string): string | undefined {
    if (!/^[A-Za-z0-9][\w.-]*\.png$/.test(name)) return undefined;
    const f = path.join(this.dir, groupId, name);
    return fs.existsSync(f) ? f : undefined;
  }

  /** Pictures are kept as long as other results. */
  expire(now = Date.now()) {
    const open = new Set([...this.live.values()].map((l) => l.groupId));
    for (const g of fs.existsSync(this.dir) ? fs.readdirSync(this.dir) : []) {
      const d = path.join(this.dir, g);
      if (!open.has(g) && fs.statSync(d).mtimeMs < now - this.c.artifactRetentionDays * 86_400_000) fs.rmSync(d, { recursive: true, force: true });
    }
    this.c.db.prepare("DELETE FROM app_steps WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.group_id = app_steps.group_id)").run();
  }

  /** One that was closed by whoever opened it passed, also when another machine's was closed before, for a person there. */
  state(jobs: Job[]) {
    const st = jobs.map((j) => j.status);
    return st.some((s) => !TERMINAL.includes(s)) ? ("running" as const) : st.includes("failed") ? ("failed" as const) : st.some((s) => s === "error" || s === "timeout") ? ("error" as const) : st.includes("passed") ? ("passed" as const) : ("cancelled" as const);
  }

  view(groupId: string, jobs: Job[]) {
    const { program, leftOut } = jobs[0]!.app!;
    const machines = jobs.map((j) => {
      const l = this.live.get(j.id);
      const state = l && !l.end ? (l.open ? ("open" as const) : ("opening" as const)) : ("closed" as const);
      return { machine: j.requirements.workerId!, os: j.requirements.os!, jobId: j.id, status: j.status, state, ...(state === "closed" ? { why: this.whyClosed(j) } : {}) };
    });
    const steps = this.rows(groupId).map((r) => {
      const results = JSON.parse(r.results) as Record<string, AppResult>;
      const pending = jobs.some((j) => this.asked.has(`${groupId} ${r.n} ${j.id}`));
      return {
        n: r.n,
        steps: JSON.parse(r.steps) as string[],
        pending,
        results: Object.fromEntries(machines.flatMap((m) => ((x) => (x ? [[m.machine, { ...x, pictures: x.pictures.map((p) => ({ ...p, file: file(m.machine, p.n, false), full: file(m.machine, p.n, true) })) }]] : []))(results[m.jobId]))),
      };
    });
    const pictures = steps.flatMap((s) => Object.values(s.results)).reduce((n, r) => n + r.pictures.length, 0);
    const done = this.state(jobs) !== "running";
    const text = [
      `${program} (${groupId}): ${steps.length - 1} ${plural("step", steps.length - 1)}, ${pictures} ${plural("picture", pictures)}`,
      ...machines.map((m) => `  ${m.machine} (${m.os}): ${m.state}${m.why && m.why !== "closed" ? `: ${m.why}` : ""}`),
      ...leftOut.map((x) => `  not on ${x.machine}: ${x.why}`),
      ...(done ? [] : ["It stays open until it's closed, for an hour at most."]),
    ].join("\n");
    return { groupId, kind: "app" as const, program, machines, leftOut, steps, done, text };
  }
}
