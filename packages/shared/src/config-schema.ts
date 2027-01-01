// coordinator.json and worker.json in the shared file format (format.ts): JSONC with a schemaVersion, checked against
// these schemas (published as schemas/coordinator.schema.json and schemas/worker.schema.json). Every field is
// optional: what is left out takes its default. Unknown fields are reported, not refused, so a file written for a
// newer Maison of the same schemaVersion still starts.
import { z } from "zod";
import { AgentNameSchema } from "./agents.js";
import { QuietHours } from "./schedules.js";
import { FORMAT_VERSION, readConfigFile, FormatError } from "./format.js";

const MB = z.number().int().min(0);
const urlLike = z.string().regex(/^[a-z][a-z0-9+.-]*:\/\//i, "a URL such as http://host:7878");

export const BackOffConfig = z
  .object({
    thresholdPct: z.number().min(1).max(100).default(30).describe("Other programs' CPU or GPU load (%) above which this machine takes no new pieces"),
    windowSec: z.number().min(1).max(3600).default(60).describe("The load is averaged over this many seconds"),
    resumeSec: z.number().min(0).max(3600).default(120).describe("Pieces resume after the average has stayed below the threshold this long"),
    inUseMin: z.number().int().min(1).max(24 * 60).optional().describe("Also take no new pieces while someone has used this machine (keyboard or mouse) within this many minutes (off unless set)"),
  })
  .strict()
  .describe("Back off for the user: when other programs load this machine, it gets no new pieces until they settle (running pieces finish)");
export type BackOffConfig = z.infer<typeof BackOffConfig>;

export const ApprovedPlugin = z
  .object({
    repo: z.string().min(1).describe("The repository's name in Maison (as `maison run` and `maison push` name it)"),
    plugin: z.string().min(1).describe("The plugin's name"),
    hash: z.string().regex(/^[0-9a-f]{64}$/).describe("The plugin folder's full SHA-256 content hash that was approved (from the refusal message); a changed plugin needs approving again"),
  })
  .strict();

export const CoordinatorConfigFile = z.object({
  $schema: z.string().optional(),
  schemaVersion: z.number().int().optional(),
  host: z.string().optional().describe('Address to listen on (default "::", every address, IPv4 and IPv6)'),
  port: z.number().int().min(1).max(65535).optional(),
  publicUrl: urlLike.optional().describe("URL other machines use to reach this coordinator (default http://<hostname>.local:<port>)"),
  requireAuth: z.boolean().optional().describe("Require keys (default true for new installs; false: a trusted LAN)"),
  enrollmentToken: z.string().optional().describe("Token workers present to register (generated on first start)"),
  clientToken: z.string().optional().describe("Token the CLI and MCP clients present (generated on first start); works like an owner key until the switch-over to keys"),
  sessionHours: z.number().min(0.1).max(24 * 90).optional().describe("How long a browser stays signed in to the dashboard (default 720, 30 days)"),
  checkForUpdates: z.boolean().optional().describe("Look for a new release of Maison on GitHub every hour, and say so on the dashboard (default true)"),
  tls: z
    .union([z.enum(["auto", "off"]), z.object({ cert: z.string().describe("PEM file: the certificate (and its chain)"), key: z.string().describe("PEM file: its private key") }).strict()])
    .optional()
    .describe('HTTPS: "auto" (the coordinator\'s own name-constrained CA and certificate, in <data>/config/tls; the default for new installs), "off" (plain HTTP, a trusted LAN), or your own {cert, key} files'),
  graceUntil: z.string().optional().describe("Switch-over: until this time (ISO) plain HTTP and requests without keys are still accepted; set by maison coordinator switch-over"),
  legacyTokens: z.boolean().optional().describe("Accept enrollmentToken and clientToken (default true; switch-over finish sets false)"),
  plainHttp: z.boolean().optional().describe("With HTTPS on, still accept plain HTTP as well (set by switch-over abort; default false)"),
  defaultTimeoutSec: z.number().int().min(1).optional(),
  pinnedOfflineGraceSec: z.number().int().min(0).optional().describe("A job pinned to one worker fails when that worker has been offline this long"),
  retentionDays: z.number().min(0).optional().describe("Jobs and their logs older than this are deleted"),
  mdns: z.boolean().optional().describe("Advertise the coordinator on the LAN (mDNS) so workers and CLIs find it"),
  maxBundleMB: MB.optional(),
  artifactMaxMB: MB.optional(),
  pluginOutputMaxMB: MB.optional().describe("Most one plugin job (a render, an encode) may bring back; default 20480"),
  artifactRetentionDays: z.number().min(0).optional(),
  artifactMinFreeMB: MB.optional(),
  assetRetentionDays: z.number().min(0).optional().describe("Input files (plugins) unused this many days are deleted"),
  definitions: z.array(z.string()).optional().describe("More folders of tool and plugin definitions, besides the built-in plugins/ and <data>/config/plugins"),
  perfBaselines: z
    .record(z.string().max(128), z.object({ at: z.string(), commit: z.string().optional(), ms: z.record(z.string().max(40), z.number().min(0)) }))
    .optional()
    .describe("Each worker's CLI timings that scripts/perf-cli.mjs compares with: the median ms of each command. perf-cli --baseline sets them"),
  approvedPlugins: z.array(ApprovedPlugin).optional().describe("Plugins that repositories bring with them (.maison/plugins) and the owner approved, by content hash"),
  disabledPlugins: z.array(z.string()).optional().describe("Installed plugins turned off on this pool (by name)"),
  profiles: z
    .record(
      z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
      z
        .object({
          description: z.string().optional(),
          tools: z.array(z.string()).optional().describe("MCP tools this client is offered (default: all its key allows)"),
          models: z.array(z.string()).optional().describe('Models offered, by id or "<owner>/<server>/<model>", * for any part (default: all)'),
          needs: z
            .object({ os: z.enum(["linux", "macos", "windows"]).optional(), labels: z.array(z.string()).optional(), workerId: z.string().optional() })
            .strict()
            .optional()
            .describe("Requirements added to this client's jobs when it doesn't set them"),
          maxTimeoutSec: z.number().int().positive().optional().describe("The longest timeout this client's jobs may ask for"),
          sandbox: z.boolean().optional().describe("This client's jobs always run in the sandbox, whatever repository they come from"),
        })
        .strict(),
    )
    .optional()
    .describe("What one client gets: from its key (keys create --profile), the address /mcp/p/<name> or /v1/p/<name>, or clientProfiles. Profiles only narrow what the key allows"),
  clientProfiles: z.record(z.string(), z.string()).optional().describe("An MCP client's own name (clientInfo) to the profile it gets when neither its key nor its address picks one"),
  scheduling: z
    .object({
      quietHours: QuietHours.optional().describe('No scheduled run starts in this window, the coordinator\'s local time ("08:00-18:00"); runs due then wait until it ends'),
      digestAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe('Log a digest of the last day\'s scheduled runs at this time each day ("07:30"); also GET /api/schedules/digest'),
    })
    .strict()
    .optional()
    .describe("Scheduled jobs: rules every schedule keeps"),
  sandbox: z
    .object({
      untrustedRepos: z
        .enum(["sandbox", "off"])
        .optional()
        .describe('"sandbox": jobs from repositories not in trustedRepos run in the sandbox, which Windows machines lack; "off" (the default): only jobs that ask for it (--sandbox), agents, and clients whose profile says so'),
      trustedRepos: z.array(z.string()).optional().describe('Repositories whose jobs run without the sandbox, like any program you start yourself: names as pushed, and * matches any part. Each is pinned to its first commit: "name@<commit>" names it; a plain name keeps the first one the coordinator checks'),
      allowHosts: z.array(z.string()).optional().describe("More hosts every sandboxed job may reach, besides its toolchain's package registries (e.g. a private registry)"),
    })
    .strict()
    .optional()
    .describe("Job isolation: which jobs run sandboxed (macOS and Linux workers) and what network they get"),
  agents: z
    .object({
      maxDepth: z.number().int().min(0).max(20).optional().describe("How deep a chain of delegations may go (an agent delegating to an agent ...; default 3)"),
      chainJobs: z.number().int().min(1).max(10_000).optional().describe("The most agent jobs one chain may start (default 20)"),
      daily: z
        .record(z.string(), z.object({ runs: z.number().int().min(0).optional(), minutes: z.number().min(0).optional() }).strict())
        .optional()
        .describe('A daily cap per agent ("claude", "codex", "copilot", or "*" for each): runs started and minutes used since midnight (the coordinator\'s time)'),
      budget: z
        .object({ turns: z.number().int().positive().optional(), tokens: z.number().int().positive().optional(), minutes: z.number().positive().optional(), costUsd: z.number().positive().optional(), credits: z.number().positive().optional() })
        .strict()
        .optional()
        .describe("The budget of an agent task that names none (default: 30 turns, 20 minutes)"),
      chainBudget: z
        .object({ tokens: z.number().int().positive().optional(), minutes: z.number().positive().optional(), costUsd: z.number().positive().optional(), credits: z.number().positive().optional() })
        .strict()
        .optional()
        .describe("What one chain (a flow's steps, or delegations by delegated agents) may use in total; no new step starts past it (default: 120 minutes)"),
      prefer: z
        .record(z.string(), z.array(z.string()))
        .optional()
        .describe('Routing: which agents to pick first per mode when a task says "auto" ("patch", "ask", "review", or "*"), e.g. {"review": ["claude"]}'),
      cost: z
        .record(z.string(), z.number().min(0))
        .optional()
        .describe("Routing: each agent's relative cost per task (lower is picked first among equals; default 1 each)"),
    })
    .strict()
    .optional()
    .describe("AI coding agents: loop protection, daily caps, default budgets"),
  allowedHosts: z.array(z.string()).optional(),
  allowedOrigins: z.array(z.string()).optional(),
  gitRepos: z.record(z.string(), z.string()).optional(),
  aiSummaries: z.boolean().optional(),
  aiSummaryWorkers: z.array(z.string()).optional(),
  aiServerUrls: z.record(z.string(), urlLike).optional().describe("Ignored: requests reach a worker's model server through the worker's own connection"),
  llmConcurrency: z.number().int().min(1).optional(),
  models: z
    .object({
      expose: z
        .array(z.string())
        .optional()
        .describe('Model servers Maison may use (summaries, /v1, ask_local_model): "<worker or endpoint>/<server>[/<model>]", * for any part, e.g. "pc-2/llamacpp" or "*/ollama". Found servers are listed but not used until exposed here. A worker\'s pinned model (llmModel) counts as exposed'),
      allowLoading: z
        .array(z.string())
        .optional()
        .describe("Servers (same patterns) that may be asked for a listed model that isn't loaded: the server then loads it, which takes seconds to minutes and its GPU. Default: never"),
      endpoints: z
        .array(
          z
            .object({
              name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).describe("Its name in model lists and in expose patterns (<name>/<name>)"),
              url: urlLike.describe("The OpenAI API root, e.g. http://nas.local:11434/v1"),
              engine: z.string().optional().describe("An engine profile (ollama, lmstudio, ...); default generic"),
              model: z.string().optional().describe("The model to use, when the engine can't say which is loaded"),
              apiKey: z.string().optional().describe("Sent as Authorization: Bearer"),
            })
            .strict(),
        )
        .optional()
        .describe("OpenAI-compatible servers on machines without a Maison worker; the coordinator reaches them directly"),
    })
    .strict()
    .optional()
    .describe("Local model servers: which are used, and servers registered by URL"),
});

