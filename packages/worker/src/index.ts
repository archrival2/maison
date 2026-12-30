#!/usr/bin/env node
import "@maison/shared/node-check"; // first: an old Node gets a plain sentence
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dnsCb from "node:dns";
import WebSocket from "ws";
import {
  C2W,
  HEARTBEAT_INTERVAL_MS,
  MAX_LOG_LINES,
  PROTOCOL_VERSION,
  homePaths,
  sanitizeRepoName,
  writeSecretJson,
  ensureTrusted,
  fetchCoordinatorCa,
  verifiableUrl,
  PinMismatch,
  trustCoordinatorCa,
  type CoordinatorTrust,
  setupProcessLogging,
  discoverCoordinator,
  resolveCoordinatorUrl,
  buildInfo,
  canUpdate,
  noteStarted,
  WORKER_FEATURES,
  type DiskUsage,
  type JobSpec,
  type W2C,
  type GpuBench,
  type WorkerInfo,
  toolEnv,
  globPaths,
  workerPathInside,
  workerPathOf, askToPair, checkedPool, pollPairing, redeemCode, type PairingKept, type AgentName } from "@maison/shared";
import { hashFiles, leftBehind, noteFiles, uploadArtifacts } from "./artifacts.js";
import { isolateJob } from "./isolate.js";
import { sandboxKind } from "./sandbox.js";
import { probeAgents } from "./agent.js";
import { chooseInstall, withInstall } from "./toolchains.js";
import { builtinFacts, detectCapabilities, diskFreeMB, osFamily, osVersion, runProbes, type Probe } from "./detect.js";
import { benchmark, cpuBusy, measure, LOADED_THRESHOLD, type BenchState } from "./bench.js";
import { HardwareState, measureDisk, readHardware } from "./hardware.js";
import { addWorktree, ensureSource, longPath, PUSHED, removeTree, removeWorktree, repoIdentity } from "./git.js";
import { Workspaces, type Lease } from "./workspace.js";
import { maintain, sizeOf, LAST_USED, KEEP_MARKER, KEEP_MS } from "./maintenance.js";
import { CpuMeter } from "./cpu.js";
import { LlmProbe } from "./llm.js";
import { RelayServer } from "./relay.js";
import { WorkerSettings } from "./settings.js";
import { Updates } from "./update.js";
import { alive, drainFile, drainedFile, pidFile } from "./move-data.js";
import { jobTmpDir, makeJobTmp, removeJobTmp, sweepJobTmp, tmpEnv } from "./job-tmp.js";
import { allowedEnv, jobEnv, planSteps, programEnv, pluginEnv, runSteps, writeFresh, type RunHandle, type Step } from "./runner.js";
import { cacheVars, reportDirs as adapterReportDirs, toolAdapterCaps, toolAdapterVars } from "./adapters.js";
import { AssetCache } from "./assets.js";
import { watchPresence } from "./presence.js";
import { STREAM_MIN_BYTES, streamedInputs } from "./plugin.js";
import { defRegex, expand, lengthDef, realInside, safeRelative, skippedPath, sdksOf } from "@maison/shared";
import { StreamProxy } from "./stream.js";
import { ProbeCache, probeTools, programArgs, watchServices, type Later, type ToolsConfig } from "./tools.js";
import { endJob, endLeftGroups, endNow, hasSteps, sawPrograms, useJobObjects } from "./own-programs.js";
import { JobMemory } from "./job-memory.js";
import { gb, keepServiceRunning, machineMemory, MemoryWatch, outOfMemory, systemKills } from "./memory.js";
import { eachVars, judge, mark, seamVars, seamWindows, wholeAround, OutputWatch, readTally, pluginArgs, pluginVars } from "./plugin.js";
import { BackOff, BACKOFF_DEFAULTS, GpuMonitor, otherGpuLoad } from "./gpu.js";
import { benchNotRun, benchTasks, DISTURBED_PCT, GpuBenchRunner, IDLE_MS as GPU_IDLE_MS, IDLE_PCT, IdleWindow } from "./gpubench.js";
import { isGuestVm, othersLoad, ProcSampler, treeOf, type Snapshot } from "./procs.js";
import { q } from "./runner.js";
import { gpusProved, type Hardware } from "@maison/shared";
import { KeptResults, keptFile, keptLabel, keptOr, keyOf } from "@maison/shared/kept";
import { Redactor, definitionDirs, loadDefinitions, shortHash, shardLength, loadConfigFile, CONFIG_SCHEMA_VERSION, engineCandidates, gpuLoaded, hardwareShort, hardwareText, type ProbeResult, type ToolInstall, type WorkerConfigFile } from "@maison/shared";
import { onTaskStop, serviceCommand } from "@maison/shared";
import { serviceHandle } from "./service.js";
import { appHandle, helperShotHandle } from "./helpertool.js";

import { programCheck } from "@maison/shared/help";

if (process.argv[2] === "service") process.exit(await serviceCommand("worker", process.argv.slice(3)));

// --help, --version and a mistyped command are answered before anything else: a worker started by mistake joins the pool.
{
  const early = programCheck("worker", process.argv.slice(2), ["move-data", "gpus"]);
  if (early) {
    (early.code ? console.error : console.log)(early.text);
    process.exit(early.code);
  }
}

const BUILD = buildInfo();
const AGENT_VERSION = `${BUILD.version}+${BUILD.commit}`;
// <host>.local often resolves to an IPv6 link-local address first; IPv4 is the reliable path on a LAN.
dnsCb.setDefaultResultOrder("ipv4first");

interface WorkerConfig {
  /** e.g. http://mac-mini.local:7878 ; omit to discover via mDNS (_maison._tcp). */
  coordinatorUrl?: string;
  /** Only needed when the coordinator has requireAuth: true. */
  enrollmentToken?: string;
  /** Kept while waiting for approval (pairing); removed once this worker has its own key. */
  pairingSecret?: string;
  pairingNonce?: string;
  /** false: never ask to join when the key is missing or refused (default: ask). */
  pairing?: boolean;
  /** The coordinator's key pin (SPKI SHA-256, base64) and CA certificate, kept at join/approval. */
  coordinatorPin?: string;
  coordinatorCa?: string;
  workerId: string;
  labels: string[];
  maxConcurrentJobs: number;
  /** Refuse jobs below this much free disk. */
  minDiskFreeMB: number;
  /** Folders a job may read a file from in place (worker:PATH), read-only. */
  sharedFolders?: string[];
  /** Keep job directories of failed jobs for inspection (at most a day, at most 20). */
  keepFailedJobDirs: boolean;
  /** Reuse a workspace per repo and slot (build outputs and installed packages kept). Default true. */
  warmWorkspaces?: boolean;
  /** Trim the package caches (NuGet, npm, ...) above this size. Default 20480. */
  cacheMaxMB?: number;
  /** MSBuild node reuse for jobs in a workspace (not fresh checkouts). Default true. */
  dotnetNodeReuse?: boolean;
  /** More model servers by URL; the known engines are found on their default ports anyway. */
  llmUrls?: string[];
  /** The model to use when an engine can't say which is loaded (id or name, as GET /models lists it). */
  llmModel?: string;
  /** Look for the known engines on their default ports (default true). */
  llmDetect?: boolean;
  /** The owner's own model servers: an engine on its default port, or a URL. */
  llmServers?: { name?: string; engine?: string; url?: string; port?: number; model?: string }[];
  /**
   * Facts to probe at startup, for jobs' `needs`: e.g. { "fact": "xcode", "command": "xcodebuild -version",
   * "regex": "Xcode (\\S+)" } gives xcode=16.2; without regex the fact is "true" when the command exits 0.
   */
  probes?: Probe[];
  /**
   * Tool installs to add by path, by tool name, e.g. { "blender": [{ "path": "D:\\b54\\blender.exe", "name":
   * "blender@nightly", "preferred": true }] }. Installs on PATH and in the usual folders are found anyway.
   */
  tools?: ToolsConfig["tools"];
  /** Look for tools on PATH and in the usual folders (default true). */
  findTools?: boolean;
  /** The worker whose machine this one runs on (WSL, a container): one machine's slots for both (see config-schema). */
  sharesHardwareWith?: string;
  /** Run the tools' capability probes, e.g. a tiny GPU render (default true). */
  probeCapabilities?: boolean;
  /** More folders of definitions (tools, plugins) besides the built-in plugins/. */
  definitions?: string[];
  /** At most this many GPU jobs (renders) at once; default 1. 0: no GPU renders here. */
  maxGpuJobs?: number;
  maxEncoderSessions?: number;
  /** "on-request": only jobs pinned here (a laptop someone works on). */
  placement?: "any" | "on-request" | "paused";
  /** Measure the disks' speed while idle (default true; never on a machine whose placement is on-request or paused). */
  measureDisks?: boolean;
  sandbox?: false;
  sandboxReadable?: string[];
  agents?: Partial<Record<AgentName, string | false>>;
  /** Input file cache: trimmed above this size (default 20480 MB) and of files unused this many days (default 14). */
  assetCacheMB?: number;
  assetCacheDays?: number;
  /** Back off for the user (other programs' load); see BackOffConfig. */
  backOff?: WorkerConfigFile["backOff"];
  /** More environment variables jobs and probes get. */
  jobEnv?: WorkerConfigFile["jobEnv"];
}

setupProcessLogging();
const paths = homePaths();
const configFile = process.env.MAISON_WORKER_CONFIG ?? path.join(paths.config, "worker.json");
const ts = () => new Date().toISOString();
const log = (m: string) => console.log(`${ts()} ${m}`);

