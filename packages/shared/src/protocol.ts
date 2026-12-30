import { z } from "zod";
import { SameFiles } from "./same.js";
import { Hardware } from "./hardware.js";

/** Version of the worker <-> coordinator wire protocol. Bump on breaking change. */
export const PROTOCOL_VERSION = 1;

export const OsFamily = z.enum(["macos", "linux", "windows", "other"]);
export type OsFamily = z.infer<typeof OsFamily>;
/** One file of an asset manifest, as the coordinator stores it and a worker fetches it. */
export type AssetEntry = { path: string; sha256: string; size: number; mode?: number };

/** One place a toolchain is installed; `onPath`: the one a job gets when it asks for nothing. */
export const ToolchainInstall = z.object({ root: z.string(), versions: z.array(z.string()), onPath: z.literal(true).optional() });
export type ToolchainInstall = z.infer<typeof ToolchainInstall>;

export const Capability = z.object({
  /** Toolchain type, e.g. "dotnet", "node", "go", "rust", "python", "shell". */
  type: z.string(),
  /** Detected versions, e.g. dotnet SDKs ["8.0.404","10.0.100"]; empty when it is installed only outside PATH. */
  versions: z.array(z.string()).default([]),
  /** Every install, PATH's first (adapters with detect.installs; older workers send none). */
  installs: z.array(ToolchainInstall).max(50).optional(),
  /** Actions this worker can run for this type, e.g. ["build","test"]. */
  actions: z.array(z.string()).default([]),
  /** Extra detected tools, e.g. { pnpm: "9.1.0" }. */
  tools: z.record(z.string(), z.string()).default({}),
});
export type Capability = z.infer<typeof Capability>;

/** Benchmark components (see worker/src/bench.ts). */
export const Bench = z.object({
  single: z.number(),
  multi: z.number(),
  threads: z.number(),
  measuredAt: z.string(),
  /** CPU busy fraction (0..1) just before measuring. */
  busy: z.number().optional(),
  /** 1-min load average when measured (0 on Windows). */
  load1: z.number().optional(),
  /** Measured while the machine was busy; the score is likely too low. */
  loaded: z.boolean().optional(),
  /** Carried over from an earlier idle measurement because the machine was busy at startup. */
  stale: z.boolean().optional(),
});
export type Bench = z.infer<typeof Bench>;

/** One install of a tool on a worker, found and checked by the tool's definition (plugins/tools/...). */
export const ToolInstall = z.object({
  tool: z.string().max(64),
  /** tool@version, or the name the worker's config gives it. */
  name: z.string().max(100),
  path: z.string().max(1000),
  version: z.string().max(64),
  /** version plus the build identity the definition reads (hash, configuration): pieces of one job only mix equal ones. */
  fingerprint: z.string().max(300),
  preferred: z.boolean().optional(),
  /** Added by path in the worker's config. */
  custom: z.boolean().optional(),
  /** Each capability probe's verdict: ok, with details (e.g. the GPU's name), or why not. */
  caps: z.record(z.string(), z.object({ ok: z.boolean(), detail: z.string().max(300).optional() })).default({}),
  /** Facts its passed capabilities stand for, e.g. { x265: "3.6" } for ffmpeg built with libx265. */
  provides: z.record(z.string(), z.string().max(64)).optional(),
});
export type ToolInstall = z.infer<typeof ToolInstall>;

/** A GPU benchmark's result, by "tool.capability" (blender.optix, ffmpeg.h264_nvenc). Higher is faster. */
export const GpuBenchResult = z.object({
  kind: z.enum(["render", "encode", "compute"]),
  score: z.number(),
  unit: z.string().max(30),
  /** The install measured (blender@4.5.0) and the GPU the probe named, if it did. */
  install: z.string().max(200),
  /** The install's version, where the install has its own name (an install named "btbn" is FFmpeg 9.1). */
  version: z.string().max(60).optional(),
  gpu: z.string().max(200).optional(),
  measuredAt: z.string(),
});
export type GpuBenchResult = z.infer<typeof GpuBenchResult>;
export const GpuBench = z.object({
  results: z.record(z.string().max(100), GpuBenchResult),
  /** Why some benchmarks haven't run (yet): "waiting for the GPU to be idle", "placement on request". */
  note: z.string().max(300).optional(),
  /** Kinds with nothing to measure, by capability: why its probe failed ("PyTorch sees no GPU here"). */
  notRun: z.record(z.string().max(100), z.object({ kind: z.enum(["render", "encode", "compute"]), why: z.string().max(200) })).optional(),
});
export type GpuBench = z.infer<typeof GpuBench>;

