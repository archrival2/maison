// Updating every machine from the dashboard, one at a time. The owner presses the button; this keeps the order, waits
// for a machine's jobs to finish, tells it to update, gives it a small test job, and goes on to the next. The machine
// that runs the pool goes first, so the others always meet a pool at least as new as they are; going back it is last.
//
// Each machine does its own update (packages/shared/src/updater.ts) and goes back by itself when the new version
// doesn't start. The first failure stops everything until the owner says what to do. The coordinator restarts in the
// middle, so where things stand is in coordinator/updates.json, and the version that starts reads on from there.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  builtAt, buildInfo, canUpdate, changesSince, clearUpdateResult, layoutOf, readUpdateResult, releaseRoot, renameRetrying, startUpdater, updateArchive, versionName, type Built, type Change,
} from "@maison/shared";
import type { Coordinator, LiveWorker } from "./core.js";
import { SCHEMA_VERSION } from "./db.js";
import { ownProcess } from "./backups.js";
import { download, GITHUB, GitHubError, latest, type Found } from "./github.js";
import { log } from "./log.js";
import type { ReleaseInfo, Releases } from "./releases.js";
import type { Entry } from "./views.js";

export type Step = "waiting" | "backup" | "finishing" | "updating" | "testing" | "returning" | "done" | "failed" | "skipped" | "offline" | "installer";
/** The steps in which a machine is the one being worked on. */
const ACTIVE = new Set<Step>(["backup", "finishing", "updating", "testing", "returning"]);

interface Machine {
  id: string;
  /** Its computer runs the pool: the coordinator there is updated together with its worker, if it has one. */
  pool?: true;
  worker: boolean;
  step: Step;
  /** The commit it had, and the one it should get. */
  from: string;
  want: string;
  since: number;
  /** The test job. */
  job?: string;
  /** Why it is going back (step "returning"). */
  why?: Why;
}
interface Why {
  reason: string;
  line?: string;
}
interface Version {
  id: string;
  commit: string;
  name: string;
}
interface Run {
  from: Version;
  to: Version;
  back?: true;
  at: number;
  by: string;
  endedAt?: number;
  state: "running" | "stopped" | "failed" | "done";
  /** Stop once the machine that is being updated is done. */
  stopping?: true;
  machines: Machine[];
  failed?: Why & { machine: string; back: boolean };
}
interface Past {
  at: number;
  from: string;
  to: string;
  back?: true;
  machines: number;
}
interface State {
  run?: Run;
  past: Past[];
  /** The last look at GitHub: when, why it failed, and the latest release it has seen there. */
  check?: { at: number; error?: string; found?: Found; /** Somebody pressed the button, so it is shown whatever the switch says. */ asked?: boolean };
}

export class UpdateError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

/** This coordinator's own update. Tests have a stand-in. */
export interface Self {
  version: Built & { commit: string };
  /** Why it can't be updated from here, as a sentence. */
  cannot?: string;
  /** It runs from source code, so releases aren't for it. */
  source?: true;
  update(id: string, archive: string): void;
  back(restoreDatabase: boolean): void;
  result(): { ok: boolean; reason?: string; line?: string } | undefined;
  /** What the version before knows of the database: going back past a change loses what happened since. */
  before(): { schema: number; copy: boolean } | undefined;
}

export function thisCoordinator(home: string): Self {
  const root = releaseRoot(), info = buildInfo();
  const manifest = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  return {
    version: { version: info.version, commit: info.commit, builtAt: (root && builtAt(root)) || info.builtAt, testBuild: root ? !!manifest(root).testBuild : true },
    ...(canUpdate() ? {} : { cannot: root ? "To update this pool, run maison setup service once on the machine that runs it." : "This pool runs from source code. The guide docs/checkout.md says how to update it." }),
    ...(root ? {} : { source: true as const }),
    update(id, archive) {
      // Its own copy: the updater deletes it.
      const mine = updateArchive(home, id);
      fs.mkdirSync(path.dirname(mine), { recursive: true });
      fs.copyFileSync(archive, mine);
      startUpdater(home, { id, archive: mine });
    },
    back: (restoreDatabase) => startUpdater(home, { id: "back", restoreDatabase }),
    result() {
      const r = readUpdateResult(home);
      if (r) clearUpdateResult(home);
      return r;
    },
    before() {
      const l = layoutOf(root);
      if (l.kind === "checkout") return undefined;
      try {
        const name = fs.readFileSync(path.join(l.base, ".previous"), "utf8").trim();
        const schema = Number(manifest(name === "installed" ? l.tree : path.join(l.base, name)).schemas?.database);
        return { schema, copy: fs.existsSync(path.join(home, "db", `maison.db.v${schema}.bak`)) };
      } catch {
        return undefined;
      }
    },
  };
}