// WSL appends the Windows PATH (/mnt/c/...): a Linux worker must not find Windows tools there (npm.cmd, dotnet.exe),
// for its probes or its jobs. Those folders are dropped from this process's PATH, which jobs inherit.
if (process.platform === "linux" && process.env.PATH && isWsl()) {
  const parts = process.env.PATH.split(":");
  const kept = parts.filter((p) => !/^\/mnt\/[a-z](\/|$)/i.test(p));
  if (kept.length !== parts.length) {
    process.env.PATH = kept.join(":");
    log(`WSL: ${parts.length - kept.length} Windows folder(s) left out of PATH (Linux jobs get Linux tools only)`);
  }
}
function isWsl(): boolean {
  try {
    return /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

function argVal(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/**
 * Keep the coordinator's key pin and CA certificate. With a pin the worker uses https on the same host and
 * port; coordinatorUrl is left as written, so a version without HTTPS (after a rollback) still finds the
 * coordinator. The CA certificate also goes to coordinator-ca.pem beside worker.json, for scripts (container-update.sh).
 */
function adoptCoordinator(target: Partial<WorkerConfig>, t: CoordinatorTrust) {
  if (!t.coordinatorPin || !t.coordinatorCa) return;
  target.coordinatorPin = t.coordinatorPin;
  target.coordinatorCa = t.coordinatorCa;
  // A new install's data folder has no config folder yet (init --join runs before worker.json is written).
  fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(path.dirname(configFile), "coordinator-ca.pem"), t.coordinatorCa);
}

// ---------------- commands ----------------
const cmd = process.argv[2] ?? "run";

if (cmd === "init") {
  if (!fs.existsSync(paths.home)) {
    console.error(`Data directory ${paths.home} does not exist. Create it first (or set MAISON_HOME).`);
    process.exit(1);
  }
  const existing = (loadConfigFile(configFile, "worker").data ?? {}) as Partial<WorkerConfig>;
  let token = existing.enrollmentToken;
  const tokenFile = argVal("--token-file");
  if (tokenFile) token = fs.readFileSync(tokenFile, "utf8").trim();
  if (process.argv.includes("--token-stdin")) token = fs.readFileSync(0, "utf8").trim();
  const join = argVal("--join");
  if (join) {
    // Exchange a join code for this worker's own key (the code works once, or as many times as it was made for).
    const url = argVal("--url") ?? existing.coordinatorUrl;
    if (!url) throw new Error("--join needs --url URL, the coordinator's address: a code is never sent to whatever answers on the network");
    const workerId = argVal("--id") ?? existing.workerId ?? os.hostname().replace(/\.local$/, "").toLowerCase();
    // Over https: the key seen now is the one this worker keeps (trust on first use), unless it already has one.
    const pool = await checkedPool(url, argVal("--fingerprint") ?? existing.coordinatorPin);
    if (pool.pin && !existing.coordinatorPin) console.log(`trusting the coordinator's key ${pool.pin} (first use; compare it with the dashboard's access page)`);
    const b = await redeemCode(pool, { code: join, workerId }).catch((e: Error) => {
      console.error(e.message);
      process.exit(2);
    });
    token = b.key;
    existing.coordinatorUrl ??= url;
    delete existing.pairingSecret;
    delete existing.pairingNonce;
    if (b.trust) {
      adoptCoordinator(existing, b.trust);
      console.log(`the coordinator's key pin ${b.trust.coordinatorPin} is saved; this worker uses https from now on`);
    }
    console.log("joined: this worker's own key is saved in worker.json");
  }
  // Given a key (not a join code) and an http:// address of a coordinator that serves HTTPS (every new install),
  // move to its https:// address and keep its key pin now, trusting it on first use as a join does. Without this
  // the worker would be refused ("only accepts HTTPS") and retry forever: a single-machine install's own worker.
  const givenUrl = argVal("--url") ?? existing.coordinatorUrl;
  let httpsUrl: string | undefined;
  if (!join && token && givenUrl?.startsWith("http:") && !existing.coordinatorPin) {
    try {
      // A coordinator installed a moment ago (a single-machine install) may not be listening yet: up to 30 s.
      let got: { ca: string; pin: string } | undefined;
      for (const end = Date.now() + 30_000; !got; ) {
        try {
          got = await fetchCoordinatorCa(givenUrl);
        } catch (e: any) {
          if (e?.code !== "ECONNREFUSED" || Date.now() > end) throw e;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      const { ca, pin } = got;
      httpsUrl = givenUrl.replace(/^http:/, "https:");
      adoptCoordinator(existing, { coordinatorPin: pin, coordinatorCa: ca });
      console.log(`the coordinator serves HTTPS: this worker uses ${httpsUrl} and keeps its key pin ${pin} (trusted on first use)`);
    } catch (e: any) {
      if (!/tls off|HTTP 404/.test(e.message)) console.log(`could not read the coordinator's certificate at ${givenUrl} (${e.message}); keeping that address`);
    }
  }
  if (process.argv.includes("--from-local-coordinator"))
    // A worker never reads the coordinator's secrets, even on the same machine; it pairs like any other.
    throw new Error("--from-local-coordinator is gone: pair this worker like any other (--join CODE), or give it a worker key (maison-coordinator key create NAME --scopes worker | maison-worker init --token-stdin)");
  const cfg: WorkerConfig & { schemaVersion: number } = {
    ...existing,
    schemaVersion: CONFIG_SCHEMA_VERSION.worker,
    coordinatorUrl: httpsUrl ?? argVal("--url") ?? existing.coordinatorUrl,
    enrollmentToken: token,
    workerId: argVal("--id") ?? existing.workerId ?? os.hostname().replace(/\.local$/, "").toLowerCase(),
    labels: argVal("--labels")?.split(",").filter(Boolean) ?? existing.labels ?? [],
    maxConcurrentJobs: Number(argVal("--max-jobs") ?? existing.maxConcurrentJobs ?? Math.max(1, Math.floor(os.cpus().length / 4))),
    minDiskFreeMB: existing.minDiskFreeMB ?? 2048,
    keepFailedJobDirs: existing.keepFailedJobDirs ?? false,
  };
  writeSecretJson(configFile, cfg);
  console.log(`Wrote ${configFile} (workerId=${cfg.workerId}, url=${cfg.coordinatorUrl ?? "mDNS discovery"}, maxConcurrentJobs=${cfg.maxConcurrentJobs})`);
  process.exit(0);
}

if (cmd === "detect") {
  // The toolchains' answers and the benchmark from the last day are used while nothing changed, and said so
  // on stderr; --fresh checks again and keeps the new results.
  const own = (loadConfigFile(configFile, "worker").data ?? {}) as Partial<WorkerConfig>;
  const fresh = process.argv.includes("--fresh");
  const cache = new KeptResults(keptFile(paths));
  const { caps, gitVersion, at } = await detectCapabilities(loadDefinitions(definitionDirs(own.definitions)).adapters, { cache, fresh, tools: own.tools, findTools: own.findTools });
  const cpuKey = `bench:${keyOf(os.cpus()[0]?.model, os.cpus().length, os.release(), os.totalmem())}`;
  const kb = await keptOr(cache, cpuKey, { fresh, keepIf: (b: { busyBefore: number }) => b.busyBefore < 0.25 }, async () => ({ busyBefore: await cpuBusy(1000), ...(await benchmark()) }));
  console.log(JSON.stringify({ os: `${osFamily()} ${await osVersion()} ${os.arch()}`, gitVersion, caps, bench: kb.v }, null, 2));
  const oldest = [at, kb.at].filter((x): x is number => x !== undefined);
  if (oldest.length) console.error(`maison worker detect: ${keptLabel(Math.min(...oldest))}. Run with --fresh to check again.`);
  process.exit(0);
}

if (cmd === "hardware") {
  // What this machine reports, to compare with the OS's own tools; --measure also times the disks (a few seconds each).
  const hw = await readHardware({ data: paths.home, work: paths.work, scratch: path.join(paths.home, "worker", "hw") });
  if (process.argv.includes("--measure")) for (const d of hw.disks) d.speed = await measureDisk(d.path, { scratch: path.join(paths.home, "worker", "hw") });
  console.log(process.argv.includes("--json") ? JSON.stringify(hw, null, 2) : `${hardwareShort(hw)}\n${hardwareText(hw)}`);
  process.exit(0);
}

if (cmd === "gpus") {
  // The GPUs this machine reports; also `maison gpus`, from the CLI on PATH.
  const { gpusCommand } = await import("./gpus.js");
  process.exit(await gpusCommand(path.join(paths.home, "worker", "hw", "gpus"), process.argv.slice(3), new KeptResults(keptFile(paths))));
}

if (cmd === "move-data") {
  // The worker's bulky data to another disk (see move-data.ts).
  const { moveData } = await import("./move-data.js");
  const to = argVal("--to") ?? process.argv[3];
  if (!to || to.startsWith("--")) {
    console.error("usage: maison-worker move-data --to FOLDER [--wait-min N] [--dry-run] [--no-service]");
    process.exit(2);
  }
  try {
    await moveData({ home: paths.home, to, waitMin: Number(argVal("--wait-min")) || undefined, dryRun: process.argv.includes("--dry-run"), noService: process.argv.includes("--no-service"), noMeasure: process.argv.includes("--no-measure") || !!process.env.MAISON_MOVE_COPY });
    process.exit(0);
  } catch (e: any) {
    console.error(`move-data: ${e.message}`);
    process.exit(1);
  }
}

if (cmd !== "run") {
  console.error("usage: maison-worker [run | init [--url URL] [--join CODE | --token-file F | --token-stdin] [--id ID] [--labels a,b] [--max-jobs N] | detect | move-data --to FOLDER]");
  process.exit(2);
}

// ---------------- run ----------------
if (!fs.existsSync(paths.home)) {
  console.error(`${ts()} data directory ${paths.home} does not exist (volume not mounted?); refusing to start`);
  process.exit(75);
}
// No config file: run with defaults (coordinator found via mDNS, workerId = hostname).
let fileCfg: ReturnType<typeof loadConfigFile<"worker">>;
try {
  fileCfg = loadConfigFile(configFile, "worker");
} catch (e: any) {
  console.error(`${ts()} error: worker couldn't start: ${e.message}; refusing to start`); // (an update looks for these words)
  process.exit(78);
}
for (const n of fileCfg.notes) log(n);
const cfgDefaults = {
  workerId: os.hostname().replace(/\.local$/, "").toLowerCase(),
  labels: [],
  maxConcurrentJobs: Math.max(1, Math.floor(os.cpus().length / 4)),
  minDiskFreeMB: 2048,
  keepFailedJobDirs: false,
};
const cfg: WorkerConfig = { ...cfgDefaults, ...(fileCfg.data as Partial<WorkerConfig>) };
const coordinatorUrlOverride = process.env.MAISON_URL;
const warm = process.env.MAISON_WARM_WORKSPACES ? process.env.MAISON_WARM_WORKSPACES !== "0" : cfg.warmWorkspaces !== false;
const workspacesDir = path.join(paths.workerWork, "ws");
const workspaces = new Workspaces(workspacesDir, () => cfg.maxConcurrentJobs);
let token = process.env.MAISON_ENROLLMENT_TOKEN ?? cfg.enrollmentToken;

log(`maison worker ${cfg.workerId} starting; data ${paths.home}${paths.work !== paths.home ? `, work ${paths.work}` : ""}`);
// For move-data: which process to drain and stop.
fs.mkdirSync(path.join(paths.home, "worker"), { recursive: true });
const before = fs.existsSync(pidFile(paths.home)) && Number(fs.readFileSync(pidFile(paths.home), "utf8"));
fs.writeFileSync(pidFile(paths.home), String(process.pid));
fs.rmSync(drainFile(paths.home), { force: true });
// (Not while the worker that wrote them down still runs: its jobs are its own.)
if (!before || before === process.pid || !alive(before)) endLeftGroups(path.join(paths.home, "worker", "groups.json"), log);
// Jobs' temp folders (<work>/t): none is running yet, so anything there is left from before, except a kept job's.
void sweepJobTmp(paths.jobTmp, log, (id) => fs.existsSync(path.join(paths.jobs, id)));
// Definitions: tools, plugins, model engines and build adapters, built in and the owner's.
const defs = loadDefinitions(definitionDirs(cfg.definitions));
for (const pr of defs.problems) log(`definitions: ${pr}`);
// A restart with the same toolchains doesn't ask them again; a rescan or rebench does.
const probeCache = new ProbeCache(keptFile(paths));
const detectNow = () => detectCapabilities(defs.adapters, { cache: probeCache, tools: cfg.tools, findTools: cfg.findTools });
const { caps, gitVersion } = await detectNow();
if (!gitVersion) {
  console.error("git is required on workers");
  process.exit(1);
}
const benchFile = path.join(paths.home, "worker", "bench.json");
// MAISON_FAKE_BENCH=<score> skips the ~5 s measurement (tests).
const fakeBench = Number(process.env.MAISON_FAKE_BENCH);
let bench: BenchState = fakeBench
  ? { score: fakeBench, single: fakeBench, multi: fakeBench, threads: 1, measuredAt: new Date().toISOString(), busy: 0, load1: 0, loaded: false, stale: false }
  : await measure(benchFile, { preferPersisted: true, keep: cfg.placement === "on-request" || cfg.placement === "paused" });
log(`capabilities: ${caps.map((c) => `${c.type}[${sdksOf(c).join(",")}]`).join(" ")}; git ${gitVersion}; ${fmtBench(bench)}`);
fs.mkdirSync(workspacesDir, { recursive: true });

const probed = await runProbes(Array.isArray(cfg.probes) ? cfg.probes : []);
const facts: Record<string, string> = { ...(await builtinFacts(workspacesDir, gitVersion)), ...probed.facts };
for (const n of probed.notes) log(n);
// Isolation: the sandbox this machine proved it can run; agents only where jobs can be sandboxed.
const sbKind = cfg.sandbox === false ? undefined : await sandboxKind();
if (sbKind) facts.sandbox = sbKind;
const agentProbe = sbKind ? await probeAgents(cfg.agents ?? {}, { sandbox: { kind: sbKind, dir: path.join(paths.workerWork, "agent-probe"), hidden: [configFile, paths.config], private: [paths.home, paths.work], homeExtra: cfg.sandboxReadable } }) : { agents: [], notes: [], why: {} };
for (const n of agentProbe.notes) log(n);
for (const a of agentProbe.agents) facts[`agent.${a.name}`] = a.version;
// Why an installed agent isn't offered (list_agents shows it): not a fact a job can need.
for (const [n, why] of Object.entries((agentProbe as { why?: Record<string, string> }).why ?? {})) facts[`agentnote.${n}`] = why.slice(0, 200);
if (agentProbe.agents.length) caps.push({ type: "agent", versions: agentProbe.agents.map((a) => a.name), actions: ["patch", "ask", "review"] } as (typeof caps)[number]);

// Tools: every install the definitions describe, each with the capabilities its probes proved, run as this
// account (a GPU counts only after a tiny job really ran on it).
const probeTmp = path.join(paths.workerWork, "probe-tmp");
fs.mkdirSync(probeTmp, { recursive: true });
const probeAll = (later?: Later) => probeTools(defs, cfg, (l) => log(l), probeTmp, { ...allowedEnv(cfg.jobEnv?.pass), ...programEnv() }, probeCache, later);
// A costly probe whose result isn't kept yet can take minutes (a first Blender render on an Intel GPU builds its
// kernels). Those that aren't done in 15 seconds don't hold the worker up: it joins the pool without them, runs them
// then, and registers again with what they found.
const later: Later = { until: Date.now() + (Number(process.env.MAISON_COSTLY_CHECKS_MS) || 15_000), checks: [] };
let tools: ToolInstall[] = await probeAll(later);
if (later.checks.length) log(`checked once this machine is in the pool, since it can take minutes: ${later.checks.join(", ")}`);
log(`facts: ${Object.entries(facts).map(([k, v]) => `${k}=${v}`).join(" ") || "none"}; tools: ${tools.map((t) => t.name).join(", ") || "none"}`);

// Hardware: read once, after the first registration; disk speeds from the last measurement, measured again
// only while idle.
const hw = HardwareState.start({
  data: paths.home,
  work: paths.work,
  home: path.join(paths.home, "worker"),
  noMeasure: () => (fakeBench ? "test run" : cfg.measureDisks === false ? "turned off in worker.json (measureDisks)" : cfg.placement === "on-request" || cfg.placement === "paused" ? `placement ${cfg.placement}: labels only` : undefined),
  busy: () => running.size > 0,
  log,
  changed: () => heartbeat(),
});

/** What a tool's file looks like now ("" when it is gone): a change means it was removed, updated or replaced. */
const toolStamp = (p: string) => {
  try {
    const st = fs.statSync(p);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "";
  }
};
// What makes the worker probe again when it changes on disk: each install's program, and each tool's PATH folders
// (a dotnet global tool installed later changes ~/.dotnet/tools, not dotnet), and each .NET install's folder of SDKs.
const stampsNow = () =>
  new Map([
    ...tools.map((t) => [t.path, toolStamp(t.path)] as [string, string]),
    ...caps.flatMap((c) => c.installs ?? []).map((i) => path.join(i.root, "sdk")).map((p) => [p, toolStamp(p)] as [string, string]),
    ...[...defs.tools.values()].flatMap((d) => d.paths.flatMap((p) => globPaths(p, process.env, undefined, "dir"))).map((p) => [p, toolStamp(p)] as [string, string]),
  ]);
let toolStamps = stampsNow();
/**
 * Tool facts stay true (Blender uninstalled from a worker must not be offered): every couple of minutes
 * each tool's file is checked, a cheap stat. When one is gone or changed, and no job is running, the tools are
 * probed again and the worker registers again, so the coordinator places by what is there now.
 */
const TOOL_CHECK_MS = Number(process.env.MAISON_TOOL_CHECK_MS) || 120_000;
let toolsChanged = later.checks.length > 0;
/** The hardware as reported: each GPU's interfaces marked "used" where a tool probe proved them. */
const hwReport = (h: Hardware): Hardware => (h.gpus ? { ...h, gpus: gpusProved(h.gpus, tools) } : h);
let reprobing = false;
const reprobeTick = async () => {
  if (reprobing) return;
  if (!toolsChanged) toolsChanged = [...toolStamps].some(([p, st]) => !/^https?:/.test(p) && toolStamp(p) !== st);
  if (!toolsChanged || running.size) return;
  reprobing = true;
  try {
    const before = tools.map((t) => t.name).join(", ");
    const [now, { caps: chains }] = await Promise.all([probeAll(), detectNow()]);
    if (running.size) return; // a job arrived meanwhile: next time
    tools = now;
    caps.splice(0, caps.length, ...chains, ...caps.filter((c) => c.type === "agent"));
    toolStamps = stampsNow();
    toolsChanged = false;
    log(`${later.checks.splice(0).length ? "the rest of the tools are checked" : "tools changed on disk"}: were ${before || "none"}; now ${tools.map((t) => t.name).join(", ") || "none"}; registering again`);
    ws?.close(4000, "tools changed");
  } catch (e: any) {
    log(`checking the tools again failed: ${e.message}`);
  } finally {
    reprobing = false;
  }
};
setInterval(reprobeTick, TOOL_CHECK_MS).unref();
// Services come and go (ComfyUI started or stopped): asked again every 30 s, probed again when that changed.
watchServices(defs, cfg, () => tools, () => !toolsChanged && !reprobing, () => ((toolsChanged = true), void reprobeTick()));
const maxGpuJobs = Math.max(0, Math.floor(cfg.maxGpuJobs ?? 1));
const assetCache = new AssetCache(path.join(paths.workerWork, "assets"));
const streams = new StreamProxy(apiFetch);

/** The coordinator's file store, when this worker can read it (same machine): its here.json holds the id it sent. */
function assetsHere(a?: { dir: string; id: string }): string | undefined {
  if (process.env.MAISON_NO_LOCAL_ASSETS) return undefined; // tests: workers on one machine standing for several
  try {
    if (a && JSON.parse(fs.readFileSync(path.join(a.dir, "here.json"), "utf8")).id === a.id) {
      log(`the coordinator's files are on this machine (${a.dir}): read from there, not fetched`);
      return a.dir;
    }
  } catch {}
  return undefined;
}
const gpuJobs = new Set<string>();
const usesGpuJob = (j: JobSpec) => !!j.plugin?.gpu;

// Live GPU load for the whole machine (one long-lived nvidia-smi); per-process use (one long-running sampler) to
// tell Maison's own jobs from other programs; and whether those keep the machine busy (one threshold, BackOff).
// Every vendor's GPUs, named from the hardware inventory (read in the background; until then, unnamed).
const gpuMon = new GpuMonitor({ log, inventory: () => hw.hardware?.gpus }).start();
let gpuReported = false;
gpuMon.onSample((g) => {
  for (const p of peaks.values()) p.vram = Math.max(p.vram, gpuMemUsed(g));
  // The coordinator checks free GPU memory before it places a GPU piece: tell it as soon as the first reading is in.
  if (!gpuReported && g.length && registered) (gpuReported = true), heartbeat();
});
const backOff = new BackOff({ ...BACKOFF_DEFAULTS, ...cfg.backOff });
// Someone at the machine, for schedules that run only when it is idle (and pieces, with backOff.inUseMin).
const presence = watchPresence();
let inUse: string | undefined;
// (Started below, once everything its readings use exists.)
/** Guest workers on this machine, from the coordinator ("guests"), and when one last ran a Maison job. */
let guests: { workerId: string; kind: "wsl" | "container" | "vm"; running: number }[] = [];
let guestsBusyAt = 0;
const GUEST_GRACE_MS = 15_000;
const sampler = new ProcSampler({ intervalSec: Number(process.env.MAISON_SAMPLE_SEC ?? 5), log });
useJobObjects(sampler);
const jobMemory = new JobMemory(sampler);
/** Why no new job starts here now: memory is nearly gone. */
let tightMemory: string | undefined;
/** Jobs stopped for memory: what they used, and what was left (not known when the system stopped them). */
const memoryEnds = new Map<string, { usedMB?: number; leftMB?: number; totalMB: number }>();
/** What other programs used at the last sample (for the heartbeat and logs). */
let others: (ReturnType<typeof othersLoad> & { snap: Snapshot }) | undefined;
const gpuIdle = new IdleWindow();
const gpuOthersWin = new IdleWindow();
let gpuBenchActive = false;
sampler.onSample((snap) => {
  sawPrograms(snap.procs);
  jobMemory.sample(snap.procs).then(noteJobMemory).catch((e) => log(`reading the jobs' memory failed: ${e.message}`));
  // A guest worker's VM (WSL, the container's) running Maison jobs is Maison's load, not other programs'; for a
  // while after its jobs end too, while the VM winds down. Idle, it counts like any program (the owner may use it).
  const ours = treeOf(process.pid, snap.procs);
  if (guests.some((g) => g.running > 0) || Date.now() - guestsBusyAt < GUEST_GRACE_MS)
    for (const p of snap.procs.values()) if (isGuestVm(p.name, guests.map((g) => g.kind))) ours.add(p.pid);
  const o = othersLoad(snap, ours);
  others = { ...o, snap };
  // Other vendors' whole-GPU readings, from the same sample (Windows counters; Linux DRM statistics).
  if (snap.adapters) gpuMon.fromAdapters(snap.adapters);
  if (process.platform === "linux") gpuMon.fromDrm(snap.drm);
  const g = gpuMon.current();
  const util = Math.max(0, ...g.map((x) => x.utilPct));
  // Without per-process numbers: the whole machine's, unless one of our jobs runs (then it is taken as ours).
  const oursRecently = (n: number, end: number) => n > 0 || Date.now() - end < 3000;
  // Per-process numbers where the OS gives them (Windows counters and Linux DRM statistics, any vendor; NVIDIA pmon);
  // else the whole GPU's (a Mac), unless one of our GPU jobs runs.
  // MAISON_GPU_LOAD=nvidia (tests): GPU back-off only with an NVIDIA reading, so the machine's own
  // GPU users (the Windows counters see every vendor's) never change a test.
  const gpuPct = !g.length && (!snap.gpu || !otherGpuLoad()) ? 0 : snap.gpu ? o.gpuPct : oursRecently(gpuJobs.size, lastGpuJobEnd) ? 0 : util;
  const cpuPct = snap.cpu ? o.cpuPct : running.size ? 0 : cpuMeter.busy() * 100;
  const top = (k: "gpuPct" | "cpuPct") =>
    o.users
      .filter((u) => u[k] >= 5)
      .sort((a, b) => b[k] - a[k])
      .slice(0, 3)
      .map((u) => `${u.name} (pid ${u.pid}, ${Math.round(u[k])}%)`)
      .join(", ");
  // The GPU's recent use for the benchmarks: the whole GPU (any program, ours included) for "idle", other
  // programs' alone for "disturbed" while one runs (a Mac has no per-process numbers: its whole GPU, when idle).
  if (!gpuBenchActive) gpuIdle.push(Math.max(util, gpuPct));
  gpuOthersWin.push(snap.gpu ? o.gpuPct : gpuBenchActive ? 0 : util);
  const before = { ...backOff.why };
  Object.assign(backOff.c, BACKOFF_DEFAULTS, cfg.backOff); // it can have changed since the last reading
  backOff.sample("gpu", gpuPct, top("gpuPct"));
  backOff.sample("cpu", cpuPct, top("cpuPct"));
  // Someone at the machine, when the owner asked for that too (backOff.inUseMin).
  const p = presence.current();
  const inUseMin = cfg.backOff?.inUseMin;
  const wasInUse = inUse;
  inUse = inUseMin && p && p.idleSec < inUseMin * 60 ? `in use (last input ${Math.round(p.idleSec / 60)} min ago; pieces wait for ${inUseMin} min without input)` : undefined;
  if (!!wasInUse !== !!inUse) {
    log(inUse ? `backing off: ${inUse}` : `nobody at the machine for ${inUseMin} min; taking pieces`);
    heartbeat();
  }
  for (const k of ["gpu", "cpu"] as const) {
    if (!!before[k] === !!backOff.why[k]) continue;
    log(backOff.why[k] ? `backing off: ${backOff.why[k]}` : `${k.toUpperCase()} calm again (other programs at or below ${backOff.c.thresholdPct}% for ${backOff.c.resumeSec} s); taking pieces`);
    heartbeat();
  }
});
/**
 * Whether a local model server has a model loaded: its process tree holds GPU memory (at least LLM_LOADED_MB). Not
 * known without per-process GPU data or the server's pid; the coordinator then sends it nothing.
 */
const LLM_LOADED_MB = 1024;
function llmResidency(url: string): { loaded?: boolean; gpuMemMB?: number } {
  const pid = llmProbe.pidOf(url);
  const snap = sampler.latest();
  if (!pid || !snap?.gpuMem || !snap.procs.has(pid)) return {};
  let mb = 0;
  for (const p of treeOf(pid, snap.procs)) mb += snap.procs.get(p)?.gpuMemMB ?? 0;
  return { loaded: mb >= LLM_LOADED_MB, gpuMemMB: Math.round(mb) };
}
/** A found server as the heartbeat reports it: every model with its metadata and whether it is loaded now. */
function llmReport(r: ProbeResult) {
  const res = llmResidency(r.url);
  const entries = r.loadedBy === "gpu" ? gpuLoaded(r, res.loaded) : r.models;
  return {
    id: r.id,
    engine: r.engine,
    url: r.url,
    models: entries.map((m) => m.id),
    entries,
    relay: r.relay,
    ...(r.model ? { model: r.model } : {}),
    loaded: r.loadedBy === "gpu" ? res.loaded : entries.some((m) => m.loaded),
    ...(res.gpuMemMB !== undefined ? { gpuMemMB: res.gpuMemMB } : {}),
  };
}
// GPU memory of GPUs with their own (an integrated GPU's shared memory is system memory: not counted).
const gpuMemUsed = (g = gpuMon.current()) => g.filter((x) => !x.integrated).reduce((a, x) => a + x.memUsedMB, 0);
/**
 * GPU memory other programs hold: what is in use minus what our running GPU jobs added since they started. Just
 * after one of ours ends, the last reading may still include it, so the value from before is kept for a few seconds.
 */
let lastGpuJobEnd = 0;
let othersMB: number | undefined;
function gpuOthers(): number | undefined {
  const g = gpuMon.current();
  if (!g.length) return undefined;
  // Measured per process where the platform can (Windows counters, nvidia-smi pmon): all but our process trees.
  if (others?.snap.gpuMem && Date.now() - others.snap.at < 20_000) return (othersMB = Math.max(0, gpuMemUsed(g) - others.oursGpuMemMB));
  if (!gpuJobs.size && Date.now() - lastGpuJobEnd < 5000 && othersMB !== undefined) return othersMB;
  const ours = [...gpuJobs].reduce((a, id) => {
    const p = peaks.get(id);
    return a + (p ? Math.max(0, p.vram - p.vram0) : 0);
  }, 0);
  return (othersMB = Math.max(0, gpuMemUsed(g) - ours));
}
const memUsedMB = () => {
  const m = machineMemory();
  return m.totalMB - m.availableMB;
};
/**
 * Per running job: memory and GPU memory in use when it started, and the most since (its footprint); and the most that
 * its own programs held.
 */
const peaks = new Map<string, { ram0: number; vram0: number; ram: number; vram: number; job?: number }>();
function noteJobMemory(uses: Awaited<ReturnType<JobMemory["now"]>>) {
  for (const [id, u] of uses) {
    const p = peaks.get(id);
    if (p) p.job = Math.max(p.job ?? 0, u.mb);
  }
  return uses;
}
setInterval(() => {
  const m = memUsedMB();
  for (const p of peaks.values()) p.ram = Math.max(p.ram, m);
}, 2000).unref();

function fmtBench(b: BenchState) {
  const flag = b.stale ? `, STALE: reused from ${b.measuredAt} because CPU is ${Math.round(b.busy * 100)}% busy` : b.loaded ? `, LOADED: measured at ${Math.round(b.busy * 100)}% CPU busy` : "";
  return `bench ${b.score} (single ${b.single}/s, multi ${b.multi}/s on ${b.threads} threads${flag})`;
}

const benchInfo = () => ({
  single: bench.single,
  multi: bench.multi,
  threads: bench.threads,
  measuredAt: bench.measuredAt,
  busy: bench.busy,
  load1: bench.load1,
  loaded: bench.loaded,
  stale: bench.stale,
});

let benchRunning = false;
async function rebench(reason: string) {
  if (benchRunning) return;
  // On-request and paused machines (a laptop) do no performance work of their own: they keep the score they have.
  // One asked for (maison worker rebench) runs.
  if (reason !== "requested" && (cfg.placement === "on-request" || cfg.placement === "paused")) return log(`re-benchmark (${reason}) skipped: placement ${cfg.placement}; keeping ${bench.score}`);
  benchRunning = true;
  try {
    const b = await measure(benchFile, { preferPersisted: false });
    if (running.size) return; // a job started meanwhile; the sample is contaminated
    log(`re-benchmarked (${reason}): ${fmtBench(b)} (was ${bench.score})`);
    bench = b;
    heartbeat();
  } catch (e: any) {
    log(`re-benchmark failed: ${e.message}`);
  } finally {
    benchRunning = false;
  }
}

// Re-measure when idle: hourly normally, after 10 idle minutes if the current score is stale or was
// measured under load (the startup sample can be skewed by a build running on the machine).
const REBENCH_MS = 60 * 60_000;
const IDLE_MS = 10 * 60_000;
let lastBusy = Date.now();
setInterval(async () => {
  if (running.size || benchRunning || gpuBenchActive) {
    lastBusy = Date.now();
    return;
  }
  const suspect = bench.loaded || bench.stale;
  const age = Date.now() - Date.parse(bench.measuredAt);
  // Disks: weekly, after 10 idle minutes (or a minute after start when never measured).
  if (!fakeBench && Date.now() - lastBusy >= (hw.unmeasured() ? 60_000 : IDLE_MS) && (await cpuBusy()) < LOADED_THRESHOLD) await hw.measure("idle");
  if (fakeBench || Date.now() - lastBusy < IDLE_MS || (!suspect && age < REBENCH_MS)) return;
  if ((await cpuBusy()) >= LOADED_THRESHOLD) return; // machine busy with something else; try later
  await rebench(suspect ? "previous score measured under load" : "hourly");
}, 2 * 60_000);

// GPU benchmarks by kind: one at a time, only while the GPU has been idle for 2 minutes, nothing of Maison's
// runs and nobody needs the machine; kept until the install, the definition or the GPUs change. MAISON_GPU_BENCH=0
// turns them off (tests).
const gpuBench = new GpuBenchRunner({ file: path.join(paths.home, "worker", "gpu-bench.json"), tmp: path.join(paths.home, "worker", "hw", "gpu-bench"), log });
const benchTasksNow = () => benchTasks(defs, tools, hw.hardware?.gpus);
/** What the coordinator gets: the results, why some wait, and the kinds with nothing to measure here and why. */
function gpuBenchNow(): GpuBench | undefined {
  const tasks = benchTasksNow();
  const r = gpuBench.report(tasks);
  const notRun = benchNotRun(defs, tools, tasks, hw.hardware?.gpus);
  if (!Object.keys(notRun).length) return r;
  return { ...(r ?? { results: {} }), notRun };
}
let gpuBenchForce = false;
function gpuBenchBlocked(): string | undefined {
  if (process.env.MAISON_GPU_BENCH === "0") return "turned off (MAISON_GPU_BENCH=0)";
  if (cfg.placement === "on-request" || cfg.placement === "paused") return `placement ${cfg.placement}: no performance work`;
  if (running.size) return "Maison jobs running";
  // The GPUs are part of what a result belongs to: one measured before they're known would be measured again.
  if (!hw.hardware) return "waiting for the hardware details";
  if (benchRunning) return "the CPU benchmark is running";
  if (backOff.why.gpu || backOff.why.cpu || inUse) return "the machine is in use";
  // MAISON_GPU_BENCH_IDLE_MS: tests only.
  const idleMs = Number(process.env.MAISON_GPU_BENCH_IDLE_MS) || GPU_IDLE_MS;
  if (!gpuIdle.quiet(idleMs, IDLE_PCT)) return `the GPU was busy in the last ${idleMs >= 60_000 ? `${idleMs / 60_000} minutes` : `${idleMs / 1000} s`}`;
  return undefined;
}
let gpuBenchTicking = false;
setInterval(async () => {
  if (gpuBenchTicking) return;
  gpuBenchTicking = true;
  // Two workers on one GPU (Windows and its WSL) mustn't start together: a random wait (the GPU still watched),
  // then idle still.
  if (!gpuBenchBlocked() && process.env.MAISON_GPU_BENCH_TICK_MS === undefined) await new Promise((r) => setTimeout(r, Math.random() * 30_000));
  const force = gpuBenchForce && !gpuBenchBlocked();
  if (force) gpuBenchForce = false;
  gpuBenchActive = true;
  try {
    await gpuBench.tick(
      defs,
      benchTasksNow(),
      gpuBenchBlocked,
      (since) => (running.size ? "a Maison job started" : gpuOthersWin.maxSince(since) > DISTURBED_PCT ? `another program used the GPU (${Math.round(gpuOthersWin.maxSince(since))}%)` : undefined),
      force,
    );
  } catch (e: any) {
    log(`GPU benchmark: ${e.message}`);
  } finally {
    gpuBenchActive = false;
    gpuBenchTicking = false;
  }
  gpuBench.takeChange();
}, Number(process.env.MAISON_GPU_BENCH_TICK_MS) || 60_000).unref();
/**
 * The results as last sent. What's reported depends on the probes and GPUs too (a restart registers before they
 * finish), so each heartbeat compares and sends when it differs.
 */
let gpuBenchSent: string | undefined;
function gpuBenchDelta(): { gpuBench?: NonNullable<WorkerInfo["gpuBench"]> } {
  if (!registered || ws?.readyState !== WebSocket.OPEN) return {};
  const now = gpuBenchNow() ?? { results: {} };
  const json = JSON.stringify(now);
  if (json === gpuBenchSent) return {};
  gpuBenchSent = json;
  return { gpuBench: now };
}

/** The shared folders a job reads a file from (worker:PATH): readable inside its sandbox, nothing else of theirs. */
function sharedUsed(job: JobSpec, folders: string[] | undefined): string[] {
  if (!job.plugin || !folders?.length) return [];
  const fam = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
  const args = Object.values(job.plugin.params).flatMap((v) => (v.startsWith("[") ? (JSON.parse(v) as string[]) : [v]));
  return [...new Set(args.map(workerPathOf).filter((p): p is string => !!p).map((p) => workerPathInside(p, folders, fam)).filter((f): f is string => !!f))].map((f) => path.resolve(f));
}

async function info(): Promise<WorkerInfo> {
  return {
    workerId: cfg!.workerId,
    hostname: os.hostname(),
    os: { family: osFamily(), version: await osVersion(), arch: os.arch() },
    cpuCores: os.cpus().length,
    cpuModel: os.cpus()[0]?.model ?? "",
    memTotalMB: machineMemory().totalMB,
    diskFreeMB: diskFreeMB(paths.work),
    // Adapters on a tool's installs (godot): from the tools as last probed.
    capabilities: [...caps, ...toolAdapterCaps(defs.adapters, tools)],
    benchScore: bench.score,
    bench: benchInfo(),
    labels: cfg!.labels,
    facts,
    ...(hw.hardware ? { hardware: hwReport(hw.hardware) } : {}),
    ...(gpuBenchNow() ? { gpuBench: gpuBenchNow() } : {}),
    maxConcurrentJobs: cfg!.maxConcurrentJobs,
    maxGpuJobs,
    ...(cfg.maxEncoderSessions !== undefined ? { maxEncoderSessions: cfg.maxEncoderSessions } : {}),
    ...(cfg!.placement === "on-request" || cfg!.placement === "paused" ? { placement: cfg!.placement } : {}),
    ...(cfg!.sharesHardwareWith ? { sharesHardwareWith: cfg!.sharesHardwareWith } : {}),
    ...(tools.length ? { tools } : {}),
    plugins: Object.fromEntries([...defs.plugins.values()].map((r) => [r.name, r.hash])),
    agentVersion: AGENT_VERSION,
    commit: BUILD.commit,
    ...(BUILD.committedAt ? { committedAt: BUILD.committedAt } : {}),
    minDiskFreeMB: cfg!.minDiskFreeMB,
    ...(cfg!.sharedFolders?.length ? { sharedFolders: cfg!.sharedFolders.map((f) => path.resolve(f)) } : {}),
    protocolVersion: PROTOCOL_VERSION,
  };
}

/** The worker refuses jobs when its data dir (e.g. the external volume) is gone, read-only, or full. */
function health(): { healthy: boolean; problem?: string } {
  if (shuttingDown) return { healthy: false, problem: "worker shutting down" };
  try {
    if (!fs.existsSync(paths.home)) return { healthy: false, problem: `data directory ${paths.home} missing (volume unmounted?)` };
    fs.accessSync(paths.home, fs.constants.W_OK);
    if (paths.work !== paths.home) {
      if (!fs.existsSync(paths.work)) return { healthy: false, problem: `work folder ${paths.work} missing (volume unmounted?)` };
      fs.accessSync(paths.work, fs.constants.W_OK);
    }
    const free = diskFreeMB(paths.work);
    if (free < cfg!.minDiskFreeMB) return { healthy: false, problem: `only ${free} MB free on ${paths.work}` };
    // move-data: finish the jobs that run, take no new ones.
    if (fs.existsSync(drainFile(paths.home))) {
      if (!running.size && !afterJob.size) fs.writeFileSync(drainedFile(paths.home), new Date().toISOString());
      return { healthy: false, problem: "moving its data to another folder (maison worker move-data)" };
    }
    return { healthy: true };
  } catch (e: any) {
    return { healthy: false, problem: `data directory not usable: ${e.message}` };
  }
}

// ---------------- connection ----------------
let ws: WebSocket | undefined;
let registered = false;
let outbox: W2C[] = [];
/**
 * job_done messages not yet acknowledged by the coordinator (job_ack): resent after every (re)registration, and with a
 * heartbeat once unacknowledged for RESEND_MS (a coordinator that couldn't store it, with its disk full, acks it
 * once it can). `at` is on the monotonic clock.
 */
const unacked = new Map<string, { msg: W2C; at: number }>();
const UNACKED_MAX = 500;
const RESEND_MS = Number(process.env.MAISON_RESEND_MS) || 30_000; // (the variable: tests only)

function sendResult(jobId: string, msg: W2C) {
  unacked.set(jobId, { msg, at: performance.now() });
  if (unacked.size > UNACKED_MAX) unacked.delete(unacked.keys().next().value!); // an old coordinator never acks
  if (ws && registered && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}
let outboxChars = 0;
const OUTBOX_MAX_CHARS = 50 * 1024 * 1024;
/** Output waiting for the network: beyond this, a job's lines are left out (logEmitter says how many). */
const LOG_WAITING_MAX = Number(process.env.MAISON_LOG_WAITING_MAX) || 8 * 1024 * 1024; // (the variable: tests only)

/** Output sent and not yet stored by the coordinator, by number: a connection that breaks loses what is on its way. */
const onWay = new Map<number, W2C>();
let onWayChars = 0;
let logN = 0;
const logWaiting = () => Math.max(ws?.bufferedAmount ?? 0, onWayChars);
function stored(n: number) {
  const m = onWay.get(n);
  if (m?.type === "log") onWayChars -= m.data.length;
  onWay.delete(n);
}
function sendNow(msg: W2C) {
  if (msg.type === "log" && coordinatorFeatures.has("logAck")) {
    msg.n ??= ++logN;
    onWay.set(msg.n, msg);
    onWayChars += msg.data.length;
  }
  ws!.send(JSON.stringify(msg));
}

/** False: a job's output that found no room, neither on the way nor while disconnected. */
function send(msg: W2C): boolean {
  const output = msg.type === "log" && msg.stream !== "system";
  if (ws && registered && ws.readyState === WebSocket.OPEN) {
    if (output && logWaiting() > LOG_WAITING_MAX) return false;
    sendNow(msg);
    return true;
  }
  if (msg.type === "heartbeat") return true;
  const n = msg.type === "log" ? msg.data.length : 200;
  if (output && outboxChars + n > OUTBOX_MAX_CHARS) return false;
  outbox.push(msg);
  outboxChars += n;
  return true;
}

function flushOutbox() {
  const pending = [...onWay.values(), ...outbox];
  onWay.clear();
  onWayChars = 0;
  outbox = [];
  outboxChars = 0;
  for (const m of pending) sendNow(m); // (all of it: it had room here)
}

let baseUrl = "";
const LIVENESS_MS = Number(process.env.MAISON_LIVENESS_MS) || 45_000;
let backoff = 1000;

async function connect() {
  let url = coordinatorUrlOverride ?? cfg!.coordinatorUrl;
  if (!url) {
    log("discovering coordinator via mDNS (_maison._tcp)…");
    url = await discoverCoordinator(10_000);
    if (!url) return scheduleReconnect("no coordinator found via mDNS");
    // Anyone on the network can answer: without a pin to check it against, it doesn't get this worker's key.
    if (token && !cfg.coordinatorPin) return scheduleReconnect(`a coordinator answered at ${url}, but this worker has no address and no certificate to check it with, so its key wasn't sent; if that is your pool, run maison worker init --url ${url}`);
  }
  url = await resolveCoordinatorUrl(url, log, { pin: cfg.coordinatorPin });
  // With a pinned key, always https (the coordinator serves it on the same port).
  if (cfg.coordinatorPin) url = await verifiableUrl(url.replace(/^http:/, "https:"), cfg);
  baseUrl = url.replace(/\/+$/, "");
  try {
    const changed = await ensureTrusted(baseUrl, cfg, log);
    if (changed) saveTrust(changed);
  } catch (e: any) {
    if (e instanceof PinMismatch) log(`REFUSING the coordinator: ${e.message}`);
    return scheduleReconnect(e instanceof PinMismatch ? "the coordinator's key does not match the pinned one" : `cannot reach ${baseUrl}: ${e.message}`);
  }
  const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws";
  const sock = new WebSocket(wsUrl, { headers: token ? { authorization: `Bearer ${token}` } : {}, handshakeTimeout: 10_000 });
  ws = sock;
  sock.on("open", async () => {
    log(`connected to ${wsUrl}`);
    sock.send(JSON.stringify({ type: "register", info: await info(), runningJobs: [...running.keys()], finishedJobs: [...unacked.keys()], uploadingJobs: [...afterJob], features: [...WORKER_FEATURES, ...(canUpdate() ? ["update"] : [])] } satisfies W2C));
  });
  sock.on("message", (raw) => {
    let msg: C2W;
    let data: any;
    try {
      data = JSON.parse(raw.toString());
      msg = C2W.parse(data);
    } catch (e: any) {
      // A newer coordinator may send message types this worker doesn't know yet: ignore them.
      const known = ["registered", "job", "cancel", "job_ack", "rebench", "rescan", "log_ack", "error", "relay_open", "relay_credit", "relay_cancel", "settings_set", "guests", "update"];
      if (data?.type && !known.includes(data.type)) log(`ignoring unknown message type '${data.type}' (newer coordinator?)`);
      else log(`bad message: ${e.message}`);
      return;
    }
    switch (msg.type) {
      case "registered":
        registered = true;
        gpuBenchSent = undefined; // the first heartbeat sends the GPU benchmarks again
        coordinatorFeatures = new Set(msg.features ?? []);
        backoff = 1000;
        log(`registered as ${msg.workerId}${msg.coordinatorVersion ? ` with coordinator ${msg.coordinatorVersion}` : ""}`);
        streams.localStore = assetsHere(msg.assets);
        hw.begin(); // (once: after startup, so the read doesn't slow it)
        if (later.checks.length) void reprobeTick();
        // Switch-over: keys are coming. Without its own key, this worker asks to join now while it keeps
        // working; with one, it moves to https.
        if (msg.auth?.keysRequired && cfg.pairing !== false) {
          if (!token?.startsWith("mk_")) void pair("the coordinator will require keys");
          else if (msg.auth.tls && baseUrl.startsWith("http:")) void moveToHttps(msg.auth.tls.pin);
        }
        // Logs first, then the results they belong to: the heartbeat resends a result unacknowledged for RESEND_MS,
        // and a coordinator that has the result first drops the job's later lines (a job that ended during an outage
        // lost its last output).
        flushOutbox();
        heartbeat();
        // After the outbox: a hand edit made while disconnected is queued there as a report with the old values
        // (which the coordinator records in its history). Sent after it, this report can't show the new value on
        // the dashboard before the history has the edit.
        if (coordinatorFeatures.has("settings")) settings.report();
        for (const { msg } of unacked.values()) sock.send(JSON.stringify(msg));
        noteStarted(paths.home, "worker");
        updates.report();
        break;
      case "job_ack":
        unacked.delete(msg.jobId);
        break;
      case "log_ack":
        stored(msg.n);
        break;
      case "job":
        onJob(msg.job);
        break;
      case "rebench":
        if (running.size) log("rebench requested but jobs are running; skipped");
        else {
          // A requested rebench also probes the tools again, kept results included (a toolchain added since).
          probeCache.clearTools();
          toolsChanged = true;
          void rebench("requested").then(() => hw.measure("requested", true)).then(() => reprobeTick());
          gpuBenchForce = true; // and the GPU benchmarks, once the GPU is idle
        }
        break;
      case "rescan":
        // The tools only: kept results forgotten, probed again once no job is running, then registered again.
        log(`rescan requested${running.size ? `; waiting for ${running.size} job(s) to finish` : ""}`);
        probeCache.clearTools();
        toolsChanged = true;
        void reprobeTick();
        break;
      case "cancel":
        running.get(msg.jobId)?.cancel(msg.reason ?? "cancelled");
        break;
      case "error":
        log(`coordinator error: ${msg.message}`);
        break;
      case "relay_open":
        void relay.handle(msg);
        break;
      case "settings_set":
        settings.set(msg);
        break;
      case "update":
        // The pool sends this once nothing runs here; the last job's files may still be on their way to it.
        void (async () => {
          for (let i = 0; (running.size || afterJob.size) && i < 600; i++) await new Promise((r) => setTimeout(r, 500));
          await updates.start(msg);
        })();
        break;
      case "guests":
        // Workers running inside this machine (WSL, a container) and whether they run Maison jobs now.
        guests = msg.guests;
        if (msg.guests.some((g) => g.running > 0)) guestsBusyAt = Date.now();
        break;
      case "relay_credit":
        relay.credit(msg.id, msg.bytes);
        break;
      case "relay_cancel":
        relay.cancel(msg.id);
        break;
    }
  });
  sock.on("unexpected-response", (req, res) => {
    // With this listener installed ws does not abort the handshake or emit 'close': do both ourselves,
    // otherwise the worker would sit idle until restarted.
    req.destroy();
    res.destroy();
    sock.terminate();
    if (ws !== sock) return;
    ws = undefined;
    registered = false;
    if (res.statusCode === 401 && cfg.pairing !== false) return void pair(`coordinator refused connection: HTTP 401 (${token ? "this worker's key is not valid" : "no key"})`);
    scheduleReconnect(`coordinator refused connection: HTTP ${res.statusCode}`);
  });
  // Liveness: the coordinator pings every 20 s. Without them (power loss, IP change: no FIN/RST) the OS could take
  // ~15 min to notice; drop the connection after LIVENESS_MS of silence and reconnect.
  // On the monotonic clock: a wall-clock jump is not silence.
  let lastHeard = performance.now();
  const alive = () => (lastHeard = performance.now());
  sock.on("ping", alive);
  sock.on("message", alive);
  sock.on("open", alive);
  const liveness = setInterval(() => {
    if (ws !== sock) return clearInterval(liveness);
    if (sock.readyState === WebSocket.OPEN && performance.now() - lastHeard > LIVENESS_MS) {
      log(`no ping from the coordinator for ${Math.round((performance.now() - lastHeard) / 1000)}s; reconnecting`);
      sock.terminate();
    }
  }, Math.min(5000, LIVENESS_MS / 4));
  liveness.unref();
  sock.on("error", (e) => log(`connection error: ${e.message}`));
  sock.on("close", (code, reason) => {
    if (ws !== sock) return;
    registered = false;
    ws = undefined;
    relay.closeAll();
    scheduleReconnect(`closed ${code} ${reason.toString()}`);
  });
}

/**
 * No valid key: ask to join. The request appears on the owner's access page with this worker's name and a
 * code, also logged here to compare; once approved, the worker picks up its own key, saves it to worker.json
 * and connects. The pairing secret is kept in worker.json, so a restart keeps the same request.
 */
let pairing = false;
async function pair(why: string) {
  if (pairing) return;
  pairing = true;
  try {
    const fileNow = (loadConfigFile(configFile, "worker").data ?? {}) as Partial<WorkerConfig>;
    let kept: PairingKept = { secret: fileNow.pairingSecret, nonce: fileNow.pairingNonce };
    let id: string | undefined;
    let wait = 5000;
    for (;;) {
      const pool = { base: baseUrl, ca: cfg.coordinatorCa, pin: cfg.coordinatorPin };
      try {
        if (!id) {
          const r = await askToPair(pool, { workerId: cfg.workerId, hostname: os.hostname(), os: `${process.platform} ${os.release()} ${process.arch}` }, kept, (k) => {
            kept = k;
            writeSecretJson(configFile, { ...((loadConfigFile(configFile, "worker").data ?? {}) as Partial<WorkerConfig>), schemaVersion: CONFIG_SCHEMA_VERSION.worker, pairingSecret: k.secret, pairingNonce: k.nonce });
          });
          if (r.ok) {
            id = r.id;
            log(`${why}: asked to join; approve this machine at ${r.approveAt} (code ${r.code})`);
          } else log(`${why}: asking to join failed: HTTP ${r.status} ${r.error}`);
        } else {
          const b = await pollPairing(pool, id, kept.secret!);
          if (b.state === "approved" && b.key) {
            token = b.key;
            const f = (loadConfigFile(configFile, "worker").data ?? {}) as Partial<WorkerConfig>;
            delete f.pairingSecret;
            delete f.pairingNonce;
            if (b.trust) {
              adoptCoordinator(f, b.trust);
              Object.assign(cfg, b.trust);
              trustCoordinatorCa(b.trust.coordinatorCa);
            }
            writeSecretJson(configFile, { ...f, schemaVersion: CONFIG_SCHEMA_VERSION.worker, enrollmentToken: b.key });
            log(`approved: this worker's own key is saved in worker.json${b.trust ? ` with the coordinator's key pin ${b.trust.coordinatorPin}` : ""}; connecting`);
            backoff = 1000;
            return void reconnectNow();
          }
          if (b.state === "denied") log("joining was denied on the coordinator; asking again later");
          if (b.state === "denied" || b.state === "unknown") id = undefined; // expired, denied, or the coordinator restarted
          wait = b.state === "unknown" ? 5000 : wait;
        }
      } catch (e: any) {
        log(`asking to join: ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, id ? 5000 : (wait = Math.min(wait * 2, 60_000))));
    }
  } finally {
    pairing = false;
  }
}

/** Drop the current connection (if any) and connect again at once; running jobs carry on and report after. */
function reconnectNow() {
  const old = ws;
  ws = undefined;
  registered = false;
  old?.terminate();
  void connect();
}

function saveTrust(t: CoordinatorTrust) {
  Object.assign(cfg, t);
  const f = (loadConfigFile(configFile, "worker").data ?? {}) as Partial<WorkerConfig>;
  adoptCoordinator(f, t);
  writeSecretJson(configFile, { ...f, schemaVersion: CONFIG_SCHEMA_VERSION.worker });
}

/** Has its own key and the coordinator now serves https: check the key against the pin it announced, move over. */
async function moveToHttps(pin: string) {
  const target = await verifiableUrl(baseUrl.replace(/^http:/, "https:"), { coordinatorPin: cfg.coordinatorPin ?? pin, coordinatorCa: cfg.coordinatorCa });
  try {
    const t = await ensureTrusted(target, { coordinatorPin: cfg.coordinatorPin ?? pin, coordinatorCa: cfg.coordinatorCa }, log);
    saveTrust(t ?? { coordinatorPin: cfg.coordinatorPin ?? pin, coordinatorCa: cfg.coordinatorCa });
    log(`moving to ${target} (the coordinator's key pin ${cfg.coordinatorPin})`);
    reconnectNow();
  } catch (e: any) {
    log(`staying on ${baseUrl}: ${e.message}`);
  }
}

function scheduleReconnect(why: string) {
  const delay = Math.min(30_000, backoff) * (0.75 + Math.random() * 0.5);
  backoff = Math.min(30_000, backoff * 2);
  log(`${why}; reconnecting in ${Math.round(delay / 1000)}s`);
  setTimeout(connect, delay);
}

let lastHealthy = true;
// CPU busy fraction for the heartbeat, sampled every 2 s in the background (Windows: Task Manager's number).
const cpuMeter = new CpuMeter().start();
// Local model servers (optional): checked every minute, reported in the heartbeat only when found.
// Which servers to look for: the known engines on their default ports (llmDetect), plus the owner's llmServers
// and llmUrls. MAISON_LLM_URLS (tests, one-off runs) replaces llmUrls and turns default detection off unless
// MAISON_LLM_DETECT=1; MAISON_ENGINE_PORTS="ollama=11500,..." moves an engine's port.
const llmUrlsEnv = process.env.MAISON_LLM_URLS;
const enginePorts = Object.fromEntries(
  (process.env.MAISON_ENGINE_PORTS ?? "")
    .split(",")
    .map((x) => x.split("="))
    .filter(([k, v]) => k && Number(v) > 0)
    .map(([k, v]) => [k.trim(), Number(v)]),
);
const engineSet = engineCandidates(defs.engines, {
  detect: process.env.MAISON_LLM_DETECT !== undefined ? process.env.MAISON_LLM_DETECT !== "0" : llmUrlsEnv !== undefined ? false : cfg.llmDetect !== false,
  servers: [...(cfg.llmServers ?? []), ...(llmUrlsEnv !== undefined ? llmUrlsEnv.split(",").filter(Boolean) : (cfg.llmUrls ?? [])).map((url) => ({ url }))],
  ports: enginePorts,
  pin: process.env.MAISON_LLM_MODEL ?? cfg.llmModel,
});
for (const p of engineSet.problems) log(p);
const llmProbe = new LlmProbe({ candidates: engineSet.candidates, intervalMs: Number(process.env.MAISON_LLM_PROBE_MS) || 60_000, log }).start();
const relay = new RelayServer({
  candidate: (id) => llmProbe.candidate(id),
  send: (m) => {
    if (!ws || !registered || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(m));
    return true;
  },
  buffered: () => ws?.bufferedAmount ?? 0,
  log,
});
/** Optional protocol features the coordinator announced in `registered`. */
let coordinatorFeatures = new Set<string>();
// Settings from the dashboard: written to worker.json, applied live where they can be.
const settings = new WorkerSettings({
  file: configFile,
  cfg: cfg as any,
  defaults: cfgDefaults,
  send: (m) => coordinatorFeatures.has("settings") && send(m as W2C),
  log,
  folders: () => ({ data: paths.home, work: paths.work, dataFreeMB: diskFreeMB(paths.home), workFreeMB: diskFreeMB(paths.work) }),
});
settings.watch();
const updates = new Updates({ data: paths.home, fetch: (p) => apiFetch(p), send: (m) => !!ws && registered && ws.readyState === WebSocket.OPEN && (ws.send(JSON.stringify(m)), true), log });

/** Repos with a warm clone here (<repos>/<name>.git), for the dashboard. */
function warmRepos(): string[] {
  try {
    return fs
      .readdirSync(paths.repos)
      .filter((n) => n.endsWith(".git"))
      .map((n) => n.slice(0, -4))
      .slice(0, 500);
  } catch {
    return [];
  }
}

function heartbeat() {
  // Slots, labels or placement changed: register again (they are part of registration) once no job runs.
  if (settings.needsReconnect && !running.size && ws?.readyState === WebSocket.OPEN) {
    settings.needsReconnect = false;
    log("settings changed: registering again");
    ws.close(1000, "settings changed");
    return;
  }
  if (registered && ws?.readyState === WebSocket.OPEN)
    for (const u of unacked.values())
      if (performance.now() - u.at > RESEND_MS) {
        ws.send(JSON.stringify(u.msg));
        u.at = performance.now();
      }
  const h = health();
  if (h.healthy !== lastHealthy) log(h.healthy ? "healthy again; accepting jobs" : `UNHEALTHY, refusing jobs: ${h.problem}`);
  lastHealthy = h.healthy;
  send({
    type: "heartbeat",
    load1: process.platform === "win32" ? 0 : os.loadavg()[0],
    memFreeMB: machineMemory().availableMB,
    diskFreeMB: fs.existsSync(paths.work) ? diskFreeMB(paths.work) : 0,
    runningJobs: [...running.keys()],
    finishedJobs: [...unacked.keys()],
    cpu: cpuMeter.busy(),
    warmRepos: warmRepos(),
    ...(diskUsage ? { diskUsage } : {}),
    ...(llmProbe.servers().length ? { llm: llmProbe.servers().map(llmReport) } : {}),
    ...h,
    benchScore: bench.score,
    bench: benchInfo(),
    ...(gpuMon.current().length ? { gpu: gpuMon.current() } : {}),
    ...(gpuOthers() !== undefined ? { gpuOthersMB: gpuOthers() } : {}),
    ...(presence.current() ? { presence: presence.current() } : {}),
    ...(backOff.why.gpu || backOff.why.cpu || inUse || tightMemory ? { busy: { ...backOff.why, ...(inUse ? { user: inUse } : {}), ...(tightMemory ? { memory: tightMemory } : {}) } } : {}),
    ...(streams.localStore ? { assetsHere: true } : {}),
    // (Taken only when this heartbeat really goes out: before "registered" it would be dropped.)
    ...(registered && ws?.readyState === WebSocket.OPEN && hw.hardware && hw.takeChange() ? { hardware: hwReport(hw.hardware) } : {}),
    ...gpuBenchDelta(),
  });
}
setInterval(heartbeat, Number(process.env.MAISON_HEARTBEAT_MS) || HEARTBEAT_INTERVAL_MS); // (the variable: tests only)

// ---------------- disk hygiene ----------------
let diskUsage: DiskUsage | undefined;
let maintaining = false;
let lastMaintenance = 0;
const lowDiskMB = () => cfg.minDiskFreeMB * 2;
async function maintenance(why: string) {
  if (maintaining || shuttingDown) return;
  maintaining = true;
  lastMaintenance = Date.now();
  try {
    const t0 = performance.now();
    const freeMB = () => (fs.existsSync(paths.work) ? diskFreeMB(paths.work) : Infinity);
    diskUsage = await maintain({
      jobsDir: paths.jobs,
      jobTmpDir: paths.jobTmp,
      reposDir: paths.repos,
      cacheDir: paths.cache,
      workspaces,
      // Jobs still packing their artifacts keep their folders too.
      running: () => new Set([...running.keys(), ...afterJob]),
      keepFailedJobDirs: cfg.keepFailedJobDirs,
      cacheMaxMB: cfg.cacheMaxMB ?? 20480,
      diskFreeMB: freeMB,
      lowDiskMB: lowDiskMB(),
      log,
    });
    await assetCache.sweep({
      now: Date.now(),
      sceneMaxAgeMs: 86_400_000,
      blobMaxAgeMs: (cfg.assetCacheDays ?? 14) * 86_400_000,
      maxBytes: (cfg.assetCacheMB ?? 20480) * 1048576,
      low: () => freeMB() < lowDiskMB(),
      log,
    });
    const assetsMB = Math.round((await sizeOf(assetCache.dir)) / 1048576);
    diskUsage = { ...diskUsage, assetsMB };
    log(`maintenance (${why}) in ${((performance.now() - t0) / 1000).toFixed(1)} s: cache ${diskUsage.cacheMB} MB, clones ${diskUsage.reposMB} MB, workspaces ${diskUsage.workspacesMB} MB, job folders ${diskUsage.jobsMB} MB, render inputs ${assetsMB} MB`);
    heartbeat();
  } catch (e: any) {
    log(`maintenance failed: ${e.message}`);
  } finally {
    maintaining = false;
  }
}
setTimeout(() => void maintenance("startup"), 3000).unref();
setInterval(() => {
  if (!fs.existsSync(paths.work)) return;
  const low = diskFreeMB(paths.work) < lowDiskMB();
  // Idle: every 30 minutes. Low on disk: at once (then every 5 minutes), even with jobs running.
  if (low ? Date.now() - lastMaintenance > 5 * 60_000 : !running.size && Date.now() - lastMaintenance > 30 * 60_000) void maintenance(low ? "disk low" : "idle");
}, 60_000).unref();

// ---------------- jobs ----------------
interface Running {
  cancel(reason: string): void;
  /** Stop its steps; the job isn't cancelled, its result says what happened. */
  stop(reason: string): void;
}
const running = new Map<string, Running>();
sampler.start();
const memoryWatch = new MemoryWatch({
  read: machineMemory,
  running: () => [...running.keys()],
  started: hasSteps,
  last: () => jobMemory.last,
  uses: async () => noteJobMemory(await jobMemory.now()),
  stop: (job, use, m) => {
    log(`almost out of memory (${gb(m.availableMB)} of ${gb(m.totalMB)} left): stopping ${job}, which uses ${gb(use.mb)}`);
    memoryEnds.set(job, { usedMB: use.mb, leftMB: m.availableMB, totalMB: m.totalMB });
    // At once: what asks a program to end gives it time to take the rest.
    void endNow(job, use.pids);
    running.get(job)?.stop(`the machine is almost out of memory, and this job uses the most (${gb(use.mb)})`);
  },
  kills: systemKills,
  killed: (job) => {
    log(`the system ended a program of ${job}: out of memory`);
    if (!memoryEnds.has(job)) memoryEnds.set(job, { usedMB: peaks.get(job)?.job, totalMB: machineMemory().totalMB });
  },
  tight: (why) => {
    tightMemory = why;
    log(why ? `${why}: no new jobs until there is room` : "memory: there is room again");
    heartbeat();
  },
  log,
});
setInterval(() => memoryWatch.tick().catch((e) => log(`watching the memory failed: ${e.message}`)), 1000).unref();
void keepServiceRunning(log);
/** Finished jobs still uploading artifacts or cleaning up (their folders are not maintenance's to remove). */
const afterJob = new Set<string>();
let shuttingDown = false;

function onJob(job: JobSpec) {
  const h = health();
  const gpuFull = usesGpuJob(job) && gpuJobs.size >= maxGpuJobs;
  if (!h.healthy || running.size >= cfg!.maxConcurrentJobs || running.has(job.jobId) || gpuFull) {
    heartbeat();
    send({ type: "job_rejected", jobId: job.jobId, reason: h.problem ?? (running.has(job.jobId) ? "already running" : gpuFull ? `GPU busy (${gpuJobs.size} of maxGpuJobs ${maxGpuJobs})` : "no free slot") });
    return;
  }
  if (usesGpuJob(job)) gpuJobs.add(job.jobId);
  let cancelled: string | undefined;
  let handle: RunHandle | undefined;
  // One signal for the whole job: aborts source preparation (git, downloads, waiting for the repo lock).
  const ac = new AbortController();
  running.set(job.jobId, {
    cancel(reason) {
      cancelled = reason;
      ac.abort(new Error(`cancelled: ${reason}`));
      handle?.cancel(reason);
    },
    stop: (reason) => handle?.cancel(reason),
  });
  void runJob(job, () => cancelled, (h) => (handle = h), ac).finally(() => {
    running.delete(job.jobId); // (normally already deleted)
    if (gpuJobs.delete(job.jobId)) lastGpuJobEnd = Date.now();
  });
}

function logEmitter(jobId: string, secrets: string[] = []) {
  const buf: Record<string, string> = {};
  // Secrets: replaced in each stream, a value split between two pieces too.
  const red: Record<string, Redactor> = {};
  const clean = (stream: string, d: string) => (red[stream] ??= new Redactor(secrets)).push(d);
  let timer: NodeJS.Timeout | undefined;
  /** Lines sent, and lines left out since the last ones that were. */
  let sent = 0;
  let left = 0;
  const cut = new Set<string>(); // streams whose next piece doesn't follow on their last one
  const count = (d: string) => d.split("\n").length - 1;
  const sayLeft = () => {
    if (left) send({ type: "log", jobId, stream: "system", data: `${left} line(s) of output are left out here: they came faster than the network carries them. The result counts them too.\n` });
    left = 0;
  };
  const flush = (end = false) => {
    timer = undefined;
    for (const [stream, data] of Object.entries(buf)) {
      // Whole lines only: the coordinator has half a line in memory, which a restart of it loses.
      const upTo = end || data.length > 32 * 1024 ? data.length : data.lastIndexOf("\n") + 1;
      const d = clean(stream, data.slice(0, upTo)) + (end ? red[stream].end() : "");
      buf[stream] = data.slice(upTo);
      // The coordinator keeps no more than this, and says so in the log.
      if (!d || sent > MAX_LOG_LINES) continue;
      // Once some are left out, on again only when half the room is free: in long stretches, not line by line.
      const room = !left || (ws && registered ? logWaiting() < LOG_WAITING_MAX / 2 : outboxChars < OUTBOX_MAX_CHARS / 2);
      if (room) sayLeft();
      if (room && send({ type: "log", jobId, stream: stream as any, data: cut.has(stream) ? `\n${d}` : d })) (sent += count(d)), cut.delete(stream);
      else (left += count(d) || 1), cut.add(stream);
    }
    if (end) sayLeft();
  };
  const emit = (stream: "stdout" | "stderr" | "system", data: string) => {
    if (stream === "system") {
      flush();
      const d = new Redactor(secrets).redact(data);
      send({ type: "log", jobId, stream, data: d.endsWith("\n") ? d : d + "\n" });
      return;
    }
    buf[stream] = (buf[stream] ?? "") + data;
    if (buf[stream].length > 32 * 1024) flush();
    else timer ??= setTimeout(flush, 200);
  };
  return { emit, flush };
}

async function runJob(job: JobSpec, isCancelled: () => string | undefined, setHandle: (h: RunHandle) => void, ac: AbortController) {
  const started = performance.now();
  const secretValues = Object.values(job.secrets ?? {});
  const { emit, flush: flushLogs } = logEmitter(job.jobId, secretValues);
  const flush = () => flushLogs(true);
  // timeoutSec covers the whole job, source preparation included.
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    emit("system", `timeout after ${job.timeoutSec}s while preparing the source; aborting`);
    ac.abort(new Error(`timeout after ${job.timeoutSec}s while preparing the source`));
  }, job.timeoutSec * 1000);
  const jobDir = path.join(paths.jobs, job.jobId);
  const srcDir = path.join(jobDir, "src");
  const resultsDir = path.join(jobDir, "results");
  let bare: string | undefined;
  /** Which repository a sandboxed job's package cache is for: what one leaves in it, another's would run. */
  // Whose files a warm workspace or a sandbox cache holds: the project's, and only for jobs with the same secrets,
  // since what a job writes there may hold them.
  const withSecrets = Object.keys(job.secrets ?? {}).sort().join(",");
  const keptFor = (project: string) => (withSecrets ? `${project}-${crypto.createHash("sha256").update(withSecrets).digest("hex").slice(0, 8)}` : project);
  let identity = keptFor("none");
  let lease: Lease | undefined;
  let ok = false;
  let cutShort = true; // until the steps finish on their own
  let final: W2C;
  let prepMs: number | undefined;
  let checkout: string | undefined;
  // A render's output is its frames folder; other jobs keep files from the checkout and the results.
  const keptRoots = () => (job.plugin ? [{ dir: outDir, prefix: "" }] : [...(checkout ? [{ dir: checkout, prefix: "" }] : []), { dir: resultsDir, prefix: "results/" }]);
  let sameBefore: ReturnType<typeof noteFiles> | undefined;
  let sceneDir: string | undefined;
  /** Folders of input files this job uses, a plugin's own among them. */
  const heldInputs: string[] = [];
  let assetStats: { fetched: number; fetchedBytes: number; cached: number; cachedBytes: number; streamedBytes?: number; localBytes?: number } | undefined;
  // Streamed inputs: where the program reads each (a path or a local URL), and what reading them cost.
  const streamed = new Map<string, string>();
  let streamGrant: { bytes: () => number; end: () => void } | undefined;
  let streamLocal = 0;
  let watch: OutputWatch | undefined;
  let joinAgain: ((extra: string[]) => string) | undefined;
  let iso: Awaited<ReturnType<typeof isolateJob>> | undefined;
  let plugin: ReturnType<typeof defs.plugins.get>;
  const outDir = path.join(jobDir, "out");
  /** Its sandbox's own files, beside the job folder and not in it: the job can write everything in there. */
  const sandboxDir = `${jobDir}.sandbox`;
  // The job's temp folder, in the work folder (job-tmp.ts).
  const jobTmp = jobTmpDir(paths.jobTmp, job.jobId);
  send({ type: "job_started", jobId: job.jobId });
  try {
    for (const d of [paths.repos, paths.jobs, paths.cache]) fs.mkdirSync(d, { recursive: true });
    for (const d of [jobDir, sandboxDir]) await removeTree(d);
    fs.mkdirSync(resultsDir, { recursive: true });
    await makeJobTmp(jobTmp);
    if (jobTmp.note) emit("system", jobTmp.note);
    if (job.plugin) {
      // Checked before anything is fetched: the same plugin as the coordinator's, and the install it chose.
      if (job.plugin.def) {
        // A plugin the repository brought (the coordinator checked the owner approved it): fetched like input files.
        const d = await assetCache.prepare(job.plugin.def, apiFetch, { signal: ac.signal });
        heldInputs.push(d.dir);
        // Every file of the folder is in its hash, or it doesn't run: a cached or older manifest is checked too.
        const extra = d.files.find((f) => skippedPath(safeRelative(f.path) ?? f.path));
        if (extra) throw new MachineError(`the plugin folder sent has ${extra.path}, which its hash leaves out: refused`);
        plugin = loadDefinitions([d.dir]).plugins.get(job.plugin.name);
        if (!plugin) throw new MachineError(`the plugin folder sent has no plugin ${job.plugin.name}`);
      } else plugin = defs.plugins.get(job.plugin.name);
      if (!plugin) throw new MachineError(`this worker has no plugin ${job.plugin.name} (definitions: ${[...defs.plugins.keys()].join(", ") || "none"})`);
      if (plugin.hash !== job.plugin.hash) throw new MachineError(`plugin ${plugin.name} differs here (${shortHash(plugin.hash)}, coordinator ${shortHash(job.plugin.hash)}): update this worker`);
      // A tool the machine's helper provides is the coordinator's to vouch for: it asks the helper itself.
      const viaHelper = !job.plugin.stage && !!defs.tools.get(plugin.tool)?.helper && job.plugin.install.path.startsWith("helper:");
      const inst = viaHelper || tools.find((t) => t.path === job.plugin!.install.path && t.fingerprint === job.plugin!.install.fingerprint);
      if (!inst) throw new MachineError(`${job.plugin.install.name} (${job.plugin.install.path}) is not installed here any more`);
    }
    if (job.source.kind === "none" || job.app) {
      checkout = path.join(jobDir, "work");
      fs.mkdirSync(checkout, { recursive: true });
    } else if (job.source.kind === "assets") {
      // Input files: fetched by hash into the cache, laid out once per set of files.
      let only = job.plugin?.split === "files" && plugin?.split?.inputs === "piece" ? [...(job.shard?.items ?? []), ...Object.entries(plugin!.params).filter(([, p]) => p.type === "file").map(([k]) => job.plugin!.params[k]).filter(Boolean)] : undefined;
      // Big inputs the plugin streams: read where they are, not copied first; a sandboxed job gets a copy.
      const toStream = plugin && !job.sandbox ? streamedInputs(plugin, job) : [];
      if (toStream.length) {
        const all = await assetCache.manifest(job.source.manifest, apiFetch, ac.signal);
        const big = all.filter((e) => toStream.includes(safeRelative(e.path) ?? e.path) && e.size >= STREAM_MIN_BYTES);
        if (big.length) {
          const grant = streams.open(ac.signal);
          ac.signal.addEventListener("abort", grant.end, { once: true });
          streamGrant = grant;
          for (const e of big) {
            const where = await streams.where(grant.token, e.sha256, e.size, e.path);
            streamed.set(safeRelative(e.path) ?? e.path, where);
            if (!where.startsWith("http:")) streamLocal += e.size;
          }
          const skip = new Set(streamed.keys());
          only = (only ?? all.map((e) => safeRelative(e.path) ?? e.path)).filter((p) => !skip.has(safeRelative(p) ?? p));
          emit("system", `streamed, not copied: ${big.map((e) => `${e.path} (${mbs(e.size)}${streamed.get(safeRelative(e.path) ?? e.path)!.startsWith("http:") ? ", the parts read" : ", from the coordinator's store on this machine"})`).join(", ")}`);
        }
      }
      const a = await assetCache.prepare(job.source.manifest, apiFetch, { signal: ac.signal, log: (l) => emit("system", l), only, ...(plugin?.ownFolder ? { into: path.join(jobDir, "in") } : {}) });
      sceneDir = a.dir;
      heldInputs.push(a.dir);
      assetStats = { fetched: a.fetched, fetchedBytes: a.fetchedBytes, cached: a.cached, cachedBytes: a.cachedBytes };
      emit("system", `assets: ${a.fetched} file(s) fetched (${mbs(a.fetchedBytes)}), ${a.cached} already here (${mbs(a.cachedBytes)})`);
      checkout = a.dir;
    } else {
      const repo = sanitizeRepoName(job.repoName);
      const src = await ensureSource(paths.repos, repo, job.source, { baseUrl, token }, (l) => emit("system", l), ac.signal);
      identity = keptFor(await repoIdentity(job, src.bare, src.sha));
      bare = src.bare;
      fs.writeFileSync(path.join(bare, LAST_USED), "");
      // keepOnFailure: a fresh checkout under the job folder, so a failed one can be kept as it was.
      // Sandboxed jobs never share a warm workspace: nothing they leave behind reaches a later job.
      const conf = job.source.kind === "bundle" ? PUSHED : undefined;
      const useWarm = warm && !job.keepOnFailure && !job.sandbox;
      lease = useWarm
        ? await workspaces.acquire(bare, repo, src.sha, {
            clean: job.clean,
            conf,
            project: identity,
            signal: ac.signal,
            log: (l) => emit("system", l),
          })
        : undefined;
      if (!lease) {
        await addWorktree(bare, srcDir, src.sha, ac.signal, conf);
        emit("system", `checked out ${src.sha.slice(0, 12)} into ${srcDir}`);
      }
      checkout = lease?.dir ?? srcDir;
    }
    const sandboxCache = path.join(paths.cache, "sandboxed", `${sanitizeRepoName(job.repoName)}-${identity}`);
    prepMs = performance.now() - started;
    const cwd = job.cwd ? path.join(checkout!, job.cwd) : checkout!;
    if (!fs.existsSync(cwd)) throw new Error(`cwd ${job.cwd} does not exist in the repo`);
    if (!realInside(checkout!, cwd)) throw new Error("cwd escapes the repo");
    const nodeReuse = !!lease && cfg.dotnetNodeReuse !== false;
    // A PATH or DOTNET_ROOT that the job sets itself stays.
    const sdk = job.plugin || Object.keys(job.env).some((k) => /^(PATH|DOTNET_ROOT)$/i.test(k))
      ? undefined
      : chooseInstall(caps.find((c) => c.type === "dotnet")?.installs ?? [], { dir: cwd, root: checkout!, ...(job.type === "dotnet" ? { dotnetJob: true, version: job.version } : {}) });
    if (sdk) emit("system", `using .NET from ${sdk.install.root} (${sdk.why})`);
    let steps: Step[];
    let shotArgv: string[] | undefined;
    if (job.plugin && plugin && !job.plugin.stage && defs.tools.get(plugin.tool)?.helper) {
      // A tool this machine's helper provides: the helper starts the program, as the signed-in user (below).
      if (job.sandbox) throw new Error(`${plugin.name} can't run sandboxed: this machine's helper starts the program outside the sandbox, as the signed-in user`);
      const tmp = jobTmp.dir;
      fs.mkdirSync(outDir, { recursive: true });
      const vars = pluginVars(plugin, job, { inputsDir: job.source.kind === "none" ? undefined : checkout, outDir, tmp, sharedFolders: cfg.sharedFolders, streamed });
      shotArgv = pluginArgs(plugin, job, vars);
      steps = [];
      emit("system", `${plugin.name} through this machine's helper (${job.plugin.install.name})`);
    } else if (job.plugin && plugin && defs.tools.get(plugin.tool)?.service) {
      // A plugin on a service tool: no program; the worker sends the request itself (below).
      fs.mkdirSync(outDir, { recursive: true });
      steps = [];
      emit("system", `${plugin.name} on ${job.plugin.install.name} (${job.plugin.install.path})`);
    } else if (job.plugin && plugin) {
      const tmp = jobTmp.dir;
      fs.mkdirSync(outDir, { recursive: true });
      const vars = pluginVars(plugin, job, { inputsDir: job.source.kind === "none" ? undefined : checkout, outDir, tmp, sharedFolders: cfg.sharedFolders, streamed });
      const exe = job.plugin.install.path;
      const stage = job.plugin.stage;
      watch = new OutputWatch(stage ? { ...plugin, progress: undefined, failures: stage === "join" ? plugin.failures : [] } : plugin);
      if (!stage && plugin.split?.each && job.shard?.items?.length) {
        // split.each: the command once per item, one step each.
        watch.each = true;
        const runs = eachVars(vars, job);
        steps = runs.map((v, i) => ({ name: `${plugin!.name} ${i + 1}/${runs.length} ${String(v.item).slice(0, 80)}`, cmd: programArgs(exe, pluginArgs(plugin!, job, v)).flat().map(q).join(" ") }));
      } else steps = [{ name: stage ? `${plugin.name} ${stage}` : plugin.name, cmd: programArgs(exe, pluginArgs(plugin, job, vars)).flat().map(q).join(" ") }];
      // The file's description after a length or check step (what the result must keep). Not after a scene
      // measure: FFmpeg's own output there describes the input already.
      const L = stage === "length" ? lengthDef(plugin, job.plugin.params) : stage === "check" ? lengthDef(plugin) : undefined;
      if (L?.describe && !(L as { scene?: true }).scene) steps.push({ name: `${plugin.name} ${stage} describe`, cmd: [q(exe), ...expand(L.describe, vars, job.plugin.split).map(q)].join(" ") });
      // The seam check: each seam's window and the middles of the pieces beside it, scored against the input.
      const S = plugin.join?.seams;
      if (stage === "check" && S && job.plugin.seams) {
        const want = S.tool ?? plugin.tool;
        const own = tools.filter((t) => t.tool === want).sort((a, b) => Number(!!b.preferred) - Number(!!a.preferred))[0];
        // This machine's own install of the scoring tool, or the check's own when they are one tool.
        const ff = own?.path ?? (want === (plugin.split?.length?.tool ?? plugin.tool) ? job.plugin.install.path : undefined);
        if (!ff) emit("system", `seams not scored: no ${want} on this machine`);
        const C = job.plugin.seams.compare;
        const wholeDir = path.join(tmp, "whole");
        if (ff && C) fs.mkdirSync(wholeDir, { recursive: true });
        if (ff)
          seamWindows(job.plugin.seams, S.most).forEach((at, i) => {
            const v = seamVars(vars, Math.max(0, at - S.window / 2), S.window, job.plugin!.seams!.fps);
            steps.push({ name: `${plugin!.name} check seam@${at}`, cmd: [q(ff), ...expand(S.args, v, job.plugin!.split).map(q)].join(" ") });
            if (!C) return;
            // compare: the same seconds encoded whole with the pieces' encoder, then scored the same way.
            const w = wholeAround(plugin!, job, vars, at, i, wholeDir);
            steps.push({ name: `${plugin!.name} check whole@${at}`, cmd: [q(C.install.path), ...w.args.map(q)].join(" ") });
            steps.push({ name: `${plugin!.name} check whole-seam@${at}`, cmd: [q(ff), ...expand(S.args, w.score, job.plugin!.split).map(q)].join(" ") });
          });
      }
      // join.retry: when the join fails like this, once more with these arguments before the output.
      if (stage === "join") joinAgain = (extra) => programArgs(exe, pluginArgs(plugin!, job, vars).flatMap((a, i, all) => (i === all.length - 1 ? [...extra, a] : [a]))).flat().map(q).join(" ");
      const shown = Object.entries(job.plugin.params).map(([k, v]) => `${k}=${v}`).join(" ");
      emit("system", `${plugin.name}${stage ? ` (${stage})` : ""} with ${job.plugin.install.name} (${exe})${shown ? `: ${shown}` : ""}`);
    } else if (job.app || job.type === "agent") steps = []; // the helper opens the app; isolateJob plans the agent's steps
    else steps = planSteps(job, cwd, resultsDir, checkout!, { nodeReuse, adapters: defs.adapters, tools: caps.find((c) => c.type === job.type)?.tools, vars: { ...cacheVars(job.sandbox ? sandboxCache : paths.cache), ...toolAdapterVars(defs.adapters.get(job.type), tools), ...(job.sandbox && sbKind === "seatbelt" ? { seatbelt: true } : {}) } });
    if (job.sandbox || job.type === "agent") fs.mkdirSync(sandboxDir);
    iso = job.sandbox || job.type === "agent"
      ? await isolateJob({ job, steps, cwd, checkout: checkout!, jobDir, scratch: sandboxDir, tmp: jobTmp.dir, resultsDir, cache: sandboxCache, kind: sbKind, agents: agentProbe.agents, hidden: [configFile, paths.config], readable: [process.execPath, ...(sdk ? [sdk.install.root] : []), ...((d) => (d ? [d] : []))((defs.adapters.get(job.type) as { dir?: string } | undefined)?.dir), ...(plugin?.dir ? [plugin.dir] : []), ...sharedUsed(job, cfg.sharedFolders)], private: [paths.home, paths.work], repos: paths.repos, homeExtra: cfg.sandboxReadable, emit })
      : undefined;
    if (iso) {
      steps = iso.steps;
      secretValues.push(...iso.secrets);
    }
    peaks.set(job.jobId, { ram0: memUsedMB(), vram0: gpuMemUsed(), ram: memUsedMB(), vram: gpuMemUsed() });
    if (isCancelled()) throw new Error(`cancelled: ${isCancelled()}`);
    ac.signal.throwIfAborted();
    // From here the step runner enforces what is left of the budget.
    clearTimeout(deadline);
    const left = Math.max(1, job.timeoutSec - Math.floor((performance.now() - started) / 1000));
    let stepsStarted = 0;
    const onStep = (step: string) => {
      iso?.onStep(step);
      const tag = keepOutput ? / (describe|(?:whole-)?seam@[\d.]+)$/.exec(step) : null;
      if (tag) measured += mark(tag[1]);
      if (watch?.each) {
        watch.runs = stepsStarted++;
        watch.item = step.replace(/^\S+ \d+\/\d+ /, "");
        frameProgress();
      }
      // Live progress is optional: only for coordinators that declared it, and never queued for later.
      if (coordinatorFeatures.has("jobProgress") && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "job_progress", jobId: job.jobId, step } satisfies W2C));
    };
    const total = job.shard ? shardLength(job.shard) : 0;
    let lastSent = 0;
    let sentDone = -1;
    const frameProgress = (force = false) => {
      const done = watch!.done;
      if (done === sentDone || (!force && Date.now() - lastSent < 1000)) return;
      if (!coordinatorFeatures.has("jobProgress") || ws?.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: "job_progress", jobId: job.jobId, step: plugin?.name ?? "run", done, total } satisfies W2C));
      lastSent = Date.now();
      sentDone = done;
    };
    // A length or check step's output is read whole when it ends.
    let measured = "";
    // A plugin with a note is read for its note line when it ends.
    const keepOutput = job.plugin?.stage === "length" || job.plugin?.stage === "check" || job.plugin?.stage === "join" || (!!job.plugin && !job.plugin.stage && !!plugin?.note);
    const onOutput = watch
      ? (d: string, from?: "stdout" | "stderr") => {
          if (keepOutput && measured.length < 32_000_000) measured += d;
          watch!.feed(d, from);
          frameProgress();
        }
      : undefined;
    const ownEnv = { ...(job.plugin ? toolEnv(plugin ? defs.tools.get(plugin.tool) : undefined, pluginEnv(job, outDir, cfg.jobEnv?.pass), job.plugin.install.path) : jobEnv(iso ? sandboxCache : paths.cache, job, { nodeReuse, pass: cfg.jobEnv?.pass, adapters: defs.adapters })), ...job.secrets, ...tmpEnv(jobTmp.dir), ...iso?.env };
    const env = sdk ? withInstall(ownEnv, sdk.install) : ownEnv;
    const svc = job.plugin && plugin ? defs.tools.get(plugin.tool)?.service : undefined;
    const progress = (done: number, total: number) =>
      coordinatorFeatures.has("jobProgress") && ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "job_progress", jobId: job.jobId, step: plugin!.name, done, total } satisfies W2C));
    // A sandboxed job that hit a dead end (deadEnd in sandbox.ts) is stopped at once, not left to its timeout.
    let handle: { cancel: (why: string) => void } | undefined;
    let stopped = false;
    const stopIfStuck = () => {
      const why = iso?.deadEnd();
      if (!why || stopped) return;
      stopped = true;
      emit("system", `stopping: ${why}`);
      // Once the handle exists (output comes only after it does).
      setImmediate(() => handle?.cancel(why));
    };
    if (job.same) sameBefore = noteFiles(keptRoots(), job.same);
    const ownBefore = plugin?.ownFolder && sceneDir ? noteFiles([{ dir: sceneDir, prefix: "" }], ["**"]) : undefined;
    const h = job.app
      ? appHandle({
          leftSec: left,
          outer: ac.signal,
          ask: async (signal) => {
            const r = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(job.jobId)}/app`, { method: "POST", signal, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: "{}" });
            return r.status === 200 ? ((await r.json()) as { status?: "passed" | "failed" | "cancelled"; why?: string }) : {};
          },
        })
      : shotArgv
      ? helperShotHandle({
          job,
          argv: shotArgv,
          inputsDir: job.source.kind === "none" ? undefined : checkout,
          leftSec: left,
          emit,
          outer: ac.signal,
          ask: async (body, signal) => {
            const r = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(job.jobId)}/screenshot`, { method: "POST", signal, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: JSON.stringify(body) });
            if (r.status !== 200) return { ok: false, error: `the coordinator: HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 300)}` };
            return (await r.json()) as { ok: boolean; png?: string; error?: string };
          },
        })
      : svc ? serviceHandle({ job, plugin: plugin!, svc, outDir, leftSec: left, emit, outer: ac.signal, progress }) : runSteps({ job: { ...job, timeoutSec: left }, steps, cwd, root: checkout, env, resultsDir, results: job.plugin ? undefined : defs.adapters.get(job.type)?.results, reportDirs: job.plugin ? undefined : () => adapterReportDirs(defs.adapters.get(job.type), cwd), emit, onStep, onOutput: iso ? (d, from) => (iso!.see(d), stopIfStuck(), onOutput?.(d, from)) : onOutput });
    setHandle(h);
    handle = h;
    if (isCancelled()) h.cancel(isCancelled()!);
    let result = await h.done;
    // It hit something its sandbox won't allow (and would only have waited out its timeout): a failure, saying why.
    const stuck = iso?.deadEnd();
    if (stuck && result.status !== "passed") {
      result.status = "failed";
      result.summary.note = `${result.summary.note ? `${result.summary.note}; ` : ""}${stuck}`;
    }
    const again = joinAgain && result.status === "failed" && !isCancelled() ? plugin?.join?.retry?.find((r) => defRegex(r.match, "m").test(measured)) : undefined;
    if (again) {
      emit("system", `the join failed (${defRegex(again.match, "m").exec(measured)![0].slice(0, 200)}): once more with ${again.add.join(" ")}`);
      const left2 = Math.max(1, job.timeoutSec - Math.floor((performance.now() - started) / 1000));
      measured = "";
      const h2 = runSteps({ job: { ...job, timeoutSec: left2 }, steps: [{ name: `${plugin!.name} join (again)`, cmd: joinAgain!(again.add) }], cwd, env, resultsDir, emit, onStep, onOutput });
      setHandle(h2);
      result = await h2.done;
      if (result.status === "passed") result.summary.note = `${result.summary.note ? `${result.summary.note}; ` : ""}joined with ${again.add.join(" ")}${again.why ? ` (${again.why})` : ""}`;
    }
    if (watch && plugin) {
      if (!svc) {
        judge(plugin, job, watch, result, measured);
        frameProgress(true);
      }
      if (plugin.tally && !job.plugin!.stage) {
        const t = readTally(plugin, outDir);
        if (t) result.summary.tally = t;
        else emit("system", `no ${path.basename(plugin.tally.json)} to count (${plugin.tally.json})`);
      }
      const inst = job.plugin!.install;
      result.summary.ran = { install: inst.name, path: inst.path, ...(inst.fingerprint ? { fingerprint: inst.fingerprint } : {}) };
      if (result.summary.retryElsewhere && job.plugin!.gpu) {
        const g = gpuMon.current();
        if (g.length) result.summary.note = `${result.summary.note ?? ""}${result.summary.note ? "; " : ""}GPU memory now: ${g.map((x) => `${x.name} ${x.memUsedMB} of ${x.memTotalMB} MB in use`).join(", ")}`;
      }
    }
    const notKept = ownBefore && leftBehind([{ dir: sceneDir!, prefix: "" }], ownBefore, outDir);
    if (notKept) result.summary.note = [result.summary.note, notKept].filter(Boolean).join("; ");
    await iso?.finish(result);
    const pk = peaks.get(job.jobId);
    if (pk) result.summary.peak = { ramMB: Math.max(0, pk.ram - pk.ram0), ...(pk.job ? { jobMB: pk.job } : {}), ...(gpuMon.current().length ? { vramMB: Math.max(0, pk.vram - pk.vram0) } : {}) };
    if (assetStats) result.summary.assets = { ...assetStats, ...(streamGrant ? { streamedBytes: streamGrant.bytes() } : {}), ...(streamLocal ? { localBytes: streamLocal } : {}) };
    streamGrant?.end();
    memoryWatch.checkKills();
    const mem = memoryEnds.get(job.jobId);
    if (mem && result.status !== "passed" && !isCancelled() && !shuttingDown) result = outOfMemory(result, cfg!.workerId, mem);
    flush();
    ok = result.status === "passed";
    cutShort = result.status === "cancelled" || result.status === "timeout";
    final =
      shuttingDown && result.status === "cancelled"
        ? { type: "job_rejected", jobId: job.jobId, reason: "worker shut down mid-job" }
        : {
            type: "job_done",
            jobId: job.jobId,
            ...result,
            summary: { ...result.summary, timings: { prepMs: Math.round(prepMs ?? 0) }, workspace: lease?.kind ?? "fresh" },
          };
  } catch (e: any) {
    await iso?.finish().catch(() => undefined);
    const cancelled = isCancelled();
    if (!timedOut) emit("system", `${cancelled ? "cancelled" : "error"}: ${e.message}`);
    peaks.delete(job.jobId);
    flush();
    final = shuttingDown
      ? { type: "job_rejected", jobId: job.jobId, reason: "worker shut down mid-job" }
      : {
          type: "job_done",
          jobId: job.jobId,
          status: cancelled ? "cancelled" : timedOut ? "timeout" : "error",
          exitCode: null,
          durationMs: Math.round(performance.now() - started),
          summary: {
            failures: [],
            errors: [String(e.message).slice(0, 1000)],
            steps: [],
            timings: { prepMs: Math.round(prepMs ?? performance.now() - started) },
            ...(e instanceof MachineError ? { retryElsewhere: e.message } : {}),
          },
        };
  }
  clearTimeout(deadline);
  // Before the workspace is another job's, and before the result: nothing after it is in the job's log.
  await endJob(job.jobId, (l) => emit("system", l)).catch((e) => log(`${job.jobId}: what it left running: ${e.message}`));
  if (job.same && sameBefore && final.type === "job_done" && final.status === "passed") {
    try {
      final = { ...final, summary: { ...final.summary, same: await hashFiles(keptRoots(), job.same, sameBefore) } };
    } catch (e: any) {
      ok = false;
      emit("system", `error: ${e.message}`);
      final = { ...final, status: "error", summary: { ...final.summary, errors: [e.message, ...(final.summary.errors ?? [])] } };
    }
  }
  flush();
  // A job that ran out of space says so, not a generic error.
  if (final.type === "job_done" && final.status !== "passed" && final.status !== "cancelled") {
    const free = diskFreeMB(paths.work);
    const said = [...(final.summary.errors ?? []), ...(final.summary.failures ?? []).map((f: any) => `${f.name ?? ""} ${f.message ?? ""}`)].join("\n");
    if (free < 256 || /ENOSPC|No space left on device|not enough space on the disk/i.test(said)) {
      const why = `the work folder on ${cfg.workerId} ran out of space (${free} MB free now in ${paths.work})`;
      emit("system", why);
      flush();
      final = { ...final, summary: { ...final.summary, errors: [why, ...(final.summary.errors ?? [])] } };
    }
  }
  // keepOnFailure: keep the failed checkout a day (maintenance removes it then, or sooner beyond 20 kept).
  const keep = !ok && !!job.keepOnFailure && final.type === "job_done" && final.status !== "cancelled" && fs.existsSync(srcDir);
  if (keep && final.type === "job_done") {
    const until = new Date(Date.now() + KEEP_MS).toISOString();
    try {
      writeFresh(path.join(jobDir, KEEP_MARKER), until);
      final = { ...final, summary: { ...final.summary, kept: { dir: srcDir, until } } };
    } catch (e: any) {
      log(`could not mark ${jobDir} to keep: ${e.message}`);
    }
  }
  peaks.delete(job.jobId);
  memoryEnds.delete(job.jobId);
  // Free the slot *before* reporting: the coordinator hands out the next job as soon as the result arrives.
  running.delete(job.jobId);
  if (secretValues.length) final = new Redactor(secretValues).deep(final);
  if (final.type === "job_done") sendResult(job.jobId, final);
  else send(final);
  const withArtifacts = final.type === "job_done" && !!job.artifacts?.length;
  if (!withArtifacts) lease?.release(cutShort);
  // Artifacts, then clean up, in the background: the verdict is out, and the slot is free (the workspace stays
  // leased until the files are packed, so the next job of the repo takes another slot or a fresh checkout).
  afterJob.add(job.jobId);
  void (async () => {
    if (withArtifacts) {
      try {
        // Tests: hold off, to see the verdict arrive while artifacts are still "uploading".
        const delay = Number(process.env.MAISON_ARTIFACT_DELAY_MS) || 0;
        if (delay) await new Promise((r) => setTimeout(r, delay));
        const r = await uploadArtifacts({ jobId: job.jobId, tmp: sandboxDir, globs: job.artifacts!, roots: keptRoots(), maxMB: job.artifactMaxMB ?? 500, post: (b) => postArtifacts(job.jobId, b, job.attempt), log: (l) => log(`${job.jobId} ${l}`), redact: new Redactor(secretValues.map((v) => Buffer.from(v).toString("latin1"))) });
        log(`${job.jobId} artifacts: ${r.status}: ${r.message}`);
      } catch (e: any) {
        log(`${job.jobId} artifacts failed: ${e.message}`);
      } finally {
        lease?.release(cutShort);
      }
    }
    try {
      await removeTree(sandboxDir);
      if (keep) log(`keeping ${srcDir} until ${new Date(Date.now() + KEEP_MS).toISOString()}`);
      else if (!ok && cfg!.keepFailedJobDirs) log(`keeping ${jobDir}`);
      else if (bare && !lease && !sceneDir) await removeWorktree(bare, srcDir).then(() => removeTree(jobDir));
      else await removeTree(jobDir);
      // The temp folder goes with the job folder, and stays when the job folder is kept.
      if (!keep && (ok || !cfg!.keepFailedJobDirs)) await removeJobTmp(jobTmp);
    } catch (e: any) {
      log(`cleanup of ${jobDir} failed: ${e.message}`);
    } finally {
      for (const d of heldInputs) assetCache.release(d); // (its outputs may have come from there)
      afterJob.delete(job.jobId);
    }
  })();
}