export const WorkerInfo = z.object({
  workerId: z.string().min(1).max(128),
  hostname: z.string(),
  os: z.object({ family: OsFamily, version: z.string(), arch: z.string() }),
  cpuCores: z.number().int(),
  cpuModel: z.string().default(""),
  memTotalMB: z.number(),
  diskFreeMB: z.number(),
  capabilities: z.array(Capability),
  benchScore: z.number(),
  /** Components of benchScore (see worker/src/bench.ts). */
  bench: Bench.optional(),
  labels: z.array(z.string()).default([]),
  /** Facts the worker measured or probed (see facts.ts), e.g. { xcode: "16.2", docker: "true" }. */
  facts: z.record(z.string(), z.string()).optional(),
  /** CPU, virtualization, disks and memory (absent from older workers). */
  hardware: Hardware.optional(),
  /** GPU benchmarks by kind (absent without a GPU capability that has one). */
  gpuBench: GpuBench.optional(),
  maxConcurrentJobs: z.number().int().min(1).max(256),
  /** At most this many GPU jobs (renders) at once (default 1), whatever maxConcurrentJobs says. */
  maxGpuJobs: z.number().int().min(0).max(16).optional(),
  /** Hardware video encoder sessions its GPU allows at once (default 8). */
  maxEncoderSessions: z.number().int().min(0).max(64).optional(),
  /**
   * "on-request": the worker takes only jobs pinned to it, never overflow or a job only it could run (a laptop
   * someone works on). "paused": no new jobs at all, running ones finish (set from a desktop indicator).
   * Default "any".
   */
  placement: z.enum(["any", "on-request", "paused"]).optional(),
  /** Tool installs found by the definitions' probes; several installs of one tool are each listed. */
  tools: z.array(ToolInstall).max(128).optional(),
  /** Content hash of each plugin the worker has: a job names its plugin's hash, and only a worker with the same one takes it. */
  plugins: z.record(z.string(), z.string()).optional(),
  agentVersion: z.string(),
  /** Short commit the worker was built from (absent before versioned builds). */
  commit: z.string().optional(),
  /** When that commit was made (ISO): a worker ahead of the coordinator is told from one behind it. */
  committedAt: z.string().max(40).optional(),
  /** The free space it keeps in its work folder (worker.json minDiskFreeMB); a job goes only where it fits beyond it. */
  minDiskFreeMB: z.number().optional(),
  /** Folders on it a job may read a file from in place (worker:PATH), from worker.json sharedFolders. */
  sharedFolders: z.array(z.string().max(1000)).max(50).optional(),
  /** The worker whose machine this one runs on (WSL, a container, a VM): placement counts them as one machine. */
  sharesHardwareWith: z.string().max(64).optional(),
  protocolVersion: z.number().int(),
});
export type WorkerInfo = z.infer<typeof WorkerInfo>;

export const Requirements = z
  .object({
    os: OsFamily.optional().describe("Required OS family"),
    arch: z.string().optional().describe("Required CPU arch, e.g. arm64 or x64"),
    version: z
      .string()
      .optional()
      .describe("Toolchain version prefix that must be installed, e.g. '8.0' for dotnet SDK 8.0.x or '22' for node 22"),
    labels: z.array(z.string()).optional().describe("Worker must have all these labels"),
    workerId: z.string().optional().describe("Pin to a specific worker"),
    secrets: z
      .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/))
      .max(20)
      .optional()
      .describe("Names of secrets the job gets as environment variables (the owner stores them and binds each to repositories or plugins); redacted from its logs and artifacts"),
    minMemoryMB: z.number().optional().describe("Worker must have at least this much memory (MB)"),
    minDiskMB: z
      .number()
      .int()
      .min(0)
      .max(1_000_000_000)
      .optional()
      .describe("Free space the job needs in the worker's work folder (MB), beyond the worker's own margin; Maison sets it from the input files and an estimate of the outputs"),
    sandbox: z
      .boolean()
      .optional()
      .describe("Run in the sandbox: only the job's folders writable, no secrets, network only to its package registries (macOS and Linux workers)"),
    needs: z
      .array(z.string())
      .optional()
      .describe('Facts the worker must have: "name" (present), "name=value" (equal; "16" matches 16.2) or "name>=version", e.g. ["linux", "docker", "xcode>=16"]'),
  })
  .strict();
export type Requirements = z.infer<typeof Requirements>;

