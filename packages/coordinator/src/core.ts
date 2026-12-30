import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import type { Secrets, Sender } from "./secrets.js";
import fs from "node:fs";
import path from "node:path";
import type { WebSocket } from "ws";
import {
  buildInfo,
  factsOf,
  formatGroup,
  formatShards,
  meets,
  parseNeed,
  unmetNeeds,
  OFFLINE_AFTER_MS,
  TERMINAL_STATUSES,
  type C2W,
  type DiskUsage,
  type JobSpec,
  type JobStatus,
  type JobSummary,
  type LlmServer,
  type Requirements,
  type SourceSpec,
  type WorkerInfo,
  type GpuState,
  type GpuBenchResult,
  type Shard,
  type ToolInstall,
  type Definitions,
  definitionDirs,
  cutShards,
  describeInstall,
  loadDefinitions,
  shardSizes,
  timeShards,
  usesShardVars,
  usesEach,
  shardLabel,
  plural,
  shardLength,
  capItemChars,
  safeRelative,
  shortHash,
  compareVersions,
  type Loaded,
  type PluginDef,
  Redactor,
  exitCodeText, seesGpusOf, guestCan, MAX_LOG_LINES, verdictOf, compareSame, sdksOf, pickInstall, sdkText, type JobRequirements } from "@maison/shared";
import { askedCaps, buildKey, checkParams, usedCaps, evenSizes, ParamError, pieceSize, pluginTitle, resolveOn, stagePlugin, usesGpu as pluginUsesGpu, type PluginSpec, type Resolved } from "./plugins.js";
import { Stages, bestPieces } from "./stages.js";
import { AgentFlows } from "./flows.js";
import { Apps } from "./apps.js";
import { Bisects } from "./bisect.js";
import { TestSplits } from "./testsplit.js";
import { TestHistory } from "./testhistory.js";
import { allowHosts, type SandboxConfig } from "./sandbox.js";
import { rowToJob, type BundleRow, type DB, type Job, type JobRow, type WorkerRow } from "./db.js";
import { dbProblem } from "./sqlite.js";
import { log, logStats } from "./log.js";
import { ApiError } from "./api.js";
import { ArtifactStore, type ArtifactRecord } from "./artifacts.js";
import { AssetStore } from "./assets.js";
import { Gateway, type GatewayOpts } from "./gateway.js";
import { aiInput, modelName, contradiction, readSummary, summaryRequest, TIMEOUT_MS, type AiSummary } from "./summary.js";
import { sendPortable } from "./gateway.js";
import { ModelRegistry, type ModelsConfig, type Target } from "./models.js";
import { RelayHub } from "./upstream.js";
import { SummaryEvals } from "./evals.js";
import { Refusals } from "./refusals.js";
import { estimate, HISTORY_DAYS, jobKey, modeOf, secs, type Mode, type Sample, median } from "./estimate.js";
import { aliasBundleId, RepoStore, UPKEEP } from "./store.js";

export interface LiveWorker {
  info: WorkerInfo;
  /** The last "guests" message sent to it (workers running inside its machine), to send only changes. */
  guestsSent?: string;
  ws: WebSocket | null;
  status: "online" | "offline";
  lastSeen: number;
  /** Its last message on the coordinator's watch clock (Coordinator.watched): whether it went silent is counted there. */
  seen: number;
  connectedAt: number;
  load1: number;
  memFreeMB: number;
  diskFreeMB: number;
  running: Set<string>;
  healthy: boolean;
  problem?: string;
  /** Jobs that finished on the worker while it was out of touch; their job_done is on its way. Don't hold a slot. */
  awaiting: Map<string, number>;
  /** Offline for so long that its unsent artifacts were given up on. */
  uploadsLost?: boolean;
  /** When its connection closed (cleared on reconnect); it stays "online" until the offline timeout. */
  disconnectedAt?: number;
  /** Repos the worker has a warm clone of (undefined for workers that don't report it). */
  warmRepos?: string[];
  /** Disk used by its caches, clones, workspaces and job folders (undefined for workers that don't report it). */
  diskUsage?: DiskUsage;
  /** CPU busy fraction from the last heartbeat (undefined for workers that don't report it). */
  cpu?: number;
  /** Local model servers it reported in its last heartbeat (undefined: none). */
  llm?: LlmServer[];
  /** Its GPUs' load from the last heartbeat (undefined: none reported). */
  gpu?: GpuState[];
  /** Other programs keep it busy: no new pieces until this clears. */
  busy?: { gpu?: string; cpu?: string; user?: string; memory?: string };
  /** On the coordinator's machine: reads its file store, fetching nothing over the network. */
  assetsHere?: boolean;
  /** GPU memory other programs hold, from the heartbeat. */
  gpuOthersMB?: number;
  /** Someone at the machine: seconds since the last input, from the heartbeat (undefined: it can't tell). */
  presence?: { idleSec: number; source: string; at: number };
  /** Its address as seen by the coordinator (for calling its model server by IP). */
  address?: string;
  /** Optional protocol features the worker declared on register. */
  features: Set<string>;
  /** Jobs we think it runs that were absent from its heartbeats: consecutive misses. */
  missing: Map<string, number>;
  /** After the worker rejected a job (no free slot, unhealthy…), don't offer it work until this time. */
  backoffUntil?: number;
}

export interface SubmitParams {
  repoName: string;
  source: SourceSpec;
  type: string;
  action: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  requirements?: JobRequirements;
  timeoutSec?: number;
  clean?: boolean;
  /** All-OS group the job belongs to. */
  groupId?: string;
  /** Globs of files to keep after the job. */
  artifacts?: string[];
  /** An all-OS run whose systems must write the same files. */
  same?: Job["same"];
  bisect?: Job["bisect"];
  app?: Job["app"];
  /** Run in a fresh checkout and keep it a day if the job fails. */
  keepOnFailure?: boolean;
  /** This job's piece of a sharded group. */
  shard?: Shard;
  /** A plugin job. */
  plugin?: PluginSpec;
  /** A copy of this (straggling) piece, run on another worker; the first to finish wins. */
  dupOf?: string;
  /** Record it as already failed with this reason, without running it (a stage that can't start). */
  failed?: string;
  /** The same for one that isn't wanted any more. */
  cancelled?: string;
  /** Where it was submitted from: "<host>@<address>". */
  origin?: string;
  /** Who sends it: what secrets it may name depends on their key. */
  by?: Sender;
  /** An agent job. */
  agent?: NonNullable<JobSpec["agent"]>;
}

/** A job that uses the GPU (counts against the worker's maxGpuJobs). */
export const usesGpu = (j: { plugin?: PluginSpec }) => !!j.plugin?.gpu && !j.plugin.stage;
/**
 * A machine's GPUs with memory of their own: an integrated GPU's readings (shared system memory) count for
 * its load but never for GPU-memory placement, so a 24 GB card isn't judged by the iGPU beside it, and a Mac with
 * unified memory places as before (no GPU-memory check).
 */
const ownMem = (w: { gpu?: GpuState[] }) => (w.gpu ?? []).filter((g) => !g.integrated);

/** The memory of a machine's largest GPU, when it is known. */
const cardMB = (w: { gpu?: GpuState[] }) => (ownMem(w).length ? Math.max(...ownMem(w).map((g) => g.memTotalMB)) : undefined);

export interface WorkerFilter {
  os?: string;
  type?: string;
  action?: string;
  label?: string;
  onlineOnly?: boolean;
}

/** Milliseconds on a clock that only moves forward: for how long something took or has been silent. */
const mono = () => performance.now();
const MAX_LINE_LEN = 4000;
/**
 * How long after a job's result its worker's lines are still added to its log: lines held on a worker that reached
 * the coordinator after the result (an older worker resends the result first).
 */
const LATE_LOG_MS = 60_000;
/** Clearly more memory: two machines sold with the same amount differ by a little. */
const hasMore = (w: { info: WorkerInfo }, thanMB: number) => w.info.memTotalMB > thanMB * 1.1;
const gbText = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;
const MAX_ATTEMPTS = 3;
/**
 * How many times a job may be given out and never started: those aren't attempts, but a job that a worker
 * can't take (it drops the connection, or crashes on it) mustn't go round for ever.
 */
const MAX_UNSTARTED = 5;
/** How long a worker is skipped after it rejects a job; its next heartbeat showing a free slot lifts it sooner. */
const REJECT_BACKOFF_MS = 3000;

const isTerminal = (s: JobStatus) => TERMINAL_STATUSES.includes(s);

interface Option {
  w: LiveWorker;
  mode: Mode;
  /** Expected run time on an idle machine. */
  est: number;
  /** Expected finish from now: wait for a slot plus run time scaled by load. Infinity: busy, unknown. */
  finishMs: number;
  free: boolean;
  waitMs: number;
  busy: number;
}


/** "timed out", "unreachable (connection refused)", "HTTP 503", ... */
/** What a guest worker runs in, for its host's process list: WSL, a container, else a VM. */
function guestKind(i: WorkerInfo): "wsl" | "container" | "vm" {
  if (i.hardware?.virt?.wsl) return "wsl";
  if (i.labels?.includes("container")) return "container";
  return "vm";
}

function aiError(e: any): string {
  // fetch wraps the socket error; for several addresses tried it is an AggregateError with one per address.
  // Through the relay the worker reports the socket error in words ("the model server failed: ECONNREFUSED").
  const code = e?.cause?.code ?? e?.cause?.errors?.[0]?.code ?? e?.code ?? /\b(E[A-Z]{4,})\b/.exec(String(e?.message))?.[1];
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timed out";
  if (code === "ECONNREFUSED") return "unreachable (connection refused)";
  if (code) return `unreachable (${code})`;
  return `failed (${String(e?.message ?? e).slice(0, 120)})`;
}

const keyOf = (r: Pick<JobRow, "type" | "action" | "command" | "args_json" | "cwd" | "bisect_json">) =>
  // (A run of one class says nothing about how long all the tests take.)
  jobKey({ type: r.type, action: r.action, command: r.command, args: JSON.parse(r.args_json || "[]"), cwd: r.cwd }) + (r.bisect_json && JSON.parse(r.bisect_json).only ? " only" : "");

type Cap = WorkerInfo["capabilities"][number];

/** A toolchain's installs on a machine; an older worker tells only the versions on PATH. */
const installsOf = (cap: Cap | undefined) => cap?.installs ?? (cap ? [{ versions: cap.versions }] : []);

/** Whether a machine's toolchain has the version a job needs: --version's, and for a .NET job the project's own. */
function hasVersion(job: Pick<EligibleJob, "type" | "command" | "requirements">, cap: Cap | undefined): boolean {
  const { version, sdk } = job.requirements ?? {};
  const want = job.type === "dotnet" ? sdk : undefined;
  if (version || (want && !job.command)) return !!pickInstall(installsOf(cap), { want: job.command ? undefined : want, version });
  // Installed only outside PATH: for the jobs that need a version it has.
  return !cap?.installs || cap.versions.length > 0 || (!!want && !!pickInstall(cap.installs, { want }));
}

type EligibleJob = Pick<Job, "type" | "action" | "command" | "requirements" | "artifacts" | "app" | "keepOnFailure"> & Partial<Pick<Job, "id" | "shard" | "plugin" | "source" | "args" | "bisect">>;

/** Megabytes in words: "850 MB", "12.4 GB". */
function gb(mb: number): string {
  return mb < 1024 ? `${Math.round(mb)} MB` : `${(mb / 1024).toFixed(mb < 10 * 1024 ? 1 : 0)} GB`;
}

/** A worker built from a later commit than the coordinator (ahead of the pool, not behind it). */
function newerBuild(i: { commit?: string; committedAt?: string }, bi: { commit: string; committedAt?: string | null }): boolean {
  return !!i.commit && i.commit !== bi.commit && !!i.committedAt && !!bi.committedAt && Date.parse(i.committedAt) > Date.parse(bi.committedAt);
}

/** What placement assumes a worker fetches files at (100 MB/s): only to compare machines. */
const LAN_BYTES_PER_MS = 100_000;

/** Why a machine has no tool its helper would provide: no helper there. */
export const NO_HELPER = "no helper is running there";