const MIN = 60_000;
/** How often it looks for a release on GitHub, and how often it sees whether it is time to. */
const EVERY_MS = 60 * MIN;
const LOOK_MS = 5 * MIN;
/** An update that nobody has heard of for this long has failed: the machine's own limit for a start is 3 minutes. */
const LOST_MS = 10 * MIN;
const TEST_MS = 2 * MIN;
/** After this coordinator started, machines have this long to connect again (a worker tries at least every 40 s). */
const CONNECT_MS = MIN;
/** A helper restarts by itself within seconds of its machine's update; after this long it needs somebody. */
const EXTRAS_MS = 2 * MIN;
/** One that was asked to restart is back by then. */
const RESTART_MS = 30_000;
/** How long the page says "every machine has it" before it says "up to date". */
const DONE_MS = 24 * 60 * MIN;
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.slice(0, 7) === b.slice(0, 7);

export interface UpdatesOptions {
  home: string;
  self?: Self;
  /** A worker's data folder, as it reports it: the one here shares this coordinator's. */
  dataOf?: (worker: string) => string | undefined;
  /** What a machine is doing, for its line on the page. `made`: what this answer has worked out so far. */
  doing: (worker: string, made?: Map<string, Entry>) => Entry | undefined;
  /** Makes the nightly backup now, when that is set up. */
  backup?: () => Promise<void>;
  /** Whether it looks for releases by itself. */
  looks?: () => boolean;
  tickMs?: number;
  extrasMs?: number;
  github?: string;
  lookMs?: number;
  everyMs?: number;
}

export class Updates {
  private state: State;
  private self: Self;
  private timer: NodeJS.Timeout;
  private looking: NodeJS.Timeout;
  private check?: Promise<void>;
  private getting = false;
  private readonly closed = new AbortController();
  private busy = false;
  /** Machines whose helper ("extras" on the page) has another version than their worker, and since when. */
  private lag = new Map<string, { since: number; commit: string; version: string; asked?: number; refused?: true; shown?: true }>();
  private host = os.hostname().split(".")[0]!;

  constructor(
    private c: Coordinator,
    private releases: Releases,
    private o: UpdatesOptions,
  ) {
    this.self = o.self ?? thisCoordinator(o.home);
    try {
      this.state = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      this.state = { past: [] };
    }
    const m = this.current();
    if (m?.worker) c.holds.set(m.id, m.job ?? "");
    this.timer = setInterval(() => void this.tick(), o.tickMs ?? 1000);
    this.timer.unref();
    this.looking = setInterval(() => {
      const since = Date.now() - (this.state.check?.at ?? 0);
      // (A clock that was set back doesn't put the next look off.)
      if (this.o.looks?.() !== false && !this.self.source && (since < 0 || since >= (o.everyMs ?? EVERY_MS))) this.look(false).catch((e) => log.warn(`update: the look at GitHub isn't noted: ${e.message}`));
    }, o.lookMs ?? LOOK_MS);
    this.looking.unref();
  }

  close() {
    clearInterval(this.timer);
    clearInterval(this.looking);
    this.closed.abort();
  }