export const JobStatus = z.enum(["queued", "running", "passed", "failed", "error", "cancelled", "timeout"]);
export type JobStatus = z.infer<typeof JobStatus>;
export const TERMINAL_STATUSES: JobStatus[] = ["passed", "failed", "error", "cancelled", "timeout"];

/** Where a worker gets the source from. */
export const SourceSpec = z.union([
  z.object({ kind: z.literal("bundle"), bundleId: z.string(), headSha: z.string() }),
  z.object({ kind: z.literal("git"), url: z.string(), ref: z.string() }),
  /** Files sent with `maison render`: a manifest of content-addressed files, cached on each worker by hash. */
  z.object({ kind: z.literal("assets"), manifest: z.string().regex(/^[0-9a-f]{64}$/) }),
  /** No source: a plugin that needs no input files. */
  z.object({ kind: z.literal("none") }),
]);
export type SourceSpec = z.infer<typeof SourceSpec>;

/** One piece of a sharded job (see shards.ts). */
export const ShardSpec = z.object({
  index: z.number().int().min(0),
  count: z.number().int().min(1),
  start: z.number().int().optional(),
  end: z.number().int().optional(),
  items: z.array(z.string()).optional(),
  /** A segment of a file's time in seconds. */
  time: z.object({ start: z.number(), end: z.number() }).optional(),
  /** A failing piece doesn't stop the others. */
  keepGoing: z.boolean().optional(),
  valueName: z.string().max(100).optional(),
  /** A test split: list the units; or run these test units. */
  list: z.boolean().optional(),
  tests: z.boolean().optional(),
  ways: z.number().int().min(1).max(64).optional(),
});

/** A plugin job as the worker gets it: which plugin, its parameters, and the install to run. */
export const PluginJob = z.object({
  name: z.string(),
  /** Hash of the plugin folder the coordinator used; a worker with a different one refuses the job. */
  hash: z.string(),
  params: z.record(z.string(), z.string()).default({}),
  install: z.object({ name: z.string(), path: z.string(), fingerprint: z.string() }),
  gpu: z.boolean().default(false),
  split: z.enum(["range", "list", "files", "time", "none"]).default("none"),
  /**
   * A stage of a split job rather than a piece: "length" measures the input first, "join" puts the pieces'
   * outputs together, "check" measures the joined result. The install is the stage's tool's.
   */
  stage: z.enum(["length", "join", "check"]).optional(),
  /** The check's seam scoring (join.seams): every piece's [start, end] in seconds, and the frame rate if known. */
  // compare: the pieces' encoder on this machine and its parameters, to encode each seam's window whole.
  seams: z
    .object({
      pieces: z.array(z.tuple([z.number(), z.number()])).max(100_000),
      fps: z.number().positive().optional(),
      compare: z.object({ install: z.object({ name: z.string(), path: z.string(), fingerprint: z.string() }), params: z.record(z.string(), z.string()) }).optional(),
    })
    .optional(),
  /** A plugin a repository brought (approved by the owner): its folder, as an asset manifest to fetch. */
  def: z.string().optional(),
});
export type PluginJob = z.infer<typeof PluginJob>;

/** An agent task's limits: turns, tokens, minutes; dollars where the CLI counts them (Claude), credits (Copilot). */
export const AgentBudget = z
  .object({
    turns: z.number().int().positive().max(500).optional().describe("The most turns (model calls) it may take"),
    tokens: z.number().int().positive().max(100_000_000).optional().describe("The most tokens, in and out together"),
    minutes: z.number().positive().max(24 * 60).optional().describe("The most minutes it may run"),
    costUsd: z.number().positive().max(1000).optional().describe("The most dollars (Claude Code counts them)"),
    credits: z.number().positive().max(10_000).optional().describe("The most AI credits / premium requests (Copilot CLI counts them)"),
  })
  .strict();
export type AgentBudget = z.infer<typeof AgentBudget>;

/** A multi-agent workflow: the flow an agent job is a step of. The group's first job holds the task. */
export const AgentFlowStep = z
  .object({
    kind: z.enum(["compete", "pipeline"]).describe("compete: candidates side by side; pipeline: implement, test, cross-review, fix"),
    step: z.enum(["candidate", "implement", "review", "fix"]).describe("This job's part in the flow"),
    round: z.number().int().min(0).max(10).describe("Which review round (pipeline; 0 for the first change)"),
    implementer: z.string().max(40).optional().describe("pipeline: the agent that writes the change and its fixes"),
    reviewer: z.string().max(40).optional().describe("pipeline: the agent that reviews it"),
    rounds: z.number().int().min(1).max(5).optional().describe("pipeline: the most review rounds"),
  })
  .strict();