/** A time limit in words: "24 hours". */
const inWords = (ms: number) => (ms >= 3600_000 ? `${Math.round(ms / 3600_000)} hours` : ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} s`);

export class Coordinator {
  /** Jobs turned away lately, for the dashboard. */
  readonly refusals = new Refusals();
  readonly workers = new Map<string, LiveWorker>();
  /**
   * What changed, for live views (the desktop indicators): "job" (id) when a job is submitted, starts, makes
   * progress, ends or gets its artifacts or summary; "finished" (id) when it ends; "workers" when one comes, goes or
   * reports. Listeners coalesce; nothing here waits for them.
   */
  readonly changes = new EventEmitter().setMaxListeners(0);
  /** Keys and sessions (set by the server). */
  auth?: import("./auth.js").Auth;
  /** Setup link, join codes, pairing, logins (set by the server). */
  access?: import("./access.js").Access;
  /** The per-user helpers (set by the server). */
  helpers?: import("./helpers.js").Helpers;
  /** Managed agent sessions (set by the server). */
  msessions?: import("./msessions.js").MSessions;
  /** Each unfinished job's next log line number; a finished job's is its log_lines (kept only while it runs). */
  private logSeq = new Map<string, number>();
  private partial = new Map<string, string>();
  private waiters = new Map<string, Set<() => void>>();
  private scheduling = false;
  private rescheduleRequested = false;
  /** Queued jobs waiting for a busy worker expected to finish them sooner, and why. */
  private held = new Map<string, { workerId: string; why: string }>();
  private timers: NodeJS.Timeout[] = [];
  readonly startedAt = Date.now();
  private readonly offlineAfterMs: number;
  /** Per-repo bare repositories holding every pushed commit. */
  readonly store: RepoStore;
  readonly bisects: Bisects;
  readonly apps: Apps;
  readonly testHistory: TestHistory;
  readonly bundlesDir: string;
  readonly artifacts: ArtifactStore;
  readonly assets: AssetStore;
  /** Stages of split jobs: measuring the input first, joining the pieces' outputs, checking the result. */
  readonly stages: Stages;
  readonly testSplits: TestSplits;
  /** Multi-agent flows: competing fixes and pipelines. */
  readonly flows: AgentFlows;
  /** Workers a job should not go back to (they failed it for a machine reason, e.g. GPU out of memory). */
  private avoid = new Map<string, Set<string>>();
  /** Jobs that wait for another machine after such a failure: how they failed, and since when no other one is on. */
  private otherMachine = new Map<string, { since: number; msg: { status: JobStatus; exitCode: number | null; durationMs: number; summary: JobSummary } }>();
  /** Running jobs that someone cancelled: whatever their worker answers, they don't start again or lead to more. */
  private cancelAsked = new Set<string>();
  /** Frames done so far of running pieces (from job_progress). */
  private frames = new Map<string, { done: number; total: number; at: number }>();
  /** Tool and plugin definitions (plugins/ and the configured folders). */
  readonly defs: Definitions;

  /** Named secrets, set by the server from the config folder. */
  secrets?: Secrets;
  /** Scheduled and triggered jobs, set by the server. */
  schedules?: import("./schedules.js").Schedules;

  /** Repository plugins that were refused because nobody approved them yet (the dashboard's Settings page). */
  readonly pluginRequests = new Map<string, { repo: string; plugin: string; hash: string; tool: string; description?: string; at: number; replaces?: string }>();

  /** A setting changed (dashboard or a hand edit of coordinator.json) that takes effect without a restart. */
  updateOptions(o: Partial<Coordinator["opts"]>) {
    Object.assign(this.opts, o);
  }
  /** The options settings read back (what is in effect now). */
  get options(): Readonly<Coordinator["opts"]> {
    return this.opts;
  }

  constructor(
    readonly db: DB,
    private opts: {
      defaultTimeoutSec: number;
      retentionDays: number;
      offlineAfterMs?: number;
      /** How long an offline worker's artifacts are still waited for (the worker's RETRY_MS). */
      uploadGraceMs?: number;
      sweepMs?: number;
      /** A running job is timed out by the coordinator this long after its own timeoutSec (worker didn't report). */
      deadlineGraceMs?: number;
      /** A job missing from heartbeats is only suspicious this long after dispatch (job message may be in flight). */
      missingGraceMs?: number;
      /** How long a worker that rejected a job gets no new ones (unless a heartbeat shows a free slot). */
      rejectBackoffMs?: number;
      /** What placement assumes a worker fetches files at (bytes per ms; tests make it slow). */
      lanBytesPerMs?: number;
      /** A job pinned to a worker (requirements.workerId) fails once that worker has been offline this long. */
      pinnedOfflineGraceMs?: number;
      /** A job fails once no machine could run it for this long. */
      nobodyMs?: number;
      /** Where the per-repo bare repositories live. */
      storeDir: string;
      /** Upload staging area. */
      bundlesDir: string;
      /** Job artifacts: where (default: "artifacts" next to bundlesDir), per-job cap, days kept, disk reserve. */
      artifactsDir?: string;
      artifactMaxMB?: number;
      pluginOutputMaxMB?: number;
      artifactRetentionDays?: number;
      artifactMinFreeMB?: number;
      /** Input files: where (default: "assets" next to bundlesDir) and how long unused ones are kept. */
      assetsDir?: string;
      assetRetentionDays?: number;
      /** More folders of definitions (tools, plugins) besides the built-in plugins/. */
      definitions?: string[];
      /** Installed plugins the owner turned off. */
      disabledPlugins?: string[];
      /** Plugins repositories bring with them that the owner approved: repo, plugin name, content hash. */
      approvedPlugins?: { repo: string; plugin: string; hash: string }[];
      /** Job isolation. */
      sandbox?: SandboxConfig;
      agents?: import("./agents.js").AgentsConfig;
      /** AI failure summaries from workers' local model servers (off by default). `workers`: preference order. */
      aiSummaries?: {
        enabled: boolean;
        workers?: string[];
        timeoutMs?: number;
        /** After a server fails (refused, timed out, bad reply), skip it this long (default 10 min). */
        backoffMs?: number;
      };
      /** Local model servers: exposed ones, servers allowed to load, endpoints registered by URL. */
      models?: ModelsConfig;
      /** The /v1 gateway to the same servers (concurrency per server is shared with summaries). */
      gateway?: GatewayOpts;
    },
  ) {
    for (const { id } of db.prepare("SELECT id FROM jobs WHERE status='running' AND error IS NOT NULL").all() as { id: string }[]) this.cancelAsked.add(id);
    this.store = new RepoStore(opts.storeDir);
    this.testHistory = new TestHistory(db, this.store, (id) => this.workers.get(id)?.info.os.family);
    this.bundlesDir = opts.bundlesDir;
    this.artifacts = new ArtifactStore(opts.artifactsDir ?? path.join(path.dirname(opts.bundlesDir), "artifacts"));
    this.assets = new AssetStore(opts.assetsDir ?? path.join(path.dirname(opts.bundlesDir), "assets"));
    this.assets.onFailed = (sha, why) => this.assetFailed(sha, why);
    this.stages = new Stages(this);
    this.testSplits = new TestSplits(this);
    this.flows = new AgentFlows(this);
    this.bisects = new Bisects(this);
    this.apps = new Apps(this);
    this.defs = loadDefinitions(definitionDirs(opts.definitions));
    for (const pr of this.defs.problems) log.warn(`definitions: ${pr}`);
    fs.mkdirSync(this.bundlesDir, { recursive: true });
    this.offlineAfterMs = opts.offlineAfterMs ?? OFFLINE_AFTER_MS;
    // Workers known from previous runs start offline until they reconnect.
    for (const r of db.prepare("SELECT * FROM workers").all() as WorkerRow[]) {
      this.workers.set(r.id, {
        info: JSON.parse(r.info_json),
        ws: null,
        status: "offline",
        lastSeen: r.last_seen,
        seen: 0,
        connectedAt: 0,
        load1: 0,
        memFreeMB: 0,
        diskFreeMB: 0,
        running: new Set(),
        awaiting: new Map(),
        missing: new Map(),
        features: new Set(),
        healthy: true,
      });
    }
    // A job that moved because its machine's memory was full: not back to one that is no larger.
    const moved = db.prepare("SELECT line FROM logs WHERE job_id=? AND stream='system' AND line LIKE 'requeued: stopped on %' LIMIT 1");
    for (const { id } of db.prepare("SELECT id FROM jobs WHERE status IN ('queued','running')").all() as { id: string }[]) {
      const on = /^requeued: stopped on (.+?): /.exec((moved.get(id) as { line: string } | undefined)?.line ?? "")?.[1];
      const was = on && this.workers.get(on);
      if (was) this.avoid.set(id, this.notLarger(was.info.memTotalMB));
    }
    this.guarded("noting that no worker is connected yet", () => db.prepare("UPDATE workers SET status='offline'").run());
    // Jobs that were running when the coordinator stopped: give workers a grace period to reconnect and claim them.
    // Each periodic task logs a failure and runs again at its next turn: a full disk or a locked database must
    // not stop the coordinator, which carries on by itself once the disk has room or the lock is gone.
    this.timers.push(
      // (A worker tries again after up to 37 s; one is offline after 35 s.)
      setTimeout(() => this.reclaimWhenPossible(), this.offlineAfterMs * 1.25),
      setInterval(() => this.guarded("the sweep", () => this.sweep()), opts.sweepMs ?? 5000).unref(),
      setInterval(() => this.guarded("retention", () => this.retention()), 6 * 3600_000).unref(),
      setInterval(() => this.guarded("expiring artifacts", () => this.expireArtifacts()), 3600_000).unref(),
      setInterval(() => this.guarded("expiring input files", () => this.expireAssets()), 3600_000).unref(),
      setInterval(() => void this.gcBundles().catch((e) => log.error("bundle gc failed", e)), 24 * 3600_000).unref(),
      // Models that could write summaries get tested soon after they appear (not at the first failure).
      setInterval(() => this.guarded("checking summary models", () => this.checkSummaryModels()), 30_000).unref(),
    );
    this.guarded("retention", () => this.retention());
  }

  /** Stop background timers (tests). */
  private closed = false;
  close() {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this._models?.stop();
    this.schedules?.stop();
    this.stages.stop();
    this.flows.stop();
    this.bisects.stop();
  }

  // ---------------- workers ----------------

  /** Machines that take no new jobs because they are being updated (updates.ts), each with the one job it may take. */
  readonly holds = new Map<string, string>();
  /** Worker message types this coordinator doesn't know (from newer workers), counted instead of logged each time. */
  readonly unknownMessages = new Map<string, number>();

  registerWorker(info: WorkerInfo, ws: WebSocket, reportedRunning: string[], reportedFinished: string[] = [], features: string[] = [], address?: string, uploading?: string[]): void {
    const now = Date.now();
    const prev = this.workers.get(info.workerId);
    if (prev?.ws && prev.ws !== ws) {
      log.warn(`worker ${info.workerId} reconnected; closing previous connection`);
      this.relay.workerGone(info.workerId);
      try {
        prev.ws.terminate(); // close() would wait up to 30 s for a peer that is already gone
      } catch {}
    }
    const w: LiveWorker = {
      info,
      ws,
      address,
      status: "online",
      lastSeen: now,
      seen: this.watched(),
      connectedAt: now,
      load1: prev?.load1 ?? 0,
      memFreeMB: prev?.memFreeMB ?? 0,
      diskFreeMB: info.diskFreeMB,
      running: new Set(),
      awaiting: new Map(),
      missing: new Map(),
      features: new Set(features),
      healthy: true,
    };
    this.workers.set(info.workerId, w);
    this.db
      .prepare(
        `INSERT INTO workers (id, info_json, status, first_seen, last_seen) VALUES (?, ?, 'online', ?, ?)
         ON CONFLICT(id) DO UPDATE SET info_json=excluded.info_json, status='online', last_seen=excluded.last_seen`,
      )
      .run(info.workerId, JSON.stringify(info), now, now);

    // Reconcile running jobs.
    const reported = new Set(reportedRunning);
    const finished = new Set(reportedFinished);
    const assigned = this.db
      .prepare("SELECT * FROM jobs WHERE worker_id=? AND status='running'")
      .all(info.workerId) as JobRow[];
    for (const r of assigned) {
      if (reported.has(r.id)) {
        w.running.add(r.id);
        this.runSince(r);
      } else if (finished.has(r.id)) w.awaiting.set(r.id, this.watched()); // its job_done follows right after registration
      else this.requeue(r.id, "worker restarted without the job");
    }
    for (const id of [...reported, ...finished]) {
      if (w.running.has(id) || w.awaiting.has(id)) continue;
      // Requeued while the worker was out of touch (missed heartbeats) but not yet given to anyone else: take it back,
      // also when it is done: its result follows, and given out again it would run a second time.
      const r = this.jobRow(id);
      if (r && r.status === "queued" && r.last_worker_id === info.workerId) {
        this.db.prepare("UPDATE jobs SET status='running', worker_id=?, attempts=MAX(1, attempts), started_at=COALESCE(started_at, ?) WHERE id=?").run(info.workerId, now, id);
        this.changes.emit("job", id);
        if (reported.has(id)) w.running.add(id);
        else w.awaiting.set(id, this.watched());
        this.runSince(r);
        this.appendSystemLog(id, `re-adopted: ${info.workerId} reconnected and ${reported.has(id) ? "is still running" : "has finished"} the job`);
        log.info(`job ${id} re-adopted by ${info.workerId}`);
        continue;
      }
      if (reported.has(id)) this.send(w, { type: "cancel", jobId: id, reason: "job no longer assigned to this worker" });
    }
    // A worker that says what it is still uploading, and doesn't list a job of its own still waiting for artifacts,
    // restarted and lost them.
    if (uploading) this.artifactsLost(info.workerId, `${info.workerId} restarted`, new Set([...uploading, ...reportedFinished]));
    log.info(
      `worker online: ${info.workerId}${address ? ` from ${address.replace(/^::ffff:/, "")}` : ""} (${info.os.family} ${info.os.version} ${info.os.arch}, ${info.cpuCores} cores, bench ${info.benchScore}, caps ${info.capabilities.map((c) => c.type).join(",")})`,
    );
    this.schedule();
  }

  /** Any message from a worker is a sign of life: its heartbeats can wait behind a long log. */
  heard(workerId: string, ws: WebSocket) {
    const w = this.workers.get(workerId);
    if (w?.ws === ws) w.seen = this.watched();
  }

  heartbeat(
    workerId: string,
    hb: {
      load1: number;
      memFreeMB: number;
      diskFreeMB: number;
      llm?: LlmServer[];
      runningJobs: string[];
      finishedJobs?: string[];
      cpu?: number;
      warmRepos?: string[];
      diskUsage?: DiskUsage;
      healthy: boolean;
      problem?: string;
      benchScore?: number;
      bench?: WorkerInfo["bench"];
      gpu?: GpuState[];
      busy?: { gpu?: string; cpu?: string; user?: string; memory?: string };
      gpuOthersMB?: number;
      presence?: { idleSec: number; source: string };
      hardware?: WorkerInfo["hardware"];
      gpuBench?: WorkerInfo["gpuBench"];
      assetsHere?: boolean;
    },
  ) {
    const w = this.workers.get(workerId);
    if (!w) return;
    // A guest's jobs, or the host itself (when it registered), may have changed what its host should know.
    queueMicrotask(() => this.tellHost(w));
    w.gpu = hb.gpu;
    if (hb.gpuBench) w.info = { ...w.info, gpuBench: hb.gpuBench };
    w.assetsHere = hb.assetsHere;
    w.gpuOthersMB = hb.gpuOthersMB;
    w.presence = hb.presence ? { ...hb.presence, at: Date.now() } : undefined;
    // Logged when it starts or stops being busy (GPU, CPU), not each time the reason's figures change.
    const kinds = (b: typeof w.busy) => `${!!b?.gpu}/${!!b?.cpu}/${!!b?.user}/${!!b?.memory}`;
    const was = kinds(w.busy);
    w.busy = hb.busy && (hb.busy.gpu || hb.busy.cpu || hb.busy.user || hb.busy.memory) ? hb.busy : undefined;
    if (kinds(w.busy) !== was) {
      log.info(w.busy ? `worker ${workerId} busy (${[w.busy.gpu, w.busy.cpu, w.busy.user, w.busy.memory].filter(Boolean).join("; ")}): no new ${w.busy.memory ? "jobs" : "pieces"}` : `worker ${workerId} calm again: takes pieces`);
      setImmediate(() => this.closed || this.guarded("placing jobs", () => this.schedule()));
    }
    if (hb.benchScore && hb.bench && JSON.stringify(hb.bench) !== JSON.stringify(w.info.bench)) {
      if (hb.benchScore !== w.info.benchScore)
        log.info(`worker ${workerId} bench ${w.info.benchScore} -> ${hb.benchScore}${hb.bench.loaded ? " (measured under load)" : hb.bench.stale ? " (stale)" : ""}`);
      w.info = { ...w.info, benchScore: hb.benchScore, bench: hb.bench };
      this.db.prepare("UPDATE workers SET info_json=? WHERE id=?").run(JSON.stringify(w.info), workerId);
    }
    // Hardware re-read or disks re-measured: its facts (disk.seqreadmbps...) change with it.
    if (hb.hardware && JSON.stringify(hb.hardware) !== JSON.stringify(w.info.hardware)) {
      w.info = { ...w.info, hardware: hb.hardware };
      this.db.prepare("UPDATE workers SET info_json=? WHERE id=?").run(JSON.stringify(w.info), workerId);
      this.changes.emit("workers");
    }
    if (w.healthy !== hb.healthy) log.warn(`worker ${workerId} ${hb.healthy ? "healthy again" : `unhealthy: ${hb.problem}`}`);
    w.healthy = hb.healthy;
    w.problem = hb.problem;
    w.lastSeen = Date.now();
    w.seen = this.watched();
    w.load1 = hb.load1;
    w.cpu = hb.cpu;
    w.llm = hb.llm?.length ? hb.llm : undefined;
    if (hb.warmRepos) w.warmRepos = hb.warmRepos;
    if (hb.diskUsage) w.diskUsage = hb.diskUsage;
    w.memFreeMB = hb.memFreeMB;
    w.diskFreeMB = hb.diskFreeMB;
    if (w.status === "offline") w.status = "online";
    if (w.backoffUntil && hb.healthy && hb.runningJobs.length < w.info.maxConcurrentJobs) w.backoffUntil = undefined;
    this.db.prepare("UPDATE workers SET last_seen=?, status='online' WHERE id=?").run(w.lastSeen, workerId);
    // Jobs we think it runs but it doesn't report (job message or job_done lost, worker bug): requeue after
    // two consecutive misses, once the dispatch is old enough that the job message can't still be in flight.
    const reportedNow = new Set([...hb.runningJobs, ...(hb.finishedJobs ?? [])]);
    for (const id of [...w.running]) {
      if (reportedNow.has(id)) {
        w.missing.delete(id);
        continue;
      }
      const r = this.jobRow(id);
      if (!r || r.status !== "running" || Date.now() - (r.started_at ?? 0) < (this.opts.missingGraceMs ?? 15_000)) continue;
      const n = (w.missing.get(id) ?? 0) + 1;
      w.missing.set(id, n);
      if (n >= 2) {
        w.missing.delete(id);
        this.requeue(id, `${workerId} is not running the job (absent from its last ${n} heartbeats)`);
      }
    }
    // Jobs it runs that we don't know: cancel.
    for (const id of hb.runningJobs) {
      if (!w.running.has(id)) {
        const r = this.jobRow(id);
        if (!r || r.worker_id !== workerId || r.status !== "running") this.send(w, { type: "cancel", jobId: id, reason: "not assigned" });
      }
    }
    this.changes.emit("workers");
    this.schedule();
  }

  disconnected(workerId: string, ws: WebSocket) {
    const w = this.workers.get(workerId);
    if (!w || w.ws !== ws) return;
    w.ws = null;
    w.disconnectedAt = Date.now();
    this.relay.workerGone(workerId);
    this.changes.emit("workers");
    log.info(`worker ${workerId} disconnected (will be marked offline if it does not reconnect)`);
  }

  /** Since when a pinned job's worker has been unavailable (undefined while it is online). */
  private pinnedOfflineSince(job: Pick<JobRow, "requirements_json" | "created_at">): { workerId: string; since: number } | undefined {
    const id = (JSON.parse(job.requirements_json) as Requirements).workerId;
    if (!id) return undefined;
    const w = this.workers.get(id);
    if (w && w.status === "online" && w.ws) return undefined;
    return { workerId: id, since: Math.max(Date.now() - (this.watched() - (w?.seen ?? 0)), job.created_at) };
  }

  private get pinnedGraceMs() {
    return this.opts.pinnedOfflineGraceMs ?? 600_000;
  }

  private get nobodyMs() {
    return this.opts.nobodyMs ?? 24 * 3600_000;
  }

  /** Since when no machine that is on can run it (on the watch clock), for each such waiting job. */
  private nobody = new Map<string, number>();
  private nobodyLooked = 0;

  /**
   * End the jobs that no machine came for. One that is on but busy or paused is there.
   * shortcut: counted from the coordinator's start, so one that is restarted every day never ends them; keep the times
   * in the database if somebody runs it that way.
   */
  private endUnwanted() {
    const now = this.watched();
    if (now - this.nobodyLooked < Math.min(60_000, this.nobodyMs / 10)) return;
    this.nobodyLooked = now;
    const on = [...this.workers.values()].filter((w) => w.status === "online");
    const since = new Map<string, number>();
    const told = new Map<string, boolean>();
    for (const r of this.db.prepare("SELECT * FROM jobs WHERE status='queued'").all() as JobRow[]) {
      const job = rowToJob(r);
      if (this.otherMachine.has(r.id)) continue; // (it has a time of its own, see sweep)
      const alike = !job.shard || this.avoid.has(r.id) ? r.id : this.alike(job);
      if (!told.has(alike)) told.set(alike, on.some((w) => this.eligible(job, w)));
      if (!told.get(alike)) since.set(r.id, this.nobody.get(r.id) ?? now);
    }
    this.nobody = since;
    for (const [id, at] of since) {
      if (now - at <= this.nobodyMs) continue;
      const r = this.jobRow(id);
      // (Ended with another piece of its group; or its own machine is off, which has a time of its own.)
      if (r?.status !== "queued" || this.pinnedOfflineSince(r)) continue;
      const why = this.explainQueued(rowToJob(r), undefined, true);
      const error = `no machine could run it for ${inWords(this.nobodyMs)}`;
      this.finish(id, { status: "failed", exitCode: null, durationMs: 0, summary: { failures: [], errors: [`${error}: ${why}`], steps: [] }, error });
    }
  }

  /** How long this job waits without a machine that could run it, in words. */
  waitLimit = (id: string) => inWords(this.otherMachine.has(id) ? this.pinnedGraceMs : this.nobodyMs);

  /** The same for a split's pieces that differ only in what they work on. */
  private alike = (job: Job) => JSON.stringify([job.groupId, job.type, job.action, job.command, job.requirements, job.plugin]);

  private sweep() {
    this.watch = { ms: this.watched(), at: mono() };
    const now = Date.now();
    // Jobs pinned to a worker that has been offline too long: fail them instead of queueing forever.
    for (const r of this.db.prepare("SELECT * FROM jobs WHERE status='queued' AND requirements_json LIKE '%workerId%'").all() as JobRow[]) {
      const off = this.pinnedOfflineSince(r);
      if (off && now - off.since > this.pinnedGraceMs) {
        const error = `worker ${off.workerId} offline`;
        this.finish(r.id, {
          status: "failed",
          exitCode: null,
          durationMs: 0,
          summary: { failures: [], errors: [`${error} for more than ${Math.round(this.pinnedGraceMs / 1000)} s; the job was pinned to it (requirements.workerId)`], steps: [] },
          error,
        });
      }
    }
    // Jobs that failed on a machine and wait for another one, while every other one is off: after the same time they end
    // with what went wrong.
    for (const [id, o] of this.otherMachine) {
      const job = this.getJob(id);
      if (job?.status !== "queued" || [...this.workers.values()].some((w) => w.status === "online" && w.info.placement !== "paused" && this.eligible(job, w))) o.since = this.watched();
      else if (this.watched() - o.since > this.pinnedGraceMs) {
        const r = this.jobRow(id)!;
        this.appendSystemLog(id, `no other machine that can run it came on within ${Math.round(this.pinnedGraceMs / 1000)} s`);
        this.finish(id, o.msg);
        this.settled(r, r.last_worker_id ?? "?", o.msg.status);
      }
    }
    this.endUnwanted();
    // Coordinator-side deadline: the worker enforces timeoutSec itself, this catches the cases where it can't or
    // its report got lost (otherwise the job would stay "running" forever while heartbeats keep flowing).
    const grace = this.opts.deadlineGraceMs ?? 20_000; // + sweep interval (5 s): timed out within timeoutSec + 25 s
    // Only a job whose worker could have said so: one that is out of touch, or about to hand in its result, isn't late.
    // One from before this coordinator's start counts from when its worker is back; without one it is reclaimed.
    const overdue: [JobRow, number][] = [];
    for (const r of this.db.prepare("SELECT * FROM jobs WHERE status='running' AND started_at IS NOT NULL").all() as JobRow[]) {
      const start = this.runStart.get(r.id);
      const w = r.worker_id ? this.workers.get(r.worker_id) : undefined;
      if (start === undefined || (w?.status === "online" && (!w.ws || w.awaiting.has(r.id)))) continue;
      const ran = Math.round(this.watched() - start);
      if (ran > r.timeout_sec * 1000 + grace) overdue.push([r, ran]);
    }
    for (const [r, ran] of overdue) {
      const w = r.worker_id ? this.workers.get(r.worker_id) : undefined;
      if (w) this.send(w, { type: "cancel", jobId: r.id, reason: "coordinator deadline passed" });
      this.finish(r.id, {
        status: "timeout",
        exitCode: null,
        durationMs: ran,
        summary: { failures: [], errors: [], steps: [], note: `no result from ${r.worker_id ?? "worker"} within timeoutSec ${r.timeout_sec}s + ${Math.round(grace / 1000)}s` },
      });
      // (An update of the machine doesn't wait for them; if they come after all, they are taken.)
      if (r.artifact_globs) this.setArtifacts(r.id, { status: "failed", message: "the machine never said how the job ended; run the job again to get its artifacts" });
    }
    for (const [id, w] of this.workers) {
      // Not as soon as it is offline: a worker whose network comes back sends its files again for 5 minutes.
      if (w.status === "offline" && !w.uploadsLost && this.watched() - w.seen > this.offlineAfterMs + (this.opts.uploadGraceMs ?? 5 * 60_000)) {
        this.artifactsLost(id, `${id} went offline`);
        w.uploadsLost = true;
      }
      if (w.status === "online" && this.watched() - w.seen > this.offlineAfterMs) {
        w.status = "offline";
        this.changes.emit("workers");
        try {
          w.ws?.terminate();
        } catch {}
        w.ws = null;
        w.running.clear();
        w.awaiting.clear();
        log.warn(`worker ${id} offline (missed heartbeats); its jobs are given out again`);
        this.db.prepare("UPDATE workers SET status='offline' WHERE id=?").run(id);
      }
      // At each look, from the database: a job that couldn't be given back (a full disk, a lock) is at the next one.
      if (w.status === "offline" && w.connectedAt)
        for (const r of this.db.prepare("SELECT id FROM jobs WHERE status='running' AND worker_id=?").all(id) as { id: string }[]) this.requeue(r.id, `worker ${id} went offline`);
      for (const [jobId, since] of w.awaiting) {
        if (this.watched() - since > 60_000) {
          w.awaiting.delete(jobId);
          this.requeue(jobId, `worker ${id} reported the job finished but never delivered the result`);
        }
      }
    }
  }

  /**
   * How long the coordinator has watched its machines, in ms: what silence and running times are counted by. It stands
   * still while the coordinator does (busy for a long time, its computer asleep, not running), so no machine is taken
   * for gone, and no job for late, over messages that still wait to be read.
   */
  watched(): number {
    return this.watch.ms + Math.min(mono() - this.watch.at, 2 * (this.opts.sweepMs ?? 5000));
  }
  private watch = { ms: 0, at: mono() };

  /** When each running job started, on the watch clock. */
  private readonly runStart = new Map<string, number>();

  /** A job found running (a worker reports it after a restart): its limit counts from here. The worker keeps the real one. */
  private runSince(r: Pick<JobRow, "id">) {
    if (!this.runStart.has(r.id)) this.runStart.set(r.id, this.watched());
  }

  /** The last failure each periodic task logged, so a failure that repeats every 5 s is logged once. */
  private readonly failing = new Map<string, string>();

  /** Run a periodic task; log its failure (once while it repeats) and when it works again. True when it worked. */
  guarded(what: string, fn: () => unknown): boolean {
    const worked = () => {
      if (this.failing.delete(what)) log.info(`${what} works again`);
      return true;
    };
    const failed = (e: any) => {
      const storage = dbProblem(e, this.db.name);
      if (storage) this.noteStorage(storage.message);
      const why = storage?.message ?? String(e?.message ?? e);
      if (this.failing.get(what) !== why) log.error(`${what} failed: ${why}; it runs again at its next turn`);
      this.failing.set(what, why);
      return false;
    };
    try {
      const r = fn();
      if (!(r instanceof Promise)) return worked();
      void r.then(worked, failed);
      return true;
    } catch (e: any) {
      return failed(e);
    }
  }

  /** The last storage problem anything ran into (a task, a request, a worker's message), on the monotonic clock. */
  private storage?: { message: string; at: number };
  noteStorage(message: string) {
    this.storage = { message, at: mono() };
  }

  /** The storage trouble the coordinator is in now, for its health check: one met in the last minute. */
  storageProblem(): string | undefined {
    return this.storage && mono() - this.storage.at < 60_000 ? this.storage.message : undefined;
  }

  /** Jobs left running by the previous run: reclaimed once workers had time to reconnect, retried until it works. */
  private reclaimWhenPossible() {
    if (this.closed) return;
    if (!this.guarded("reclaiming jobs left running", () => this.reclaimOrphans())) this.timers.push(setTimeout(() => this.reclaimWhenPossible(), 5000));
  }

  private reclaimOrphans() {
    const rows = this.db.prepare("SELECT * FROM jobs WHERE status='running'").all() as JobRow[];
    for (const r of rows) {
      const w = r.worker_id ? this.workers.get(r.worker_id) : undefined;
      if (!w || w.status !== "online" || !(w.running.has(r.id) || w.awaiting.has(r.id))) this.requeue(r.id, "coordinator restarted and no worker claimed the job");
    }
  }

  // ---------------- artifacts ----------------

  get artifactMaxMB() {
    return this.opts.artifactMaxMB ?? 500;
  }
  /** The cap for one job's artifacts: a plugin job's outputs are its result and get pluginOutputMaxMB. */
  artifactCapMB(job: { plugin?: unknown }) {
    return job.plugin ? (this.opts.pluginOutputMaxMB ?? 20480) : this.artifactMaxMB;
  }
  get artifactRetentionDays() {
    return this.opts.artifactRetentionDays ?? 7;
  }
  get artifactMinFreeMB() {
    return this.opts.artifactMinFreeMB ?? 2048;
  }

  setArtifacts(id: string, rec: ArtifactRecord) {
    this.db.prepare("UPDATE jobs SET artifacts=? WHERE id=?").run(JSON.stringify(rec), id);
    log.info(`job ${id} artifacts: ${rec.status}${rec.message ? `: ${rec.message}` : ""}`);
    this.notify(id);
    this.stages.changed(id);
  }

  /**
   * Jobs this worker finished whose artifacts never arrived, when the worker went away: their verdict stands,
   * and their artifacts say so now, not half an hour later. `still`: jobs it says it is still sending.
   */
  private artifactsLost(workerId: string, why: string, still: Set<string> = new Set()) {
    const rows = this.db
      .prepare("SELECT id FROM jobs WHERE worker_id=? AND artifact_globs IS NOT NULL AND artifacts IS NULL AND finished_at IS NOT NULL AND status IN ('passed','failed','error','timeout')")
      .all(workerId) as { id: string }[];
    for (const { id } of rows) {
      if (still.has(id)) continue;
      this.setArtifacts(id, { status: "failed", message: `${why} before its artifacts arrived; run the job again to get its artifacts` });
      this.appendSystemLog(id, `artifacts lost: ${why} before they arrived`);
    }
  }

  /** When a job's stored artifacts expire (ms), or undefined. */
  artifactsExpireAt(j: Pick<Job, "finishedAt" | "artifactRecord">): number | undefined {
    if (j.artifactRecord?.status !== "stored") return undefined;
    return (j.finishedAt ?? j.artifactRecord.storedAt ?? Date.now()) + this.artifactRetentionDays * 86400_000;
  }

  /** Delete artifacts past their time, and folders of jobs that are gone. */
  async expireArtifacts(now = Date.now()): Promise<number> {
    let n = 0;
    for (const [i, id] of this.artifacts.jobs().entries()) {
      if (i % 50 === 49) await new Promise((next) => setImmediate(next)); // (others get their turn)
      if (this.closed) return n;
      const j = this.getJob(id);
      const at = j ? this.artifactsExpireAt(j) : 0;
      if (at !== undefined && at > now) continue;
      this.artifacts.remove(id);
      if (j?.artifactRecord?.status === "stored") this.setArtifacts(id, { ...j.artifactRecord, status: "expired", message: `deleted after ${this.artifactRetentionDays} days` });
      n++;
    }
    try {
      this.artifacts.sweepTemp();
    } catch {}
    if (n) log.info(`artifacts: removed ${n} expired`);
    return n;
  }

  /** maison forget-artifacts: delete a job's stored artifacts now. */
  forgetArtifacts(id: string): { ok: boolean; message: string } {
    const j = this.getJob(id);
    if (!j) return { ok: false, message: `no such job ${id}` };
    const had = this.artifacts.remove(id);
    if (j.artifactRecord?.status === "stored") this.setArtifacts(id, { ...j.artifactRecord, status: "deleted", message: "deleted on request" });
    return { ok: true, message: had ? `deleted the artifacts of ${id}` : `${id} had no stored artifacts` };
  }

  get assetRetentionDays() {
    return this.opts.assetRetentionDays ?? 30;
  }

  /**
   * Delete render inputs unused for assetRetentionDays, and the copies of outputs that a split's later steps got when
   * those outputs go (hourly); never those of a job still to run.
   */
  async expireAssets(now = Date.now()) {
    const before = (days: number) => now - days * 86_400_000;
    const jobs = this.db.prepare("SELECT source_json, plugin_json FROM jobs WHERE status IN ('queued','running')").all() as { source_json: string; plugin_json: string | null }[];
    const needed = new Set<string>(jobs.flatMap((j) => [JSON.parse(j.source_json).manifest, j.plugin_json && JSON.parse(j.plugin_json).def]).filter(Boolean));
    const r = await this.assets.sweep(before(this.assetRetentionDays), before(Math.min(this.artifactRetentionDays, this.assetRetentionDays)), needed);
    if (r.manifests || r.blobs) log.info(`assets: deleted ${r.manifests} manifest(s) and ${r.blobs} file(s) (${Math.round(r.bytes / 1048576)} MB) past their time`);
    this.assetsSize = undefined;
    return r;
  }

  private assetsSize?: { bytes: number; at: number };
  assetsBytes(): number {
    if (!this.assetsSize || Date.now() - this.assetsSize.at > 60_000) this.assetsSize = { bytes: this.assets.totalBytes(), at: Date.now() };
    return this.assetsSize.bytes;
  }

  /** Delete what is too old, a little at a time with everything else in between: a month's logs take minutes. */
  private async retention() {
    const cutoff = Date.now() - this.opts.retentionDays * 86400_000;
    let n = 0;
    for (let old: { id: string }[]; (old = this.db.prepare("SELECT id FROM jobs WHERE finished_at < ? LIMIT 200").all(cutoff) as { id: string }[]).length; )
      for (const { id } of old) {
        for (let more = true; more; ) {
          more = this.db.prepare("DELETE FROM logs WHERE job_id=? AND seq IN (SELECT seq FROM logs WHERE job_id=? ORDER BY seq DESC LIMIT 1000)").run(id, id).changes === 1000;
          if (!more) n += this.db.prepare("DELETE FROM jobs WHERE id=?").run(id).changes;
          await new Promise((next) => setImmediate(next));
          if (this.closed) return;
        }
      }
    this.db.prepare("DELETE FROM footprints WHERE at < ?").run(Date.now() - HISTORY_DAYS * 86400_000);
    this.db.prepare(`DELETE FROM history WHERE finished_at < ?`).run(cutoff - 60 * 86400_000);
    this.db.prepare(`DELETE FROM schedule_runs WHERE at < ?`).run(cutoff);
    this.testHistory.retention();
    this.bisects.forget();
    this.apps.expire();
    if (n) log.info(`retention: deleted ${n} old jobs`);
  }

  /** Ask a worker to re-run its benchmark; resolves with the new figures (or the old ones on timeout). */
  async rebench(id: string, timeoutMs = 30_000): Promise<{ ok: boolean; message: string; benchScore?: number; bench?: WorkerInfo["bench"] }> {
    const w = this.workers.get(id);
    if (!w || w.status !== "online" || !w.ws) return { ok: false, message: "worker not connected" };
    if (!w.features.has("rebench")) return { ok: false, message: `worker runs ${w.info.agentVersion}, which predates rebench on request; update it` };
    if (w.running.size) return { ok: false, message: `worker is running ${w.running.size} job(s); try when idle` };
    const before = w.info.bench?.measuredAt;
    if (!this.send(w, { type: "rebench" })) return { ok: false, message: "send failed" };
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 500));
      if (w.info.bench?.measuredAt !== before) return { ok: true, message: "re-measured", benchScore: w.info.benchScore, bench: w.info.bench };
    }
    return { ok: false, message: "no new measurement within timeout (older worker version?)", benchScore: w.info.benchScore, bench: w.info.bench };
  }

  /**
   * Ask a worker to check its tools again, without the benchmark. It registers again once done: resolves
   * then, with what it found. A worker running jobs checks once they finish.
   */
  async rescan(id: string, timeoutMs = 300_000): Promise<{ ok: boolean; message: string; tools?: string[] }> {
    const w = this.workers.get(id);
    if (!w || w.status !== "online" || !w.ws) return { ok: false, message: `${id} isn't online` };
    if (!w.features.has("rescan")) return { ok: false, message: `${id} runs ${w.info.agentVersion}, which can't rescan. Update it, or use maison worker rebench ${id}` };
    const before = w.connectedAt;
    if (!this.send(w, { type: "rescan" })) return { ok: false, message: "the message to the worker couldn't be sent" };
    if (w.running.size) return { ok: true, message: `${id} checks its tools once its ${w.running.size} running job(s) finish` };
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 500));
      const now = this.workers.get(id);
      if (now && now.connectedAt !== before && now.status === "online") {
        const tools = (now.info.tools ?? []).map((t) => t.name);
        return { ok: true, message: `${id} checked its tools again`, tools };
      }
    }
    return { ok: false, message: `${id} didn't register again within ${Math.round(timeoutMs / 1000)} s. Its log says why` };
  }

  /** Remove an offline worker from the registry (e.g. a decommissioned machine). */
  forgetWorker(id: string): { ok: boolean; message: string } {
    const w = this.workers.get(id);
    if (!w) return { ok: false, message: "no such worker" };
    if (w.status === "online") return { ok: false, message: "worker is online; stop it first" };
    this.artifactsLost(id, `${id} was removed`);
    this.workers.delete(id);
    this.db.prepare("DELETE FROM workers WHERE id=?").run(id);
    return { ok: true, message: `forgot ${id}` };
  }

  listWorkers(filter: WorkerFilter = {}) {
    const out = [];
    for (const w of this.workers.values()) {
      if (filter.onlineOnly && w.status !== "online") continue;
      if (filter.os && w.info.os.family !== filter.os) continue;
      if (filter.label && !w.info.labels.includes(filter.label)) continue;
      if (filter.type) {
        const cap = w.info.capabilities.find((c) => c.type === filter.type);
        if (!cap) continue;
        if (filter.action && !cap.actions.includes(filter.action)) continue;
      }
      out.push(this.describeWorker(w));
    }
    return out.sort((a, b) => Number(b.online) - Number(a.online) || b.benchScore - a.benchScore);
  }

  private describeWorker(w: LiveWorker) {
    const i = w.info;
    return {
      workerId: i.workerId,
      online: w.status === "online",
      connected: !!w.ws,
      healthy: w.healthy,
      ...(w.problem && !w.healthy ? { problem: w.problem } : {}),
      hostname: i.hostname,
      os: `${i.os.family} ${i.os.version} ${i.os.arch}`,
      cpuCores: i.cpuCores,
      memTotalMB: i.memTotalMB,
      benchScore: i.benchScore,
      ...(i.bench ? { bench: i.bench } : {}),
      ...(i.hardware ? { hardware: i.hardware } : {}),
      labels: i.labels,
      ...(i.placement === "on-request" ? { placement: "on-request" } : {}),
      ...(i.sharesHardwareWith ? { sharesHardwareWith: i.sharesHardwareWith } : {}),
      ...this.machineUse(w),
      facts: factsOf(i),
      capabilities: i.capabilities.map((c) => ({
        type: c.type,
        versions: sdksOf(c),
        actions: c.actions,
        ...(Object.keys(c.tools).length ? { tools: c.tools } : {}),
      })),
      load: { load1: Math.round(w.load1 * 100) / 100, running: w.running.size, maxConcurrentJobs: i.maxConcurrentJobs },
      ...(w.gpu?.length || this.gpuCapable(w) ? { gpu: { jobs: this.gpuJobsOn(w.info.workerId), maxGpuJobs: this.maxGpu(w), devices: w.gpu ?? [] } } : {}),
      ...(w.busy ? { busy: w.busy } : {}),
      ...(i.tools?.length ? { tools: i.tools.map((t) => ({ tool: t.tool, name: t.name, version: t.version, path: t.path, fingerprint: t.fingerprint, ...(t.preferred ? { preferred: true } : {}), caps: t.caps })) } : {}),
      ...(i.gpuBench ? { gpuBench: i.gpuBench } : {}),
      memFreeMB: w.memFreeMB,
      diskFreeMB: w.diskFreeMB,
      ...(w.presence ? { idleSec: w.presence.idleSec + Math.floor((Date.now() - w.presence.at) / 1000), idleSource: w.presence.source } : {}),
      ...(w.diskUsage ? { diskUsage: w.diskUsage } : {}),
      lastSeen: new Date(w.lastSeen).toISOString(),
      agentVersion: i.agentVersion,
      version: i.commit ?? i.agentVersion,
      upToDate: !!i.commit && i.commit === buildInfo().commit,
      ...(newerBuild(i, buildInfo()) ? { newer: true } : {}),
    };
  }

  /**
   * Everything the dashboard shows, in one response: the coordinator, workers (slots, CPU, version), jobs of the
   * last `windowMs` (and all running ones) with their slot lane and timing breakdown, the queue with reasons, repos.
   */
  status(windowMs = 2 * 3600_000) {
    const now = Date.now();
    const bi = buildInfo();
    const workers = [...this.workers.values()]
      .map((w) => {
        const i = w.info;
        return {
          id: i.workerId,
          online: w.status === "online",
          healthy: w.healthy,
          ...(w.problem && !w.healthy ? { problem: w.problem } : {}),
          os: `${i.os.family} ${i.os.version} ${i.os.arch}`,
          osFamily: i.os.family,
          threads: i.cpuCores,
          memGB: Math.round(i.memTotalMB / 1024),
          slots: { used: w.running.size, max: i.maxConcurrentJobs },
          ...(i.sharesHardwareWith ? { sharesHardwareWith: i.sharesHardwareWith } : {}),
          ...(w.gpu?.length || this.gpuCapable(w)
            ? { gpu: { jobs: this.gpuJobsOn(i.workerId), maxJobs: this.maxGpu(w), devices: w.gpu ?? [], proven: this.gpuCaps(w) } }
            : {}),
          ...(w.busy ? { busy: w.busy } : {}),
          ...(w.presence ? { idleSec: w.presence.idleSec + Math.floor((now - w.presence.at) / 1000) } : {}),
          memTotalMB: i.memTotalMB,
          memFreeMB: w.memFreeMB,
          tools: (i.tools ?? []).map(describeInstall),
          cpu: w.cpu !== undefined ? Math.round(w.cpu * 100) : i.os.family === "windows" ? null : Math.min(100, Math.round((w.load1 / Math.max(1, i.cpuCores)) * 100)),
          load1: Math.round(w.load1 * 100) / 100,
          diskFreeMB: w.diskFreeMB,
          bench: i.benchScore,
          benchNote: i.bench?.stale ? "reused idle score (machine busy at start)" : i.bench?.loaded ? "measured under load" : "measured idle",
          ...(i.hardware ? { hardware: i.hardware } : {}),
          ...(i.gpuBench ? { gpuBench: i.gpuBench } : {}),
          capabilities: i.capabilities.map((c) => ({ type: c.type, versions: sdksOf(c) })),
          labels: i.labels,
          version: i.commit ?? i.agentVersion,
          upToDate: !!i.commit && i.commit === bi.commit,
          ...(newerBuild(i, bi) ? { newer: true } : {}),
          lastSeenSec: Math.round((now - w.lastSeen) / 1000),
          connected: !!w.ws && w.ws.readyState === 1,
          ...(!w.ws && w.disconnectedAt ? { disconnectedSec: Math.round((now - w.disconnectedAt) / 1000) } : {}),
        };
      })
      .sort((a, b) => Number(b.online) - Number(a.online) || b.bench - a.bench);
    const rows = this.db
      .prepare("SELECT * FROM jobs WHERE status='running' OR (finished_at IS NOT NULL AND finished_at >= ?) OR (status='queued') ORDER BY created_at")
      .all(now - windowMs) as JobRow[];
    const task = (j: Job) => `${j.type}/${j.action}${j.command ? ` (${j.command})` : ""}`;
    const jobs = rows
      .map(rowToJob)
      .filter((j) => j.status !== "queued")
      .map((j) => ({
        id: j.id,
        repo: j.repoName,
        task: task(j),
        worker: j.workerId ?? null,
        slot: j.slot ?? null,
        status: j.status,
        queuedAt: j.createdAt,
        startedAt: j.startedAt ?? null,
        finishedAt: j.finishedAt ?? null,
        attempts: j.attempts,
        ...(j.status === "running" ? this.liveTimings(j, now) : { timings: jobTimings(j) }),
        ...(j.summary?.tests ? { tests: j.summary.tests } : {}),
      }));
    const said = new Map<string, string>();
    const queue = rows
      .map(rowToJob)
      .filter((j) => j.status === "queued")
      .map((j) => ({ id: j.id, repo: j.repoName, task: task(j), needs: j.requirements ?? {}, why: this.explainQueued(j, said), queuedAt: j.createdAt }));
    const online = [...this.workers.values()].filter((w) => w.status === "online");
    const reporting = online.filter((w) => w.warmRepos);
    const repos = (
      this.db.prepare("SELECT repo_name, MAX(created_at) last, COUNT(*) n FROM bundles GROUP BY repo_name ORDER BY last DESC LIMIT 50").all() as {
        repo_name: string;
        last: number;
        n: number;
      }[]
    ).map((r) => ({
      name: r.repo_name,
      lastPushAt: r.last,
      pushes: r.n,
      sizeBytes: this.repoSize(r.repo_name),
      warmOn: reporting.filter((w) => w.warmRepos!.includes(r.repo_name)).length,
      warmKnown: reporting.length,
    }));
    let dataFreeBytes: number | null = null;
    try {
      const st = fs.statfsSync(this.opts.storeDir);
      dataFreeBytes = st.bavail * st.bsize;
    } catch {}
    let dbBytes = 0;
    for (const ext of ["", "-wal"]) {
      try {
        dbBytes += fs.statSync(this.db.name + ext).size;
      } catch {}
    }
    return {
      coordinator: { version: bi.version, commit: bi.commit, tag: bi.tag, startedAt: this.startedAt, uptimeSec: Math.round((now - this.startedAt) / 1000) },
      workers,
      jobs,
      queue,
      repos,
      health: { dataFreeBytes, dbBytes, artifactsBytes: this.artifacts.totalBytes(), assetsBytes: this.assetsBytes(), errors: logStats.errors },
      models: this.modelsStatus(),
      generatedAt: now,
    };
  }

  /** Local model servers in the pool, for the dashboard and list_models: found, exposed, loaded, tested. */
  modelsStatus() {
    const usable = this.aiTargets();
    const summaries = !!this.opts.aiSummaries?.enabled;
    return {
      aiSummaries: summaries,
      evalSet: this.evals.hash,
      servers: this.models.servers().map((v) => {
        const i = usable.findIndex((t) => t.key === v.key);
        const off = i >= 0 && this.aiBackedOff(v.owner);
        return {
          ...v,
          workerId: v.owner,
          // The first fields for this, kept for older dashboards and scripts.
          model: v.models.find((m) => m.loaded)?.id ?? null,
          listed: v.models.length,
          inFlight: this.gateway.inFlight(v.owner),
          relayed: this.relay.open(v.owner),
          role: off ? "backing off" : i === 0 ? "primary" : i > 0 ? "fallback" : null,
          ...(off ? { problem: off.why } : {}),
          models: v.models.map((m) => ({ ...m, ...(summaries && v.exposed && m.loaded ? { summaries: this.evals.status({ key: v.key, model: m.id }) } : {}) })),
        };
      }),
    };
  }

  // ---------------- jobs ----------------

  submitJob(p: SubmitParams): Job {
    return this.submitJobs([p])[0]!;
  }

  /** Several jobs, all or none (a full disk halfway must not leave a group short of pieces), then placed in one pass. */
  submitJobs(ps: SubmitParams[]): Job[] {
    const ids = this.db.transaction(() => ps.map((p) => this.insertJob(p)))();
    for (const m of new Set(ps.map((p) => p.source.kind === "assets" && p.source.manifest))) if (m) this.assets.use(m);
    ids.forEach((id, i) => {
      const p = ps[i]!;
      this.logSeq.set(id, 0);
      log.info(`job ${id} submitted: ${p.repoName} ${p.type}/${p.action}`);
      this.changes.emit("job", id);
      if (p.failed) this.finish(id, { status: "error", exitCode: null, durationMs: 0, summary: { failures: [], errors: [p.failed], steps: [], note: p.failed } });
      else if (p.cancelled) this.finish(id, { status: "cancelled", exitCode: null, durationMs: 0, summary: { failures: [], errors: [], steps: [], note: p.cancelled } });
    });
    if (ps.some((p) => !p.failed && !p.cancelled)) this.schedule();
    return ids.map((id) => this.getJob(id)!);
  }

  private insertJob(p: SubmitParams): string {
    // Secrets: only those bound to this repository or plugin, for a key that may use them.
    const secretNames = p.requirements?.secrets;
    if (secretNames?.length) {
      if (!this.secrets) throw new ApiError(503, "this coordinator has no secret store (started without its config folder)");
      const why = this.secrets.refuse(secretNames, { repo: p.repoName, plugin: p.plugin?.from ? `${p.plugin.from.repo}/${p.plugin.name}` : p.plugin?.name, by: p.by });
      if (why) throw new ApiError(403, why);
    }
    const id = "j-" + crypto.randomBytes(5).toString("hex");
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO jobs (id, repo_name, source_json, type, action, command, args_json, cwd, env_json, requirements_json, timeout_sec, clean, group_id, artifact_globs, same_json, bisect_json, app_json, keep_on_failure, shard_json, plugin_json, dup_of, origin, agent_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(
        id,
        p.repoName,
        JSON.stringify(p.source),
        p.type,
        p.action,
        p.command ?? null,
        JSON.stringify(p.args ?? []),
        p.cwd ?? null,
        JSON.stringify(p.env ?? {}),
        JSON.stringify(p.requirements ?? {}),
        p.timeoutSec ?? (p.plugin ? (this.pluginOf(p.plugin)?.timeoutSec ?? this.opts.defaultTimeoutSec) : this.opts.defaultTimeoutSec),
        p.clean ? 1 : null,
        p.groupId ?? null,
        p.artifacts?.length ? JSON.stringify(p.artifacts) : null,
        p.same ? JSON.stringify(p.same) : null,
        p.bisect ? JSON.stringify(p.bisect) : null,
        p.app ? JSON.stringify(p.app) : null,
        p.keepOnFailure ? 1 : null,
        p.shard ? JSON.stringify(p.shard) : null,
        p.plugin ? JSON.stringify(p.plugin) : null,
        p.dupOf ?? null,
        p.origin ?? null,
        p.agent ? JSON.stringify(p.agent) : null,
        now,
      );
    return id;
  }

  jobRow(id: string): JobRow | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as JobRow | undefined;
  }

  getJob(id: string): Job | undefined {
    const r = this.jobRow(id);
    return r && rowToJob(r);
  }

  listJobs(limit = 20): Job[] {
    return (this.db.prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?").all(limit) as JobRow[]).map(rowToJob);
  }

  /** How long this job usually takes: the middle of its last runs that passed (on its own machine once it has one). */
  usualMs(row: JobRow): number | undefined {
    const all = this.samples(row);
    const own = all.filter((s) => s.worker === row.worker_id);
    return median((own.length ? own : all).slice(0, 9).map((s) => s.ms));
  }

  /** A finished split job as it was asked for, when it can be cut again: frames, or a list of items. */
  splitOf(groupId: string): { params: SubmitParams; what: { start: number; end: number } | { items: string[] }; keepGoing: boolean; valueName?: string } | undefined {
    const jobs = this.groupJobs(groupId).filter((j) => !j.dupOf);
    const first = jobs[0];
    if (!first || jobs.some((j) => !j.shard || j.shard.time || j.shard.tests || j.shard.list || j.plugin?.stage || j.agent || j.status === "queued" || j.status === "running")) return undefined;
    const def = first.plugin ? this.pluginOf(first.plugin) : undefined;
    if (first.plugin && (!def || def.split?.param)) return undefined; // cut by a parameter's values: each piece's own differ
    const cut = jobs.map((j) => j.shard!).sort((a, b) => a.index - b.index);
    const what = cut.every((s) => s.items) ? { items: cut.flatMap((s) => s.items!) } : cut.every((s) => s.start !== undefined && s.end !== undefined) ? { start: Math.min(...cut.map((s) => s.start!)), end: Math.max(...cut.map((s) => s.end!)) } : undefined;
    if (!what) return undefined;
    const plugin = first.plugin && { ...first.plugin, fingerprint: undefined };
    return {
      params: {
        repoName: first.repoName, source: first.source, type: first.type, action: first.action, args: first.args, env: first.env, requirements: first.requirements, timeoutSec: first.timeoutSec,
        ...(first.command ? { command: first.command } : {}), ...(first.cwd ? { cwd: first.cwd } : {}), ...(first.clean ? { clean: true } : {}), ...(plugin ? { plugin } : {}),
        ...(first.artifacts?.length ? { artifacts: first.artifacts } : {}), ...(first.keepOnFailure ? { keepOnFailure: true } : {}),
      },
      what, keepGoing: !!first.shard!.keepGoing, ...(first.shard!.valueName ? { valueName: first.shard!.valueName } : {}),
    };
  }

  /** Resolve when the job reaches a terminal state or the timeout elapses. */
  async waitForJob(id: string, timeoutMs: number): Promise<void> {
    const j = this.jobRow(id);
    if (!j || isTerminal(j.status) || timeoutMs <= 0) return;
    await new Promise<void>((resolve) => {
      const set = this.waiters.get(id) ?? new Set();
      this.waiters.set(id, set);
      const done = () => {
        clearTimeout(t);
        set.delete(done);
        resolve();
      };
      const t = setTimeout(done, timeoutMs);
      set.add(done);
    });
  }

  /**
   * Resolve when a group is over or the timeout elapses. Between two of its steps no job of it is open (a joining step
   * waits for the pieces' files): then it looks again every second, so that nobody has to ask again and again.
   */
  async waitForGroup(id: string, timeoutMs: number): Promise<void> {
    const until = Date.now() + timeoutMs;
    for (let left = timeoutMs; left > 0 && !this.closed; left = until - Date.now()) {
      const jobs = this.groupJobs(id);
      if (!jobs.length || groupState(this, jobs) !== "running") return;
      const open = jobs.filter((j) => !isTerminal(j.status));
      await (open.length ? Promise.all(open.map((j) => this.waitForJob(j.id, left))) : new Promise((r) => setTimeout(r, Math.min(1000, left))));
    }
  }

  private notify(id: string) {
    for (const fn of [...(this.waiters.get(id) ?? [])]) fn();
    this.waiters.delete(id);
    this.changes.emit("job", id);
  }

  getLogs(id: string, offset: number, limit: number, stream?: string) {
    const r = this.jobRow(id);
    if (!r) return undefined;
    const rows = this.db
      .prepare(
        `SELECT seq, stream, line FROM logs WHERE job_id=? AND seq>=? ${stream ? "AND stream=?" : ""} ORDER BY seq LIMIT ?`,
      )
      .all(...(stream ? [id, offset, stream, limit] : [id, offset, limit])) as { seq: number; stream: string; line: string }[];
    const total = this.logSeq.get(id) ?? r.log_lines;
    const last = rows.at(-1);
    return {
      jobId: id,
      status: r.status,
      offset,
      totalLines: total,
      nextOffset: last ? last.seq + 1 : offset,
      done: isTerminal(r.status) && (!last || last.seq + 1 >= total),
      lines: rows.map((x) => (x.stream === "stderr" ? `[err] ${x.line}` : x.stream === "system" ? `[maison] ${x.line}` : x.line)),
    };
  }

  /**
   * Run a finished job again (the dashboard's "Run again"): the same code, command and requirements, as a new job.
   * Only a job of its own: a piece of a group, a plugin's job or an agent's is run again from where it was started.
   */
  againJob(id: string, origin?: string, by?: Sender): { ok: true; job: Job } | { ok: false; status: number; message: string } {
    const j = this.getJob(id);
    if (!j) return { ok: false, status: 404, message: "no such job" };
    if (j.status === "queued" || j.status === "running") return { ok: false, status: 409, message: "it is still running" };
    if (j.groupId || j.shard || j.plugin || j.agent || j.app || j.dupOf) return { ok: false, status: 409, message: "this job is part of a group, a plugin or an agent run: start that again instead" };
    const job = this.submitJob({
      repoName: j.repoName,
      source: j.source,
      type: j.type,
      action: j.action,
      ...(j.command ? { command: j.command } : {}),
      args: j.args,
      ...(j.cwd ? { cwd: j.cwd } : {}),
      env: j.env,
      requirements: j.requirements,
      timeoutSec: j.timeoutSec,
      ...(j.clean ? { clean: true } : {}),
      ...(j.artifacts?.length ? { artifacts: j.artifacts } : {}),
      ...(j.keepOnFailure ? { keepOnFailure: true } : {}),
      ...(origin ? { origin } : {}),
      ...(by ? { by } : {}),
    });
    return { ok: true, job };
  }

  cancelJob(id: string, why?: string): { ok: boolean; status?: JobStatus; message: string } {
    const r = this.jobRow(id);
    if (!r) return { ok: false, message: "no such job" };
    if (isTerminal(r.status)) return { ok: false, status: r.status, message: `job already ${r.status}` };
    if (why) this.cancelNotes.set(id, why);
    if (r.status === "queued") {
      this.finish(id, { status: "cancelled", exitCode: null, durationMs: 0, summary: { failures: [], errors: [], steps: [], note: why ?? "cancelled while queued" } });
      return { ok: true, status: "cancelled", message: "cancelled before it started" };
    }
    const w = r.worker_id ? this.workers.get(r.worker_id) : undefined;
    if (w?.ws) {
      this.cancelAsked.add(id);
      this.db.prepare("UPDATE jobs SET error='cancel requested' WHERE id=?").run(id); // (for a coordinator that restarts before the answer)
      this.send(w, { type: "cancel", jobId: id, reason: why ?? "cancelled by client" });
      this.appendSystemLog(id, why ? `cancelled: ${why}` : "cancel requested by client");
      // If the worker doesn't confirm in 30 s, mark it cancelled anyway.
      const t = setTimeout(() => {
        this.timers.splice(this.timers.indexOf(t), 1);
        // (When it can't be written, the worker's own answer or the job's time limit still ends it.)
        this.guarded("cancelling a job", () => {
          const cur = this.jobRow(id);
          if (cur && !isTerminal(cur.status))
            this.finish(id, { status: "cancelled", exitCode: null, durationMs: Date.now() - (cur.started_at ?? Date.now()), summary: { failures: [], errors: [], steps: [], note: "worker did not confirm cancel" } });
        });
      }, 30_000).unref();
      this.timers.push(t);
      return { ok: true, status: "running", message: "cancel sent to worker" };
    }
    this.finish(id, { status: "cancelled", exitCode: null, durationMs: 0, summary: { failures: [], errors: [], steps: [], note: "cancelled; worker unreachable" } });
    return { ok: true, status: "cancelled", message: "cancelled (worker unreachable)" };
  }

  /** A file jobs were reading while it was sent came in wrong: those jobs can't give a right answer. */
  private assetFailed(sha: string, why: string) {
    const rows = this.db.prepare("SELECT id, source_json FROM jobs WHERE status IN ('queued','running')").all() as { id: string; source_json: string }[];
    const found = new Map<string, string | undefined>(); // the file's path in each list
    this.db.transaction(() => {
      for (const r of rows) {
        const src = JSON.parse(r.source_json) as SourceSpec;
        if (src.kind !== "assets") continue;
        if (!found.has(src.manifest)) found.set(src.manifest, this.assets.manifest(src.manifest)?.find((e) => e.sha256 === sha)?.path);
        const name = found.get(src.manifest);
        if (name) this.cancelJob(r.id, `the send of ${name} failed: ${why}`);
      }
    })();
  }

  /** Cancel every unfinished job of a group (all-OS or sharded). */
  cancelGroup(groupId: string): { ok: boolean; message: string; cancelled: number } {
    const jobs = this.groupJobs(groupId);
    if (!jobs.length) return { ok: false, message: "no such group", cancelled: 0 };
    const ended = jobs.every((j) => isTerminal(j.status));
    // Its later steps first: between two of them, no job is open.
    const rest = this.flows.cancel(groupId, jobs) || (jobs[0]!.bisect && this.bisects.cancel(groupId)) ? 1 : ended && this.stages.view(groupId, jobs).done ? 0 : this.stages.cancelRest(groupId, jobs);
    if (ended && rest) return { ok: true, message: `cancelled ${groupId} before its next step`, cancelled: rest };
    // Queued pieces first, so none is handed to a worker that a running piece's cancel just freed.
    const open = jobs.filter((j) => !isTerminal(j.status)).sort((a, b) => (a.status === "queued" ? -1 : 0) - (b.status === "queued" ? -1 : 0));
    this.db.transaction(() => open.forEach((j) => this.cancelJob(j.id)))();
    return { ok: true, message: open.length ? `cancelling ${open.length} of ${jobs.length} jobs of ${groupId}` : `${groupId} already finished`, cancelled: open.length };
  }

  // -------- messages from workers --------

  jobStarted(workerId: string, jobId: string) {
    const r = this.jobRow(jobId);
    if (!r || r.worker_id !== workerId) return;
    this.appendSystemLog(jobId, `started on ${workerId}`);
  }

  /**
   * The worker refused the job (no free slot, unhealthy, shutting down). That is not the job's fault, so it
   * does not count as an attempt; the worker is skipped for a moment so the job isn't bounced straight back.
   */
  jobRejected(workerId: string, jobId: string, reason: string) {
    const r = this.jobRow(jobId);
    const w = this.workers.get(workerId);
    w?.running.delete(jobId);
    this.tellHost(w);
    if (w) this.backoff(w);
    if (!r || r.worker_id !== workerId || isTerminal(r.status)) return this.schedule();
    this.requeue(jobId, `rejected by ${workerId}: ${reason}`, { penalty: false });
  }

  private backoff(w: LiveWorker) {
    const backoff = this.opts.rejectBackoffMs ?? REJECT_BACKOFF_MS;
    w.backoffUntil = Date.now() + backoff;
    const t = setTimeout(() => this.closed || this.guarded("placing jobs", () => this.schedule()), backoff + 10);
    t.unref();
  }

  /** Messages about a job are accepted from the worker that has it, or that last had it if it is waiting in the queue. */
  private ownedBy(r: JobRow | undefined, workerId: string): boolean {
    return !!r && !isTerminal(r.status) && (r.worker_id === workerId || (r.status === "queued" && r.last_worker_id === workerId));
  }

  /** The worker a job was last given to, also while it waits to be given out again. */
  lastWorkerOf(jobId: string): string | undefined {
    return this.jobRow(jobId)?.last_worker_id ?? undefined;
  }

  jobLog(workerId: string, jobId: string, stream: "stdout" | "stderr" | "system", data: string, n?: number) {
    const r = this.jobRow(jobId);
    if (n && r && n <= r.log_n && r.worker_id === workerId) return;
    // The run that finished, from the worker that ran it, shortly after its result: the job is done, so a line
    // without its end is kept as it is.
    const late = !!r && isTerminal(r.status) && r.worker_id === workerId && r.finished_at != null && Date.now() - r.finished_at < LATE_LOG_MS;
    if (!late && !this.ownedBy(r, workerId)) return;
    const key = `${jobId}\0${stream}`;
    const text = (this.partial.get(key) ?? "") + data;
    const parts = text.split(/\r?\n/);
    const rest = parts.pop() ?? "";
    if (late) {
      if (rest) parts.push(rest);
      this.partial.delete(key);
    } else if (rest.length > MAX_LINE_LEN) {
      parts.push(rest);
      this.partial.delete(key);
    } else this.partial.set(key, rest);
    // Secrets: the worker replaced them already; whole lines are checked again here.
    const sec = r && r.requirements_json.includes('"secrets"') ? (JSON.parse(r.requirements_json) as Requirements).secrets : undefined;
    if (sec?.length && this.secrets) {
      const red = new Redactor(Object.values(this.secrets.values(sec)));
      for (let i = 0; i < parts.length; i++) parts[i] = red.redact(parts[i]);
    }
    this.insertLines(jobId, stream, parts, n);
  }

  private flushPartial(jobId: string) {
    for (const stream of ["stdout", "stderr", "system"]) {
      const key = `${jobId}\0${stream}`;
      const rest = this.partial.get(key);
      if (rest) this.insertLines(jobId, stream, [rest]);
      this.partial.delete(key);
    }
  }

  /** Why a job last went back to the queue (not a worker's refusal, which isn't an attempt), from its log. */
  lastRequeue(jobId: string): string | undefined {
    const r = this.db
      .prepare("SELECT line FROM logs WHERE job_id=? AND stream='system' AND line LIKE 'requeued: %' AND line NOT LIKE 'requeued: rejected by %' ORDER BY seq DESC LIMIT 1")
      .get(jobId) as { line: string } | undefined;
    return r?.line.slice("requeued: ".length);
  }

  /** Whether the worker started the job's current attempt: it said so, or the job logged a line of its own since. */
  private attemptStarted(jobId: string): boolean {
    const at = this.db.prepare("SELECT seq FROM logs WHERE job_id=? AND stream='system' AND line LIKE 'assigned to %' ORDER BY seq DESC LIMIT 1").get(jobId) as { seq: number } | undefined;
    if (!at) return true;
    return !!this.db.prepare("SELECT 1 FROM logs WHERE job_id=? AND seq>? AND (stream<>'system' OR line LIKE 'started on %') LIMIT 1").get(jobId, at.seq);
  }

  appendSystemLog(jobId: string, line: string) {
    this.insertLines(jobId, "system", [line]);
  }

  private insertLines(jobId: string, stream: string, lines: string[], n?: number) {
    if (!lines.length && !n) return;
    let seq = this.logSeq.get(jobId);
    const kept = seq !== undefined;
    if (seq === undefined) seq = (this.jobRow(jobId)?.log_lines ?? 0);
    if (seq >= MAX_LOG_LINES) return;
    const ins = this.db.prepare("INSERT INTO logs (job_id, seq, ts, stream, line) VALUES (?, ?, ?, ?, ?)");
    const now = Date.now();
    const tx = this.db.transaction(() => {
      for (const l of lines) {
        if (seq! >= MAX_LOG_LINES) {
          ins.run(jobId, seq!++, now, "system", `log truncated at ${MAX_LOG_LINES} lines`);
          break;
        }
        ins.run(jobId, seq!++, now, stream, l.length > MAX_LINE_LEN ? l.slice(0, MAX_LINE_LEN) + "…" : l);
      }
      this.db.prepare("UPDATE jobs SET log_lines=?, log_n=COALESCE(?, log_n) WHERE id=?").run(seq, n ?? null, jobId);
    });
    tx();
    // A finished job's lines (late ones, its artifacts) read log_lines each time instead: nothing is kept for it.
    if (kept) this.logSeq.set(jobId, seq);
  }

  /**
   * A worker's result. It is acknowledged only once it is stored: when storing fails (a full disk, a locked
   * database), the worker keeps the result and sends it again, and the job stays this worker's meanwhile.
   */
  jobDone(workerId: string, msg: { jobId: string; status: JobStatus; exitCode: number | null; durationMs: number; summary: JobSummary }) {
    const w = this.workers.get(workerId);
    let stored = false;
    try {
      this.storeResult(workerId, w, msg);
      stored = true;
    } finally {
      if (stored && w) this.send(w, { type: "job_ack", jobId: msg.jobId });
      else if (!stored) w?.running.add(msg.jobId);
    }
  }

  private storeResult(workerId: string, w: LiveWorker | undefined, msg: { jobId: string; status: JobStatus; exitCode: number | null; durationMs: number; summary: JobSummary }) {
    w?.running.delete(msg.jobId);
    w?.awaiting.delete(msg.jobId);
    this.tellHost(w);
    const r = this.jobRow(msg.jobId);
    if (!this.ownedBy(r, workerId)) {
      if (r && !isTerminal(r.status)) log.warn(`job ${msg.jobId}: dropping result from ${workerId}; the job is now ${r.status} on ${r.worker_id ?? "-"}`);
      this.schedule();
      return;
    }
    if (r!.status === "queued") {
      this.db.prepare("UPDATE jobs SET worker_id=? WHERE id=?").run(workerId, msg.jobId);
      this.appendSystemLog(msg.jobId, `result delivered by ${workerId} after it reconnected`);
    }
    // A straggler run twice: the first copy to pass wins; a copy that fails leaves the piece to the other.
    const twin = this.twinOf(r!);
    if (twin && msg.status !== "passed") {
      const why = msg.summary?.note ?? msg.summary?.errors?.[0] ?? msg.status;
      this.finish(msg.jobId, { ...msg, status: "cancelled", summary: { ...msg.summary, note: `${msg.status} on ${workerId} (${String(why).slice(0, 200)}); the copy on ${twin.worker_id ?? "another worker"} carries on` } });
      this.schedule();
      return;
    }
    if (msg.summary?.outOfGpuMemory && r!.plugin_json) this.learnOutOfGpuMemory(r!, workerId);
    const cancelled = this.cancelAsked.has(msg.jobId);
    if (!twin && !cancelled && this.retryElsewhere(r!, workerId, msg)) return;
    if (msg.summary?.outOfMemory && cancelled) msg = { ...msg, status: "cancelled" };
    // (After the worker's two lines about it, before what else went wrong.)
    else if (msg.summary?.outOfMemory) msg = { ...msg, summary: { ...msg.summary, errors: msg.summary.errors.toSpliced(2, 0, this.largerText(rowToJob(r!), msg.summary.outOfMemory.totalMB)) } };
    // A list that was ready before the cancel arrived: its pieces aren't wanted, and it alone isn't a passed test run.
    if (cancelled && msg.status === "passed" && r!.shard_json && JSON.parse(r!.shard_json).list) msg = { ...msg, status: "cancelled" };
    msg = this.stages.judge(rowToJob(r!), msg);
    // A test split's pieces before its list job ends: when they can't be queued (a full disk), the list job's result
    // isn't stored either and comes again, instead of a split that passed without its tests.
    try {
      if (r!.shard_json) this.testSplits.listed({ ...rowToJob(r!), status: msg.status, summary: msg.summary });
    } catch (e) {
      // Refused (a secret it uses was removed meanwhile): sending the result again wouldn't change that.
      if (!(e instanceof ApiError)) throw e;
      msg = { ...msg, status: "error", summary: { ...msg.summary, errors: [e.message], note: e.message } };
    }
    if (r!.bisect_json) this.bisects.result(rowToJob(r!), msg);
    let { summary } = msg;
    this.guarded("the test history", () => (summary = this.testHistory.take(rowToJob(r!), workerId, msg.status, summary)));
    this.finish(msg.jobId, { ...msg, summary });
    if (twin) this.cancelJob(twin.id, `the copy on ${workerId} finished first`);
    this.settled(r!, workerId, msg.status);
    if (msg.status === "passed" && r!.plugin_json) this.learnFootprint(r!, workerId, msg);
    if (msg.status === "passed" || msg.status === "failed") {
      this.db
        .prepare("INSERT INTO history (repo_name, type, action, worker_id, duration_ms, status, finished_at, job_key, workspace) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(r!.repo_name, r!.type, r!.action, workerId, msg.durationMs, msg.status, Date.now(), keyOf(r!), msg.summary?.workspace ?? null);
    }
    this.schedule();
  }

  /** What a job's end means for the rest of its group. */
  private settled(r: JobRow, workerId: string, status: JobStatus) {
    this.stages.changed(r.id);
    if (!r.shard_json) return;
    this.testSplits.finished(this.getJob(r.id)!);
    if (["failed", "timeout"].includes(status) && !JSON.parse(r.shard_json).keepGoing) this.stopShards(r, workerId, status);
  }

  /**
   * A piece of a sharded job that failed for a reason of the machine's (the worker says so: GPU out of memory, device
   * lost; or an "error" before the job ran, such as a failed download): run it on another eligible worker instead
   * of failing the group, at most MAX_ATTEMPTS times. When the others are off, it waits for one as a job pinned to a
   * machine does (see sweep). A job of any kind that was stopped because its machine ran out of memory: once, on a
   * machine with more. True when requeued.
   */
  private retryElsewhere(r: JobRow, workerId: string, msg: { status: JobStatus; exitCode: number | null; durationMs: number; summary: JobSummary }): boolean {
    const mem = msg.summary?.outOfMemory;
    if ((!r.shard_json && !r.plugin_json && !mem) || msg.status === "passed" || msg.status === "cancelled") return false;
    // (Read from the log: a coordinator that restarted knows it too.)
    if (mem && this.db.prepare(`SELECT 1 FROM logs WHERE job_id=? AND stream='system' AND line LIKE 'requeued: stopped on %' LIMIT 1`).get(r.id)) return false;
    const why = msg.summary?.retryElsewhere ?? (msg.status === "error" ? (msg.summary?.errors?.[0] ?? "error before the job ran") : undefined);
    if (!why || r.attempts >= MAX_ATTEMPTS) return false;
    const avoid = this.avoid.get(r.id) ?? new Set<string>();
    avoid.add(workerId);
    if (mem) for (const id of this.notLarger(mem.totalMB)) avoid.add(id);
    const job = rowToJob(r);
    // After it ran out of GPU memory, not one with a smaller GPU. (One not reported yet may do.)
    const had = msg.summary?.outOfGpuMemory ? cardMB(this.workers.get(workerId) ?? {}) : undefined;
    const others = [...this.workers.values()].filter((w) => !avoid.has(w.info.workerId) && this.eligible(job, w) && !(had && (cardMB(w) ?? had) < had));
    if (!others.length) return false;
    this.avoid.set(r.id, avoid);
    this.otherMachine.set(r.id, { since: this.watched(), msg: { status: msg.status, exitCode: msg.exitCode, durationMs: msg.durationMs, summary: msg.summary } });
    const to = others.map((w) => w.info.workerId).join(" or ");
    this.requeue(r.id, mem ? `stopped on ${workerId}: almost out of memory${mem.usedMB ? ` (job: ${gbText(mem.usedMB)})` : ""}; moving it to ${to}` : `${workerId} could not run it (${why.slice(0, 300)}); moving it to ${to}`);
    return true;
  }

  private notLarger(thanMB: number): Set<string> {
    return new Set([...this.workers.values()].filter((w) => !hasMore(w, thanMB)).map((w) => w.info.workerId));
  }

  /** The machines that could run this job, were it not sent to one by name, and have more memory than it had. */
  private largerText(job: Job, totalMB: number): string {
    const any = { ...job, requirements: { ...job.requirements, workerId: undefined } };
    const more = [...this.workers.values()].filter((w) => w.status === "online" && hasMore(w, totalMB) && this.canRun(any, w));
    return more.length ? `machines with more memory: ${more.map((w) => `${w.info.workerId} (${Math.round(w.info.memTotalMB / 1024)} GB)`).join(", ")}` : "no machine that can run it has more memory";
  }

  /** The other copy of a piece run twice, while it is unfinished. */
  private twinOf(r: JobRow): JobRow | undefined {
    const other = r.dup_of
      ? (this.db.prepare("SELECT * FROM jobs WHERE id=?").get(r.dup_of) as JobRow | undefined)
      : (this.db.prepare("SELECT * FROM jobs WHERE dup_of=? AND status IN ('queued','running') LIMIT 1").get(r.id) as JobRow | undefined);
    return other && !isTerminal(other.status) ? other : undefined;
  }

  /** What a passed plugin job took: memory, GPU memory, time per item (placement and piece sizes learn from it). */
  private learnFootprint(r: JobRow, workerId: string, msg: { durationMs: number; summary: JobSummary }) {
    const spec = JSON.parse(r.plugin_json!) as PluginSpec;
    const items = r.shard_json ? shardLength(JSON.parse(r.shard_json)) : (msg.summary?.frames?.total ?? null);
    const pk = msg.summary?.peak;
    this.db
      .prepare("INSERT INTO footprints (job_key, worker_id, ram_mb, vram_mb, items, duration_ms, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(spec.key, workerId, pk?.ramMB ?? null, pk?.vramMB ?? null, items || null, msg.durationMs, Date.now());
  }

  /**
   * A piece ran out of GPU memory: record that the job needs more than the memory it had there (the GPU's size less
   * what other programs held), so it is placed only where more is free.
   */
  private learnOutOfGpuMemory(r: JobRow, workerId: string) {
    const w = this.workers.get(workerId);
    const mine = w ? ownMem(w) : [];
    const g = mine.length ? mine.reduce((a, b) => (b.memTotalMB - b.memUsedMB > a.memTotalMB - a.memUsedMB ? b : a)) : undefined;
    const spec = JSON.parse(r.plugin_json!) as PluginSpec;
    if (!g) {
      // Its GPU memory isn't known (no reading yet): at least keep the job off that machine for a while.
      this.db.prepare("INSERT INTO footprints (job_key, worker_id, vram_mb, oom, at) VALUES (?, ?, NULL, 1, ?)").run(spec.key, workerId, Date.now());
      this.appendSystemLog(r.id, `out of GPU memory on ${workerId} (its free GPU memory unknown): the job is not placed there for an hour`);
      return;
    }
    const had = g.memTotalMB - (w!.gpuOthersMB !== undefined && mine.length === 1 ? w!.gpuOthersMB : 0);
    this.db.prepare("INSERT INTO footprints (job_key, worker_id, vram_mb, oom, at) VALUES (?, ?, ?, 1, ?)").run(spec.key, workerId, had, Date.now());
    this.appendSystemLog(r.id, `out of GPU memory on ${workerId} with about ${had} MB to use: the job is placed only where more than ${Math.round(had * 1.25)} MB is free`);
  }

  /** A piece failed for real: the rest of the group's queued pieces are not started (running ones finish). */
  private stopShards(r: JobRow, workerId: string, status: JobStatus) {
    if (!r.group_id) return;
    const shard = JSON.parse(r.shard_json!) as Shard;
    const note = `not run: piece ${shard.index + 1} of ${shard.count} (${shardLabel(shard)}) ${status} on ${workerId}`;
    const queued = this.db.prepare("SELECT id FROM jobs WHERE group_id=? AND status='queued'").all(r.group_id) as { id: string }[];
    this.db.transaction(() => queued.forEach((q) => this.finish(q.id, { status: "cancelled", exitCode: null, durationMs: 0, summary: { failures: [], errors: [], steps: [], note } })))();
  }

  /** Size on disk of each repo in the store, refreshed in the background at most every 5 minutes. */
  private repoSizes = new Map<string, { bytes: number; at: number }>();
  private repoSize(repo: string): number | null {
    const c = this.repoSizes.get(repo);
    if (!c || Date.now() - c.at > 300_000) {
      this.repoSizes.set(repo, { bytes: c?.bytes ?? -1, at: Date.now() });
      void dirSize(this.store.dir(repo)).then((bytes) => this.repoSizes.set(repo, { bytes, at: Date.now() }));
    }
    return c && c.bytes >= 0 ? c.bytes : null;
  }

  /** Steps of running jobs as they start (job_progress), with the coordinator's clock; dropped when the job ends. */
  private progress = new Map<string, { step: string; at: number }[]>();

  jobProgress(workerId: string, jobId: string, step: string, done?: number, total?: number) {
    const r = this.jobRow(jobId);
    if (!r || r.status !== "running" || r.worker_id !== workerId) return;
    if (typeof done === "number" && typeof total === "number") {
      this.frames.set(jobId, { done, total, at: Date.now() });
      // Only a change of step is a new stage; frame counts update in place.
      if (this.progress.get(jobId)?.at(-1)?.step === step) return void this.changes.emit("job", jobId);
    }
    this.changes.emit("job", jobId);
    const list = this.progress.get(jobId) ?? [];
    if (list.length < 100) list.push({ step, at: Date.now() });
    this.progress.set(jobId, list);
  }

  /** Stage and stage times so far of a running job (from job_progress; without it the job is still "prep"). */
  liveTimings(j: Job, now: number) {
    const steps = this.progress.get(j.id) ?? [];
    const start = j.startedAt ?? now;
    const t = { queueMs: Math.max(0, start - j.createdAt), prepMs: Math.max(0, (steps[0]?.at ?? now) - start), buildMs: 0, testMs: 0 };
    let stage: "prep" | "build" | "test" = "prep";
    steps.forEach((s, i) => {
      const ms = Math.max(0, (steps[i + 1]?.at ?? now) - s.at);
      stage = isTestStep(s.step, j.action) ? "test" : "build";
      if (stage === "test") t.testMs += ms;
      else t.buildMs += ms;
    });
    return { timings: t, stage };
  }

  /** Frames done of a piece: live while it runs, from its result after. */
  framesOf(j: Job): { done: number; total: number } | undefined {
    if (j.status === "running") return this.frames.get(j.id) ?? (j.shard ? { done: 0, total: shardLength(j.shard) } : undefined);
    if (j.summary?.frames) return j.summary.frames;
    // A finished piece that reports no frames (a command piece) did all its items; a cancelled one did none.
    if (j.shard && ["passed", "failed", "timeout"].includes(j.status)) return { done: shardLength(j.shard), total: shardLength(j.shard) };
    return j.shard ? { done: 0, total: shardLength(j.shard) } : undefined;
  }

  /** Why a job was cancelled by Maison itself (kept for its verdict). */
  private cancelNotes = new Map<string, string>();

  finish(id: string, m: { status: JobStatus; exitCode: number | null; durationMs: number; summary: JobSummary; error?: string }) {
    const why = this.cancelNotes.get(id);
    this.cancelNotes.delete(id);
    if (why && m.status === "cancelled") m = { ...m, summary: { ...m.summary, note: why } };
    // Up to 20,000 names: they are in the test history.
    const { outcomes: _names, ...summary } = m.summary;
    this.progress.delete(id);
    this.frames.delete(id);
    this.avoid.delete(id);
    this.otherMachine.delete(id);
    this.flushPartial(id);
    this.db
      .prepare("UPDATE jobs SET status=?, exit_code=?, duration_ms=?, summary_json=?, error=?, finished_at=? WHERE id=?")
      .run(m.status, m.exitCode, Math.round(m.durationMs), JSON.stringify(summary), m.error ?? null, Date.now(), id);
    this.runStart.delete(id); // (after the write: one that fails leaves the job its time limit)
    this.cancelAsked.delete(id);
    const r = this.jobRow(id)!;
    if (r.worker_id) this.workers.get(r.worker_id)?.running.delete(id);
    this.appendSystemLog(id, `finished: ${m.status}${m.exitCode != null ? ` (exit ${exitCodeText(m.exitCode)})` : ""}`);
    this.logSeq.delete(id);
    this.held.delete(id);
    log.info(`job ${id} ${m.status} on ${r.worker_id ?? "-"} in ${Math.round(m.durationMs)}ms`);
    if (r.app_json) this.apps.finished(id, m.summary.note ?? m.status);
    this.notify(id);
    this.changes.emit("finished", id);
    // After the verdict is stored and waiters are woken: an AI summary may follow; it never changes the result.
    // Not for plugin jobs: their failure patterns already say why, and the model servers share the GPUs the
    // pieces run on (a summary would load a model into the memory a render needs).
    if (m.status === "failed" && r.type !== "plugin" && !r.bisect_json && !r.app_json) this.queueAiSummary(id);
  }

  // ---------------- AI failure summaries ----------------

  private aiQueue: string[] = [];
  private aiBusy = false;
  /** Servers that failed recently: skipped until `until`, so each failure doesn't cost the next job a timeout. */
  private aiBackoff = new Map<string, { until: number; why: string }>();

  /** The relay end of every worker connection. */
  readonly relay = new RelayHub();
  private _models?: ModelRegistry;
  /** Local model servers: found on workers, registered by URL, exposed or not. */
  get models(): ModelRegistry {
    if (!this._models) {
      this._models = new ModelRegistry({
        engines: this.defs.engines,
        config: () => this.opts.models ?? {},
        workers: () => [...this.workers.values()].map((w) => ({ workerId: w.info.workerId, online: w.status === "online" && w.ws?.readyState === 1, llm: w.llm })),
        relay: this.relay,
        send: (id, m) => {
          const w = this.workers.get(id);
          return !!w && this.send(w, m);
        },
        log: (m) => log.info(m),
      });
      for (const p of this._models.problems) log.warn(`models: ${p}`);
      this._models.start();
    }
    return this._models;
  }
  private _evals?: SummaryEvals;
  /** The summary eval of each model (a model writes summaries only after it passes). */
  get evals(): SummaryEvals {
    return (this._evals ??= new SummaryEvals(this.db, {
      summarize: (t, input) => this.summaryFrom(t, input, 120_000),
      log: (m) => log.info(m),
    }));
  }
  /** Optional request fields each server refused (portable requests), remembered across restarts. */
  private refused?: Map<string, Set<string>>;
  private refusedParams(key: string): Set<string> {
    if (!this.refused) {
      this.refused = new Map();
      for (const r of this.db.prepare("SELECT server_key, param FROM refused_params").all() as { server_key: string; param: string }[]) {
        if (!this.refused.has(r.server_key)) this.refused.set(r.server_key, new Set());
        this.refused.get(r.server_key)!.add(r.param);
      }
    }
    return this.refused.get(key) ?? new Set();
  }
  private refuseParam(key: string, param: string) {
    this.refusedParams(key);
    if (!this.refused!.has(key)) this.refused!.set(key, new Set());
    this.refused!.get(key)!.add(param);
    this.db.prepare("INSERT OR REPLACE INTO refused_params (server_key, param, at) VALUES (?, ?, ?)").run(key, param, Date.now());
    log.info(`model server ${key} refused the optional field ${param}: leaving it out from now on`);
  }

  /** One summary from a model through its upstream, with its portable parameters (summaries and evals). */
  private async summaryFrom(t: Target, input: string, waitMs: number): Promise<string> {
    const release = await this.gateway.limiter(t.workerId).acquire(waitMs);
    try {
      const r = await sendPortable({ refusedParams: (k) => this.refusedParams(k), refuseParam: (k, p) => this.refuseParam(k, p) }, t, "/chat/completions", { ...summaryRequest(input), ...t.summaryParams }, AbortSignal.timeout(this.opts.aiSummaries?.timeoutMs ?? TIMEOUT_MS));
      return await readSummary(r);
    } finally {
      release();
    }
  }

  /** Models that may write summaries, in preference order (primary first): exposed and loaded (never loadable only). */
  aiTargets(): Target[] {
    const order = this.opts.aiSummaries?.workers ?? [];
    const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
    return this.models
      .targets()
      .filter((t) => t.loaded && (!order.length || order.includes(t.workerId)))
      .sort((a, b) => rank(a.workerId) - rank(b.workerId));
  }

  private aiBackedOff(workerId: string) {
    const b = this.aiBackoff.get(workerId);
    return b && b.until > Date.now() ? b : undefined;
  }

  /** The OpenAI-compatible gateway (/v1, list_models, ask_local_model) over every pinned model server. */
  private _gateway?: Gateway;
  get gateway(): Gateway {
    return (this._gateway ??= this.makeGateway());
  }
  private makeGateway() {
    return new Gateway(
      {
        llmTargets: (kind) => this.models.targets(kind),
        llmServers: () => this.models.servers(),
        llmBackedOff: (id) => this.aiBackedOff(id),
        llmFailed: (id, why) => this.aiBackoff.set(id, { until: Date.now() + this.aiBackoffMs(), why }),
        llmOk: (id) => this.aiBackoff.delete(id),
        refusedParams: (k) => this.refusedParams(k),
        refuseParam: (k, p) => this.refuseParam(k, p),
      },
      this.opts.gateway,
    );
  }

  /** Start the eval of every model that could write summaries and hasn't been tested (with this eval set). */
  checkSummaryModels() {
    if (!this.opts.aiSummaries?.enabled) return;
    for (const t of this.aiTargets()) this.evals.ensure(t);
  }

  private queueAiSummary(id: string) {
    if (!this.opts.aiSummaries?.enabled || !this.aiTargets().length) return;
    if (this.aiQueue.length >= 20) this.aiQueue.shift(); // a burst of failures: summarize the newest
    this.aiQueue.push(id);
    void this.drainAi();
  }

  /** One request at a time: the servers are shared with their owners. */
  private async drainAi() {
    if (this.aiBusy) return;
    this.aiBusy = true;
    try {
      for (let id; (id = this.aiQueue.shift()); ) {
        try {
          await this.summarizeJob(id);
        } catch (e: any) {
          log.warn(`AI summary for ${id} failed: ${e?.message ?? e}`);
        }
      }
    } finally {
      this.aiBusy = false;
    }
  }

  /** Wait until queued summaries are done (tests, shutdown). */
  async aiIdle() {
    while (this.aiBusy || this.aiQueue.length) await new Promise((r) => setTimeout(r, 20));
  }

  private async summarizeJob(id: string) {
    const r = this.jobRow(id);
    if (!r || r.status !== "failed" || r.ai_summary) return;
    const lines = (this.db.prepare("SELECT line FROM logs WHERE job_id=? ORDER BY seq").all(id) as { line: string }[]).map((x) => x.line).filter((l) => !l.startsWith("[maison]"));
    const input = aiInput(lines);
    const det = r.summary_json ? (JSON.parse(r.summary_json) as JobSummary) : { failures: [], errors: [], steps: [] };
    // What happened to servers tried before the one that answered, for the job log.
    const notes: string[] = [];
    for (const t of this.aiTargets()) {
      // Only models that passed the eval write summaries; one not tested yet is tested now (the next failure uses it).
      const ev = this.evals.status(t);
      if (ev.state !== "passed") {
        if (ev.state === "untested") this.evals.ensure(t);
        notes.push(`${modelName(t.model)} on ${t.workerId} ${ev.state === "failed" ? `failed the summary eval (${ev.named}/${ev.total} named, ${ev.contradictions} contradiction(s))` : ev.state === "running" ? "is being tested for summaries" : `not tested for summaries yet${ev.problem ? ` (${ev.problem})` : ""}`}`);
        continue;
      }
      const off = this.aiBackedOff(t.workerId);
      if (off) {
        notes.push(`${t.workerId} skipped (failed ${Math.round((Date.now() - (off.until - this.aiBackoffMs())) / 1000)} s ago: ${off.why})`);
        continue;
      }
      // Summaries count against the server's concurrency limit, like interactive requests through /v1.
      const t0 = Date.now();
      let text: string;
      try {
        text = await this.summaryFrom(t, input, 120_000);
      } catch (e: any) {
        if (e?.message === "busy") {
          notes.push(`${t.workerId} busy`);
          continue;
        }
        const why = aiError(e);
        this.aiBackoff.set(t.workerId, { until: Date.now() + this.aiBackoffMs(), why });
        notes.push(`${t.workerId} ${why} after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        log.info(`AI summary for ${id}: ${t.workerId} (${t.up.describe}) ${why}; skipping it for ${Math.round(this.aiBackoffMs() / 60_000)} min`);
        continue;
      }
      this.aiBackoff.delete(t.workerId);
      const why = contradiction(text, det);
      if (why) {
        this.appendSystemLog(id, `AI summary from ${t.workerId} not shown: it disagrees with the test results (${why})`);
        return;
      }
      const s: AiSummary = { text, model: t.model, workerId: t.workerId, ms: Date.now() - t0, at: new Date().toISOString() };
      this.db.prepare("UPDATE jobs SET ai_summary=? WHERE id=? AND ai_summary IS NULL").run(JSON.stringify(s), id);
      this.changes.emit("job", id);
      this.appendSystemLog(id, `AI summary ${notes.length ? `: ${notes.join("; ")}; used ${t.workerId}` : `added (${modelName(t.model)} on ${t.workerId}, ${(s.ms / 1000).toFixed(1)} s)`}`.replace("summary :", "summary:"));
      return;
    }
    if (notes.length) this.appendSystemLog(id, `AI summary: none (${notes.join("; ")})`);
  }

  private aiBackoffMs() {
    return this.opts.aiSummaries?.backoffMs ?? 10 * 60_000;
  }

  /** Put a job back in the queue. `penalty: false` for reasons that aren't the job's fault (worker busy, send failed). */
  private requeue(jobId: string, reason: string, o: { penalty?: boolean } = {}) {
    const r = this.jobRow(jobId);
    if (!r || isTerminal(r.status)) return;
    if (r.worker_id) this.workers.get(r.worker_id)?.running.delete(jobId);
    this.flushPartial(jobId);
    // Cancelled, and its machine can't say so any more: it doesn't start again.
    if (this.cancelAsked.has(jobId)) return this.finish(jobId, { status: "cancelled", exitCode: null, durationMs: 0, summary: { failures: [], errors: [], steps: [], note: `cancelled; ${reason}` } });
    // An app is for whoever asked for it just now: later nobody would be there to use it.
    if (r.app_json) return this.finish(jobId, { status: "cancelled", exitCode: null, durationMs: 0, summary: { failures: [], errors: [], steps: [], note: `the app was closed: ${reason}` } });
    // Sent but never started (a coordinator killed before the worker had it): it didn't run, so it isn't an attempt.
    const unstarted = o.penalty !== false && r.status === "running" && !this.attemptStarted(jobId);
    if (unstarted) {
      const n = 1 + (this.db.prepare("SELECT COUNT(*) AS n FROM logs WHERE job_id=? AND stream='system' AND line LIKE 'requeued before it started%'").get(jobId) as { n: number }).n;
      if (n >= MAX_UNSTARTED) {
        const error = `the job was given out ${n} times and never started; the last worker was ${r.worker_id ?? "unknown"} (${reason})`;
        this.finish(jobId, { status: "error", exitCode: null, durationMs: 0, summary: { failures: [], errors: [error], steps: [] }, error });
        return;
      }
    }
    if (o.penalty === false || unstarted) this.db.prepare("UPDATE jobs SET attempts=MAX(0, attempts-1) WHERE id=?").run(jobId);
    else if (r.attempts >= MAX_ATTEMPTS) {
      this.finish(jobId, {
        status: "error",
        exitCode: null,
        durationMs: 0,
        summary: { failures: [], errors: [`gave up after ${r.attempts} attempts: ${reason}`], steps: [] },
        error: reason,
      });
      return;
    }
    // (Its artifacts' record stays until it is given out again: its worker may come back with the result.)
    this.db.prepare("UPDATE jobs SET status='queued', worker_id=NULL, started_at=NULL WHERE id=?").run(jobId);
    this.runStart.delete(jobId);
    this.nobody.delete(jobId); // (a machine had it)
    this.changes.emit("job", jobId);
    this.frames.delete(jobId);
    this.progress.delete(jobId);
    this.appendSystemLog(jobId, unstarted ? `requeued before it started, so not counted as an attempt: ${reason}` : `requeued: ${reason}`);
    log.warn(`job ${jobId} requeued${unstarted ? " before it started" : ""}: ${reason}`);
    this.schedule();
  }

  // ---------------- scheduler ----------------

  /**
   * Why a job cannot be placed (used in the job tool when queued). `told`: what this answer told so far, for a split's
   * waiting pieces: those that differ only in what they work on wait for the same. `over`: it waits no longer.
   */
  explainQueued(job: Job, told?: Map<string, string>, over = false): string {
    if (told && job.shard && !this.avoid.has(job.id)) {
      const alike = this.alike(job);
      if (!told.has(alike)) told.set(alike, this.explainQueued(job));
      return told.get(alike)!;
    }
    const held = this.held.get(job.id);
    if (held && this.workers.get(held.workerId)?.status === "online") return held.why;
    const off = this.pinnedOfflineSince({ requirements_json: JSON.stringify(job.requirements ?? {}), created_at: job.createdAt });
    if (off) {
      const left = Math.max(0, Math.round((off.since + this.pinnedGraceMs - Date.now()) / 1000));
      const seen = this.workers.has(off.workerId);
      return `worker ${off.workerId} is offline${seen ? ` (last seen ${Math.round((Date.now() - off.since) / 1000)} s ago)` : " (never registered)"}; the job is pinned to it and fails in ${left} s unless it comes back`;
    }
    const all = [...this.workers.values()];
    const eligible = all.filter((w) => this.eligible(job, w));
    // A type nothing defines (no adapter here, no worker offering it) is named as such, not as a missing machine.
    const known = this.knownTypes();
    if (!job.plugin && !known.includes(job.type)) return `no toolchain adapter named ${job.type} (known: ${known.join(", ")})`;
    const onRequest = all.filter((w) => w.info.placement === "on-request" && !eligible.includes(w) && this.canRun(job, w)).map((w) => w.info.workerId);
    const note = onRequest.length ? ` (${onRequest.join(", ")} take${onRequest.length > 1 ? "" : "s"} only jobs pinned to ${onRequest.length > 1 ? "them" : "it"}: --worker ${onRequest[0]})` : "";
    const ends = over ? "" : `; the job ends when that lasts ${inWords(this.nobodyMs)}`;
    if (!eligible.length && onRequest.length) return `no worker takes it without a pin${note}`;
    if (!eligible.length) return all.length ? `no registered worker satisfies the type/action/requirements${this.toolchainHint(job) || this.unmetHint(job.requirements)}` : `no workers registered${ends}`;
    const online = eligible.filter((w) => w.status === "online" && w.ws);
    const other = job.id ? this.otherMachine.get(job.id) : undefined;
    if (!online.length && other) return `it failed on the machine that is on (${(other.msg.summary.errors?.[0] ?? other.msg.status).slice(0, 200)}); waiting up to ${Math.round(this.pinnedGraceMs / 1000)} s for ${eligible.map((w) => w.info.workerId).join(" or ")}`;
    if (!online.length) return `${eligible.length} matching worker(s), none online: ${eligible.map((w) => w.info.workerId).join(", ")}${ends}`;
    const healthy = online.filter((w) => w.healthy);
    if (!healthy.length) return `matching worker(s) online but unhealthy: ${online.map((w) => `${w.info.workerId}: ${w.problem}`).join("; ")}`;
    const later = healthy.map((w) => [w.info.workerId, this.notNow(job, w)]).filter(([, y]) => y);
    if (later.length === healthy.length) return `waiting: ${later.map(([a, y]) => `${a} ${y}`).join("; ")}`;
    // Per machine, when it can say more (its slots shared with a WSL or container worker and all busy, a GPU slot).
    const said = this.waitingWhy(job);
    if (said) return `${said}${note}`;
    return `waiting for a free slot on ${online.length} matching worker(s)${note}`;
  }

  /** Capabilities a worker's tool probes proved that use a GPU ("blender: optix, cuda"). */
  gpuCaps(w: LiveWorker): string[] {
    const out: string[] = [];
    for (const t of w.info.tools ?? []) {
      const def = this.defs.tools.get(t.tool);
      const ok = Object.entries(t.caps ?? {}).filter(([k, c]) => c.ok && def?.capabilities[k]?.gpu).map(([k]) => k);
      if (ok.length) out.push(`${t.name}: ${ok.join(", ")}`);
    }
    return out;
  }

  private gpuCapable(w: LiveWorker): boolean {
    return this.gpuCaps(w).length > 0;
  }

  maxGpu(w: LiveWorker): number {
    return w.info.maxGpuJobs ?? 1;
  }

  /** GPU jobs running on a worker now. */
  gpuJobsOn(workerId: string): number {
    const rows = this.db.prepare("SELECT plugin_json FROM jobs WHERE worker_id=? AND status='running' AND plugin_json IS NOT NULL").all(workerId) as { plugin_json: string }[];
    return rows.filter((r) => usesGpu({ plugin: JSON.parse(r.plugin_json) })).length;
  }

  /**
   * Why a queued job is waiting, when no online worker that could run it takes it now: per worker, what it lacks
   * ("busy with j-… (GPU slot)", "needs about 3072 MB of GPU memory, …", "busy: GPU 40% busy with other programs").
   * Undefined when some worker could take it now (it is about to be placed).
   */
  waitingWhy(job: Job): string | undefined {
    const gpu = usesGpu(job);
    const why: string[] = [];
    for (const w of this.workers.values()) {
      if (w.status !== "online" || !this.eligible(job, w)) continue;
      if (job.plugin && "why" in this.resolveFor(job, w)) continue;
      const not = this.notNow(job, w);
      if (not) {
        why.push(`${w.info.workerId} (${not})`);
        continue;
      }
      if (this.slotFree(job, w)) return undefined;
      const m = this.machineFull(w);
      if (m && w.running.size < w.info.maxConcurrentJobs) {
        const id = w.info.workerId;
        const who = m.used.map(([x, n]) => `${n} ${x === id ? "here" : `${x === m.machine ? "on" : "in"} ${x}`}`).join(", ");
        // The host: its slots are shared with the workers inside it; a guest: it shares the host's.
        const guests = this.machineMates(w).filter((x) => x.info.workerId !== m.machine).map((x) => x.info.workerId);
        why.push(m.machine === id ? `${id} (shares its hardware with ${guests.join(", ")}: its ${m.cap} slots are busy, ${who})` : `${id} (shares ${m.machine}'s hardware: its ${m.cap} slots are busy, ${who})`);
        continue;
      }
      const rows = this.db.prepare("SELECT id, plugin_json FROM jobs WHERE worker_id=? AND status='running'").all(w.info.workerId) as { id: string; plugin_json: string | null }[];
      const holders = rows.filter((r) => !gpu || (r.plugin_json && usesGpu({ plugin: JSON.parse(r.plugin_json) }))).map((r) => r.id);
      why.push(`${w.info.workerId} (${gpu ? "GPU slot" : "every slot"} busy${holders.length ? ` with ${holders.slice(0, 3).join(", ")}${holders.length > 3 ? ", ..." : ""}` : ""})`);
    }
    return why.length ? `waiting for ${gpu ? "a GPU slot" : "a slot"}: ${why.join("; ")}` : undefined;
  }

  /** The machine a worker runs on: its own id, or the worker it shares hardware with (WSL, a container, a VM). */
  machineOf(workerId: string): string {
    return this.workers.get(workerId)?.info.sharesHardwareWith ?? workerId;
  }

  /** The online workers on w's machine, w included (one unless some share hardware). */
  private machineMates(w: LiveWorker): LiveWorker[] {
    const m = this.machineOf(w.info.workerId);
    return [...this.workers.values()].filter((x) => x.status === "online" && (x.info.workerId === m || x.info.sharesHardwareWith === m));
  }

  /**
   * Workers sharing one machine (a Windows worker and its WSL one, the Mac and its container) share its slots: at
   * most the largest of their maxConcurrentJobs run across them at once. The machine and who uses it when full.
   */
  private machineFull(w: LiveWorker): { machine: string; cap: number; used: [string, number][] } | undefined {
    const mates = this.machineMates(w);
    if (mates.length < 2) return undefined;
    const cap = Math.max(...mates.map((x) => x.info.maxConcurrentJobs));
    const used = mates.filter((x) => x.running.size).map((x): [string, number] => [x.info.workerId, x.running.size]);
    return used.reduce((a, [, n]) => a + n, 0) >= cap ? { machine: this.machineOf(w.info.workerId), cap, used } : undefined;
  }

  /**
   * For a worker that shares its machine: the machine's slots and what runs on it, by worker ("2/2 busy (1 here, 1 in
   * mac-mini-arm)" in `maison workers`). Empty when it has the machine to itself.
   */
  machineUse(w: LiveWorker): { machine?: { id: string; slots: number; running: number; by: { workerId: string; running: number }[] } } {
    const mates = this.machineMates(w);
    if (mates.length < 2) return {};
    const by = mates.map((x) => ({ workerId: x.info.workerId, running: x.running.size }));
    return { machine: { id: this.machineOf(w.info.workerId), slots: Math.max(...mates.map((x) => x.info.maxConcurrentJobs)), running: by.reduce((a, x) => a + x.running, 0), by } };
  }

  /** Tell the worker whose machine w is on (or w itself) which guests run Maison jobs now, when that changed. */
  tellHost(w: LiveWorker | undefined): void {
    if (!w) return;
    const host = this.workers.get(this.machineOf(w.info.workerId));
    if (!host || !host.features.has("guestLoad")) return;
    const id = host.info.workerId;
    const guests = [...this.workers.values()]
      .filter((x) => x.info.sharesHardwareWith === id && x.info.workerId !== id && x.status === "online")
      .map((x) => ({ workerId: x.info.workerId, kind: guestKind(x.info), running: x.running.size }));
    const msg = JSON.stringify(guests);
    if (msg === host.guestsSent) return;
    if (this.send(host, { type: "guests", guests })) host.guestsSent = msg;
  }

  /** The job that shows whether w works after an update: it doesn't wait for the other workers of the same machine. */
  private heldFor(job: { id?: string }, w: LiveWorker): boolean {
    return !!job.id && this.holds.get(w.info.workerId) === job.id;
  }

  /** A job that shows a program on its machine's screen, which only one can do at a time. */
  usesDesktop(job?: Pick<Job, "plugin">): boolean {
    return !!job?.plugin && !!this.defs.tools.get(this.pluginOf(job.plugin)?.tool ?? "")?.helper;
  }

  /** Finished jobs of a worker whose files are still on their way, for an hour at most. */
  filesComing(workerId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM jobs WHERE worker_id=? AND artifact_globs IS NOT NULL AND artifacts IS NULL AND finished_at > ? AND status IN ('passed','failed','error','timeout') LIMIT 1")
      .get(workerId, Date.now() - 3600_000);
  }

  /** A free slot for this job on w: a job slot, and a GPU slot for GPU jobs. */
  slotFree(job: Pick<Job, "plugin"> & { id?: string }, w: LiveWorker): boolean {
    if (w.running.size >= w.info.maxConcurrentJobs) return false;
    if (this.machineFull(w) && !this.heldFor(job, w)) return false;
    return !usesGpu(job) || this.gpuJobsOn(w.info.workerId) < this.maxGpu(w);
  }

  /** The install and parameters a plugin job would run with on w, or why it can't run there. */
  /** A worker's installs, with the tools its machine's per-user helper provides (screenshots of desktop programs). */
  toolsOf(w: LiveWorker): ToolInstall[] {
    const own = w.info.tools ?? [];
    if (!this.helpers) return own;
    const extra: ToolInstall[] = [];
    for (const d of this.defs.tools.values()) {
      if (!d.helper) continue;
      const t = this.helpers.toolFor(w.info.workerId, d.name, d.helper);
      if (!("why" in t)) extra.push(t);
    }
    return extra.length ? [...own, ...extra] : own;
  }

  resolveFor(job: Pick<Job, "plugin" | "requirements"> & { groupId?: string; source?: Job["source"] }, w: LiveWorker): Resolved | { why: string } {
    const plugin = this.pluginOf(job.plugin!);
    if (!plugin) return { why: `no plugin ${job.plugin!.name} on the coordinator` };
    // A tool the machine's helper provides: when it doesn't, say why in the helper's words.
    const hd = this.defs.tools.get(plugin.tool)?.helper;
    if (hd && !job.plugin!.stage) {
      const desk = w.info.facts?.desktop;
      if (desk?.startsWith("no")) return { why: `no desktop (${desk.replace(/^no:\s*/, "")})` };
      const t = this.helpers ? this.helpers.toolFor(w.info.workerId, plugin.tool, hd, { sent: job.source !== undefined && job.source.kind !== "none" }) : { why: "no per-user helpers on this coordinator" };
      if ("why" in t) return { why: t.why };
      if (!w.features.has("helperTools")) return { why: "runs an older Maison (no tools from its helper): update it" };
    }
    if (job.plugin!.from) {
      // A repository's plugin travels with the job; the worker must know how to fetch it.
      if (!w.features.has("repoPlugins")) return { why: "runs an older Maison (no plugins from repositories): update it" };
    } else {
      const theirs = w.info.plugins?.[plugin.name];
      if (w.info.plugins && theirs !== plugin.hash) return { why: theirs ? `has another version of plugin ${plugin.name} (${shortHash(theirs)}; here ${shortHash(plugin.hash)}): update it` : `has no plugin ${plugin.name}` };
    }
    if (job.plugin!.stage) {
      const r = resolveOn(stagePlugin(plugin, job.plugin!.stage, job.plugin!.params), { params: job.plugin!.params }, this.toolsOf(w));
      // A seam check that compares with a whole encode runs only where the pieces' encoder is.
      const C = plugin.join?.seams?.compare;
      if (job.plugin!.stage !== "check" || "why" in r || !C || job.plugin!.params[C.param] !== C.value) return r;
      const { stage: _s, ...piece } = job.plugin!;
      const enc = this.resolveFor({ ...job, plugin: { ...piece, key: piece.key.replace(/:check$/, "") } }, w);
      return "why" in enc ? { why: `the seam comparison encodes with the pieces' encoder: ${enc.why}` } : { ...r, compare: enc };
    }
    const keyOf = this.keyFor(plugin, job.plugin!.params, w);
    const fp = job.plugin!.fingerprint;
    const at = fp?.lastIndexOf("|gpu:") ?? -1;
    if (at < 0) return resolveOn(plugin, job.plugin!, this.toolsOf(w), job.requirements?.needs ?? [], keyOf);
    // One GPU model per job. A machine that hasn't reported its GPU yet isn't refused: it waits for the report
    // (notNow). A job split while no machine had (gpu:?) takes the GPU of the machines that ran its pieces.
    const want = fp!.slice(at + 5);
    const ran =
      want === "?" && job.groupId
        ? (this.db.prepare("SELECT DISTINCT worker_id FROM jobs WHERE group_id=? AND worker_id IS NOT NULL AND shard_json IS NOT NULL").all(job.groupId) as { worker_id: string }[])
            .map((r) => this.workers.get(r.worker_id))
            .map((o) => (o ? this.gpuModel(o) : undefined))
            .find(Boolean)
        : undefined;
    const target = want === "?" ? ran : want;
    const loose = (t: ToolInstall) => {
      const k = keyOf(t);
      const i = k.lastIndexOf("|gpu:");
      const m = k.slice(i + 5);
      return i >= 0 && (m === "?" || target === undefined || m === target) ? `${k.slice(0, i)}|gpu:${want}` : k;
    };
    return resolveOn(plugin, job.plugin!, this.toolsOf(w), job.requirements?.needs ?? [], loose);
  }

  /** The GPU a machine encodes on, for keeping one job on one GPU model: NVIDIA GPUs by name, else the chip. */
  gpuModel(w: LiveWorker): string | undefined {
    return [...new Set(ownMem(w).map((g) => g.name))].join("+") || w.info.hardware?.cpu.model || undefined;
  }

  /** How a split's pieces must match on w's installs (see buildKey): its encoders' versions, or the build; plus its GPU. */
  private keyFor(plugin: PluginDef, params: Record<string, string>, w: LiveWorker): (t: ToolInstall) => string {
    // NVIDIA GPUs by name; otherwise the chip (an Apple or Intel GPU is part of it: VideoToolbox, Quick Sync).
    const gpu = this.gpuModel(w);
    return (t) => buildKey(plugin, this.defs.tools.get(plugin.tool), params, t, gpu);
  }

  /**
   * Live conditions on top of eligibility (placement rules): no new pieces or GPU jobs on a machine that other
   * programs keep busy, and none where the job's learned memory footprint doesn't fit (unless it ran there before).
   * Undefined when it can go there now, else why not.
   */
  notNow(job: Job, w: LiveWorker): string | undefined {
    if (this.holds.has(w.info.workerId) && this.holds.get(w.info.workerId) !== job.id) return "updating (it takes jobs again in a moment)";
    if (w.info.placement === "paused") return "paused (no new jobs until it is set back to normal)";
    if (this.usesDesktop(job) && this.apps.on(w.info.workerId)) return "an app is open there for pictures";
    if (w.busy?.memory) return w.busy.memory;
    const gpu = usesGpu(job);
    if (w.busy?.gpu && gpu) return `busy: ${w.busy.gpu}`;
    if (w.busy?.cpu && !gpu && (job.shard || job.plugin)) return `busy: ${w.busy.cpu}`;
    if (w.busy?.user && (job.shard || job.plugin)) return `busy: ${w.busy.user}`;
    if (job.plugin?.fingerprint?.includes("|gpu:") && !this.gpuModel(w)) return "its GPU isn't reported yet (one GPU model per job)";
    const fp = this.footprint(job);
    if (gpu && fp?.oomOn.has(w.info.workerId)) return "ran out of GPU memory here within the hour";
    // GPU memory: the job's measured peak with headroom, or the plugin's starting figure before anything is known.
    // A GPU nearly full of another program's memory renders many times slower (seen: 11 s a frame instead of 1.4 s).
    // After a piece ran out of GPU memory, more than it had free (plus a quarter). When no GPU that is on has that much,
    // the largest one tries again, and the job says what is wrong instead of waiting.
    let floor = gpu ? Math.round((fp?.oomFloorMB ?? 0) * 1.25) : 0;
    const card = cardMB(w);
    if (floor && card !== undefined && card < floor) {
      const largest = Math.max(...[...this.workers.values()].filter((o) => o.status === "online" && o.info.placement !== "paused" && !fp?.oomOn.has(o.info.workerId) && this.eligible(job, o)).map((o) => cardMB(o) ?? Infinity));
      if (card < largest) return `needs about ${floor} MB of GPU memory, its GPU has ${card} MB`;
      floor = 0;
    }
    // The headroom only where the GPU is that large: one that the job just fits does it.
    const peak = fp?.vramMB ?? 0;
    const need = gpu
      ? Math.max((job.plugin ? this.pluginOf(job.plugin)?.resources?.gpuMemMB : 0) ?? 0, card !== undefined && card < peak * 1.25 ? peak : Math.round(peak * 1.25), floor)
      : 0;
    const mine = ownMem(w);
    if (need && mine.length) {
      const g = mine.reduce((a, b) => (b.memTotalMB - b.memUsedMB > a.memTotalMB - a.memUsedMB ? b : a));
      const ownRunning = this.gpuJobsOn(w.info.workerId) > 0;
      const others = w.gpuOthersMB !== undefined && mine.length === 1 && !ownRunning ? w.gpuOthersMB : g.memUsedMB;
      const free = g.memTotalMB - others;
      if (need > free) return `needs about ${need} MB of GPU memory, ${free} MB free${w.gpuOthersMB ? ` (${w.gpuOthersMB} MB held by other programs)` : ""}`;
    }
    // Hardware video encoder sessions (NVENC): what the GPU has open now, by anything, plus what the piece opens.
    const enc = gpu && job.plugin ? (this.pluginOf(job.plugin)?.resources?.encoderSessions ?? 0) : 0;
    if (enc && w.gpu?.length) {
      const open = Math.max(...w.gpu.map((g) => g.encSessions ?? 0));
      const max = w.info.maxEncoderSessions ?? 8;
      if (open + enc > max) return `${open} of ${max} video encoder sessions open (maxEncoderSessions)`;
    }
    if (!fp || fp.workers.has(w.info.workerId)) return undefined;
    if (fp.ramMB && w.memFreeMB && fp.ramMB > w.memFreeMB * 0.9) return `needs about ${Math.round(fp.ramMB)} MB of memory, ${w.memFreeMB} MB free`;
    return undefined;
  }

  /**
   * A service tool's plugin that no machine can run now: ask the per-user helper on a machine whose worker
   * lacks the service to start it, if that helper allows a service of the tool's name. Its worker finds it at its
   * next service check. Says what it started (or is starting), or undefined when no helper can.
   */
  private serviceStarts = new Map<string, number>();
  startServiceFor(plugin: PluginDef): string | undefined {
    const tool = this.defs.tools.get(plugin.tool);
    if (!tool?.service || !this.helpers) return undefined;
    const out: string[] = [];
    for (const w of this.workers.values()) {
      if (w.status !== "online" || w.info.tools?.some((t) => t.tool === tool.name)) continue;
      const machine = w.info.workerId;
      if (this.helpers.whyUnavailable(machine, "services", tool.name)) continue;
      const key = `${machine}/${tool.name}`;
      const last = this.serviceStarts.get(key);
      // One start at a time per machine; a start that answered (or failed) is tried again after 2 minutes.
      if (!last || Date.now() - last > 120_000) {
        this.serviceStarts.set(key, Date.now());
        log.info(`starting ${tool.name} on ${machine} through its helper (a ${plugin.name} job needs it)`);
        void this.helpers.request(machine, "service.start", tool.name).then((r) => {
          if (!r.ok) log.warn(`could not start ${tool.name} on ${machine}: ${r.error}`);
          else log.info(`${tool.name} started on ${machine}; its worker finds it at its next service check`);
        });
      }
      out.push(machine);
    }
    return out.length ? `starting ${tool.name} on ${out.join(", ")} through its helper: try again in about a minute` : undefined;
  }

  /** What was read while this pass places jobs: a split's pieces, and the jobs running now, all ask for the same. */
  private pass?: Map<string, unknown>;
  /** Since when a test split waits for a busy machine rather than put a second piece on another. */
  private splitWaits = new Map<string, number>();
  private inPass<T>(key: string, read: () => T): T {
    if (!this.pass) return read();
    if (!this.pass.has(key)) this.pass.set(key, read());
    return this.pass.get(key) as T;
  }
  /** The memory and GPU memory this job's kind takes (learned: the median of recent pieces), and where it ran. */
  footprint(job: Pick<Job, "plugin">) {
    const key = job.plugin?.key;
    return key ? this.inPass(`footprint ${key}`, () => this.readFootprint(key)) : undefined;
  }
  private readFootprint(key: string): { ramMB?: number; vramMB?: number; oomFloorMB?: number; oomOn: Set<string>; itemMs?: number; workers: Set<string>; itemMsOn: Map<string, number> } | undefined {
    const rows = this.db.prepare("SELECT * FROM footprints WHERE job_key=? AND at>? ORDER BY at DESC LIMIT 200").all(key, Date.now() - HISTORY_DAYS * 86_400_000) as {
      worker_id: string;
      ram_mb: number | null;
      vram_mb: number | null;
      items: number | null;
      duration_ms: number | null;
      oom: number | null;
      at: number;
    }[];
    if (!rows.length) return undefined;
    // Pieces that ran out of GPU memory say the job needs more than the free memory they had.
    const ooms = rows.filter((r) => r.oom);
    const oomFloorMB = ooms.length ? Math.max(...ooms.map((r) => r.vram_mb ?? 0)) || undefined : undefined;
    const oomOn = new Set(ooms.filter((r) => r.vram_mb === null && r.at > Date.now() - 3_600_000).map((r) => r.worker_id));
    const ok = rows.filter((r) => !r.oom);
    const per = ok.filter((r) => r.items && r.duration_ms);
    const itemMsOn = new Map<string, number>();
    for (const wid of new Set(per.map((r) => r.worker_id))) {
      const mine = per.filter((r) => r.worker_id === wid);
      itemMsOn.set(wid, mine.reduce((a, r) => a + r.duration_ms!, 0) / mine.reduce((a, r) => a + r.items!, 0));
    }
    // The median of the recent pieces, not the most: a piece's peak counts everything that grew on the machine while
    // it ran, so one piece during which another program took 19 GB must not block the job everywhere.
    const median = (xs: (number | null)[]) => {
      const v = xs.filter((x): x is number => x !== null).sort((a, b) => a - b);
      return v.length ? v[Math.floor((v.length - 1) / 2)] || undefined : undefined; // the lower median
    };
    const recent = ok.slice(0, 20);
    return {
      ramMB: median(recent.map((r) => r.ram_mb)),
      vramMB: median(recent.map((r) => r.vram_mb)),
      oomFloorMB,
      oomOn,
      itemMs: per.length ? per.reduce((a, r) => a + r.duration_ms!, 0) / per.reduce((a, r) => a + r.items!, 0) : undefined,
      workers: new Set(ok.map((r) => r.worker_id)),
      itemMsOn,
    };
  }

  /** Static match: capability, action, OS, requirements. */
  eligible(job: EligibleJob, w: LiveWorker): boolean {
    if (!this.canRun(job, w)) return false;
    // A worker that takes work only on request: jobs pinned to it, nothing else (not even a job no other
    // machine could run; the refusal says to pin it).
    if (w.info.placement === "on-request" && job.requirements?.workerId !== w.info.workerId) return false;
    // A command that runs dotnet: a machine with an SDK the project accepts, while one takes jobs. The command may
    // bring its own SDK, so without such a machine any will do. (Infinity: one that just turned a job away counts, it is back in seconds.)
    const sdk = job.requirements?.sdk;
    const fits = (x: LiveWorker) => !!pickInstall(installsOf(x.info.capabilities.find((c) => c.type === "dotnet")), { want: sdk });
    if (sdk && !fits(w))
      return ![...this.workers.values()].some((o) => o !== w && this.takesJobs(o, Infinity) && fits(o) && o.info.placement !== "on-request" && this.canRun(job, o) && !this.notNow(job as Job, o));
    return true;
  }

  /** Whether a worker could run a job at all (its tools, capabilities, requirements). */
  private canRun(job: EligibleJob, w: LiveWorker): boolean {
    const i = w.info;
    // Secrets go only to machines that redact them and that the owner allowed.
    const sec = job.requirements?.secrets;
    if (sec?.length && (!w.features.has("secrets") || !this.secrets?.allowedOn(sec, i.workerId))) return false;
    // Pieces, plugins and input files need a worker that knows them.
    if ((job.shard || job.source?.kind === "assets" || job.source?.kind === "none") && !w.features.has("shards")) return false;
    if (job.shard && !job.plugin && !w.features.has("shardVars") && usesShardVars(job)) return false;
    if (job.shard && !job.plugin && !w.features.has("shardEach") && usesEach(job)) return false;
    if ((job.shard?.list || job.shard?.tests) && !w.features.has("testShards")) return false;
    if (job.bisect?.test && !w.features.has("testNames")) return false;
    if (job.plugin && !w.features.has("plugins")) return false;
    if ((job.plugin?.stage || job.plugin?.split === "time" || (job.plugin && this.pluginOf(job.plugin)?.split?.each)) && !w.features.has("stages")) return false;
    if (job.id && this.avoid.get(job.id)?.has(i.workerId)) return false;
    if (job.app) return w.features.has("apps") && this.meetsRequirements(job, w, undefined);
    if (job.plugin) {
      if ("why" in this.resolveFor(job as Job, w)) return false;
      return this.meetsRequirements(job, w, undefined);
    }
    const cap = i.capabilities.find((c) => c.type === job.type);
    if (!cap) return false;
    if (!job.command && !cap.actions.includes(job.action)) return false;
    return this.meetsRequirements(job, w, cap);
  }

  /**
   * The plain requirement no registered worker meets, as " (...)": a label (worker labels are placement
   * requirements, not tags), a worker name, an OS or architecture. Empty when each one alone is met somewhere.
   */
  /** A build job whose toolchain (or action) no registered worker has, named. */
  /** Job types something defines: shell, the coordinator's adapters, and any a registered worker offers. */
  knownTypes(): string[] {
    return [...new Set(["shell", ...this.defs.adapters.keys(), ...[...this.workers.values()].flatMap((w) => (w.info.capabilities ?? []).map((c) => c.type))])].sort();
  }

  toolchainHint(job: Job): string {
    if (job.plugin) return "";
    const caps = [...this.workers.values()].flatMap((w) => w.info.capabilities ?? []);
    const types = [...new Set(caps.map((c) => c.type))].sort();
    const mine = caps.filter((c) => c.type === job.type);
    if (!mine.length) return `: no worker has the ${job.type} toolchain (the pool has ${types.join(", ") || "none"})`;
    if (!mine.some((c) => c.actions.includes(job.action))) {
      const can = [...new Set(mine.flatMap((c) => c.actions))].join(", ");
      const needs = this.defs.adapters?.get(job.type)?.actions[job.action]?.needs;
      return `: no worker can ${job.type}/${job.action} (${job.type} can ${can}${needs ? `; ${job.action} needs ${[needs].flat().join(" or ")}` : ""})`;
    }
    const { os, workerId } = job.requirements ?? {};
    const lack = this.sdkLack(job, os);
    return lack ? `: ${workerId ? `${workerId} doesn't have` : `no ${os ? `${os} ` : ""}machine has`} ${lack}` : "";
  }

  /**
   * "the .NET SDK that global.json asks for (...). a has 11.0.101", when no machine the job may go to (of one OS) has it.
   * `short`: without what each has.
   */
  sdkLack(job: Pick<Job, "type" | "command" | "requirements">, os?: string, short = false): string | undefined {
    const { sdk, version, workerId } = job.requirements ?? {};
    if (!sdk || job.type !== "dotnet" || job.command) return undefined;
    const have = [...this.workers.values()].filter((w) => (!os || w.info.os.family === os) && (!workerId || w.info.workerId === workerId)).map((w) => ({ id: w.info.workerId, cap: w.info.capabilities.find((c) => c.type === "dotnet") }));
    if (have.some((h) => hasVersion(job, h.cap))) return undefined;
    const asks = `the .NET SDK that global.json asks for`;
    if (short) return `${asks}: ${sdkText(sdk)}`;
    const each = have.filter((h) => h.cap).map((h) => `${h.id} has ${sdksOf(h.cap!).join(", ")}`);
    return `${asks} (${sdkText(sdk)}${version ? `; --version ${version}` : ""})${each.length ? `. ${each.join("; ")}` : ""}; after installing one, run maison worker rescan all`;
  }

  unmetHint(req: Job["requirements"] | undefined): string {
    const ws = [...this.workers.values()].map((w) => w.info);
    if (!req || !ws.length) return "";
    const missing = (req.labels ?? []).filter((l) => !ws.some((i) => i.labels.includes(l)));
    if (missing.length) {
      const have = [...new Set(ws.flatMap((i) => i.labels))].sort();
      return ` (no worker has the label${missing.length > 1 ? "s" : ""} ${missing.join(", ")}: --label asks for a worker label, it doesn't tag the job; labels in the pool: ${have.join(", ") || "none"})`;
    }
    if (req.workerId && !ws.some((i) => i.workerId === req.workerId)) return ` (no worker ${req.workerId})`;
    if (req.os && !ws.some((i) => i.os.family === req.os)) return ` (no ${req.os} worker)`;
    if (req.minDiskMB && [...this.workers.values()].every((w) => this.diskShort({ requirements: req }, w)))
      return ` (no machine has room for it: ${[...this.workers.values()].map((w) => `${w.info.workerId}: ${this.diskShort({ requirements: req }, w)}`).join("; ")})`;
    if (req.arch && !ws.some((i) => i.os.arch === req.arch)) return ` (no ${req.arch} worker)`;
    if (req.labels?.length && !ws.some((i) => req.labels!.every((l) => i.labels.includes(l)) && (!req.os || i.os.family === req.os)))
      return ` (no${req.os ? ` ${req.os}` : ""} worker has all the labels ${req.labels.join(", ")})`;
    return "";
  }

  /**
   * Why a job doesn't fit in a worker's work folder, or undefined: it needs requirements.minDiskMB (its inputs
   * plus an estimate of its outputs) beyond the worker's own margin (worker.json minDiskFreeMB, default 2048).
   */
  diskShort(job: Pick<Job, "requirements">, w: LiveWorker): string | undefined {
    const need = job.requirements?.minDiskMB;
    if (!need) return undefined;
    const margin = w.info.minDiskFreeMB ?? 2048;
    const free = w.diskFreeMB ?? w.info.diskFreeMB;
    if (free - margin >= need) return undefined;
    return `${gb(free)} free in its work folder; it needs ${gb(need)} plus its ${gb(margin)} margin`;
  }

  private meetsRequirements(job: EligibleJob, w: LiveWorker, cap: WorkerInfo["capabilities"][number] | undefined): boolean {
    const i = w.info;
    const req = job.requirements ?? {};
    // Artifacts and keepOnFailure need a worker that knows them (older ones would silently ignore them).
    if ((job.artifacts?.length || job.keepOnFailure) && !w.features.has("artifacts")) return false;
    if (req.os && i.os.family !== req.os) return false;
    if (req.arch && i.os.arch !== req.arch) return false;
    if (req.workerId && i.workerId !== req.workerId) return false;
    if (req.minMemoryMB && i.memTotalMB < req.minMemoryMB) return false;
    if (this.diskShort(job, w)) return false;
    if (req.labels?.some((l) => !i.labels.includes(l))) return false;
    if (!hasVersion(job, cap)) return false;
    if (req.needs?.length) {
      const facts = factsOf(i);
      if (!req.needs.every((n) => meets(facts, parseNeed(n), i.tools))) return false;
    }
    return true;
  }

  /**
   * Why no registered worker could ever run a job with these `needs` (the entry no worker meets and what the
   * closest workers have), or undefined. Only for jobs with needs; among workers that can run the type/action.
   */
  needsProblem(p: Pick<SubmitParams, "type" | "action" | "command" | "requirements">): string | undefined {
    const req = p.requirements ?? {};
    if (!req.needs?.length) return undefined;
    const needs = [
      ...(req.os ? [`os=${req.os}`] : []),
      ...(req.arch ? [`arch=${req.arch}`] : []),
      ...(req.labels ?? []),
      ...req.needs,
    ].map(parseNeed);
    const base = { type: p.type, action: p.action, command: p.command, requirements: { workerId: req.workerId, minMemoryMB: req.minMemoryMB, version: req.version } };
    const cands = [...this.workers.values()].filter((w) => this.eligible(base, w));
    // A machine on request that meets them all takes the job when pinned to it: the refusal says so.
    const pinOnly = req.workerId
      ? []
      : [...this.workers.values()].filter((w) => w.info.placement === "on-request" && this.eligible({ ...p, requirements: { ...req, workerId: w.info.workerId } }, w)).map((w) => w.info.workerId);
    const note = pinOnly.length ? `; ${pinOnly.join(", ")} meet${pinOnly.length > 1 ? "" : "s"} it but take${pinOnly.length > 1 ? "" : "s"} only jobs pinned to ${pinOnly.length > 1 ? "them" : "it"}: --worker ${pinOnly[0]}` : "";
    if (!cands.length) return note ? `no worker takes it without a pin${note.slice(1)}` : undefined; // nobody runs this type at all: the usual "no registered worker" path says so
    const meta = cands.map((w) => ({ workerId: w.info.workerId, facts: factsOf(w.info), tools: this.toolsOf(w) }));
    // The action can't run in the sandbox the pool has (e.g. .NET tests in macOS's): say why, and what helps.
    const sb = req.sandbox ? this.defs.adapters.get(p.type)?.actions[p.action]?.sandbox : undefined;
    if (sb && unmetNeeds([...sb.needs, "sandbox"].map(parseNeed), meta))
      return `this job runs sandboxed (its repository isn't trusted, or it asked to), and ${sb.why}. Trust the repository (sandbox.trustedRepos in the coordinator's settings) or add a machine whose sandbox can run it${note}`;
    const why = unmetNeeds(needs, meta);
    return why && why + note;
  }

  /**
   * One job per OS family that has an online worker able to run it (the scheduler picks the best worker of each
   * OS). Returns the group id and its jobs, and the OS families left out because no online worker of them can.
   */
  submitGroup(p: SubmitParams): { groupId: string; jobs: Job[]; skipped: string[] } {
    const families = new Map<string, boolean>();
    for (const w of this.workers.values()) {
      const f = w.info.os.family;
      if (f === "other" || (p.requirements?.os && p.requirements.os !== f)) continue;
      const ok = w.status === "online" && this.eligible({ ...p, requirements: { ...p.requirements, os: f } }, w);
      families.set(f, (families.get(f) ?? false) || ok);
    }
    const run = [...families].filter(([, ok]) => ok).map(([f]) => f).sort();
    const skipped = [...families].filter(([, ok]) => !ok).map(([f]) => f).sort();
    if (!run.length) throw new ApiError(409, `no online worker can run this job on any OS${skipped.length ? ` (registered: ${skipped.join(", ")}, none online and able)` : ""}${((l) => (l ? `: no machine has ${l}` : this.unmetHint(p.requirements)))(this.sdkLack(p as Job))}`);
    const groupId = "g-" + crypto.randomBytes(5).toString("hex");
    // Who couldn't run it is kept: a machine that joins later doesn't change the answer.
    const same = p.same && { same: { ...p.same, notRun: skipped } };
    const jobs = this.submitJobs(run.map((os) => ({ ...p, ...same, groupId, requirements: { ...p.requirements, os: os as any } })));
    log.info(`group ${groupId}: ${jobs.map((j) => `${j.id} (${j.requirements?.os})`).join(", ")}${skipped.length ? `; no online worker for ${skipped.join(", ")}` : ""}`);
    return { groupId, jobs, skipped };
  }

  /** Why one machine can't run this job: "w: why", with the install hint when it lacks a helper. */
  whyFor(job: Parameters<Coordinator["whyNotAnywhere"]>[0], id: string): string | undefined {
    const lines = this.whyNotAnywhere(job).split("; ");
    const line = lines.find((x) => x.slice(0, x.indexOf(": ")).split(", ").includes(id));
    if (!line) return undefined;
    const why = line.slice(line.indexOf(": ") + 2);
    return `${id}: ${why}${why.startsWith(NO_HELPER) ? "; on a machine with a desktop, open Maison, choose Extras and turn on pictures of your apps" : ""}`;
  }

  /** Why each registered worker can't run this job (for refusals), "w: why; ...", machines with one reason together. */
  whyNotAnywhere(job: Pick<Job, "type" | "action" | "command" | "requirements" | "plugin" | "shard" | "source">): string {
    const out: string[] = [];
    // Machines with the same reason are named once, together ("a, b: no helper is running there").
    const grouped = () => {
      const by = new Map<string, string[]>();
      for (const l of out) {
        const i = l.indexOf(": ");
        const why = l.slice(i + 2);
        by.set(why, [...(by.get(why) ?? []), l.slice(0, i)]);
      }
      const lines = [...by].map(([why, ids]) => `${ids.join(", ")}: ${why}`);
      if ([...by.keys()].some((w) => w.startsWith(NO_HELPER))) lines.push("on a machine with a desktop, open Maison, choose Extras and turn on pictures of your apps");
      return lines.join("; ");
    };
    for (const w of this.workers.values()) {
      const id = w.info.workerId;
      if (job.plugin && !w.features.has("plugins")) out.push(`${id}: runs an older Maison without plugins: update it`);
      else if (job.plugin) {
        const r = this.resolveFor(job as Job, w);
        const disk = this.diskShort(job, w);
        // A job pinned elsewhere: this machine could, but wasn't the one named.
        const pinned = job.requirements?.workerId && job.requirements.workerId !== id ? `not the machine named (--worker ${job.requirements.workerId})` : undefined;
        // An on-request (or paused) machine takes only jobs pinned to it, as for any other job.
        const held = !job.requirements?.workerId && w.info.placement === "on-request" ? `on request only (--worker ${id})` : w.info.placement === "paused" ? "paused" : undefined;
        out.push(`${id}: ${"why" in r ? r.why : disk ? `no room: ${disk}` : (pinned ?? held ?? "does not meet the requirements")}`);
      }
    }
    return grouped();
  }

  /**
   * Submit a plugin job or a split job. With `what` the items are cut into many small pieces (see pieceSize):
   * the scheduler hands the next one to the best worker as soon as one has room, so faster or idler machines take
   * more, a machine that gets busy takes fewer, and one that frees up joins in. A split plugin runs only on
   * installs with one build fingerprint (the one most workers can run), so the pieces match.
   */
  submitWork(p: SubmitParams, what?: { start: number; end: number } | { items: string[] } | { time: true }, o: { size?: number; keepGoing?: boolean; valueName?: string; dryRun?: boolean } = {}): { groupId?: string; jobs: Job[]; note?: string } {
    const plugin = p.plugin ? this.pluginOf(p.plugin) : undefined;
    if (plugin?.split?.each && what && "items" in what && JSON.stringify(plugin.command).includes("{stem}")) {
      // Outputs named by each file's {stem} (as the worker's eachVars makes it) all land in one folder.
      const by = new Map<string, string>();
      for (const f of what.items) {
        const stem = f.split(/[\\/]/).pop()!.replace(/\.[^.]*$/, "");
        const other = by.get(stem.toLowerCase());
        if (other !== undefined && other !== f) throw new ApiError(422, `${other} and ${f} would both be written as "${stem}", one over the other: rename one, or run them separately with their own --out`);
        by.set(stem.toLowerCase(), f);
      }
    }
    const byValue = plugin?.split?.param && what && "items" in what ? plugin.split.param : undefined;
    if (byValue) {
      // A split over a parameter's values: each piece takes one value; a value no machine can run is refused
      // now, with why per machine, rather than waiting for a machine that will never come.
      const { [byValue]: _all, ...rest } = p.plugin!.params;
      p = { ...p, plugin: { ...p.plugin!, params: rest } };
      const machines = !!plugin!.split!.machines;
      // A split over machines: each value is a machine, its piece pinned there.
      const oneOf = (v: string) => ({ ...p, plugin: { ...p.plugin!, params: { ...rest, [byValue]: v } }, requirements: { ...p.requirements, ...(machines ? { workerId: v } : {}) }, shard: { index: 0, count: 1 } }) as Job;
      if (machines && (what as { items: string[] }).items.join() === "*") {
        const all = [...this.workers.values()].filter((w) => w.status === "online" && w.info.placement !== "on-request").map((w) => w.info.workerId).sort();
        const can = all.filter((id) => this.eligible(oneOf(id), this.workers.get(id)!));
        if (!can.length) throw new ApiError(409, `no online machine can run ${p.plugin!.title}${all.length ? `: ${this.whyNotAnywhere({ ...oneOf(all[0]), requirements: p.requirements ?? {} })}` : ""}`);
        what = { items: can };
      }
      const bad = (what as { items: string[] }).items
        .map((v) => {
          if (machines && !this.workers.has(v)) return `${byValue}=${v}: no such machine (${[...this.workers.keys()].sort().join(", ")})`;
          const one = oneOf(v);
          return [...this.workers.values()].some((w) => this.eligible(one, w)) ? undefined : `${byValue}=${v}: ${machines ? this.whyFor(one, v) || `${v} can't run it` : this.whyNotAnywhere(one) || "no machine"}`;
        })
        .filter(Boolean);
      if (bad.length) throw new ApiError(409, `no registered worker can run ${p.plugin!.title} for ${bad.join("; ")}`);
      o = { ...o, size: 1 };
      if (plugin!.split!.sameVersion) {
        const v = this.oneVersion(plugin!, p, byValue, (what as { items: string[] }).items);
        p = { ...p, plugin: { ...p.plugin!, version: v } };
      }
    }
    const probe = { ...p, requirements: p.requirements ?? {}, ...(what ? { shard: { index: 0, count: 1 } } : {}) } as Job;
    const able = [...this.workers.values()].filter((w) => this.eligible(probe, w));
    if (!able.length) {
      const why = p.plugin ? this.whyNotAnywhere(probe) : "";
      const head = plugin?.expose?.unavailable ? `${plugin.expose.unavailable} (${p.plugin!.title})` : `no registered worker can run ${p.plugin?.title}`;
      const starting = plugin ? this.startServiceFor(plugin) : undefined;
      throw new ApiError(409, p.plugin ? `${head}${why ? `: ${why}` : ""}${starting ? `; ${starting}` : ""}` : `no registered worker can run ${p.type}/${p.action}`);
    }
    let note: string | undefined;
    if (p.plugin && what && plugin!.split?.sameBuild !== false) {
      // One build for all pieces, chosen before any piece runs: the fingerprint with the most slots (GPU slots for a
      // GPU job) on online workers that can run it (offline ones count a little); ties go to a preferred install,
      // then the newest version.
      const gpuJob = usesGpu(p);
      const score = new Map<string, { slots: number; preferred: boolean; version: string }>();
      for (const w of able) {
        const installs = this.toolsOf(w).filter((t) => t.tool === plugin!.tool);
        const keyOf = this.keyFor(plugin!, p.plugin!.params, w);
        for (const fp of new Set(installs.map(keyOf))) {
          if ("why" in resolveOn(plugin!, { ...p.plugin, fingerprint: fp }, this.toolsOf(w), p.requirements?.needs ?? [], keyOf)) continue;
          const cur = score.get(fp) ?? { slots: 0, preferred: false, version: "" };
          const slots = Math.max(1, gpuJob ? this.maxGpu(w) : w.info.maxConcurrentJobs);
          const mine = installs.filter((t) => keyOf(t) === fp);
          const newest = mine.map((t) => t.version).reduce((a, b) => ((compareVersions(b, a) ?? 0) > 0 ? b : a), cur.version || mine[0].version);
          score.set(fp, { slots: cur.slots + slots * (w.status === "online" ? 10 : 1), preferred: cur.preferred || mine.some((t) => t.preferred), version: newest });
        }
      }
      const fp = [...score].sort((a, b) => b[1].slots - a[1].slots || Number(b[1].preferred) - Number(a[1].preferred) || (compareVersions(b[1].version, a[1].version) ?? 0))[0]?.[0];
      if (fp) p = { ...p, plugin: { ...p.plugin, fingerprint: fp } };
      const left = able.filter((w) => "why" in this.resolveFor({ plugin: p.plugin, requirements: p.requirements ?? {} }, w));
      if (left.length) note = `not used (${fp?.startsWith("encoder:") ? `another encoder than ${fp.slice(8).split("|")[0]}` : `another build of ${plugin!.tool}`}): ${left.map((w) => w.info.workerId).join(", ")}`;
    }
    // A dry run (the CLI asks before sending files) ends here: every refusal above was made.
    if (o.dryRun) return { jobs: [], ...(note ? { note } : {}) };
    if (!what) return { jobs: [this.submitJob(p)], ...(note ? { note } : {}) };
    if ("time" in what) {
      // A time split: first measure the input on one machine; its pieces are cut when the length is known.
      const groupId = "g-" + crypto.randomBytes(5).toString("hex");
      const stage: PluginSpec = { ...p.plugin!, stage: "length", key: `${p.plugin!.key}:length`, ...(p.timeoutSec ? { timeoutSec: p.timeoutSec } : {}) };
      const job = this.submitJob({ ...p, groupId, plugin: stage, artifacts: undefined, timeoutSec: plugin!.split!.length!.timeoutSec });
      log.info(`group ${groupId}: measuring ${p.plugin!.title} first (${job.id})${note ? `; ${note}` : ""}`);
      return { groupId, jobs: [job], ...(note ? { note } : {}) };
    }
    return this.submitPieces(p, able, what, o, note);
  }

  /** Registered workers that could run this job (pieces: as a piece). */
  /**
   * One version of the plugin's tool for every value of a parameter split (split.sameVersion: a release comes
   * from one SDK): the pinned one (the parameter sameVersion names), else the newest that some machine has for each
   * value, online machines first. Refused when there is none, saying what each version lacks.
   */
  private oneVersion(plugin: PluginDef, p: SubmitParams, byValue: string, values: string[]): string {
    const pinParam = typeof plugin.split!.sameVersion === "string" ? plugin.split!.sameVersion : undefined;
    const pinned = pinParam ? p.plugin!.params[pinParam] : undefined;
    const covers = (onlineOnly: boolean) => {
      const m = new Map<string, Set<string>>();
      for (const w of this.workers.values()) {
        if (onlineOnly && w.status !== "online") continue;
        const versions = new Set(this.toolsOf(w).filter((t) => t.tool === plugin.tool).map((t) => t.version));
        for (const ver of versions)
          for (const v of values) {
            const one = { ...p, plugin: { ...p.plugin!, params: { ...p.plugin!.params, [byValue]: v }, version: ver }, requirements: p.requirements ?? {}, shard: { index: 0, count: 1 } } as Job;
            if (this.eligible(one, w)) m.set(ver, (m.get(ver) ?? new Set()).add(v));
          }
      }
      return m;
    };
    const lacks = (m: Map<string, Set<string>>, ver: string) => values.filter((v) => !m.get(ver)?.has(v));
    const all = covers(false);
    if (pinned) {
      const miss = lacks(all, pinned);
      if (miss.length) throw new ApiError(409, `${plugin.tool} ${pinned} can't run ${p.plugin!.title} for ${byValue}=${miss.join(",")}: no machine has that version able to${all.size ? ` (versions in the pool: ${[...all.keys()].sort((a, b) => compareVersions(b, a) ?? 0).join(", ")})` : ""}`);
      return pinned;
    }
    const newest = (m: Map<string, Set<string>>) => [...m.keys()].filter((ver) => !lacks(m, ver).length).sort((a, b) => compareVersions(b, a) ?? 0)[0];
    const pick = newest(covers(true)) ?? newest(all);
    if (pick) return pick;
    const why = [...all.keys()].sort((a, b) => compareVersions(b, a) ?? 0).map((ver) => `${ver} lacks ${lacks(all, ver).join(",")}`);
    throw new ApiError(409, `no one version of ${plugin.tool} can run ${p.plugin!.title} for every ${byValue} value (${why.join("; ")}): pin one${pinParam ? ` (${pinParam})` : ""} and choose the ${byValue} it covers, or install that version where it is missing`);
  }

  /** The workers that could take this job as it is (not as a piece): what a schedule waits on. */
  workersFor(p: Partial<SubmitParams> & Pick<SubmitParams, "type" | "action">): LiveWorker[] {
    const probe = { ...p, requirements: p.requirements ?? {}, source: p.source ?? { kind: "bundle" } } as Job;
    return [...this.workers.values()].filter((w) => this.eligible(probe, w));
  }

  ableWorkers(p: SubmitParams): LiveWorker[] {
    const probe = { ...p, requirements: p.requirements ?? {}, shard: p.shard ?? { index: 0, count: 1 } } as Job;
    return [...this.workers.values()].filter((w) => this.eligible(probe, w));
  }

  /** A split job's pieces, sized for the slots that can take them (see submitWork); in a new group unless given one. */
  submitPieces(p: SubmitParams, able: LiveWorker[], what: { start: number; end: number } | { items: string[] } | { seconds: number; keyframes: number[] }, o: { size?: number; keepGoing?: boolean; valueName?: string } = {}, note?: string): { groupId: string; jobs: Job[]; note?: string } {
    const plugin = p.plugin ? this.pluginOf(p.plugin) : undefined;
    const online = able.filter((w) => w.status === "online");
    const gpu = usesGpu(p);
    const slots = (online.length ? online : able).reduce((a, w) => a + (gpu ? Math.max(0, this.maxGpu(w)) : w.info.maxConcurrentJobs), 0) || 1;
    const n = "items" in what ? what.items.length : "seconds" in what ? Math.max(1, Math.ceil(what.seconds)) : what.end - what.start + 1;
    const split = plugin?.split ?? { by: ["range", "list"] as ("range" | "list")[], unit: "item", units: "items", pieceSec: 20, perSlot: 8, inputs: "all" as const, each: false, machines: false, sameBuild: true, repo: false };
    const fp = p.plugin ? this.footprint(p) : undefined;
    const size = pieceSize(n, slots, split, fp?.itemMs, o.size);
    // A size asked for is kept (the last piece takes the rest); otherwise pieces differ by at most one.
    const sizes = o.size ? Array.from({ length: Math.ceil(n / size) }, (_, i) => Math.min(size, n - i * size)) : evenSizes(n, size);
    // A time split's last piece shorter than half the size asked for goes with the one before (a 60.1 s video in 6 s
    // pieces: ten, the last 6.1 s, not a 0.1 s eleventh).
    if (o.size && "seconds" in what && sizes.length > 1) {
      const rest = what.seconds - (sizes.length - 1) * size;
      if (rest < size / 2) sizes[sizes.length - 2] += sizes.pop()!;
    }
    // A list piece's items go on the command line: keep each piece's within what Windows allows.
    const shards = "seconds" in what ? timeShards(what.seconds, sizes, what.keyframes) : cutShards(what, "items" in what ? capItemChars(what.items, sizes) : sizes);
    const groupId = p.groupId ?? "g-" + crypto.randomBytes(5).toString("hex");
    const byValue = plugin?.split?.param;
    const jobs = this.submitJobs(
      shards.map((shard) => ({
        ...p,
        ...(byValue && "items" in shard && shard.items ? { plugin: { ...p.plugin!, params: { ...p.plugin!.params, [byValue]: shard.items.join(",") } } } : {}),
        ...(byValue && plugin?.split?.machines && "items" in shard && shard.items ? { requirements: { ...p.requirements, workerId: shard.items[0] } } : {}),
        groupId,
        shard: { ...shard, ...(o.keepGoing ? { keepGoing: true } : {}), ...(o.valueName ? { valueName: o.valueName } : {}) },
      })),
    );
    log.info(`group ${groupId}: ${n} ${split.units} in ${shards.length} pieces of ${size}${fp?.itemMs ? ` (learned ${Math.round(fp.itemMs)} ms each)` : ""} for ${slots} slot(s)${note ? `; ${note}` : ""}`);
    return { groupId, jobs, ...(note ? { note } : {}) };
  }

  /** Every plugin, its parameters and how it splits, and where it can run now (and why not elsewhere). */
  pluginsView() {
    return {
      plugins: [...this.defs.plugins.values()].map((r) => {
        const where: string[] = [];
        const not: string[] = [];
        for (const w of this.workers.values()) {
          if (!w.features.has("plugins")) continue;
          const spec = { name: r.name, hash: r.hash, params: Object.fromEntries(Object.entries(r.params).filter(([, p]) => p.default !== undefined).map(([k, p]) => [k, String(p.default)])) } as PluginSpec;
          const at = `${w.info.workerId}${w.status === "online" ? "" : " (offline)"}`;
          const sp = r.split?.machines ? undefined : r.split?.param;
          if (sp) {
            // A split over a parameter's values: which of its values this machine can run.
            const can = (r.params[sp].values ?? []).filter((v) => !("why" in this.resolveFor({ plugin: { ...spec, params: { ...spec.params, [sp]: v } }, requirements: {} }, w)));
            const res = this.resolveFor({ plugin: { ...spec, params: { ...spec.params, [sp]: (r.params[sp].values ?? [])[0] ?? "" } }, requirements: {} }, w);
            if (can.length) where.push(`${at}: ${sp} ${can.join(", ")}`);
            else not.push(`${at}: ${"why" in res ? res.why : `no ${sp}`}`);
            continue;
          }
          const res = this.resolveFor({ plugin: spec, requirements: {} }, w);
          if ("why" in res) not.push(`${at}: ${res.why}`);
          else where.push(`${at}: ${res.install.name}${res.caps.length ? ` ${res.caps.join(", ")}` : ""}`);
        }
        return {
          name: r.name,
          description: r.description,
          tool: r.tool,
          hash: r.hash,
          params: r.params,
          ...(r.oneOf.length ? { oneOf: r.oneOf } : {}),
          ...(r.expose ? { expose: r.expose } : {}),
          idempotent: r.idempotent,
          sendFolder: r.sendFolder,
          ...(r.ownFolder ? { ownFolder: true } : {}),
          ...(this.opts.disabledPlugins?.includes(r.name) ? { disabled: true } : {}),
          ...(r.split ? { split: { by: r.split.by, unit: r.split.unit, units: r.split.units, ...(r.split.repoFiles || r.split.repo ? { repo: true } : {}), ...(r.split.param ? { param: r.split.param } : {}) } } : {}),
          outputs: r.outputs.globs,
          runsOn: where,
          notOn: not,
        };
      }),
      ...(this.defs.problems.length ? { problems: this.defs.problems } : {}),
    };
  }

  /** The definition of a job's plugin: an installed one, or one a repository brought (read back from its folder). */
  pluginOf(spec: Pick<PluginSpec, "name" | "from">): Loaded<PluginDef> | undefined {
    if (!spec.from) return this.defs.plugins.get(spec.name);
    const known = this.repoDefs.get(spec.from.manifest);
    if (known) return known;
    const dir = this.repoPluginDir(spec.from.manifest);
    const d = fs.existsSync(dir) ? loadDefinitions([dir]).plugins.get(spec.name) : undefined;
    if (d) this.repoDefs.set(spec.from.manifest, d);
    return d;
  }

  private repoDefs = new Map<string, Loaded<PluginDef>>();
  private repoPluginDir = (manifest: string) => path.join(path.dirname(this.assets.dir), "repo-plugins", manifest);

  /**
   * A plugin a repository brings with it (.maison/plugins/<name>, sent as a manifest): laid out on disk, read, and
   * allowed only when coordinator.json's approvedPlugins lists that repository, plugin and content hash.
   */
  repoPlugin(name: string, from: { repo: string; manifest: string }): Loaded<PluginDef> {
    const files = this.assets.manifest(from.manifest);
    if (!files) throw new ApiError(404, `unknown asset manifest ${from.manifest}; send the plugin's folder first`);
    if (this.defs.plugins.has(name)) throw new ApiError(400, `${from.repo} brings a plugin named ${name}, which is also an installed plugin's name: rename it in the repository`);
    const dir = this.repoPluginDir(from.manifest);
    if (!fs.existsSync(dir)) {
      const tmp = `${dir}.${process.pid}.tmp`;
      fs.rmSync(tmp, { recursive: true, force: true });
      for (const f of files) {
        const rel = safeRelative(f.path);
        if (!rel) throw new ApiError(400, `bad path in the plugin folder: ${f.path}`);
        fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
        fs.copyFileSync(this.assets.blobPath(f.sha256), path.join(tmp, rel));
      }
      fs.renameSync(tmp, dir);
    }
    const d = loadDefinitions([dir]);
    if (d.tools.size) throw new ApiError(400, `a repository can bring plugins, not tool definitions (${[...d.tools.keys()].join(", ")}): tools are found on each machine`);
    const r = d.plugins.get(name);
    if (!r) throw new ApiError(400, `the folder sent has no plugin ${name}${d.problems.length ? `: ${d.problems.join("; ").replaceAll(dir, ".maison/plugins/" + name)}` : ""}`);
    if (!this.defs.tools.has(r.tool)) throw new ApiError(400, `plugin ${name} from ${from.repo} uses tool ${r.tool}, which no definition here describes`);
    const ok = (this.opts.approvedPlugins ?? []).some((a) => a.repo === from.repo && a.plugin === name && a.hash === r.hash);
    if (!ok) {
      const old = (this.opts.approvedPlugins ?? []).find((a) => a.repo === from.repo && a.plugin === name);
      // Shown on the dashboard's Settings page, where the owner approves it (newest 50).
      const k = `${from.repo}\0${name}\0${r.hash}`;
      this.pluginRequests.delete(k);
      this.pluginRequests.set(k, { repo: from.repo, plugin: name, hash: r.hash, tool: r.tool, description: r.description, at: Date.now(), ...(old ? { replaces: old.hash } : {}) });
      if (this.pluginRequests.size > 50) this.pluginRequests.delete(this.pluginRequests.keys().next().value!);
      throw new ApiError(
        403,
        `plugin ${name} from repository ${from.repo} is not approved${old ? ` in this version (approved: ${shortHash(old.hash)}; this one: ${shortHash(r.hash)}; a changed plugin needs approving again)` : ""}. ` +
          `A plugin can run any program on every machine, so the owner approves each one: add {"repo": "${from.repo}", "plugin": "${name}", "hash": "${r.hash}"} to approvedPlugins in coordinator.json, or approve it on the dashboard (Settings, Plugins)`,
      );
    }
    this.repoDefs.set(from.manifest, r);
    return r;
  }

  /** A plugin job's parameters checked and its spec built (before submitWork). */
  pluginSpec(name: string, raw: Record<string, unknown>, o: { manifest?: string; split: PluginSpec["split"]; from?: { repo: string; manifest: string } }): PluginSpec {
    const plugin = o.from ? this.repoPlugin(name, o.from) : this.defs.plugins.get(name);
    if (!plugin) throw new ApiError(400, `no plugin "${name}" (there are: ${[...this.defs.plugins.keys()].join(", ") || "none"})`);
    if (!o.from && this.opts.disabledPlugins?.includes(name)) throw new ApiError(403, `plugin ${name} is turned off on this pool (disabledPlugins in coordinator.json)`);
    if (o.split !== "none" && !plugin.split?.by.includes(o.split)) throw new ApiError(400, `${name} can't be split by ${o.split}${plugin.split ? ` (only by ${plugin.split.by.join(", ")})` : " (it runs as one job)"}`);
    const man = o.manifest ? { files: this.assets.manifest(o.manifest) ?? [] } : undefined;
    let params: Record<string, string>;
    try {
      params = checkParams(plugin, raw, man ? new Set(man.files.map((f) => f.path)) : undefined);
    } catch (e: any) {
      if (e instanceof ParamError) throw new ApiError(400, e.message);
      throw e;
    }
    // The same work, by content: non-file parameters, and the hashes of the files named.
    const keyParts = Object.entries(params)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => (plugin.params[k].type === "file" ? `${k}#${man?.files.find((f) => f.path === v)?.sha256.slice(0, 16) ?? v}` : `${k}=${v}`));
    return {
      name,
      hash: plugin.hash,
      params,
      split: o.split,
      // A GPU job: a parameter value the plugin marks so, or a capability a value names that the tool marks so (NVENC).
      gpu: !!plugin.resources?.gpu || pluginUsesGpu(plugin, params) || askedCaps(plugin, params).some(({ cap }) => !!this.defs.tools.get(plugin.tool)?.capabilities[cap]?.gpu),
      key: `plugin:${name}:${keyParts.join(",")}`,
      unit: plugin.split?.unit ?? "item",
      units: plugin.split?.units ?? "items",
      title: pluginTitle(plugin, params),
      ...(plugin.idempotent ? { idempotent: true } : {}),
      ...(o.from ? { from: o.from } : {}),
    };
  }

  groupJobs(groupId: string): Job[] {
    return (this.db.prepare("SELECT * FROM jobs WHERE group_id=? ORDER BY created_at, rowid").all(groupId) as JobRow[]).map(rowToJob);
  }

  /** Passed runs of this job (same repo and jobKey) in the last HISTORY_DAYS days, newest first. */
  private samples(job: JobRow): Sample[] {
    const key = keyOf(job);
    return this.inPass(`samples ${job.repo_name}\0${job.type}\0${job.action}\0${key}`, () => {
      // By key, so that the index finds them; a plain run also counts those from before keys were kept.
      const plain = !job.command && job.args_json === "[]" && !job.cwd;
      const rows = (plain ? [key, null] : [key]).flatMap(
        (k) =>
          this.db
            .prepare(
              `SELECT worker_id, duration_ms, workspace, finished_at FROM history WHERE repo_name=? AND type=? AND action=? AND job_key IS ? AND status='passed' AND finished_at>?
                 ORDER BY finished_at DESC LIMIT 200`,
            )
            .all(job.repo_name, job.type, job.action, k, Date.now() - HISTORY_DAYS * 86_400_000) as { worker_id: string; duration_ms: number; workspace: string | null; finished_at: number }[],
      );
      if (plain) rows.sort((a, b) => b.finished_at - a.finished_at);
      return rows.slice(0, 200).map((r) => ({ worker: r.worker_id, ms: r.duration_ms, mode: modeOf(r.workspace) }));
    });
  }

  /** Workers that have a workspace for this repo (a recent run in one), so their next run of it is warm. */
  private warmOn(repo: string): Set<string> {
    return this.inPass(`warm ${repo}`, () => {
      const rows = this.db
        .prepare("SELECT DISTINCT worker_id FROM history WHERE repo_name=? AND workspace IN ('warm','clean') AND finished_at>?")
        .all(repo, Date.now() - 7 * 86_400_000) as { worker_id: string }[];
      return new Set(rows.map((r) => r.worker_id));
    });
  }

  private bench = (id: string) => this.workers.get(id)?.info.benchScore;

  /** CPU busy fraction (0..1): the worker's own measurement, else the load average (macOS/Linux). */
  private cpuOf(w: LiveWorker): number {
    if (typeof w.cpu === "number") return w.cpu;
    return w.info.os.family === "windows" ? 0 : Math.min(1.5, w.load1 / Math.max(1, w.info.cpuCores));
  }

  /**
   * When the job would finish on w, in ms from now: the wait for a slot (busy workers), then the expected duration
   * scaled up by how busy the machine is (our own jobs or anything else running there).
   */
  private option(job: JobRow, w: LiveWorker, ctx: { samples: Sample[]; warm: Set<string>; reserved: Map<string, number>; now: number; speed?: (id: string) => number | undefined }): Option {
    const mode: Mode = job.clean || !ctx.warm.has(w.info.workerId) ? "cold" : "warm";
    const est = estimate(ctx.samples, w.info.workerId, mode, ctx.speed ?? this.bench);
    const busy = Math.max(w.running.size / w.info.maxConcurrentJobs, this.cpuOf(w));
    const runMs = est * (1 + 0.5 * Math.min(1, busy));
    const free = w.running.size < w.info.maxConcurrentJobs && (!this.machineFull(w) || this.heldFor(job, w));
    let waitMs = 0;
    if (!free) {
      // The slot that frees first: each running job's expected end. One past its estimate: unknown, don't wait for it.
      const running = this.db.prepare("SELECT * FROM jobs WHERE worker_id=? AND status='running'").all(w.info.workerId) as JobRow[];
      const ends = running.map((r) => (r.started_at ?? ctx.now) + estimate(this.samples(r), w.info.workerId, r.clean || !this.warmOn(r.repo_name).has(w.info.workerId) ? "cold" : "warm", this.bench) - ctx.now);
      if (!ends.length || ends.some((e) => e <= 0)) return { w, mode, est, finishMs: Infinity, free, waitMs: Infinity, busy };
      waitMs = Math.min(...ends) + (ctx.reserved.get(w.info.workerId) ?? 0);
    }
    return { w, mode, est, finishMs: waitMs + runMs + this.fetchMs(job, w), free, waitMs, busy };
  }

  /**
   * About how long w takes to fetch the files a job reads: nothing on the coordinator's machine, which reads
   * them where they are; elsewhere at LAN speed. Pieces of a split all pay alike, so only whole-file jobs (stages,
   * single jobs) count it: a join goes where the source already is.
   */
  private fetchMs(job: JobRow, w: LiveWorker): number {
    if (w.assetsHere || job.shard_json) return 0;
    const src = JSON.parse(job.source_json) as SourceSpec;
    if (src.kind !== "assets") return 0;
    let bytes = this.manifestBytes.get(src.manifest);
    if (bytes === undefined) this.manifestBytes.set(src.manifest, (bytes = (this.assets.manifest(src.manifest) ?? []).reduce((a, f) => a + f.size, 0)));
    return bytes / (this.opts.lanBytesPerMs ?? LAN_BYTES_PER_MS);
  }
  private manifestBytes = new Map<string, number>();

  /** "X expected 7.9 s (warm)", "Z busy (free in ~12 s)". */
  private describe(o: Option): string {
    const load = o.busy >= 0.2 ? `, ${Math.round(Math.min(1, o.busy) * 100)}% busy` : "";
    if (o.free) return `${o.w.info.workerId} expected ${secs(o.finishMs)} (${o.mode}${load})`;
    if (!Number.isFinite(o.waitMs)) return `${o.w.info.workerId} busy`;
    return `${o.w.info.workerId} busy (free in ~${secs(o.waitMs)}, then ${secs(o.finishMs - o.waitMs)} ${o.mode})`;
  }

  private takesJobs(w: LiveWorker, now = Date.now()): boolean {
    return w.status === "online" && w.ws?.readyState === 1 && w.healthy && !(w.backoffUntil && w.backoffUntil > now);
  }

  /** The machines with a free slot for any job (on one held for an update: for the job that tests it). */
  private withRoom(): LiveWorker[] {
    return [...this.workers.values()].filter((w) => this.takesJobs(w) && this.slotFree({ id: this.holds.get(w.info.workerId) }, w));
  }

  schedule() {
    if (this.scheduling) {
      this.rescheduleRequested = true;
      return;
    }
    this.scheduling = true;
    try {
      do {
        this.rescheduleRequested = false;
        if (!this.withRoom().length) break;
        this.pass = new Map();
        // Taking turns: the split with the fewest pieces running goes first (a single job counts as none), then the
        // oldest. A piece that finds no machine now doesn't count, and the split's next one is looked at in its place.
        const waiting = this.db.prepare("SELECT * FROM jobs WHERE status='queued' ORDER BY created_at DESC, rowid DESC").all() as JobRow[];
        const lines = new Map<string, number[]>(); // each split's places in `waiting`, the oldest last
        for (const [at, r] of waiting.entries()) {
          const of = (r.shard_json && r.group_id) || "";
          if (!lines.get(of)?.push(at)) lines.set(of, [at]);
        }
        const running = new Map((this.db.prepare("SELECT group_id g, COUNT(*) n FROM jobs WHERE status='running' AND shard_json IS NOT NULL GROUP BY group_id").all() as { g: string; n: number }[]).map((x) => [x.g, x.n]));
        const queued = (function* () {
          while (lines.size) {
            let first = "";
            let least = Infinity;
            for (const of of lines.keys()) {
              const n = running.get(of) ?? 0;
              if (n < least || (n === least && lines.get(of)!.at(-1)! > lines.get(first)!.at(-1)!)) (first = of), (least = n);
            }
            const line = lines.get(first)!;
            const at = line.pop()!;
            if (!line.length) lines.delete(first);
            yield waiting[at];
          }
        })();
        // Pieces of a split that differ only in what they work on: where one finds no slot now, neither do the rest.
        const nowhere = new Set<string>();
        // Expected run time already promised to busy workers by jobs held for them in this pass.
        const reserved = new Map<string, number>();
        for (const r of queued) {
          const alike = r.shard_json && !this.avoid.has(r.id) ? [r.group_id, r.type, r.action, r.command, r.requirements_json, r.plugin_json].join("\0") : undefined;
          if (alike && nowhere.has(alike)) continue;
          if (!this.withRoom().length) break;
          const job = rowToJob(r);
          const now = Date.now();
          const candidates = [...this.workers.values()].filter((w) => this.takesJobs(w, now) && this.eligible(job, w) && !this.notNow(job, w));
          if (!candidates.some((w) => this.slotFree(job, w))) {
            if (alike) nowhere.add(alike);
            continue;
          }
          const ctx = { samples: this.samples(r), warm: this.warmOn(r.repo_name), reserved, now, speed: this.gpuSpeed(r, candidates)?.speed };
          const opts = candidates
            .map((w) => this.option(r, w, ctx))
            .map((o) => (o.free && !this.slotFree(job, o.w) ? { ...o, free: false } : o))
            .sort((a, b) => a.finishMs - b.finishMs);
          let bestFree = opts.find((o) => o.free)!;
          const best = opts[0];
          // A test split: at most N pieces at once, spread one per machine first (a test run often uses every
          // core), each where it would finish soonest by the machines' learned speeds; more on a machine only once
          // every machine able has one, or is busy with something else for longer than a second piece here would take. It waits no longer than that either.
          if (job.shard?.tests && job.groupId) {
            const others = this.groupJobs(job.groupId).filter((j) => j.status === "running" && j.id !== job.id && j.shard?.tests); // not the list job, which is just ending
            if (job.shard.ways && others.length >= job.shard.ways) {
              if (alike) nowhere.add(alike);
              continue;
            }
            const hosting = new Set(others.map((j) => j.workerId));
            const m = (o: Option) => ({ id: o.w.info.workerId, bench: o.w.info.benchScore });
            const spare = opts.filter((o) => o.free && !hosting.has(o.w.info.workerId));
            // One layout for all its pieces, until one of them starts.
            const layout = () => this.testSplits.layout(job, spare.map(m), opts.map(m));
            const pick = spare.length ? this.inPass(["layout", job.groupId, others.length, ...spare.map((o) => o.w.info.workerId), "", ...opts.map((o) => o.w.info.workerId).sort()].join("\0"), layout).get(job.id) : undefined;
            if (pick) bestFree = spare.find((o) => o.w.info.workerId === pick)!;
            else if (spare.length) continue;
            else {
              const here = this.testSplits.pieceMs(job, m(bestFree)) * (1 + others.filter((j) => j.workerId === bestFree.w.info.workerId).length);
              // (Nobody knows when a job past its estimate ends, or whether others go first there: worth waiting for, up to a point.)
              const since = this.splitWaits.get(job.groupId) ?? now;
              if (now - since < here && opts.some((o) => !hosting.has(o.w.info.workerId) && (Number.isFinite(o.waitMs) ? o.waitMs : 0) + this.testSplits.pieceMs(job, m(o)) < here)) {
                this.splitWaits.set(job.groupId, since);
                continue;
              }
            }
          }
          // Earliest expected finish is on a busy worker, clearly sooner than anywhere free: wait for it. Not for
          // pieces of a sharded job: the next free worker takes the next piece (faster machines take more).
          if (!job.shard && !best.free && Number.isFinite(best.finishMs) && bestFree.finishMs > best.finishMs * 1.25 + 1000) {
            reserved.set(best.w.info.workerId, (reserved.get(best.w.info.workerId) ?? 0) + (best.finishMs - best.waitMs));
            const why = `waiting for ${best.w.info.workerId}: expected to finish first (free in ~${secs(best.waitMs)}, then ${secs(best.finishMs - best.waitMs)} ${best.mode}); ${opts
              .filter((o) => o !== best)
              .map((o) => this.describe(o))
              .join(", ")}`;
            if (this.held.get(r.id)?.workerId !== best.w.info.workerId) this.appendSystemLog(r.id, why);
            this.held.set(r.id, { workerId: best.w.info.workerId, why });
            continue;
          }
          this.held.delete(r.id);
          const others = opts.filter((o) => o !== bestFree).map((o) => this.describe(o));
          const why = `${bestFree.w.info.workerId}: expected ${secs(bestFree.finishMs)} (${bestFree.mode})${others.length ? `, ${others.join(", ")}` : ""}`;
          this.dispatch(job, bestFree.w, job.plugin || job.shard ? this.placeWhy(job, bestFree.w, opts.filter((o) => o !== bestFree).map((o) => o.w)) : why);
          if (job.groupId) this.splitWaits.delete(job.groupId);
          if (job.shard && job.groupId) running.set(job.groupId, (running.get(job.groupId) ?? 0) + 1);
        }
        this.copyStragglers();
      } while (this.rescheduleRequested);
    } finally {
      this.scheduling = false;
      this.pass = undefined;
    }
  }

  /** Why a piece (or plugin job) goes to w, in a few words people can check: "pc-1: GPU free (3%), 23.4 GB of 24 GB GPU memory free; blender@5.3.1 optix". */
  /**
   * A GPU job's speed on each machine by its GPU benchmark for the capability it would use (blender.optix for a
   * render, ffmpeg.h264_nvenc for that encode), in place of the CPU score. The first of the job's capabilities a
   * machine has a result for counts (the order a plugin's "choose" gives: OptiX before CUDA). A machine without one
   * counts as the median of those with one; with none anywhere, the CPU score decides as before.
   */
  gpuSpeed(r: Pick<JobRow, "plugin_json">, ws: LiveWorker[]): { speed: (id: string) => number | undefined; of: (w: LiveWorker) => { key: string; result: GpuBenchResult } | undefined } | undefined {
    if (!r.plugin_json) return undefined;
    const spec = JSON.parse(r.plugin_json) as PluginSpec;
    if (!spec.gpu || spec.stage) return undefined;
    const plugin = this.pluginOf(spec);
    const tool = plugin && this.defs.tools.get(plugin.tool);
    if (!plugin || !tool) return undefined;
    const keys = usedCaps(plugin, tool, spec.params)
      .filter((c) => tool.capabilities[c]?.bench)
      .map((c) => `${plugin.tool}.${c}`);
    if (!keys.length) return undefined;
    const own = (w: LiveWorker | undefined) => {
      for (const key of keys) {
        const result = w?.info.gpuBench?.results[key];
        if (result && result.score > 0) return { key, result };
      }
      return undefined;
    };
    // A worker sharing another's hardware (WSL, a container) has that machine's GPU: its result, where it has none.
    const of = (w: LiveWorker) => {
      const host = w.info.sharesHardwareWith ? this.workers.get(w.info.sharesHardwareWith) : undefined;
      const shared = host && seesGpusOf(w.info.hardware, host.info.hardware) ? own(host) : undefined;
      return own(w) ?? (shared && guestCan(w.info.tools, shared.key) ? shared : undefined);
    };
    // One score per machine for the median.
    const perMachine = new Map<string, number>();
    for (const w of ws) {
      const s = of(w)?.result.score;
      if (s !== undefined) perMachine.set(this.machineOf(w.info.workerId), s);
    }
    const known = [...perMachine.values()].sort((a, b) => a - b);
    if (!known.length) return undefined;
    const h = Math.floor(known.length / 2);
    const mid = known.length % 2 ? known[h] : (known[h - 1] + known[h]) / 2;
    // Scaled to the CPU scores' range (about 1000), so the estimate's limits and defaults behave alike.
    const scale = 1000 / mid;
    return {
      speed: (id) => {
        const w = this.workers.get(id);
        return Math.round(((w && of(w)?.result.score) ?? mid) * scale);
      },
      of,
    };
  }

  private placeWhy(job: Job, w: LiveWorker, others: LiveWorker[]): string {
    const parts: string[] = [];
    const gpu = usesGpu(job);
    if (gpu && ownMem(w).length) {
      const g = ownMem(w).reduce((a, b) => (b.memTotalMB - b.memUsedMB > a.memTotalMB - a.memUsedMB ? b : a));
      parts.push(`GPU ${g.utilPct}% busy, ${((g.memTotalMB - g.memUsedMB) / 1024).toFixed(1)} of ${(g.memTotalMB / 1024).toFixed(1)} GB GPU memory free`);
    } else if (gpu) parts.push("GPU slot free");
    else parts.push(`slot free, CPU ${Math.round(this.cpuOf(w) * 100)}% busy`);
    if (job.plugin) {
      const r = this.resolveFor(job, w);
      if (!("why" in r)) parts.push(`${r.install.name}${r.caps.length ? ` ${r.caps.join(", ")}` : ""}`);
      // The GPU benchmark that placed it, and the others' for comparison.
      const sp = gpu ? this.gpuSpeed({ plugin_json: JSON.stringify(job.plugin) }, [w, ...others]) : undefined;
      const mine = sp?.of(w);
      if (mine) {
        const rest = others.map((o) => [o.info.workerId, sp!.of(o)] as const).filter(([, x]) => x);
        parts.push(`${mine.result.kind} benchmark ${mine.key.split(".").pop()} ${mine.result.score} ${mine.result.unit}${rest.length ? ` (${rest.map(([id, x]) => `${id} ${x!.key.split(".").pop()} ${x!.result.score}`).join(", ")})` : ""}`);
      }
    }
    if (job.dupOf) parts.push(`copy of ${job.dupOf}, which is slow`);
    const busy = others.map((o) => [o.info.workerId, this.notNow(job, o) ?? (this.slotFree(job, o) ? "" : gpu ? "GPU slot taken" : "no free slot")]).filter(([, y]) => y);
    return `${w.info.workerId}: ${parts.join("; ")}${busy.length ? ` (${busy.map(([a, y]) => `${a}: ${y}`).join("; ")})` : ""}`;
  }

  /**
   * Late in a split job (no piece left in the queue), a piece that will take clearly longer where it runs than it
   * would on an idle machine is run there too; the first copy to finish wins and the other is cancelled. Only for
   * plugins marked idempotent.
   */
  private copyStragglers() {
    const now = Date.now();
    const idle = this.withRoom();
    if (!idle.length) return;
    const rows = this.db.prepare("SELECT * FROM jobs WHERE status='running' AND shard_json IS NOT NULL AND group_id IS NOT NULL AND dup_of IS NULL").all() as JobRow[];
    const groups = new Map<string, JobRow[]>();
    for (const r of rows) groups.set(r.group_id!, [...(groups.get(r.group_id!) ?? []), r]);
    for (const [gid, running] of groups) {
      if ((this.db.prepare("SELECT COUNT(*) n FROM jobs WHERE group_id=? AND status='queued'").get(gid) as { n: number }).n) continue;
      // Time per item on each worker, from this group's finished pieces (then from history).
      const done = this.groupJobs(gid).filter((j) => j.status === "passed" && j.shard && j.durationMs && j.workerId);
      const rate = new Map<string, number>();
      for (const wid of new Set(done.map((j) => j.workerId!))) {
        const mine = done.filter((j) => j.workerId === wid);
        rate.set(wid, mine.reduce((a, j) => a + j.durationMs!, 0) / mine.reduce((a, j) => a + shardLength(j.shard!), 0));
      }
      for (const r of running) {
        // One copy per piece, ever (a copy that already won leaves the original running until its cancel lands).
        if (this.db.prepare("SELECT 1 FROM jobs WHERE dup_of=? LIMIT 1").get(r.id)) continue;
        const job = rowToJob(r);
        // A test split's piece: once none is queued, a piece still running after an idle machine (one with no
        // piece of the split) would have done it whole gets a copy there. Its own estimate is no guide: it's late.
        if (job.shard?.tests) {
          const elapsed = now - (r.started_at ?? now);
          const hosting = new Set(running.map((x) => x.worker_id));
          let fast: { w: LiveWorker; ms: number } | undefined;
          for (const w of idle) {
            if (hosting.has(w.info.workerId) || !this.slotFree(job, w) || !this.eligible(job, w) || this.notNow(job, w)) continue;
            const ms = this.testSplits.pieceMs(job, { id: w.info.workerId, bench: w.info.benchScore });
            if (!fast || ms < fast.ms) fast = { w, ms };
          }
          if (!fast || elapsed < Math.max(120_000, fast.ms * 1.3)) continue;
          this.copyPiece(job, gid, r.worker_id!, `slow on ${r.worker_id} (running ${secs(elapsed)})`, fast.ms);
          return;
        }
        // Only work the plugin says is safe to run twice (no uploads, patches or other side effects).
        if (!job.plugin?.idempotent) continue;
        const fp = this.footprint(job);
        const total = shardLength(job.shard!);
        const elapsed = now - (r.started_at ?? now);
        const f = this.frames.get(r.id);
        const there = rate.get(r.worker_id!) ?? fp?.itemMsOn.get(r.worker_id!) ?? fp?.itemMs;
        const remaining = f && f.done > 0 ? (elapsed / f.done) * (total - f.done) : there ? there * total - elapsed : undefined;
        if (remaining === undefined) continue;
        const cands = idle.filter((w) => w.info.workerId !== r.worker_id && this.slotFree(job, w) && this.eligible(job, w) && !this.notNow(job, w));
        let best: { w: LiveWorker; ms: number } | undefined;
        for (const w of cands) {
          const per = rate.get(w.info.workerId) ?? fp?.itemMsOn.get(w.info.workerId) ?? fp?.itemMs ?? there;
          if (!per) continue;
          const ms = per * total + 3000;
          if (!best || ms < best.ms) best = { w, ms };
        }
        if (!best || remaining < best.ms * 1.3 + 5000) continue;
        this.copyPiece(job, gid, r.worker_id!, `slow on ${r.worker_id} (about ${secs(remaining)} left)`, best.ms);
        return; // one at a time: the next pass sees it
      }
    }
  }

  /** Run a copy of a straggling piece elsewhere; the first to finish wins. */
  private copyPiece(job: Job, gid: string, on: string, why: string, thereMs: number) {
    const copy = this.submitJob({
      repoName: job.repoName,
      source: job.source,
      type: job.type,
      action: job.action,
      command: job.command,
      args: job.args,
      cwd: job.cwd,
      env: job.env,
      requirements: job.requirements,
      timeoutSec: job.timeoutSec,
      groupId: gid,
      artifacts: job.artifacts,
      shard: job.shard,
      plugin: job.plugin,
      dupOf: job.id,
      by: "pool",
    });
    this.avoid.set(copy.id, new Set([on]));
    const msg = `${why}; running a copy (${copy.id}) on an idle machine (about ${secs(thereMs)} there); the first to finish wins`;
    this.appendSystemLog(job.id, msg);
    log.info(`job ${job.id}: ${msg}`);
  }

  private dispatch(job: Job, w: LiveWorker, why: string) {
    let plugin: JobSpec["plugin"];
    if (job.plugin) {
      const r = this.resolveFor(job, w);
      if ("why" in r) {
        this.requeue(job.id, `can't run on ${w.info.workerId}: ${r.why}`, { penalty: false });
        return;
      }
      plugin = {
        name: job.plugin.name,
        hash: job.plugin.hash,
        params: r.params,
        install: { name: r.install.name, path: r.install.path, fingerprint: r.install.fingerprint },
        gpu: usesGpu(job),
        split: job.plugin.split,
        ...(job.plugin.stage ? { stage: job.plugin.stage } : {}),
        ...(job.plugin.seams ? { seams: { ...job.plugin.seams, ...(r.compare ? { compare: { install: { name: r.compare.install.name, path: r.compare.install.path, fingerprint: r.compare.install.fingerprint }, params: r.compare.params } } : {}) } } : {}),
        ...(job.plugin.from ? { def: job.plugin.from.manifest } : {}),
      };
    }
    const spec: JobSpec = {
      jobId: job.id,
      repoName: job.repoName,
      source: job.source,
      type: job.type,
      action: job.action,
      command: job.command,
      args: job.args,
      cwd: job.cwd,
      env: job.env,
      timeoutSec: job.timeoutSec,
      ...(job.requirements?.version ? { version: job.requirements.version } : {}),
      ...(job.clean ? { clean: true } : {}),
      ...(job.same ? { same: job.same.globs } : {}),
      ...(job.artifacts?.length ? { artifacts: job.artifacts, artifactMaxMB: this.artifactCapMB(job), attempt: (job.attempts ?? 0) + 1 } : {}),
      ...(job.keepOnFailure ? { keepOnFailure: true } : {}),
      ...(job.shard ? { shard: job.shard } : {}),
      ...(job.bisect?.only ? { only: job.bisect.only } : {}),
      ...(plugin ? { plugin } : {}),
      ...(job.requirements?.secrets?.length && this.secrets ? { secrets: this.secrets.values(job.requirements.secrets) } : {}),
      // Sandboxed, with its toolchain's (or plugin's) registries and its agent's provider reachable.
      ...(job.requirements?.sandbox ? { sandbox: { allowHosts: allowHosts(this.opts.sandbox, { network: (job.plugin ? this.pluginOf(job.plugin) : this.defs.adapters.get(job.type))?.network, agent: job.agent?.name }) } } : {}),
      ...(job.agent ? { agent: job.agent } : {}),
      ...(job.app ? { app: true } : {}),
    };
    // Lowest slot index not taken by the worker's other running jobs (the dashboard draws one lane per slot).
    const taken = new Set(
      (this.db.prepare("SELECT slot FROM jobs WHERE worker_id=? AND status='running' AND slot IS NOT NULL").all(w.info.workerId) as { slot: number }[]).map((r) => r.slot),
    );
    let slot = 0;
    while (taken.has(slot)) slot++;
    this.db
      .prepare("UPDATE jobs SET status='running', worker_id=?, last_worker_id=?, started_at=?, attempts=attempts+1, slot=?, placement=?, artifacts=NULL, log_n=0 WHERE id=?")
      .run(w.info.workerId, w.info.workerId, Date.now(), slot, job.plugin || job.shard ? why.slice(0, 1000) : null, job.id);
    w.running.add(job.id);
    this.runStart.set(job.id, this.watched());
    this.changes.emit("job", job.id);
    this.appendSystemLog(job.id, `assigned to ${why} (attempt ${job.attempts + 1})`);
    this.tellHost(w);
    if (!this.send(w, { type: "job", job: spec })) {
      w.running.delete(job.id);
      this.backoff(w);
      this.requeue(job.id, "send to worker failed", { penalty: false });
    }
  }

  send(w: LiveWorker, msg: C2W): boolean {
    if (!w.ws || w.ws.readyState !== 1) return false;
    // Optional message types only go to workers that declared them (older workers would log them as bad).
    const needs = ({ job_ack: "jobAck", rebench: "rebench", settings_set: "settings", guests: "guestLoad", update: "update" } as Record<string, string>)[msg.type];
    if (needs && !w.features.has(needs)) return false;
    try {
      w.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  // ---------------- bundles ----------------

  getBundle(id: string): BundleRow | undefined {
    return this.db.prepare("SELECT * FROM bundles WHERE id=?").get(id) as BundleRow | undefined;
  }

  findBundleByRef(repoName: string, ref: string): BundleRow | undefined {
    if (!/^[0-9a-f]{4,40}$/i.test(ref)) return undefined;
    return this.db
      .prepare("SELECT * FROM bundles WHERE repo_name=? AND head_sha LIKE ? ORDER BY created_at DESC LIMIT 1")
      .get(repoName, ref.toLowerCase() + "%") as BundleRow | undefined;
  }

  /** Pushed heads the store still has (a head whose commit is gone must be pushed again, not reused). */
  async repoHeads(repoName: string, limit = 50) {
    const rows = (
      this.db
        .prepare("SELECT id, head_sha FROM bundles WHERE repo_name=? ORDER BY created_at DESC LIMIT ?")
        .all(repoName, limit) as { id: string; head_sha: string }[]
    ).map((r) => ({ bundleId: r.id, sha: r.head_sha }));
    const have = await this.store.present(repoName, rows.map((r) => r.sha));
    return rows.filter((r) => have.has(r.sha));
  }

  /** The coordinator already has `head` (pushed before, or an ancestor of something pushed): register it, no upload. */
  async registerHead(repoName: string, head: string, sender?: string): Promise<BundleRow | undefined> {
    if (!(await this.store.has(repoName, head))) return undefined;
    await this.store.pin(repoName, head);
    if (sender !== undefined) this.notePush(repoName, head, sender);
    const existing = this.db.prepare("SELECT * FROM bundles WHERE repo_name=? AND head_sha=? ORDER BY created_at DESC LIMIT 1").get(repoName, head) as BundleRow | undefined;
    if (existing) {
      this.db.prepare("UPDATE bundles SET created_at=? WHERE id=?").run(Date.now(), existing.id); // keep it fresh for gc
      return { ...existing, created_at: Date.now() };
    }
    const row: BundleRow = { id: aliasBundleId(repoName, head), repo_name: repoName, head_sha: head, prereqs_json: "[]", size: 0, created_at: Date.now() };
    this.addBundle(row);
    return row;
  }

  /** Who pushed this, as the repository's latest push by them: "owner", or their key's id. */
  notePush(repoName: string, head: string, sender: string) {
    this.db.prepare("INSERT INTO pushes (repo_name, sender, head_sha, at) VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET head_sha=excluded.head_sha, at=excluded.at").run(repoName, sender, head, Date.now());
  }

  /**
   * Forget pushes older than `maxAgeMs` (default: retentionDays) unless an unfinished job uses them, drop their refs
   * from the repo store and let git prune; also clear stale upload temp files.
   */
  gcBundles(o: { maxAgeMs?: number } = {}) {
    return this.store.withLock(UPKEEP, () => this.collectBundles(o));
  }
  private async collectBundles(o: { maxAgeMs?: number }) {
    const cutoff = Date.now() - (o.maxAgeMs ?? this.opts.retentionDays * 86400_000);
    const inUse = new Set(
      (this.db.prepare("SELECT source_json FROM jobs WHERE status IN ('queued','running')").all() as { source_json: string }[])
        .map((r) => JSON.parse(r.source_json))
        .filter((s) => s.kind === "bundle")
        .map((s) => s.bundleId as string),
    );
    const rows = this.db.prepare("SELECT * FROM bundles").all() as BundleRow[];
    const expired = rows.filter((r) => r.created_at < cutoff && !inUse.has(r.id));
    const del = this.db.prepare("DELETE FROM bundles WHERE id=?");
    this.db.transaction(() => expired.forEach((r) => del.run(r.id)))();
    // What to keep is read per repo inside its lock: a push that lands while other repos are collected is kept.
    const keepFor = (repo: string) => new Set((this.db.prepare("SELECT head_sha FROM bundles WHERE repo_name=?").all(repo) as { head_sha: string }[]).map((r) => r.head_sha));
    let refs = 0;
    for (const repo of this.store.repos())
      await this.store.gc(repo, () => keepFor(repo)).then((r) => (refs += r.removed), (e) => log.error(`bundle gc: ${repo}`, e)); // (the others go on)
    let tmp = 0;
    for (const f of fs.readdirSync(this.bundlesDir)) {
      const p = path.join(this.bundlesDir, f);
      if (/^\.(upload|out)-/.test(f) && Date.now() - fs.statSync(p).mtimeMs > 3600_000) {
        fs.rmSync(p, { force: true });
        tmp++;
      }
    }
    if (expired.length || refs || tmp) log.info(`bundle gc: ${expired.length} expired push(es), ${refs} ref(s) dropped, ${tmp} stale temp file(s)`);
    return { expired: expired.length, refs, tmp };
  }

  addBundle(row: BundleRow) {
    this.db
      .prepare(
        "INSERT INTO bundles (id, repo_name, head_sha, prereqs_json, size, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at",
      )
      .run(row.id, row.repo_name, row.head_sha, row.prereqs_json, row.size, row.created_at);
  }
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const walk = async (d: string) => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) total += (await fs.promises.stat(p).catch(() => ({ size: 0 }))).size;
    }
  };
  await walk(dir);
  return total;
}

const isTestStep = (step: string, action: string) => step === "test" || (step === "command" && action === "test");

/** Where a job's time went: waiting in the queue, getting the code (fetch + checkout), build steps, test steps. */
export function jobTimings(j: Job): { queueMs?: number; prepMs?: number; buildMs?: number; testMs?: number } {
  const t: { queueMs?: number; prepMs?: number; buildMs?: number; testMs?: number } = {};
  if (j.startedAt) t.queueMs = Math.max(0, j.startedAt - j.createdAt);
  const s = j.summary;
  if (!s) return t;
  if (s.timings?.prepMs !== undefined) t.prepMs = Math.round(s.timings.prepMs);
  if (s.steps?.length || s.timings) {
    t.buildMs = 0;
    t.testMs = 0;
    for (const st of s.steps ?? []) {
      const isTest = isTestStep(st.name, j.action);
      if (isTest) t.testMs += st.durationMs;
      else t.buildMs += st.durationMs;
    }
  }
  return t;
}

/** Compact, LLM-friendly view of a job. `told`: see explainQueued. */
export function jobView(c: Coordinator, j: Job, told?: Map<string, string>) {
  const s = j.summary;
  const view: Record<string, unknown> = {
    jobId: j.id,
    status: j.status,
    repo: j.repoName,
    task: `${j.type}/${j.action}${j.command ? ` (${j.command}${j.args.length ? " " + j.args.join(" ") : ""})` : ""}`,
    worker: j.workerId ?? null,
  };
  if (j.durationMs != null) view.durationSec = Math.round(j.durationMs / 100) / 10;
  else if (j.startedAt) view.runningForSec = Math.round((Date.now() - j.startedAt) / 1000);
  if (j.status === "queued") {
    view.queuedForSec = Math.round((Date.now() - j.createdAt) / 1000);
    view.waitingBecause = c.explainQueued(j, told);
    // No registered worker could ever take it (type, action or requirements): no point waiting.
    if (/^(no registered worker satisfies|no toolchain adapter named|no worker takes it without a pin)/.test(view.waitingBecause as string)) view.noMatchingWorker = true;
  }
  if (j.exitCode != null) view.exitCode = j.exitCode;
  if (s?.tests) view.tests = s.tests;
  if (s?.failures.length) view.failures = s.failures.slice(0, 10).map((f) => ({ name: f.name, message: f.message?.slice(0, 400), ...(f.location ? { location: f.location } : {}), ...(f.history ? { history: f.history } : {}) }));
  if (s && s.failures.length > 10) view.failureCount = s.failures.length;
  if (s?.errors.length) view.errors = s.errors.slice(0, 8).map((e) => e.slice(0, 300));
  if (s?.tail?.length && !s.failures.length && !s.errors.length) view.outputTail = s.tail.slice(-15);
  if (s?.note) view.note = s.note;
  if (s?.workspace) view.workspace = s.workspace;
  if (s?.kept) view.kept = { ...s.kept, worker: j.workerId ?? null };
  if (s?.sandbox) view.sandbox = s.sandbox;
  if (s?.patch) view.patch = s.patch;
  if (s?.agent) view.agent = s.agent;
  const a = artifactsView(c, j);
  if (a) view.artifacts = a;
  else if (j.clean) view.workspace = "clean";
  if (j.error) view.error = j.error;
  if (j.aiSummary)
    view.aiSummary = {
      text: j.aiSummary.text,
      label: `AI-generated by ${modelName(j.aiSummary.model)} on ${j.aiSummary.workerId}; may be wrong. Raw log: maison logs ${j.id}`,
    };
  const live = j.status === "running" ? c.liveTimings(j, Date.now()) : undefined;
  if (live) view.stage = live.stage;
  const t = live?.timings ?? jobTimings(j);
  if (t.prepMs !== undefined || t.buildMs !== undefined) {
    const sec = (ms?: number) => (ms === undefined ? undefined : Math.round(ms / 100) / 10);
    view.timings = { queueSec: sec(t.queueMs), prepSec: sec(t.prepMs), buildSec: sec(t.buildMs), testSec: sec(t.testMs) };
  }
  if (j.shard?.tests || j.shard?.list) {
    // A test split's piece: how many units it ran (or which part of the runner's own partition).
    const unit = c.defs.adapters.get(j.type)?.shard?.unit ?? "test unit";
    const label = j.shard.list ? `list ${plural(unit)}` : j.shard.items ? `${j.shard.items.length} ${plural(unit, j.shard.items.length)}` : `part ${j.shard.index + 1}/${j.shard.count}`;
    view.shard = { index: j.shard.index, count: j.shard.count, label, tests: true, keepGoing: true };
  } else if (j.shard) view.shard = { index: j.shard.index, count: j.shard.count, label: shardLabel(j.shard, j.plugin?.units ?? "items"), ...(j.shard.keepGoing ? { keepGoing: true } : {}), ...(j.shard.valueName ? { valueName: j.shard.valueName } : {}) };
  if (s?.values) view.values = s.values;
  const fr = c.framesOf(j);
  if (fr) view.frames = fr;
  if (j.plugin) view.plugin = { name: j.plugin.name, title: j.plugin.title, params: j.plugin.params, gpu: j.plugin.gpu, units: j.plugin.units, ...(s?.ran ? { ran: s.ran } : {}) };
  if (j.placement) view.placement = j.placement;
  if (j.dupOf) view.copyOf = j.dupOf;
  if (s?.peak) view.peak = s.peak;
  if (s?.assets) view.assets = s.assets;
  if (s?.made?.length) view.made = s.made.slice(0, 64);
  if (j.groupId) view.groupId = j.groupId;
  view.logLines = j.logLines;
  if (j.attempts > 1) {
    view.attempts = j.attempts;
    // Why it ran again: the attempt before may have done part of the work (a deploy, an upload).
    const why = c.lastRequeue(j.id);
    if (why) view.retriedBecause = why;
  }
  return view;
}

/**
 * A split group: one row per piece (when a straggler ran twice, the copy that counts), totals, wall time, where
 * the pieces ran and why there, the machines that took none and why, and the combined text.
 */
/**
 * A plugin's tally over its pieces: each counted value summed over the pieces that reported one, and the
 * score it defines (detected of total, as a percentage), with how many pieces are still to report.
 */
function tallyOf(def: PluginDef["tally"] | undefined, pieces: Job[]) {
  if (!def) return {};
  const counts: Record<string, number> = {};
  let reported = 0;
  for (const j of pieces) {
    const t = j.summary?.tally;
    if (!t) continue;
    reported++;
    for (const [k, n] of Object.entries(t)) counts[k] = (counts[k] ?? 0) + n;
  }
  if (!reported) return {};
  const sum = (ks: string[]) => ks.reduce((a, k) => a + (counts[k] ?? 0), 0);
  const s = def.score;
  const score = s ? { label: s.label, detected: sum(s.detected), total: sum(s.total), pct: sum(s.total) ? Math.round((10_000 * sum(s.detected)) / sum(s.total)) / 100 : null } : undefined;
  return { tally: { counts, reported, of: pieces.length, ...(score ? { score } : {}) } };
}

/** Each piece's remark, grouped by what it said; a piece is named by its value (a parameter split) or label. */
/** The installs the pieces that passed ran on, when they differ (browsers of several versions). */
function buildsOf(tool: string, bests: Job[]): { builds?: { tool: string; installs: { install: string; workers: string[] }[] } } {
  const by = new Map<string, Set<string>>();
  for (const j of bests) {
    const i = j.status === "passed" ? j.summary?.ran?.install : undefined;
    if (i && j.workerId) by.set(i, (by.get(i) ?? new Set()).add(j.workerId));
  }
  if (by.size < 2) return {};
  return { builds: { tool, installs: [...by].map(([install, w]) => ({ install, workers: [...w].sort() })).sort((a, b) => a.install.localeCompare(b.install)) } };
}

function remarksOf(def: PluginDef["remark"] | undefined, pieces: Job[]) {
  if (!def) return {};
  const states = new Map<string, { value: string; why?: string }[]>();
  for (const j of pieces) {
    const rm = j.summary?.remark;
    if (!rm) continue;
    const value = j.shard?.items?.length === 1 ? j.shard.items[0] : `piece ${(j.shard?.index ?? 0) + 1}`;
    states.set(rm.state, [...(states.get(rm.state) ?? []), { value, ...(rm.why ? { why: rm.why } : {}) }]);
  }
  if (!states.size) return {};
  // The most common state first; values in order.
  const list = [...states].map(([state, values]) => ({ state, values: values.sort((a, b) => a.value.localeCompare(b.value)) })).sort((a, b) => b.values.length - a.values.length || a.state.localeCompare(b.state));
  return { remarks: { label: def.label, of: pieces.length, states: list } };
}

function shardGroupView(c: Coordinator, groupId: string, all: Job[]) {
  // Stages (measuring the input, joining, checking, listing the tests) are shown apart from the pieces.
  const jobs = all.filter((j) => !j.plugin?.stage && !j.shard?.list);
  const lists = all.filter((j) => j.shard?.list);
  const first = jobs[0] ?? all[0];
  const byPiece = new Map<number, Job[]>();
  for (const j of jobs) byPiece.set(j.shard?.index ?? 0, [...(byPiece.get(j.shard?.index ?? 0) ?? []), j]);
  const bests: Job[] = [];
  const said = new Map<string, string>();
  const pieces = [...byPiece.entries()].sort((a, b) => a[0] - b[0]).map(([, js]) => {
    const best = bestPieces(js)[0];
    bests.push(best);
    const v = jobView(c, best, said) as any;
    if (js.length > 1 && !best.dupOf) v.copies = js.length - 1;
    return v;
  });
  const stages = c.stages.view(groupId, all);
  if (lists.length) {
    // A test split: listing first; once it passed, the pieces follow (cut at once, so none yet means none to run).
    stages.jobs.push(...lists.map((j) => ({ ...(jobView(c, j) as any), stage: "list" })));
    if (lists.some((j) => ["queued", "running"].includes(j.status))) (stages.done = false), (stages.pending ??= "listing the tests");
  }
  const done = pieces.every((v) => !["queued", "running"].includes(v.status)) && stages.done;
  const start = Math.min(...all.map((j) => j.createdAt));
  const end = done ? Math.max(...all.map((j) => j.finishedAt ?? j.createdAt)) : Date.now();
  const r = first.plugin;
  // A sweep's command as the user wrote it: {value} is their {NAME}.
  const cmd = first.command && first.shard?.valueName ? first.command.split("{value}").join(`{${first.shard.valueName}}`) : first.command;
  const what = r ? `${r.title}${r.params.device ? ` on ${r.params.device}` : ""}` : `${first.repoName} ${first.type}/${first.action}${cmd ? ` (${cmd})` : ""}`;
  // Where: every worker that took a piece, why (its first placement that was not a copy), and how many items of
  // the pieces that count it did.
  const where = new Map<string, { worker: string; items: number; why: string }>();
  const why = (j: Job) => String(j.placement ?? "").replace(/^[^:]+:\s*/, "").replace(/\s*\(.*\)$/, "").replace(/; copy of j-\w+, which is slow$/, "");
  const whys = new Map<string, string[]>();
  for (const j of [...jobs].filter((j) => j.workerId && j.startedAt).sort((a, b) => Number(!!a.dupOf) - Number(!!b.dupOf) || a.startedAt! - b.startedAt!)) {
    if (!where.has(j.workerId!)) where.set(j.workerId!, { worker: j.workerId!, items: 0, why: why(j) });
    if (!j.dupOf) whys.set(j.workerId!, [...(whys.get(j.workerId!) ?? []), why(j)]);
  }
  // Pieces on one machine that needed different capabilities of the same install (an export per target): all of them.
  for (const [id, list] of whys) {
    const w = where.get(id)!;
    const ends = list.map((x) => /^(.*; )?(\S+) ([\w-]+(?:, [\w-]+)*)$/.exec(x));
    if (list.length < 2 || ends.some((m) => !m || m[2] !== ends[0]![2])) continue;
    const caps = [...new Set(ends.flatMap((m) => m![3].split(", ")))];
    w.why = `${ends[0]![1] ?? ""}${ends[0]![2]} ${caps.join(", ")}`;
  }
  // Items a piece reported as done (frames: a time split's seconds, as the header counts them), else all of a passed
  // piece's items (a plugin that reports no progress).
  pieces.forEach((v, i) => {
    if (!v.worker || !where.has(v.worker)) return;
    const s = bests[i].shard;
    const all = s?.items?.length ?? (s && "start" in s && s.start !== undefined && s.end !== undefined ? s.end - s.start + 1 : 1);
    where.get(v.worker)!.items += v.status === "passed" ? v.frames?.done || all : (v.frames?.done ?? 0);
  });
  const notUsed: string[] = [];
  if (!done || where.size)
    for (const w of c.workers.values()) {
      const id = w.info.workerId;
      if (where.has(id)) continue;
      if (r && !w.features.has("plugins")) continue;
      if (!jobs.length) break;
      // A machine that takes only pinned jobs: that is the reason, whatever else it lacks.
      if (w.info.placement === "on-request" && first.requirements?.workerId !== id) {
        notUsed.push(`${id} (on request only: takes jobs pinned to it with --worker)`);
        continue;
      }
      const res = r ? c.resolveFor(first, w) : undefined;
      if (res && "why" in res && c.toolsOf(w).some((t) => t.tool === c.pluginOf(r!)?.tool)) notUsed.push(`${id} (${res.why})`);
      else if (res && !("why" in res)) notUsed.push(`${id} (${w.status !== "online" ? "offline" : (c.notNow(first, w) ?? (done ? "every piece had started elsewhere" : "no free slot while pieces were left"))})`);
    }
  // Nothing running and pieces waiting: say for what (another job holding the GPU slot, too little GPU memory...).
  const firstQueued = all.find((j) => j.status === "queued");
  const waiting = firstQueued && !all.some((j) => j.status === "running") ? c.waitingWhy(firstQueued) : undefined;
  const g = {
    groupId,
    kind: "shards" as const,
    jobs: pieces,
    elapsedSec: Math.round((end - start) / 100) / 10,
    what,
    units: r?.units ?? (first.shard?.tests || lists.length ? plural(c.defs.adapters.get(first.type)?.shard?.unit ?? "test unit") : undefined),
    ...(first.shard?.tests || lists.length ? { tests: true } : {}),
    where: [...where.values()].sort((a, b) => b.items - a.items),
    notUsed,
    ...(waiting ? { waiting } : {}),
    ...(stages.jobs.length || stages.pending ? { stages: stages.jobs, ...(stages.pending ? { pending: stages.pending } : {}) } : {}),
    ...(stages.result ? { result: stages.result } : {}),
    ...(r ? tallyOf(c.pluginOf(r)?.tally, bests) : {}),
    ...(r?.version ? { built: `${c.pluginOf(r)?.tool ?? "the tool"} ${r.version}` } : {}),
    ...(r && c.pluginOf(r)?.split?.sameBuild === false ? buildsOf(c.pluginOf(r)!.tool, bests) : {}),
    ...(r ? remarksOf(c.pluginOf(r)?.remark, bests) : {}),
    ...movedOf(c, first, all),
  };
  const totals = pieces.reduce((a, v) => ({ done: a.done + (v.frames?.done ?? 0), total: a.total + (v.frames?.total ?? 0) }), { done: 0, total: 0 });
  return { ...g, done, frames: totals, ...(r ? { plugin: { name: r.name, title: r.title, params: r.params, units: r.units } } : {}), text: formatShards(g) };
}

/**
 * What a split job's input files cost the network: the bytes every piece and stage fetched or streamed from the
 * coordinator, against the input's size (a piece's own outputs, sent to the join, not counted). Absent when the
 * input wasn't sent as files.
 */
function movedOf(c: Coordinator, first: Job, all: Job[]): { moved?: { inputBytes: number; fetchedBytes: number; localBytes: number } } {
  if (first.source.kind !== "assets") return {};
  const inputBytes = (c.assets.manifest(first.source.manifest) ?? []).reduce((a, f) => a + f.size, 0);
  let fetchedBytes = 0;
  let localBytes = 0;
  for (const j of all) {
    const a = j.summary?.assets;
    if (!a) continue;
    fetchedBytes += (a.fetchedBytes ?? 0) + (a.streamedBytes ?? 0);
    localBytes += a.localBytes ?? 0;
  }
  return inputBytes ? { moved: { inputBytes, fetchedBytes, localBytes } } : {};
}

/**
 * How a group stands: the one answer that the pages, the tray icons, the AI apps, the command line and the schedules
 * give. A piece that ran twice counts by its better copy, and the steps around the pieces (listing, joining, checking)
 * count too. Every open page asks for it all the time: no views are made here.
 */
export function groupState(c: Coordinator, jobs: Job[]): "running" | "passed" | "failed" | "error" | "cancelled" {
  if (!jobs.length) return "error"; // gone
  const groupId = jobs[0].groupId!;
  if (jobs[0].agent?.flow) return c.flows.state(groupId, jobs);
  if (jobs[0].bisect) return c.bisects.state(groupId);
  if (jobs[0].app) return c.apps.state(jobs);
  const step = (j: Job) => !!(j.plugin?.stage || j.shard?.list);
  const pieces = jobs.filter((j) => !step(j));
  const st = [...(jobs.some((j) => j.shard || j.plugin?.stage) ? bestPieces(pieces) : pieces), ...jobs.filter(step)].map((j) => j.status);
  if (st.some((s) => !isTerminal(s)) || c.stages.due(groupId, jobs)) return "running";
  if (st.every((s) => s === "passed")) return sameOf(jobs)?.state ?? "passed";
  return st.includes("failed") ? "failed" : st.some((s) => s !== "passed" && s !== "cancelled") ? "error" : "cancelled";
}

/** --same: what comparing the systems' files says; undefined without it, or while one runs. */
export const sameOf = (jobs: Job[]) => jobs[0].same && compareSame(jobs[0].same.globs, jobs.map((j) => ({ os: j.requirements.os!, worker: j.workerId, status: j.status, same: j.summary?.same })), jobs[0].same.notRun);

/** An all-OS group as the API returns it: each job's view with its OS, whether all are done, and the combined text. */
export function groupView(c: Coordinator, groupId: string) {
  const jobs = c.groupJobs(groupId);
  if (!jobs.length) return undefined;
  return { ...viewOf(c, groupId, jobs), verdict: verdictOf(groupState(c, jobs)) };
}

function viewOf(c: Coordinator, groupId: string, jobs: Job[]) {
  if (jobs[0].agent?.flow) return c.flows.view(groupId, jobs);
  if (jobs[0].bisect) return c.bisects.view(groupId, jobs);
  if (jobs[0].app) return { ...c.apps.view(groupId, jobs), jobs: jobs.map((j) => jobView(c, j)) };
  if (jobs.some((j) => j.shard || j.plugin?.stage)) return shardGroupView(c, groupId, jobs);
  const views = jobs.map((j) => {
    const os = j.requirements?.os;
    // A work folder whose case sensitivity is unusual for its OS explains failures there (a macOS worker on a
    // case-sensitive volume fails like Linux).
    const cs = j.workerId ? c.workers.get(j.workerId)?.info.facts?.casesensitive : undefined;
    const odd = cs === undefined ? undefined : (cs === "true") !== (os === "linux") ? cs === "true" : undefined;
    return { ...(jobView(c, j) as any), os, ...(odd !== undefined ? { caseSensitive: odd } : {}) };
  });
  const have = new Set(views.map((v) => v.os));
  const notRun = jobs[0].same?.notRun ?? [...new Set([...c.workers.values()].map((w) => w.info.os.family))].filter((f) => f !== "other" && !have.has(f)).sort();
  const done = views.every((v) => !["queued", "running"].includes(v.status));
  const why = Object.fromEntries(notRun.flatMap((os) => ((l) => (l ? [[os, `no machine there has ${l}`]] : []))(c.sdkLack(jobs[0], os, true))));
  const same = sameOf(jobs);
  const g = { groupId, jobs: views, ...(same ? { same } : {}), ...(notRun.length ? { notRun, ...(Object.keys(why).length ? { notRunWhy: why } : {}) } : {}) };
  return { ...g, kind: "all-os" as const, done, text: formatGroup(g) };
}

/** A job's artifacts for its view: what was asked, and what happened ("uploading" until the worker reports). */
export function artifactsView(c: Coordinator, j: Job): Record<string, unknown> | undefined {
  if (!j.artifacts?.length) return undefined;
  const r = j.artifactRecord;
  const terminal = ["passed", "failed", "error", "cancelled", "timeout"].includes(j.status);
  if (!r) {
    if (!terminal) return { globs: j.artifacts, status: "pending" };
    // Finished without ever starting (cancelled in the queue): nothing will come.
    if (j.startedAt === undefined && !j.workerId) return { globs: j.artifacts, status: "none", message: "the job did not run" };
    // The worker packs and uploads after the verdict; one that never reports (it died) is given up on.
    const late = j.finishedAt !== undefined && Date.now() - j.finishedAt > 30 * 60_000;
    return { globs: j.artifacts, status: late ? "failed" : "uploading", ...(late ? { message: "the worker never sent them" } : {}) };
  }
  const exp = c.artifactsExpireAt(j);
  return {
    globs: j.artifacts,
    ...r,
    ...(exp ? { expiresAt: new Date(exp).toISOString() } : {}),
  };
}
