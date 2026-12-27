// The per-user helper: a small program that runs as the signed-in user on a machine (a login item on macOS,
// a scheduled task at logon on Windows, a systemd user unit on Linux), with its own key. It is the only part of
// Maison that may touch the user's own session: user-level services (e.g. an image server started for image generation), and later
// agent session stores and screenshots (7). Every feature is off until the user turns it on in helper.json, and
// the coordinator lists what each helper allows.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AgentNameSchema } from "./agents.js";
import { AppResult } from "./app-steps.js";
import { readConfigFile, FormatError, FORMAT_VERSION } from "./format.js";

const urlLike = z.string().regex(/^[a-z][a-z0-9+.-]*:\/\//i, "a URL such as http://host:7878");
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const HelperService = z
  .object({
    command: z.array(z.string().min(1)).min(1).describe('The program and its arguments, e.g. ["C:/ComfyUI/python.exe", "main.py", "--listen", "127.0.0.1"]'),
    cwd: z.string().optional().describe("Folder to start it in; it must be inside one of the feature's folders when folders are listed"),
    env: z.record(z.string(), z.string()).optional().describe("Extra environment variables for it"),
    url: urlLike.optional().describe("Where it answers once started, e.g. http://127.0.0.1:8188"),
    healthPath: z.string().optional().describe('A path on url that answers 200 once it is ready, e.g. "/system_stats" (default "/")'),
    startTimeoutSec: z.number().int().min(1).max(3600).optional().describe("How long it may take to answer (default 120)"),
    description: z.string().optional(),
  })
  .strict();
export type HelperService = z.infer<typeof HelperService>;

const Feature = <T extends z.ZodRawShape>(extra: T, what: string) =>
  z
    .object({
      enabled: z.boolean().default(false).describe("Off unless turned on here"),
      folders: z.array(z.string()).optional().describe("The only folders this feature may read or start things in (none listed: no folder at all)"),
      ...extra,
    })
    .strict()
    .optional()
    .describe(what);

export const HelperConfigFile = z.object({
  $schema: z.string().optional(),
  schemaVersion: z.number().int().optional(),
  coordinatorUrl: urlLike.optional().describe("Leave out to use the local worker's coordinator, MAISON_URL, or mDNS"),
  key: z.string().optional().describe("This helper's own key (from a join code or pairing approval); not needed while the coordinator runs without keys"),
  pairingSecret: z.string().optional().describe("Kept while this helper waits for approval; removed once it has its key"),
  pairingNonce: z.string().optional().describe("The coordinator's part of the code shown for that request; kept and removed with pairingSecret"),
  pairing: z.boolean().optional().describe("Ask to join when the key is missing or refused (default true)"),
  coordinatorPin: z.string().optional(),
  coordinatorCa: z.string().optional(),
  helperId: z.string().regex(NAME).optional().describe("Default: <host name>-<user name>"),
  machine: z.string().regex(NAME).optional().describe("The worker on this machine (its workerId) whose features this helper serves; default: the local worker.json's, else the host name"),
  features: z
    .object({
      services: Feature(
        { allow: z.record(z.string().regex(NAME), HelperService).default({}).describe("The only services the coordinator may start or stop, by name") },
        "Start and stop user-level services (e.g. an image server) as this user",
      ),
      workerMode: Feature({}, "Let this machine's desktop indicator set its worker to normal, on request only or paused"),
      agentSessions: Feature(
        {
          stores: z
            .object({ claude: z.string(), codex: z.string(), copilot: z.string() })
            .partial()
            .strict()
            .optional()
            .describe("Where each agent keeps its config (default ~/.claude, ~/.codex, ~/.copilot, or CLAUDE_CONFIG_DIR, CODEX_HOME, COPILOT_HOME)"),
          days: z.number().int().min(1).max(90).optional().describe("Sessions active within this many days are listed (default 7)"),
        },
        "Show this user's coding-agent sessions (Claude Code, Codex, Copilot CLI) on the dashboard, read-only: only sessions whose project folder is inside one of `folders`; none listed, none shared",
      ),
      agentStart: Feature(
        {
          approvalTimeoutSec: z.number().int().min(1).max(3600).optional().describe("How long an approval request waits for an answer on the dashboard before it is denied (default 300)"),
          allowWithoutAuth: z
            .boolean()
            .optional()
            .describe("Start agents even while the coordinator runs without keys (requireAuth false): anyone who can reach it could then start an agent on this user's sign-in. Off by default; only the user sets it, here"),
          maxSessions: z.number().int().min(1).max(20).optional().describe("The most managed sessions running at once on this machine (default 3)"),
          agents: z
            .object({ claude: z.union([z.string(), z.literal(false)]), codex: z.union([z.string(), z.literal(false)]), copilot: z.union([z.string(), z.literal(false)]) })
            .partial()
            .strict()
            .optional()
            .describe("An agent's CLI path when it isn't on PATH or in its installer's folder, or false to never start it"),
        },
        "Start coding-agent sessions here from the dashboard or MCP, as this user, each in a snapshot of a repository (a folder inside `folders`, or one pushed from a client); results come back as diffs, never applied",
      ),
      screenshots: Feature(
        {
          sent: z
            .boolean()
            .optional()
            .describe("Also run programs sent with a job (anyone who may submit jobs could then run a program as this user, for a moment). Off by default: only programs inside `folders`"),
          allowWithoutAuth: z.boolean().optional().describe("Run programs sent with a job even while the coordinator runs without keys (requireAuth false). Off by default; only the user sets it, here"),
          timeoutSec: z.number().int().min(5).max(600).optional().describe("How long a program may take to show its window (default 60)"),
        },
        "Start a program as this user, wait for its window and take a picture of it, for screenshots compared across machines. Only programs inside `folders` (or, with `sent`, sent with a job); each is stopped after its picture",
      ),
      apps: Feature(
        { sent: z.boolean().optional().describe("Also open programs sent with a job, or kept by an earlier one (anyone who may submit jobs could then run a program as this user). Off by default: only programs inside `folders`") },
        "Let agents open a program as this user, keep it open and take pictures of its windows, while nobody is using the machine. Only while the coordinator requires keys and this helper has checked who it is",
      ),
    })
    .strict()
    .optional(),
});
export type HelperConfigFile = z.infer<typeof HelperConfigFile>;

export const HELPER_FEATURES = ["services", "workerMode", "agentSessions", "agentStart", "screenshots", "apps"] as const;
export type HelperFeatureName = (typeof HELPER_FEATURES)[number];

export function helperJsonSchema(): unknown {
  return z.toJSONSchema(HelperConfigFile, { io: "input", unrepresentable: "any" });
}

/** Read helper.json (JSONC, upgraded in place when older, checked). Undefined data when it doesn't exist. */
export function loadHelperConfig(file: string): { data: HelperConfigFile | undefined; notes: string[] } {
  const r = readConfigFile(file, "helper-config");
  if (!r) return { data: undefined, notes: [] };
  const p = HelperConfigFile.safeParse(r.data);
  if (!p.success) throw new FormatError(`${file}: ${p.error.issues.map((i) => `${i.path.join(".") || "(top)"}: ${i.message}`).join("; ")}`);
  const known = new Set(Object.keys(HelperConfigFile.shape));
  const unknown = Object.keys(r.data).filter((k) => !known.has(k));
  return { data: p.data, notes: [...(r.upgraded ? [r.upgraded] : []), ...(unknown.length ? [`${file}: unknown field(s) ignored: ${unknown.join(", ")}`] : [])] };
}

export const HELPER_SCHEMA_VERSION = FORMAT_VERSION["helper-config"];

/**
 * The helper's own folder, always per user (never next to the checkout or MAISON_HOME, which belong to the worker's
 * account): $MAISON_HELPER_HOME, else ~/Library/Application Support/maison-helper, %LOCALAPPDATA%\maison-helper,
 * $XDG_CONFIG_HOME/maison-helper.
 */
export function helperHome(): string {
  if (process.env.MAISON_HELPER_HOME) return path.resolve(process.env.MAISON_HELPER_HOME);
  const base =
    process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support")
      : process.platform === "win32"
        ? (process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
        : (process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"));
  return path.join(base, "maison-helper");
}

/**
 * The desktop indicator's folder, per user like the helper's: connection.json (written by `maison indicator
 * setup`, mode 600) and its log. ~/Library/Application Support/maison-indicator, %LOCALAPPDATA%\maison-indicator,
 * $XDG_CONFIG_HOME/maison-indicator. $MAISON_INDICATOR_HOME overrides it.
 */
export function indicatorHome(): string {
  if (process.env.MAISON_INDICATOR_HOME) return path.resolve(process.env.MAISON_INDICATOR_HOME);
  const base =
    process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support")
      : process.platform === "win32"
        ? (process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
        : (process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"));
  return path.join(base, "maison-indicator");
}

/** Whether `p` is `dir` or inside it (case-insensitive on Windows and macOS). */
export function insideFolder(p: string, dir: string): boolean {
  const norm = (x: string) => {
    const r = path.resolve(x);
    return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
  };
  const rel = path.relative(norm(dir), norm(p));
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

// ---------------- protocol (helper <-> coordinator, over GET /helper upgraded to a WebSocket) ----------------

export const HELPER_PROTOCOL = 1;

export const HelperFeatureView = z.object({
  name: z.string(),
  enabled: z.boolean(),
  built: z.boolean(),
  folders: z.array(z.string()).optional(),
  /** services: the names the coordinator may start or stop */
  items: z.array(z.string()).optional(),
  /** screenshots, apps: whether pictures can be taken there (found out without a window), and how. */
  probe: z.object({ ok: z.boolean(), detail: z.string().max(500), how: z.string().max(100).optional(), at: z.number() }).optional(),
  /** screenshots, apps: programs sent with a job may run (`sent` in helper.json). */
  sent: z.boolean().optional(),
});
export type HelperFeatureView = z.infer<typeof HelperFeatureView>;

export const HelperServiceState = z.object({
  name: z.string(),
  state: z.enum(["stopped", "starting", "running", "failed", "external"]),
  pid: z.number().optional(),
  url: z.string().optional(),
  since: z.number().optional(),
  error: z.string().optional(),
});
export type HelperServiceState = z.infer<typeof HelperServiceState>;

/** One message of an agent session, short: who, what (clipped), when. */
export const SessionMessage = z.object({
  role: z.enum(["user", "assistant", "tool"]),
  text: z.string().max(4000),
  at: z.number().optional(),
});
export type SessionMessage = z.infer<typeof SessionMessage>;

/** An agent session as the helper reports it: never the transcript, only the last few messages. */
export const AgentSession = z.object({
  agent: AgentNameSchema,
  id: z.string().max(100),
  project: z.string().max(1000),
  title: z.string().max(200).optional(),
  started: z.number().optional(),
  lastActive: z.number(),
  state: z.enum(["active", "waiting", "idle", "finished"]),
  /** Where the state came from: the agent's hooks (exact), or its session file (inferred). */
  stateFrom: z.enum(["hooks", "file"]).optional(),
  last: z.array(SessionMessage).max(5),
});
export type AgentSession = z.infer<typeof AgentSession>;

/** One event of a managed session: a message, a tool call, an approval asked and answered, a status change. */
export const MEvent = z.object({
  seq: z.number().int().min(0),
  at: z.number(),
  kind: z.enum(["user", "assistant", "tool", "approval", "decision", "status", "error"]),
  text: z.string().max(8000),
  /** approval: what is asked; answer by id before timeoutAt, or it is denied. */
  approval: z.object({ id: z.string().max(100), title: z.string().max(300), detail: z.string().max(4000).optional(), timeoutAt: z.number() }).optional(),
  /** decision: the answer to an approval, and who gave it. */
  decision: z.object({ id: z.string().max(100), allow: z.boolean(), by: z.enum(["user", "timeout", "stop"]) }).optional(),
});
export type MEvent = z.infer<typeof MEvent>;

export const MUsage = z.object({ turns: z.number(), inputTokens: z.number(), outputTokens: z.number(), costUsd: z.number().optional(), credits: z.number().optional(), durationMs: z.number() });
export type MUsage = z.infer<typeof MUsage>;

/** A managed session, started from the dashboard or MCP and run by a helper. */
export const MSessionState = z.object({
  id: z.string().regex(/^ms-[0-9a-f]{10}$/),
  agent: AgentNameSchema,
  status: z.enum(["starting", "working", "waiting", "approval", "stopped", "failed"]),
  title: z.string().max(200),
  started: z.number(),
  ended: z.number().optional(),
  /** The snapshot it works in, and the commit the snapshot started from. */
  cwd: z.string().max(1000),
  base: z.string().max(64).optional(),
  repo: z.string().max(200).optional(),
  /** The agent's own id for the session (for resuming it later). */
  agentSessionId: z.string().max(100).optional(),
  usage: MUsage,
  budget: z.object({ turns: z.number(), tokens: z.number(), minutes: z.number(), costUsd: z.number(), credits: z.number() }).partial().optional(),
  /** Why it ended early (over budget, the agent exited, stopped from the dashboard). */
  stopped: z.string().max(300).optional(),
  /** A session continued from one the user started: the agent and its id there. */
  from: z.object({ agent: z.string().max(20), id: z.string().max(100) }).optional(),
});
export type MSessionState = z.infer<typeof MSessionState>;

/** What a helper can start: each agent found and signed in, and why another isn't. */
export const StartableAgents = z.object({
  agents: z.array(z.object({ agent: AgentNameSchema, version: z.string().max(40) })),
  notes: z.array(z.object({ agent: z.string().max(20), why: z.string().max(400) })),
  /** The user let it start agents on a coordinator that runs without keys (agentStart.allowWithoutAuth). */
  withoutAuth: z.boolean().optional(),
  /** The repositories inside agentStart.folders, for the dashboard to offer by name. */
  projects: z.array(z.string().max(1000)).max(200).optional(),
});

export const H2C = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocol: z.number(),
    helperId: z.string(),
    machine: z.string(),
    hostname: z.string(),
    user: z.string(),
    os: z.string(),
    version: z.string(),
    commit: z.string(),
    /** Its supervisor starts it again when it ends, on the version that is there then: it can be asked to restart. */
    restarts: z.boolean().optional(),
    features: z.array(HelperFeatureView),
    services: z.array(HelperServiceState),
    /** The managed sessions it knows of. One that isn't among them is over: the helper was restarted under it. */
    msessions: z.array(z.string()).optional(),
  }),
  z.object({ type: z.literal("services"), services: z.array(HelperServiceState) }),
  z.object({ type: z.literal("features"), features: z.array(HelperFeatureView) }),
  z.object({ type: z.literal("sessions"), sessions: z.array(AgentSession).max(500) }),
  z.object({ type: z.literal("msession"), session: MSessionState, events: z.array(MEvent).max(500) }),
  z.object({ type: z.literal("startable"), startable: StartableAgents }),
  /** An open app isn't open any more, for a reason of its own: not after app.close. crash: when it ended by itself, whether that was badly. */
  z.object({ type: z.literal("app"), jobId: z.string().max(40), ended: z.string().max(5000), crash: z.boolean().optional(), printed: z.string().max(4000).optional() }),
  z.object({
    type: z.literal("result"),
    id: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    service: HelperServiceState.optional(),
    /** session.read: messages from `after` on, and where the next read starts. */
    messages: z.array(SessionMessage).max(500).optional(),
    next: z.number().optional(),
    session: AgentSession.optional(),
    /** msession.*: the session after the action; msession.diff: the diff. */
    msession: MSessionState.optional(),
    text: z.string().max(8_000_000).optional(),
    /** app.open, app.steps. notNow: it didn't open because of the machine (someone is there), not because of the app. */
    app: AppResult.optional(),
    notNow: z.boolean().optional(),
  }),
]);
export type H2C = z.infer<typeof H2C>;

export const C2H = z.discriminatedUnion("type", [
  /** requireAuth: whether the coordinator asks every caller for a key (agentStart refuses when it doesn't). */
  z.object({ type: z.literal("welcome"), coordinatorVersion: z.string(), requireAuth: z.boolean().optional() }),
  z.object({
    type: z.literal("request"),
    id: z.string(),
    action: z.enum(["restart", "service.start", "service.stop", "service.status", "screenshot.take", "app.open", "app.steps", "app.close", "session.read", "msession.start", "msession.send", "msession.approve", "msession.stop", "msession.interrupt", "msession.diff", "msession.check"]),
    /** A service's name; for session.read "agent/sessionId"; for msession.* the managed session's id. */
    name: z.string(),
    after: z.number().int().min(0).optional(),
    /** msession.check: look again for agents and projects. msession.start: what to start; msession.send: {text}; msession.approve: {approvalId, allow};
     *  screenshot.take: {program, args, manifest?, settleMs} (the PNG comes back base64 in the result's text).
     *  app.*: the name is the job's id. app.open: {program, args, manifest?}; app.steps: {steps}; app.close: {why}. */
    body: z.record(z.string(), z.unknown()).optional(),
  }),
]);
export type C2H = z.infer<typeof C2H>;

/** Sanity check on a helper id or machine name from the network. */
export const helperName = (s: string) => NAME.test(s);

/** Read a worker.json next to this machine's data (for the default `machine`): its workerId, or undefined. */
export function localWorkerId(file: string): string | undefined {
  try {
    const t = fs.readFileSync(file, "utf8");
    const m = /"workerId"\s*:\s*"([^"]+)"/.exec(t);
    return m?.[1];
  } catch {
    return undefined;
  }
}