export type AgentFlowStep = z.infer<typeof AgentFlowStep>;

/** Loop protection: the chain a delegation belongs to and how deep in it. */
export const AgentChain = z
  .object({
    id: z.string().max(40).describe("The chain id, from the job that delegated (c-...)"),
    depth: z.number().int().min(0).max(100).describe("How many delegations deep this one is (0: asked by a person)"),
  })
  .strict();

export const JobSpec = z.object({
  jobId: z.string(),
  repoName: z.string(),
  source: SourceSpec,
  type: z.string(),
  action: z.string(),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  /** Subdirectory of the repo to run in. */
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).default({}),
  timeoutSec: z.number().int(),
  /** The toolchain version it asked for (--version), for a machine with several installs. */
  version: z.string().optional(),
  /** Start from a clean checkout: no build outputs or installed packages kept from earlier jobs. */
  clean: z.boolean().optional(),
  /** Globs of files to upload after the job, passed or failed, e.g. ["**\/bin/Release/**", "*.trx"]. */
  artifacts: z.array(z.string()).optional(),
  /** --same: globs of the files to hash after the job, for the coordinator to compare between the systems. */
  same: z.array(z.string()).optional(),
  /** Upload nothing when the matches total more than this (uncompressed). */
  artifactMaxMB: z.number().optional(),
  /**
   * Which attempt this is (1 the first), sent back with its artifacts: an upload that overtakes its own result
   * is kept, one from an attempt that was moved to another worker is not.
   */
  attempt: z.number().int().optional(),
  /** Run in a fresh checkout and keep it (a day at most) when the job fails. */
  keepOnFailure: z.boolean().optional(),
  /** This job is one piece of a sharded group. */
  shard: ShardSpec.optional(),
  /** Run only these test units (classes, files or packages, as a split run's pieces). An older worker runs everything. */
  only: z.array(z.string().max(1000)).max(100).optional(),
  /** type "plugin". */
  plugin: PluginJob.optional(),
  /** Secrets the job named and the owner bound to it: environment variables, redacted from all its output. */
  secrets: z.record(z.string(), z.string()).optional(),
  /** Run sandboxed: the hosts it may reach through the worker's egress proxy. */
  sandbox: z.object({ allowHosts: z.array(z.string()).max(200) }).optional(),
  /** type "app": the machine's helper keeps an app open; the worker holds the job for as long as it is. */
  app: z.boolean().optional(),
  /** type "agent": which agent, what to do, and its limits. */
  agent: z
    .object({
      name: z.string().max(40),
      mode: z.enum(["patch", "ask", "review"]),
      task: z.string().max(20_000),
      maxTurns: z.number().int().positive().max(200).optional(),
      /** Run this command afterwards on the patched copy (e.g. "npm test"); its result is the job's. */
      test: z.string().max(1000).optional(),
      /** review: the change to review (a unified diff). */
      diff: z.string().max(2_000_000).optional(),
      model: z.string().max(100).optional(),
      budget: AgentBudget.optional(),
      /** Loop protection: the chain this delegation belongs to and how deep in it. */
      chain: AgentChain.optional(),
      /** patch with a diff (a pipeline's fix step): the diff is applied first, and the result includes it. */
      flow: AgentFlowStep.optional(),
    })
    .optional(),
});
export type JobSpec = z.infer<typeof JobSpec>;

export const TestCounts = z.object({
  total: z.number(),
  passed: z.number(),
  failed: z.number(),
  skipped: z.number(),
});
export type TestCounts = z.infer<typeof TestCounts>;

/**
 * A local OpenAI-compatible model server on a worker (LM Studio, Ollama, llama.cpp, vLLM...).
 * `url` is as the worker reaches it (often 127.0.0.1); the coordinator substitutes the worker's address.
 */
/** One model a server lists, with what the engine reports about it. */
export const LlmModelInfo = z.object({
  id: z.string().max(300),
  /** Loaded now. Absent: the engine doesn't say. */
  loaded: z.boolean().optional(),
  contextLength: z.number().int().positive().optional(),
  tools: z.boolean().optional(),
  vision: z.boolean().optional(),
  embeddings: z.boolean().optional(),
});
export type LlmModelInfo = z.infer<typeof LlmModelInfo>;