const ToolInstallConfig = z
  .object({
    path: z.string().min(1),
    name: z.string().optional().describe('A name to ask for it by, e.g. "blender@nightly"'),
    preferred: z.boolean().optional(),
  })
  .strict();

export const WorkerConfigFile = z.object({
  $schema: z.string().optional(),
  schemaVersion: z.number().int().optional(),
  coordinatorUrl: urlLike.optional().describe("Leave out to find the coordinator on the LAN (mDNS)"),
  enrollmentToken: z.string().optional().describe("This worker's key (from a join code, pairing approval, or the coordinator's enrollment token); only needed when the coordinator requires keys"),
  pairingSecret: z.string().optional().describe("Kept while this worker waits for approval on the coordinator; removed once it has its own key"),
  pairingNonce: z.string().optional().describe("The coordinator's part of the code shown for that request; kept and removed with pairingSecret"),
  pairing: z.boolean().optional().describe("Ask to join when the key is missing or refused (default true)"),
  coordinatorPin: z.string().optional().describe("The coordinator's key pin (SHA-256 of its CA's public key, base64), kept when this worker joined; a coordinator presenting another key is refused"),
  coordinatorCa: z.string().optional().describe("The coordinator's CA certificate (PEM), kept with the pin; refreshed automatically when it changes with the same key"),
  workerId: z.string().regex(/^[A-Za-z0-9][\w.-]{0,62}$/).optional().describe("Default: the host name"),
  labels: z.array(z.string()).optional(),
  maxConcurrentJobs: z.number().int().min(1).max(256).optional(),
  minDiskFreeMB: MB.optional().describe("Refuse jobs below this much free disk; a job is placed here only when its inputs and outputs fit beyond it (default 2048)"),
  sharedFolders: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe('Folders a job may read a file from in place, read-only, instead of uploading it: `maison ffmpeg --worker <this worker> -i worker:D:/Videos/film.mkv ...`. Only files inside these; such a job runs only here'),
  keepFailedJobDirs: z.boolean().optional(),
  warmWorkspaces: z.boolean().optional(),
  cacheMaxMB: MB.optional(),
  dotnetNodeReuse: z.boolean().optional(),
  llmUrls: z.array(urlLike).optional().describe("Model servers at these URLs (an engine's default address is that engine; others use the generic profile). Kept for older files; llmServers says more"),
  llmModel: z.string().optional().describe("The model to use on this machine's servers when the engine can't say which is loaded"),
  llmDetect: z.boolean().optional().describe("Look for the known engines on their default ports (default true)"),
  llmServers: z
    .array(
      z
        .object({
          name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional(),
          engine: z.string().optional().describe("An engine profile; with no url, it is looked for on its default port (e.g. llamacpp, vllm)"),
          url: urlLike.optional(),
          port: z.number().int().min(1).max(65535).optional(),
          model: z.string().optional(),
        })
        .strict(),
    )
    .optional()
    .describe("Model servers to look for besides the default ports, e.g. { engine: llamacpp } or { url: http://127.0.0.1:9000/v1 }"),
  probes: z
    .array(z.object({ fact: z.string(), command: z.string(), regex: z.string().optional(), timeoutSec: z.number().optional() }).strict())
    .optional()
    .describe("Facts to probe at start, for jobs' needs"),
  tools: z.record(z.string(), z.array(ToolInstallConfig)).optional().describe("Tool installs to add by path, by tool name"),
  findTools: z.boolean().optional(),
  sharesHardwareWith: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
    .optional()
    .describe("The worker whose machine this one runs on (WSL, a container or a VM): they share one machine's slots, and that worker doesn't count this one's VM as other programs while it runs Maison jobs"),
  probeCapabilities: z.boolean().optional(),
  definitions: z.array(z.string()).optional().describe("More folders of tool and plugin definitions"),
  maxGpuJobs: z.number().int().min(0).optional(),
  maxEncoderSessions: z.number().int().min(0).max(64).optional().describe("Hardware video encoder sessions the GPU allows at once (NVENC on GeForce: 8); default 8"),
  placement: z.enum(["any", "on-request", "paused"]).optional().describe('"on-request": only jobs pinned to this worker (--worker), never others, even ones no other worker could run (a laptop someone works on); "paused": no new jobs at all (running ones finish)'),
  measureDisks: z.boolean().optional().describe("Measure the disks' speed for a few seconds while idle, weekly (default true; never while placement is on-request or paused: labels only)"),
  assetCacheMB: MB.optional(),
  assetCacheDays: z.number().min(0).optional(),
  backOff: BackOffConfig.partial().optional(),
  jobEnv: z
    .object({
      pass: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*\*?$/)).default([]).describe('More environment variables plugin jobs and probes get from the worker, e.g. ["OCIO", "MY_TOOL_*"]'),
    })
    .strict()
    .optional()
    .describe("Jobs and tool probes get only a short list of the worker's environment variables (PATH, temp folders, locale, GPU selection...), plus these; never MAISON_* or BUILDMESH_*"),
  sandbox: z.literal(false).optional().describe("false: this machine runs no sandboxed jobs or agents, even if it could"),
  sandboxReadable: z
    .array(z.string())
    .optional()
    .describe("More of the home folder sandboxed jobs may read (~ allowed), e.g. a toolchain installed there that isn't on PATH. The rest of home is empty to them"),
  agents: z
    .partialRecord(AgentNameSchema, z.union([z.string(), z.literal(false)]))
    .optional()
    .describe("AI coding agents: the CLI's path when it isn't on PATH or in its installer's usual folder (~/.local/bin, npm's), or false to never offer it. Offered only once it prints its version and says it is signed in"),
  // Not just "unknown, ignored": that worker's jobs would get all its rights without a word.
  jobAccounts: z
    .never("jobs no longer run under accounts of their own. Delete this setting to run them with all the rights of the worker's account (on Windows, first run setup-job-accounts.ps1 -Undo -Apply of the version before)")
    .optional()
    .describe("No longer supported: a worker with it doesn't start"),
});