  private get file() {
    return path.join(this.o.home, "coordinator", "updates.json");
  }
  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.new`, JSON.stringify(this.state), { flush: true });
    fs.renameSync(`${this.file}.new`, this.file);
    this.c.changes.emit("workers");
  }

  // ------------------------------------------------------------------------------------------ the machines

  private get own(): Version {
    const v = this.self.version;
    return { id: `${v.version}-${v.commit.slice(0, 7)}`, commit: v.commit, name: versionName(v) };
  }
  private online(id: string): LiveWorker | undefined {
    const w = this.c.workers.get(id);
    return w?.status === "online" && w.ws?.readyState === 1 ? w : undefined;
  }
  private readonly startedAt = Date.now();
  /** Not here, and not only because this coordinator has just restarted for its own update. */
  private off(r: Run, id: string): boolean {
    const connecting = r.at < this.startedAt && Date.now() - this.startedAt < CONNECT_MS;
    return !this.online(id) && !connecting;
  }
  /** The worker on this computer: updated together with the coordinator. */
  private localWorker(): LiveWorker | undefined {
    const all = [...this.c.workers.values()], family = { darwin: "macos", win32: "windows" }[process.platform as string] ?? "linux";
    return (
      all.find((w) => this.o.dataOf?.(w.info.workerId) === this.o.home) ??
      all.find((w) => w.info.hostname === os.hostname() && w.info.os.family === family)
    );
  }
  private current(): Machine | undefined {
    return this.state.run?.state === "running" ? this.state.run.machines.find((m) => ACTIVE.has(m.step)) : undefined;
  }
  private commitOf(m: Machine): string | undefined {
    if (m.pool && !m.worker) return this.self.version.commit;
    const w = this.online(m.id)?.info.commit;
    return m.pool && !same(w, this.self.version.commit) ? undefined : w;
  }
  /** The newest release that has been added or is on GitHub, when it is newer than this coordinator. */
  private newer(): ReleaseInfo | Found | undefined {
    const own = this.self.version, here = this.releases.list().filter((x) => x.complete && x.archives.some((a) => a.file.endsWith(".tar.gz")));
    const { found: seen, asked } = this.state.check ?? {}, run = this.state.run;
    // Nobody asked for this one: it goes away with the switch, and isn't news again after going back from it.
    const found = asked || (this.o.looks?.() !== false && !(run?.back && same(run.from.commit, seen?.commit))) ? seen : undefined;
    const r = [...here, ...(found && !here.some((x) => x.id === found.id) ? [found] : [])].sort((a, b) => (b.builtAt ?? "").localeCompare(a.builtAt ?? ""))[0];
    return r && !same(r.commit, own.commit) && (r.builtAt ?? "") > (own.builtAt ?? "") ? r : undefined;
  }
  private step(m: Machine, step: Step) {
    m.step = step;
    m.since = Date.now();
    this.stepAt.set(m.id, this.c.watched());
    if (!m.worker) return;
    if (ACTIVE.has(step)) this.c.holds.set(m.id, m.job ?? "");
    else if (this.c.holds.delete(m.id)) this.c.schedule();
  }

  // ------------------------------------------------------------------------------------------ what the owner asks

  /** Look for a release on GitHub now. What came of it is in view(). */
  look(asked = true): Promise<void> {
    if (this.self.source) throw new UpdateError(this.self.cannot ?? "This pool runs from source code.");
    return (this.check ??= (async () => {
      const was = this.state.check;
      let now: State["check"];
      try {
        now = { at: Date.now(), asked, found: await latest(this.o.github ?? GITHUB, this.closed.signal) };
        if (now.found!.id !== was?.found?.id) log.info(`update: the latest release on GitHub is ${now.found!.id}`);
      } catch (e) {
        const error = (e as Error).message;
        now = { at: Date.now(), asked, error, ...(was?.found ? { found: was.found } : {}) };
        // Once, not every hour.
        if (error !== was?.error && !this.closed.signal.aborted) log.warn(`update: ${error}${(e as Error).cause ? ` (${((e as Error).cause as Error).message})` : ""}`);
      }
      this.check = undefined;
      if (this.closed.signal.aborted) return;
      this.state.check = now;
      this.save();
    })());
  }

  /** Get a release that is only on GitHub. */
  private async get(r: Found): Promise<ReleaseInfo | undefined> {
    if (this.getting) throw new UpdateError(`Maison ${r.version} is already being downloaded.`);
    this.getting = true;
    try {
      await download(this.o.github ?? GITHUB, r, this.releases, this.closed.signal);
      log.info(`update: ${r.id} downloaded from GitHub`);
    } catch (e) {
      log.warn(`update: ${r.id} wasn't downloaded: ${(e as Error).message}${(e as Error).cause ? ` (${((e as Error).cause as Error).message})` : ""}`);
      throw new UpdateError(`Couldn't download Maison ${r.version}. ${e instanceof GitHubError ? e.message : `The pool couldn't store it: ${(e as Error).message}`}. Nothing was updated.`);
    } finally {
      this.getting = false;
    }
    this.idle();
    return this.releases.get(r.id);
  }

  /** Update every machine that hasn't the newest version, or the rest of them after some were left out. */
  async start(by: string): Promise<void> {
    this.idle();
    if (this.self.cannot) throw new UpdateError(this.self.cannot);
    const next = this.newer();
    const r = (next && !("archives" in next) ? await this.get(next) : next) ?? this.releases.list().find((x) => x.complete && same(x.commit, this.self.version.commit));
    if (!r) throw new UpdateError("No newer version is available.");
    const to = { id: r.id, commit: r.commit, name: versionName(r) };
    const local = this.localWorker();
    const own = this.self.version.commit;
    const machine = (id: string, from: string, worker: boolean, pool: boolean): Machine => ({ id, ...(pool ? { pool: true as const } : {}), worker, step: "waiting", from, want: r.commit, since: Date.now() });
    const machines = [
      ...(same(own, r.commit) ? [] : [machine(local?.info.workerId ?? this.host, own, !!local, true)]),
      ...[...this.c.workers.values()].filter((w) => (w !== local || same(own, r.commit)) && !same(w.info.commit, r.commit)).map((w) => machine(w.info.workerId, w.info.commit ?? "", true, false)),
    ];
    if (!machines.length) throw new UpdateError(`All machines already have ${to.name}.`);
    const last = this.state.run;
    const rest = last && !last.back && same(last.to.commit, r.commit);
    // The rest of an update belongs to it: going back afterwards takes every machine back.
    const before = rest ? last.machines.filter((m) => m.step === "done" && !machines.some((x) => x.id === m.id)) : [];
    this.begin({ from: rest ? last.from : this.own, to, at: Date.now(), by, state: "running", machines: [...before, ...machines] });
  }

  /** Take every machine that has it back to the version before. */
  back(by: string): void {
    const last = this.state.run;
    if (last?.state === "running") throw new UpdateError("An update is running. Stop it first.");
    const why = this.cantGoBack();
    if (!last || why) throw new UpdateError(why ?? "There is no update to roll back.");
    const machines = last.machines
      .filter((m) => m.step === "done" || same(this.commitOf(m), last.to.commit))
      .map((m): Machine => ({ id: m.id, ...(m.pool ? { pool: true as const } : {}), worker: m.worker, step: "waiting", from: m.want, want: m.from, since: Date.now() }))
      .sort((a, b) => Number(!!a.pool) - Number(!!b.pool));
    if (this.state.check) this.state.check.asked = false;
    this.begin({ from: last.to, to: last.from, back: true, at: Date.now(), by, state: "running", machines });
  }

  stop(): void {
    const r = this.running();
    r.stopping = true;
    // Nobody is in the middle of anything yet: now.
    const m = this.current();
    if (m && m.step !== "finishing" && m.step !== "backup") return this.save();
    if (m) this.step(m, "waiting");
    this.halt(r);
    this.save();
  }

  resume(): void {
    const r = this.state.run;
    if (r?.state !== "stopped") throw new UpdateError("The update isn't stopped.");
    r.state = "running";
    delete r.stopping;
    this.save();
  }

  retry(): void {
    const { r, m } = this.failure();
    this.step(m, "waiting");
    delete m.why;
    delete m.job;
    // First again, before those that wait.
    r.machines = [...r.machines.filter((x) => x.step === "done"), m, ...r.machines.filter((x) => x.step !== "done" && x !== m)];
    this.goOn(r);
  }

  /** Leave a machine out: one whose job it waits for, or the one that failed. */
  skip(id: string): void {
    const r = this.state.run;
    const m = r?.machines.find((x) => x.id === id);
    if (!r || !m) throw new UpdateError(`${id} isn't part of this update.`, 404);
    if (r.state === "failed" && m.step === "failed") {
      if (m.pool) throw new UpdateError("The machine that runs the pool must update first, so it can't be skipped.");
      this.step(m, "skipped");
      return this.goOn(r);
    }
    if (m.pool || !["waiting", "finishing", "offline"].includes(m.step)) throw new UpdateError(`${id} is already updating, so it can't be skipped.`);
    this.step(m, "skipped");
    this.save();
  }

  /** A worker says how its update went. */
  result(worker: string, r: { ok: boolean; reason?: string; line?: string }): void {
    const m = this.current();
    if (m?.id === worker) this.ended(m, r);
  }

  private begin(run: Run) {
    this.state.run = run;
    log.info(`update: ${run.back ? "back " : ""}from ${run.from.id} to ${run.to.id} on ${run.machines.map((m) => m.id).join(", ")}, asked by ${run.by}`);
    this.save();
  }
  private idle() {
    if (this.state.run?.state === "running") throw new UpdateError("An update is already running.");
  }
  private running(): Run {
    if (this.state.run?.state !== "running") throw new UpdateError("No update is running.");
    return this.state.run;
  }
  private failure() {
    const r = this.state.run;
    const m = r?.state === "failed" ? r.machines.find((x) => x.step === "failed") : undefined;
    if (!r || !m) throw new UpdateError("The update hasn't failed.");
    return { r, m };
  }
  private goOn(r: Run) {
    r.state = "running";
    delete r.failed;
    delete r.stopping;
    this.save();
  }
  private halt(r: Run) {
    r.state = "stopped";
    delete r.stopping;
  }

  // ------------------------------------------------------------------------------------------ one step after another

  private async tick() {
    this.watchExtras();
    if (this.busy) return;
    this.busy = true;
    try {
      const r = this.state.run;
      if (r?.state === "done") {
        // One that was off is back. It gets this version even if there is a newer one by now: nobody has chosen that yet.
        const m = r.machines.find((x) => x.step === "offline" && this.online(x.id));
        if (m) this.step(m, "waiting"), (r.state = "running"), this.save();
      }
      if (r?.state !== "running") return;
      const m = this.current();
      if (m) await this.advance(r, m);
      else this.next(r);
    } catch (e: any) {
      log.error(`update: ${e.message}`);
    } finally {
      this.busy = false;
    }
  }

  private next(r: Run) {
    if (r.stopping) return this.halt(r), this.save();
    for (const m of r.machines.filter((x) => x.step === "waiting")) {
      if (same(this.commitOf(m), m.want)) this.step(m, "done");
      else if (m.pool) continue;
      else if (this.off(r, m.id)) this.step(m, "offline");
      else if (!(this.online(m.id)?.features.has("update") ?? true)) this.step(m, "installer");
    }
    const waiting = r.machines.filter((x) => x.step === "waiting");
    // The pool's own first, or last on the way back; then whoever has nothing to do.
    const others = waiting.filter((m) => !m.pool);
    const pool = waiting.find((m) => m.pool);
    const m = (r.back ? undefined : pool) ?? others.find((x) => this.online(x.id) && this.free(x)) ?? others[0] ?? pool;
    if (m) this.step(m, m.pool && !r.back ? "backup" : "finishing");
    else {
      r.state = "done";
      if (!r.endedAt) {
        r.endedAt = Date.now();
        this.state.past = [{ at: r.endedAt, from: r.from.name, to: r.to.name, ...(r.back ? { back: true as const } : {}), machines: r.machines.filter((x) => x.step === "done").length }, ...this.state.past].slice(0, 10);
      }
      log.info(`update: done, ${r.machines.filter((x) => x.step === "done").length} of ${r.machines.length} machines have ${r.to.id}`);
    }
    this.save();
  }

  /** How long a machine has been at its step, without the time this coordinator was away, busy or asleep. */
  private waited(m: Machine): number {
    return this.c.watched() - (this.stepAt.get(m.id) ?? 0);
  }
  private readonly stepAt = new Map<string, number>();

  private free(m: Machine): boolean {
    const w = m.worker ? this.c.workers.get(m.id) : undefined;
    return !w || (w.running.size + w.awaiting.size === 0 && !this.c.filesComing(m.id));
  }

  private async advance(r: Run, m: Machine) {
    if (m.step === "backup") {
      try {
        await this.keepCopy();
      } catch (e: any) {
        if (this.closed.signal.aborted) return; // (the next start makes it again)
        if (r.state === "running") this.fail(r, m, { reason: `The pool's data couldn't be backed up: ${e.message}. Nothing was updated.` }, true);
        return;
      }
      // Stopped or left out while it was made.
      if (m.step === "backup" && r.state === "running") this.step(m, "finishing"), this.save();
      return;
    }
    if (m.step === "finishing") {
      if (!m.pool && this.off(r, m.id)) return this.step(m, "offline"), this.save();
      if (!m.pool && !this.online(m.id)) return;
      if (!this.free(m)) return;
      this.step(m, "updating");
      this.save(); // before anything happens: this coordinator may be the one that restarts
      return this.send(r, m, !!r.back);
    }
    if (m.step === "updating" || m.step === "returning") {
      const want = m.step === "returning" ? m.from : m.want;
      if (m.pool) {
        const result = this.self.result();
        if (result) return this.ended(m, result);
      }
      if (same(this.commitOf(m), want)) return this.arrived(r, m);
      if (this.waited(m) > LOST_MS) this.fail(r, m, m.why ?? { reason: "No response for 10 minutes. Check that it's on." }, false);
      return;
    }
    if (m.step === "testing") this.test(r, m);
  }

  private send(r: Run, m: Machine, back: boolean) {
    try {
      if (m.pool) {
        if (back) this.self.back(this.losesJobs());
        else this.self.update(r.to.id, this.releases.file(r.to.id, this.archive(r).file)!);
        return;
      }
      const w = this.online(m.id);
      if (!w || !this.c.send(w, { type: "update", id: back ? "back" : r.to.id, ...(back ? {} : { archive: { file: this.archive(r).file, sha256: this.archive(r).sha256 } }) })) throw new Error("the connection to it was lost");
    } catch (e: any) {
      this.fail(r, m, { reason: `The update couldn't be sent: ${e.message}.` }, true);
    }
  }
  private archive(r: Run) {
    const a = this.releases.get(r.to.id)?.archives.find((x) => x.file.endsWith(".tar.gz") && x.present);
    if (!a) throw new Error(`${r.to.name} was removed from the pool`);
    return a;
  }

  private ended(m: Machine, result: { ok: boolean; reason?: string; line?: string }) {
    const r = this.state.run!;
    if (result.ok || (m.step !== "updating" && m.step !== "returning")) return; // the version it reports counts
    this.fail(r, m, m.why ?? { reason: result.reason ?? "No reason was given.", ...(result.line ? { line: result.line } : {}) }, true);
  }

  private arrived(r: Run, m: Machine) {
    if (m.step === "returning") return this.fail(r, m, m.why!, true);
    const w = m.worker ? this.online(m.id) : undefined;
    // A paused machine, or one that takes no commands, has started and is connected: that has to do.
    if (!w || w.info.placement === "paused" || !w.info.capabilities.some((x) => x.type === "shell")) return this.step(m, "done"), this.save();
    m.job = this.c.submitJob({ repoName: "maison", source: { kind: "none" }, type: "shell", action: "run", command: "node", args: ["--version"], requirements: { workerId: m.id }, timeoutSec: 60, origin: "update" }).id;
    this.step(m, "testing");
    this.save();
    this.c.schedule();
  }

  private test(r: Run, m: Machine) {
    const j = this.c.getJob(m.job!);
    const late = this.waited(m) > TEST_MS;
    if (j && ["queued", "running"].includes(j.status) && !late) return;
    if (j?.status === "passed") return this.step(m, "done"), this.save();
    if (j && late) this.c.cancelJob(j.id, "the update gave up on it");
    m.why = { reason: late ? "The new version started, but the test job didn't finish within 2 minutes." : "The new version started, but the test job failed.", ...(j?.summary?.errors?.[0] ? { line: j.summary.errors[0].slice(0, 300) } : {}) };
    if (r.back) return this.fail(r, m, m.why, false);
    this.step(m, "returning");
    this.save();
    this.send(r, m, true);
  }

  private fail(r: Run, m: Machine, why: Why, back: boolean) {
    this.step(m, "failed");
    r.state = "failed";
    r.failed = { machine: m.id, back, ...why };
    delete m.why;
    log.error(`update: ${m.id} failed: ${why.reason}${why.line ? ` ${why.line}` : ""}`);
    this.save();
  }

  // ------------------------------------------------------------------------------------------ the pool's own data

  /** A copy of the database and the settings beside them, whatever happens; and the nightly backup when there is one. */
  private async keepCopy() {
    const to = path.join(this.o.home, "before-update"), config = path.join(this.o.home, "config");
    const db = path.join(to, "maison.db"), part = `${db}.part`;
    fs.mkdirSync(to, { recursive: true, mode: 0o700 });
    fs.rmSync(part, { force: true });
    try {
      await ownProcess(["copy-database", this.c.db.name, part], this.o.home, this.closed.signal);
      renameRetrying(part, db); // the earlier copy goes only once this one is whole
    } catch (e) {
      fs.rmSync(part, { force: true });
      throw e;
    }
    fs.rmSync(path.join(to, "config"), { recursive: true, force: true });
    if (fs.existsSync(config)) fs.cpSync(config, path.join(to, "config"), { recursive: true });
    await this.o.backup?.().catch((e: Error) => log.warn(`update: ${e.message}`));
  }
  private losesJobs(): boolean {
    const b = this.self.before();
    return !!b && b.schema < SCHEMA_VERSION;
  }
  private cantGoBack(): string | undefined {
    const r = this.state.run;
    if (!r || r.back || this.self.cannot) return "There is no update to roll back.";
    if (!r.machines.some((m) => m.step === "done")) return "No machine has the new version.";
    // The pool's own machine only changes in between when somebody runs an installer there.
    if (r.machines.some((m) => m.pool && m.step === "done")) {
      if (!same(this.self.version.commit, r.to.commit)) return "Maison was reinstalled after the update.";
      const b = this.self.before();
      if (!b) return "The previous version is no longer on the pool's machine.";
      if (b.schema < SCHEMA_VERSION && !b.copy) return `${r.from.name} can't read the pool's current data, and there is no backup from before the update.`;
    }
    return undefined;
  }

  // ------------------------------------------------------------------------------------------ the helpers

  private watchExtras() {
    const now = Date.now(), known = (c?: string) => !!c && c !== "unknown";
    let changed = false;
    for (const w of this.c.workers.values()) {
      const id = w.info.workerId, h = this.c.helpers?.find(id), l = this.lag.get(id);
      // A machine that is off, or behind itself, has its own line.
      const behind = !!h && known(h.commit) && !!this.online(id) && same(w.info.commit, this.self.version.commit) && !same(h.commit, w.info.commit);
      if (behind && !l) this.lag.set(id, { since: now, commit: h.commit, version: h.version });
      // It is away for a moment while it restarts.
      else if (l && !behind && (h || !l.asked || now - l.asked > RESTART_MS)) this.lag.delete(id), (changed ||= !!l.shown);
      else if (l && !l.shown && now - l.since > (this.o.extrasMs ?? EXTRAS_MS)) (l.shown = true), (changed = true);
    }
    for (const id of this.lag.keys()) if (!this.c.workers.has(id)) this.lag.delete(id);
    if (changed) this.c.changes.emit("workers");
  }
  /** Machines whose helper stayed on another version. */
  extrasBehind(): string[] {
    return [...this.lag].filter(([, l]) => l.shown).map(([id]) => id).sort();
  }
  private extras(id: string, name: (commit: string, version: string) => string) {
    const l = this.lag.get(id);
    if (!l?.shown) return undefined;
    const restarting = !!l.asked && !l.refused && Date.now() - l.asked < RESTART_MS;
    return {
      version: name(l.commit, l.version),
      ...(restarting ? { restarting } : {}),
      // Asked once and still behind: another try wouldn't change it.
      can: !!this.c.helpers?.find(id)?.restarts && !l.asked,
      sessions: this.c.msessions?.running(id).length ?? 0,
    };
  }
  async restartExtras(id: string): Promise<void> {
    const l = this.lag.get(id);
    if (!l?.shown) throw new UpdateError(`The extras on ${id} are already up to date.`);
    if (!this.c.helpers?.find(id)?.restarts) throw new UpdateError(`The extras on ${id} can't be restarted from here. Sign out of that machine and sign in again.`);
    l.asked = Date.now();
    const r = await this.c.helpers!.restart(id);
    if (!r.ok) {
      log.warn(`update: the helper on ${id} didn't restart: ${r.error}`);
      l.refused = true;
    }
  }

  // ------------------------------------------------------------------------------------------ the page

  /** The dashboard's line: a new version, how far an update is, or that one stopped. */
  brief() {
    const r = this.state.run;
    if (r && r.state !== "done") {
      const m = this.current();
      return { state: r.state, to: r.to.name, back: !!r.back, done: r.machines.filter((x) => x.step === "done").length, of: r.machines.length, ...(m ? { now: m.id } : {}), ...(r.failed ? { failed: { machine: r.failed.machine, back: r.failed.back } } : {}) };
    }
    const n = this.self.cannot ? undefined : this.newer();
    return n ? { state: "ready" as const, to: versionName(n) } : undefined;
  }

  view() {
    const own = this.own, r = this.state.run, n = this.newer();
    const names = new Map<string, string>();
    for (const x of this.releases.list()) names.set(x.commit.slice(0, 7), versionName(x));
    for (const v of [r?.from, r?.to, own]) if (v) names.set(v.commit.slice(0, 7), v.name);
    const named = (commit: string, version: string) => {
      const c = commit.slice(0, 7);
      return names.get(c) ?? (c ? `${version.split("+")[0]} (${c})` : version);
    };
    const extras = (id: string) => {
      const x = this.extras(id, named);
      return x ? { extras: x } : {};
    };
    const has = (id: string, pool?: boolean) => {
      const i = this.c.workers.get(id)?.info;
      if (!i || pool) return own.name;
      return named(i.commit ?? "", i.agentVersion);
    };
    const made = new Map<string, Entry>();
    const doing = (id: string) => (this.online(id)?.running.size ? this.o.doing(id, made) : undefined);
    const { at, error } = this.state.check ?? {};
    const base = { own: own.name, past: this.state.past, ...(this.self.source ? {} : { check: { at, error } }), ...(this.self.cannot ? { cannot: this.self.cannot } : {}) };
    const back = r && !this.cantGoBack() ? { name: r.from.name, losesJobs: r.machines.some((m) => m.pool && m.step === "done") && this.losesJobs() } : undefined;

    // An update that is on, stopped or failed; or that ended, until something newer comes or a day has passed.
    if (r && (r.state !== "done" || (!n && !r.back && same(r.to.commit, own.commit) && Date.now() - (r.endedAt ?? 0) < DONE_MS))) {
      const known = new Set(r.machines.map((m) => m.id));
      const rest = r.back ? [] : [...this.c.workers.values()].filter((w) => !known.has(w.info.workerId)).map((w) => ({ id: w.info.workerId, step: (same(w.info.commit, r.to.commit) ? "done" : "skipped") as Step, version: has(w.info.workerId) }));
      return {
        ...base,
        phase: r.state,
        from: r.from.name,
        to: r.to.name,
        back: !!r.back,
        ...(r.stopping ? { stopping: true } : {}),
        ...(r.failed ? { failed: r.failed } : {}),
        ...(back ? { canGoBack: back } : {}),
        // A way out of one that failed.
        ...(r.state !== "done" && !r.back && n && !this.self.cannot && !same(n.commit, r.to.commit) ? { newer: versionName(n) } : {}),
        machines: [...r.machines.map((m) => ({ id: m.id, ...(m.pool ? { pool: true } : {}), step: m.step, version: has(m.id, m.pool), ...extras(m.id), ...(m.step === "finishing" && doing(m.id) ? { doing: doing(m.id) } : {}) })), ...rest],
      };
    }
    const local = this.localWorker();
    const machines = [
      ...(local ? [] : [{ id: this.host, pool: true, step: "ready", version: own.name }]),
      ...[...this.c.workers.values()].map((w) => {
        const id = w.info.workerId, on = this.online(id), pool = w === local;
        const step = n && same(w.info.commit, n.commit) ? "done" : !on ? "offline" : !pool && n && !w.features.has("update") ? "installer" : "ready";
        return { id, ...(pool ? { pool: true } : {}), step, version: has(id, pool), ...extras(id), ...(doing(id) ? { doing: doing(id) } : {}) };
      }),
    ].sort((a, b) => Number(!!b.pool) - Number(!!a.pool) || Number(a.step === "offline") - Number(b.step === "offline") || a.id.localeCompare(b.id));
    return {
      ...base,
      phase: n && !this.self.cannot ? ("ready" as const) : ("current" as const),
      ...(n ? { to: versionName(n), news: changesSince(this.self.version, "changes" in n ? n.changes : this.releases.changes(n.id)), ...("archives" in n ? {} : { download: true }) } : {}),
      ...(back ? { canGoBack: back } : {}),
      ...(!n && this.releases.list().some((x) => x.complete && same(x.commit, this.self.version.commit)) ? { rest: true } : {}),
      machines,
    };
  }
}