export const LlmServer = z.object({
  /** The server's name on its worker ("ollama", or the owner's name), what relay requests address. Absent: an older worker (no relay). */
  id: z.string().max(64).optional(),
  /** Its engine profile. */
  engine: z.string().max(64).optional(),
  /** Every listed model with its metadata and loaded state; `models` keeps the plain ids for older coordinators. */
  entries: z.array(LlmModelInfo).max(60).optional(),
  /** The paths under the API root its profile lets Maison relay. */
  relay: z.array(z.string().max(40)).max(10).optional(),
  /** Base URL ending in the API root, e.g. http://127.0.0.1:10100/inference/v1 */
  url: z.string().max(300),
  /** Model ids the server lists (GET /models). */
  models: z.array(z.string().max(300)).max(60),
  /** The model pinned for this server in the worker's config, when the server lists it. Only this one is ever requested. */
  model: z.string().max(300).optional(),
  /**
   * A model is loaded now: the server's processes hold GPU memory (measured per process by the worker). Maison
   * only ever sends requests to a server with a model loaded, because a request to an idle server makes it load one,
   * which can take the whole GPU from the owner. Absent: not known (no per-process GPU data), treated as not loaded.
   */
  loaded: z.boolean().optional(),
  /** GPU memory the server's processes hold, MB (when known). */
  gpuMemMB: z.number().optional(),
});
export type LlmServer = z.infer<typeof LlmServer>;

/** MB used by a worker's caches, warm clones, workspaces and job folders, and when it was measured. */
export const DiskUsage = z.object({
  cacheMB: z.number(),
  reposMB: z.number(),
  workspacesMB: z.number(),
  jobsMB: z.number(),
  /** Render inputs: cached by hash, and laid out in folders. */
  assetsMB: z.number().optional(),
  measuredAt: z.string(),
});
export type DiskUsage = z.infer<typeof DiskUsage>;

/** One GPU's load, measured for the whole machine: whatever is using it, ours or not (games, model servers). */
export const GpuState = z.object({
  index: z.number().int().optional(),
  name: z.string().max(200),
  utilPct: z.number(),
  memUsedMB: z.number(),
  memTotalMB: z.number(),
  /** Video encoder sessions open (NVENC). */
  encSessions: z.number().optional(),
  /** Whose GPU (absent: NVIDIA, from nvidia-smi, as before) and where the reading came from. */
  vendor: z.string().max(20).optional(),
  integrated: z.boolean().optional(),
  source: z.string().max(40).optional(),
});
export type GpuState = z.infer<typeof GpuState>;