export type CoordinatorConfigFile = z.infer<typeof CoordinatorConfigFile>;
export type WorkerConfigFile = z.infer<typeof WorkerConfigFile>;

export function configJsonSchema(kind: "coordinator" | "worker"): unknown {
  return z.toJSONSchema(kind === "coordinator" ? CoordinatorConfigFile : WorkerConfigFile, { io: "input", unrepresentable: "any" });
}

/** Settings by the names they had while plugins were called recipes. */
const OLD_NAMES = { recipeOutputMaxMB: "pluginOutputMaxMB", approvedRecipes: "approvedPlugins", disabledRecipes: "disabledPlugins" };
/**
 * coordinator.json with today's names for its settings. Not a schemaVersion step: that rewrites the file, and an update
 * that fails goes back to a version that would refuse it (update.ts puts back the database only).
 */
export function currentNames(data: Record<string, unknown>): Record<string, unknown> {
  const o = { ...data };
  for (const [was, now] of Object.entries(OLD_NAMES)) {
    if (!(was in o)) continue;
    o[now] ??= o[was];
    delete o[was];
  }
  if (Array.isArray(o.approvedPlugins)) o.approvedPlugins = o.approvedPlugins.map((a) => (a?.recipe && !a.plugin ? { repo: a.repo, plugin: a.recipe, hash: a.hash } : a));
  if (o.profiles && typeof o.profiles === "object")
    o.profiles = Object.fromEntries(
      Object.entries(o.profiles).map(([k, p]) => [k, Array.isArray(p?.tools) ? { ...p, tools: p.tools.map((t: unknown) => (t === "run_recipe" ? "run_plugin" : t === "list_recipes" ? "list_plugins" : t)) } : p]),
    );
  return o;
}