const mbs = (b: number) => `${(b / 1048576).toFixed(1)} MB`;

/** GET from the coordinator (asset manifests and files). */
function apiFetch(p: string, signal?: AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}${p}`, { headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal });
}

/** A failure of this machine, not of the job: the coordinator moves the job to another worker. */
class MachineError extends Error {}

/** POST a job's artifacts (a stream) or why there are none (JSON) to the coordinator. */
async function postArtifacts(jobId: string, b: { json: unknown } | { stream: AsyncIterable<Buffer>; headers: Record<string, string> }, attempt?: number) {
  // Who sends them, and for which attempt: kept even when they overtake the job's result.
  const auth: Record<string, string> = { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-maison-worker": cfg!.workerId, ...(attempt ? { "x-maison-attempt": String(attempt) } : {}) };
  const init: any =
    "json" in b
      ? { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b.json) }
      : { method: "POST", headers: { ...auth, "content-type": "application/octet-stream", ...b.headers }, body: b.stream, duplex: "half" };
  const r = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(jobId)}/artifacts`, init);
  return { ok: r.ok, status: r.status, text: await r.text() };
}

const shutdown = (sig: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  heartbeat(); // tell the coordinator first, so requeued jobs aren't offered back to us
  log(`${sig}: cancelling ${running.size} job(s)${afterJob.size ? `, sending the files of ${afterJob.size} finished one(s)` : ""} and exiting`);
  const least = performance.now() + (running.size ? 3000 : 100);
  // Files still on their way get 15 s: the system ends a service that takes longer than 20.
  const most = performance.now() + 15_000;
  for (const r of running.values()) r.cancel("worker shutting down");
  setInterval(() => {
    const now = performance.now();
    if (now >= most || (now >= least && !afterJob.size)) process.exit(0);
  }, 50);
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
onTaskStop(shutdown);

connect();