export const JobSummary = z.object({
  tests: TestCounts.optional(),
  /** Where the time went on the worker; build/test time comes from `steps`. */
  timings: z.object({ prepMs: z.number().optional() }).optional(),
  /**
   * id: the test among `outcomes`. history: what the coordinator knows of that test (testhistory.ts); commit: where it
   * last passed or failed; suspects: how many commits (uncommitted changes are one more) may have broken it.
   */
  failures: z.array(z.object({ name: z.string(), message: z.string().optional(), location: z.string().optional(), id: z.string().optional(), history: z.object({ state: z.enum(["new", "before", "unsteady", "machines"]), text: z.string(), commit: z.string().optional(), suspects: z.number().optional() }).optional() })).default([]),
  /**
   * The tests that passed and failed, by id (testparse.ts), from a report or read off the output (then not surely all).
   * One in both lists passed when its runner tried it again. The coordinator puts them in the history, not in the job.
   */
  outcomes: z.object({ from: z.enum(["report", "output"]), passed: z.array(z.string()).max(20_000), failed: z.array(z.string()).max(20_000) }).optional(),
  errors: z.array(z.string()).default([]),
  /** Last lines of output, included when the job failed and nothing better was parsed. */
  tail: z.array(z.string()).optional(),
  steps: z.array(z.object({ name: z.string(), exitCode: z.number().nullable(), durationMs: z.number() })).default([]),
  note: z.string().optional(),
  /** Where it ran: a reused workspace (build outputs kept), a cleaned one, or a fresh checkout. */
  workspace: z.enum(["warm", "clean", "fresh"]).optional(),
  /** A failed job's checkout kept for inspection (keepOnFailure): where, and until when (ISO time). */
  kept: z.object({ dir: z.string(), until: z.string() }).optional(),
  /** A sweep piece run once per value: the values whose run failed, and how many passed. */
  values: z.object({ failed: z.array(z.string()).max(100_000), passed: z.number() }).optional(),
  /** A test split's list job: the units found. */
  listed: z.array(z.string().max(1000)).max(100_000).optional(),
  /** A test split's piece: each unit's time (ms), from the runner's own per-test times. */
  unitMs: z.record(z.string().max(1000), z.number()).optional(),
  /** A plugin's tally: each counted value of its JSON report, and how many there were. */
  tally: z.record(z.string().max(200), z.number()).optional(),
  /** A plugin's remark: what its output said about the piece, e.g. tests run or not run, and why. */
  remark: z.object({ state: z.string().max(60), why: z.string().max(300).optional() }).optional(),
  /** Frames (or shard items) finished out of those asked. */
  frames: z.object({ done: z.number(), total: z.number() }).optional(),
  /** The machine, not the job, was at fault (GPU out of memory, device lost): run the piece elsewhere. */
  retryElsewhere: z.string().optional(),
  /** It ran out of GPU memory (a plugin "gpu-memory" failure): the coordinator raises the job's GPU memory need. */
  outOfGpuMemory: z.boolean().optional(),
  /**
   * The most the job added to the machine's memory and GPU memory (learned footprints), whatever else ran there; jobMB:
   * the most its own programs held.
   */
  peak: z.object({ ramMB: z.number().optional(), vramMB: z.number().optional(), jobMB: z.number().optional() }).optional(),
  /** Stopped because the machine's memory was nearly gone, or ended by the system: what the job used, if known. */
  outOfMemory: z.object({ usedMB: z.number().optional(), totalMB: z.number() }).optional(),
  /** Which install ran it. */
  ran: z.object({ install: z.string().max(200), version: z.string().max(100).optional(), path: z.string().max(1000), fingerprint: z.string().max(300).optional() }).optional(),
  /** What a length or check stage measured: seconds, a count (frames), and the times segments may start at. */
  length: z
    .object({
      seconds: z.number(),
      count: z.number().optional(),
      keyframes: z.array(z.number()).max(100_000).optional(),
      /** What the file carries that a result must keep (split.length.keep), one entry per match. */
      features: z.array(z.object({ what: z.string().max(200), must: z.boolean(), why: z.string().max(300).optional() })).max(500).optional(),
    })
    .optional(),
  /** Files a service job made, each with the seed that made it, so a result can be made again. */
  made: z.array(z.object({ file: z.string().max(300), seed: z.number().optional() })).max(1000).optional(),
  /** --same: the hashes of the files that the systems of an all-OS run must write alike. */
  same: SameFiles.optional(),
  /** Asset files the worker had to fetch, and those it already had. */
  assets: z
    .object({
      fetched: z.number(),
      fetchedBytes: z.number(),
      cached: z.number(),
      cachedBytes: z.number(),
      /** Bytes of streamed inputs read over the network (a slice, or all), and read from the coordinator's store on this machine. */
      streamedBytes: z.number().optional(),
      localBytes: z.number().optional(),
    })
    .optional(),
  /** It ran sandboxed: how, the network it was refused and what the sandbox stopped (output lines). */
  sandbox: z.object({ kind: z.string().max(40), refused: z.array(z.string().max(300)).max(200), blocked: z.array(z.string().max(300)).max(20) }).optional(),
  /** An agent's patch: the diff is the artifact maison-patch.diff. */
  patch: z.object({ files: z.number(), insertions: z.number(), deletions: z.number(), agent: z.string().max(40), tested: z.boolean().optional() }).optional(),
  /** An agent's run: its answer (ask, review), a review's findings, what it used, and why it was stopped. */
  agent: z
    .object({
      name: z.string().max(40),
      version: z.string().max(40).optional(),
      mode: z.string().max(20),
      answer: z.string().max(8000).optional(),
      findings: z.array(z.object({ file: z.string().max(300).optional(), line: z.number().optional(), severity: z.string().max(20).optional(), title: z.string().max(300), detail: z.string().max(1000).optional() })).max(50).optional(),
      usage: z.object({ turns: z.number(), inputTokens: z.number(), outputTokens: z.number(), costUsd: z.number().optional(), credits: z.number().optional(), durationMs: z.number() }).partial().optional(),
      stopped: z.string().max(200).optional(),
    })
    .optional(),
});
export type JobSummary = z.infer<typeof JobSummary>;