/**
 * Read coordinator.json or worker.json: JSONC, upgraded in place when older, checked against its schema.
 * Throws FormatError naming the file and field. `notes` says what was upgraded and which fields are unknown.
 */
export function loadConfigFile<K extends "coordinator" | "worker">(
  file: string,
  kind: K,
): { data: (K extends "coordinator" ? CoordinatorConfigFile : WorkerConfigFile) | undefined; notes: string[] } {
  const r = readConfigFile(file, kind === "coordinator" ? "coordinator-config" : "worker-config");
  if (!r) return { data: undefined, notes: [] };
  if (kind === "coordinator") r.data = currentNames(r.data);
  const schema = kind === "coordinator" ? CoordinatorConfigFile : WorkerConfigFile;
  const p = schema.safeParse(r.data);
  if (!p.success) throw new FormatError(`${file}: ${p.error.issues.map((i) => `${i.path.join(".") || "(top)"}: ${i.message}`).join("; ")}`);
  const known = new Set(Object.keys(schema.shape));
  const unknown = Object.keys(r.data).filter((k) => !known.has(k));
  return {
    data: p.data as any,
    notes: [...(r.upgraded ? [r.upgraded] : []), ...(unknown.length ? [`${file}: unknown field(s) ignored: ${unknown.join(", ")}`] : [])],
  };
}

export const CONFIG_SCHEMA_VERSION = { coordinator: FORMAT_VERSION["coordinator-config"], worker: FORMAT_VERSION["worker-config"] };