// ---------- worker -> coordinator ----------
export const W2C = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("register"),
    info: WorkerInfo,
    runningJobs: z.array(z.string()).default([]),
    /** Jobs that finished but whose job_done has not been acknowledged yet; the worker resends them after registering. */
    finishedJobs: z.array(z.string()).default([]),
    /**
     * Jobs whose verdict is out and whose artifacts this worker is still sending. Absent from an older worker;
     * from a newer one, a finished job of its own that isn't listed lost its artifacts (the worker restarted).
     */
    uploadingJobs: z.array(z.string()).optional(),
    /** Optional protocol features this worker understands (see WORKER_FEATURES). */
    features: z.array(z.string()).default([]),
  }),
  z.object({
    type: z.literal("heartbeat"),
    load1: z.number(),
    memFreeMB: z.number(),
    diskFreeMB: z.number(),
    runningJobs: z.array(z.string()),
    /** CPU busy fraction (0..1) since the previous heartbeat, all cores; works on Windows where load1 is 0. */
    cpu: z.number().optional(),
    /** Finished jobs whose job_done is not acknowledged yet (absent from older workers). */
    finishedJobs: z.array(z.string()).optional(),
    /** False when the worker cannot take jobs (e.g. its data dir / volume is missing). */
    healthy: z.boolean().default(true),
    problem: z.string().optional(),
    /** Repositories this worker has a warm clone of (absent from older workers). */
    warmRepos: z.array(z.string()).optional(),
    /** Where the worker's disk goes, from its last maintenance pass (absent from older workers). */
    diskUsage: DiskUsage.optional(),
    /** Local OpenAI-compatible model servers the worker found (absent when it has none). */
    llm: z.array(LlmServer).max(8).optional(),
    /** Present when the worker re-ran its benchmark (it does so periodically while idle). */
    benchScore: z.number().optional(),
    bench: Bench.optional(),
    /** Present when the worker re-read its hardware or re-measured its disks. */
    hardware: Hardware.optional(),
    /** Present when a GPU benchmark ran or was dropped. */
    gpuBench: GpuBench.optional(),
    /** NVIDIA GPUs as nvidia-smi reports them (absent without one). */
    gpu: z.array(GpuState).max(8).optional(),
    /** True when this worker can read the coordinator's file store (same machine): it fetches nothing over the network. */
    assetsHere: z.boolean().optional(),
    /** Load from programs other than Maison that should keep new pieces away until it settles. */
    busy: z.object({ gpu: z.string().max(300).optional(), cpu: z.string().max(300).optional(), user: z.string().max(300).optional(), /** Nearly out of memory: no new job of any kind. */ memory: z.string().max(300).optional() }).optional(),
    /** GPU memory other programs hold, MB: used minus what this worker's own GPU jobs added. */
    gpuOthersMB: z.number().min(0).optional(),
    /** Someone at the machine: seconds since the last keyboard or mouse input, and how that was read (absent when the machine can't tell). */
    presence: z.object({ idleSec: z.number().min(0), source: z.string().max(60) }).optional(),
  }),
  /** Worker refuses a dispatched job without running it; coordinator requeues it. */
  z.object({ type: z.literal("job_rejected"), jobId: z.string(), reason: z.string() }),
  /** The worker's dashboard-editable settings (after registering, and after a hand edit of worker.json). */
  z.object({
    type: z.literal("settings_report"),
    values: z.record(z.string(), z.unknown()),
    /** Settings that take effect without restarting the worker. */
    live: z.array(z.string()).max(100),
    /** Present after a hand edit: the values before it. */
    before: z.record(z.string(), z.unknown()).optional(),
    /** Its data and work folders and the free space where each is (the Machines page). */
    folders: z.object({ data: z.string().max(1000), work: z.string().max(1000), dataFreeMB: z.number(), workFreeMB: z.number() }).optional(),
  }),
  /** The answer to settings_set. */
  z.object({ type: z.literal("settings_result"), id: z.number().int(), ok: z.boolean(), restart: z.boolean().optional(), error: z.string().max(2000).optional() }),
  /** How the update went that an "update" message asked for: sent by whichever version runs afterwards. */
  z.object({ type: z.literal("update_result"), id: z.string().max(60), ok: z.boolean(), reason: z.string().max(2000).optional(), line: z.string().max(400).optional() }),
  // Relay: the answer of a local model server to a relay_open, in order. data is base64 (at most 32 KiB raw).
  z.object({ type: z.literal("relay_head"), id: z.string().max(40), status: z.number().int(), contentType: z.string().max(200).optional() }),
  z.object({ type: z.literal("relay_data"), id: z.string().max(40), data: z.string().max(64 * 1024) }),
  z.object({ type: z.literal("relay_end"), id: z.string().max(40), error: z.string().max(500).optional() }),
  z.object({ type: z.literal("job_started"), jobId: z.string() }),
  /** A step of a running job started (only sent to coordinators that declared "jobProgress"). */
  z.object({
    type: z.literal("job_progress"),
    jobId: z.string(),
    step: z.string(),
    /** Frames (items) finished so far, of total (renders). */
    done: z.number().optional(),
    total: z.number().optional(),
  }),
  /** `n` rises with each: sent again after a break until its log_ack, and stored once. */
  z.object({ type: z.literal("log"), jobId: z.string(), stream: z.enum(["stdout", "stderr", "system"]), data: z.string(), n: z.number().int().positive().optional() }),
  z.object({
    type: z.literal("job_done"),
    jobId: z.string(),
    // Only a terminal status; "queued"/"running" would leave a finished row non-terminal.
    status: JobStatus.exclude(["queued", "running"]),
    exitCode: z.number().nullable(),
    durationMs: z.number(),
    summary: JobSummary,
  }),
]);
export type W2C = z.infer<typeof W2C>;

// ---------- coordinator -> worker ----------
export const C2W = z.discriminatedUnion("type", [
  /**
   * To a worker that other workers run inside (WSL, a container): which of them run Maison jobs now. Their VM's
   * load is then Maison's, not other programs' (busy back-off). Sent when it changes; only to workers with "guestLoad".
   */
  z.object({
    type: z.literal("guests"),
    guests: z.array(z.object({ workerId: z.string(), kind: z.enum(["wsl", "container", "vm"]), running: z.number().int().min(0) })).max(16),
  }),
  z.object({
    type: z.literal("registered"),
    workerId: z.string(),
    heartbeatIntervalMs: z.number(),
    features: z.array(z.string()).optional(),
    coordinatorVersion: z.string().optional(),
    /** Keys are required (or will be once the grace window ends), and where HTTPS is, with its key pin. */
    auth: z
      .object({ keysRequired: z.boolean(), graceUntil: z.number().optional(), tls: z.object({ url: z.string(), pin: z.string() }).optional() })
      .optional(),
    /** The coordinator's file store, and the id in its here.json: a worker that can read it is on the same machine. */
    assets: z.object({ dir: z.string(), id: z.string() }).optional(),
  }),
  z.object({ type: z.literal("job"), job: JobSpec }),
  z.object({ type: z.literal("cancel"), jobId: z.string(), reason: z.string().optional() }),
  /** job_done was processed; the worker can forget the result. */
  z.object({ type: z.literal("job_ack"), jobId: z.string() }),
  z.object({ type: z.literal("log_ack"), n: z.number() }),
  /** Re-run the benchmark now (result arrives in the next heartbeat). */
  z.object({ type: z.literal("rebench") }),
  /** Check the tools again, kept results ignored, without the CPU benchmark; the worker registers again. */
  z.object({ type: z.literal("rescan") }),
  // Relay: forward one request to a model server this worker found, on 127.0.0.1. Only to a server it
  // reported, only on the paths that server's profile allows. The answer streams back as relay_head/data/end; the
  // worker sends at most `window` bytes ahead of the credit it has been given (per-stream backpressure).
  z.object({ type: z.literal("relay_open"), id: z.string().max(40), server: z.string().max(64), path: z.string().max(40), body: z.string().max(8 * 1024 * 1024).optional(), window: z.number().int().positive().optional() }),
  z.object({ type: z.literal("relay_credit"), id: z.string().max(40), bytes: z.number().int().positive() }),
  z.object({ type: z.literal("relay_cancel"), id: z.string().max(40) }),
  /** Change one setting in the worker's worker.json (null removes it: the default). */
  z.object({ type: z.literal("settings_set"), id: z.number().int(), key: z.string().max(64), value: z.unknown() }),
  /**
   * Update this machine's Maison to a release the coordinator has (its .tar.gz), or back to the version before. Only
   * to workers with "update", and only once their jobs are done: the worker restarts.
   */
  z.object({ type: z.literal("update"), id: z.string().max(60), archive: z.object({ file: z.string().max(100), sha256: z.string().length(64) }).optional() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type C2W = z.infer<typeof C2W>;

export const MDNS_TYPE = "maison"; // advertised as _maison._tcp
export const DEFAULT_PORT = 7878;
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const OFFLINE_AFTER_MS = 35_000;
/** Lines of a job's log that the coordinator keeps; a worker sends no more than that. */
export const MAX_LOG_LINES = 200_000;
