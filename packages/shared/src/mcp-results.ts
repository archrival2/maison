// What the main MCP tools return as data (outputSchema and structuredContent), for both surfaces. The text
// block stays a short summary with the verdict first, for the agent to read; this is the same result as fields,
// for a client that acts on it. Each tool's result conforms to its schema here (a test checks every one).
import { z } from "zod";

const Tests = z.object({ total: z.number(), passed: z.number(), failed: z.number(), skipped: z.number() }).partial();
const Failure = z.object({ name: z.string(), location: z.string().optional().describe("file:line, when the runner says"), message: z.string().optional(), history: z.string().optional().describe("Whether it is new, failed before or is unsteady, from the pool's earlier runs") });

/** passed, failed or error once it's over; queued or running before; accepted for a dry run. */
export const VERDICTS = ["passed", "failed", "error", "queued", "running", "accepted"] as const;
export type Verdict = (typeof VERDICTS)[number];

// No null, unions or maps in these schemas: what a strict client accepts. A field with no value is left out.
const GroupJob = z.object({ jobId: z.string(), status: z.string(), verdict: z.enum(VERDICTS), os: z.string().optional(), worker: z.string().optional() });

export const JobResult = z.object({
  verdict: z.enum(VERDICTS).describe("passed, failed or error once it's over; queued or running before it is (call `job` again); accepted for a dry run"),
  jobId: z.string().optional().describe("A job: j-..."),
  groupId: z.string().optional().describe("A group of jobs (all OS, shards, a split plugin, an agent flow): g-..."),
  status: z.string().describe("The job's own status: queued, running, passed, failed, error, timeout or cancelled"),
  repo: z.string().optional(),
  task: z.string().optional(),
  worker: z.string().optional().describe("The machine it ran on"),
  durationSec: z.number().optional(),
  attempts: z
    .number()
    .optional()
    .describe("How many times it was started: more than 1 when it was moved to another worker, and then the attempt before may have done part of the work"),
  retriedBecause: z.string().optional().describe("Why it was started again, when attempts is more than 1"),
  tests: Tests.optional().describe("Test counts, when the runner reported them"),
  failures: z.array(Failure).optional().describe("The first failing tests"),
  errors: z.array(z.string()).optional().describe("The first compiler or tool errors"),
  error: z.string().optional().describe("Why it couldn't run, for an error"),
  waitingBecause: z.string().optional().describe("Why a queued job is waiting"),
  answer: z.string().optional().describe("For a search for the commit that broke something: what it found. passed then means that the commit was found, not that the tests pass"),
  jobs: z.array(GroupJob).optional().describe("A group's jobs"),
  next: z.string().optional().describe("What to call next, while it isn't over"),
});
export type JobResult = z.infer<typeof JobResult>;

export const WorkersResult = z.object({
  workers: z.array(
    z.object({
      workerId: z.string(),
      online: z.boolean(),
      os: z.string().describe("macos, linux or windows"),
      arch: z.string().optional(),
      busy: z.number().optional().describe("Job slots in use"),
      slots: z.number().optional(),
      upToDate: z.boolean().optional(),
      placement: z.string().optional().describe("on-request or paused, when not normal"),
      toolchains: z.array(z.object({ name: z.string(), version: z.string() })).describe("Each toolchain and its newest version"),
      labels: z.array(z.string()).optional(),
    }),
  ),
});

export const JobsResult = z.object({
  jobs: z.array(
    z.object({ jobId: z.string(), status: z.string(), verdict: z.enum(VERDICTS), repo: z.string().optional(), task: z.string().optional(), worker: z.string().optional(), created: z.string(), tests: Tests.optional() }),
  ),
});

export const ModelsResult = z.object({
  models: z.array(
    z.object({
      id: z.string(),
      name: z.string().describe("The short name `ask_local_model` takes"),
      servers: z.array(z.object({ server: z.string(), running: z.number() })),
      loaded: z.boolean(),
      contextLength: z.number().optional(),
      tools: z.boolean().optional(),
      vision: z.boolean().optional(),
      embeddings: z.boolean().optional(),
      summaries: z.string().optional().describe("Whether it may write failure summaries"),
    }),
  ),
  unusable: z.array(z.object({ server: z.string(), why: z.string() })).optional().describe("Model servers found but not used now, and why"),
});

// The rest of the tools.

export const LogsResult = z.object({
  jobId: z.string(),
  status: z.string().describe("The job's status"),
  totalLines: z.number().describe("Lines in the log so far"),
  done: z.boolean().describe("Whether the log is complete: the job is over"),
  offset: z.number().describe("The first line shown, counted from 0"),
  nextOffset: z.number().describe("The offset that reads the next lines"),
  omittedFrom: z.number().optional().describe("The first line left out to fit the budget"),
  omitted: z.number().optional().describe("How many lines were left out; read them with offset `omittedFrom`"),
  log: z.string().describe("The lines, each with its number"),
});

export const CancelResult = z.object({
  ok: z.boolean().describe("Whether it was cancelled, or was over already"),
  message: z.string(),
  status: z.string().optional().describe("The job's status after the call"),
  cancelled: z.number().optional().describe("For a group: how many of its jobs were cancelled"),
});

export const RebenchResult = z.object({
  ok: z.boolean(),
  message: z.string(),
  benchScore: z.number().optional().describe("The new score; higher is faster"),
});

const ArtifactFile = z.object({ path: z.string(), size: z.number().describe("Bytes") });
export const ArtifactsResult = z.object({
  jobId: z.string(),
  status: z.string().describe("stored, pending, uploading, none, none asked, over cap, failed, refused, expired or deleted"),
  message: z.string().optional(),
  globs: z.array(z.string()).optional().describe("The patterns the job asked for"),
  fileCount: z.number().optional(),
  bytes: z.number().optional(),
  files: z.array(ArtifactFile).optional().describe("The first 200 files"),
  moreFiles: z.number().optional().describe("Files beyond the first 200"),
  expiresAt: z.string().optional(),
  archiveUrl: z.string().optional().describe("All the files as one archive"),
  fileUrl: z.string().optional().describe("One file: add its path, URL-encoded"),
});

export const FetchResult = z.object({
  complete: z.boolean().describe("Whether every file is here: false when some are still coming, were skipped or were already there"),
  jobs: z.array(
    z.object({
      jobId: z.string(),
      status: z.string().describe("downloaded, or why not: pending, uploading, none, expired and so on"),
      dir: z.string().optional().describe("The folder the files went to"),
      files: z.number().optional(),
      bytes: z.number().optional(),
      skipped: z.array(z.string()).optional().describe("Files a job may not write, left out"),
      kept: z.array(z.string()).optional().describe("Files already there, not overwritten (`force` replaces them)"),
    }),
  ),
});

const PluginParam = z.object({
  name: z.string(),
  type: z.string(),
  required: z.boolean().optional(),
  default: z.string().optional(),
  values: z.array(z.string()).optional().describe("The values it may take"),
  description: z.string().optional(),
});
export const PluginsResult = z.object({
  plugins: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      fromRepository: z.boolean().optional().describe("A plugin of this repository (.maison/plugins), which runs only once the owner approved it"),
      params: z.array(PluginParam),
      tool: z.string().optional().describe("The MCP tool of its own, when it has one"),
      splitBy: z.array(z.string()).optional().describe("What it splits over, for a plugin that splits into pieces"),
      disabled: z.boolean().optional(),
      runsOn: z.array(z.string()).describe("The machines that can run it, with what they would use"),
      notOn: z.array(z.string()).describe("The machines that can't, and why"),
    }),
  ),
  problems: z.array(z.string()).optional().describe("Plugin files that didn't load, and why"),
});

export const AgentsResult = z.object({
  agents: z.array(
    z.object({
      agent: z.string(),
      offered: z.array(z.object({ worker: z.string(), version: z.string(), online: z.boolean(), onRequest: z.boolean().optional() })),
      notOffered: z.array(z.object({ worker: z.string(), why: z.string() })).describe("Machines where it is installed but not offered"),
    }),
  ),
});

const Usage = z.object({
  turns: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  costUsd: z.number().optional(),
  credits: z.number().optional(),
  durationMs: z.number(),
});
export const SessionsResult = z.object({
  shared: z.array(
    z.object({ sessionId: z.string(), agent: z.string(), machine: z.string(), project: z.string(), title: z.string().optional(), state: z.string(), lastActive: z.string() }),
  ).describe("Sessions that the machines' helpers share"),
  managed: z.array(
    z.object({ sessionId: z.string(), agent: z.string(), machine: z.string().optional(), title: z.string(), status: z.string(), approvalsWaiting: z.number().optional(), stopped: z.string().optional(), usage: Usage }),
  ).describe("Live sessions started through Maison"),
});

export const SessionResult = z.object({
  sessionId: z.string(),
  agent: z.string(),
  machine: z.string().optional(),
  repo: z.string().optional(),
  status: z.string().describe("starting, working, waiting (for you), approval, stopped or failed"),
  stopped: z.string().optional().describe("Why it ended"),
  usage: Usage,
  events: z.array(z.object({ seq: z.number(), kind: z.string(), text: z.string() })).describe("The latest events, each clipped to 2,000 characters"),
  approvals: z.array(z.object({ approvalId: z.string(), title: z.string(), detail: z.string().optional() })).describe("Approvals it waits for; answer with `session_control`"),
  diff: z.string().optional().describe("For the diff action: the change so far"),
});

export const AnswerResult = z.object({
  status: z.string().describe("done, running (call `get_answer`), failed, or unavailable when no local model can answer"),
  requestId: z.string().optional(),
  text: z.string().optional().describe("The answer"),
  error: z.string().optional(),
  model: z.string().optional(),
  worker: z.string().optional(),
});

export const UseAppResult = z.object({
  app: z.string().describe("The open app's id (g-...), for the next steps and to close it"),
  open: z.boolean().describe("Whether it is still open on some machine"),
  working: z.boolean().describe("Whether a machine is still at work; then call `use_app` with app alone to keep waiting"),
  step: z.number().describe("Which call this answers: 0 is the opening"),
  machines: z.array(z.object({ machine: z.string(), os: z.string(), state: z.string().describe("opening, open or closed"), why: z.string().optional().describe("Why it's closed, or why a step couldn't be done"), printed: z.string().optional().describe("The end of what the app has printed since the last answer") })),
  leftOut: z.array(z.object({ machine: z.string(), why: z.string() })).describe("Machines where it wasn't opened"),
  pictures: z.array(z.object({ machine: z.string(), title: z.string().describe("The window's title"), width: z.number(), height: z.number(), otherWindows: z.array(z.string()).describe("Titles of the app's other windows"), address: z.string().describe("The full picture") })),
  page: z.string().describe("The page with every step and picture"),
});

/** The output schema of each tool that returns data. */
export const MCP_OUTPUTS: Record<string, z.ZodObject<any>> = {
  run: JobResult,
  job: JobResult,
  submit_job: JobResult,
  delegate: JobResult,
  compete_fixes: JobResult,
  bisect: JobResult,
  use_app: UseAppResult,
  agent_pipeline: JobResult,
  run_plugin: JobResult,
  workers: WorkersResult,
  list_jobs: JobsResult,
  list_models: ModelsResult,
  get_logs: LogsResult,
  cancel: CancelResult,
  rebench_worker: RebenchResult,
  list_artifacts: ArtifactsResult,
  fetch_artifacts: FetchResult,
  list_plugins: PluginsResult,
  list_agents: AgentsResult,
  list_sessions: SessionsResult,
  start_session: SessionResult,
  session_send: SessionResult,
  session_control: SessionResult,
  ask_local_model: AnswerResult,
  get_answer: AnswerResult,
};

export function verdictOf(status: string | undefined): Verdict {
  switch (status) {
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "queued":
      return "queued";
    case "running":
    case "assigned":
    case "uploading":
      return "running";
    default:
      return "error";
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const drop = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** A job's or a group's view (the coordinator's jobView, groupView, a flow's view, or the API's) as a JobResult. */
export function jobResult(v: any, next?: string): JobResult {
  if (v?.dryRun) return { verdict: "accepted", status: "dry run" };
  if (v?.groupId && !v.jobId) {
    const jobs = (Array.isArray(v.jobs) ? v.jobs : Array.isArray(v.pieces) ? v.pieces : []).filter((j: any) => typeof j?.jobId === "string");
    const vs = jobs.map((j: any) => verdictOf(j.status));
    // Over when the view says so (done), or when every job is; then passed only if every job passed.
    const over = typeof v.done === "boolean" ? v.done : vs.length > 0 && vs.every((x: Verdict) => x !== "running" && x !== "queued");
    // The coordinator says the group's verdict (its joining step counted, a flow by its own rule); one from before
    // 0.2 only a flow's.
    const own = typeof v.verdict === "string" && (VERDICTS as readonly string[]).includes(v.verdict) ? (v.verdict as Verdict) : undefined;
    const status = !over ? "running" : own ?? (vs.length && vs.every((x: Verdict) => x === "passed") ? "passed" : vs.some((x: Verdict) => x === "failed") ? "failed" : "error");
    const verdict = verdictOf(status);
    return drop({
      verdict,
      groupId: v.groupId,
      status,
      repo: str(v.repo),
      task: str(v.task),
      tests: v.tests && typeof v.tests === "object" ? v.tests : undefined,
      error: v.same && v.same.state !== "passed" ? [v.same.head, ...v.same.lines.slice(0, 20)].join("\n").slice(0, 2000) : undefined,
      answer: v.kind === "bisect" ? str(v.text) : undefined,
      jobs: jobs.map((j: any) => drop({ jobId: j.jobId, status: String(j.status), verdict: verdictOf(j.status), os: str(j.os), worker: str(j.worker) })),
      next: v.kind !== "app" && (verdict === "running" || verdict === "queued") ? next : undefined,
    });
  }
  const verdict = v?.noMatchingWorker ? "error" : verdictOf(v?.status);
  return drop({
    verdict,
    jobId: str(v?.jobId),
    status: String(v?.status ?? "unknown"),
    repo: str(v?.repo),
    task: str(v?.task),
    worker: str(v?.worker),
    durationSec: num(v?.durationSec),
    attempts: num(v?.attempts) ?? (v?.worker ? 1 : undefined),
    retriedBecause: num(v?.attempts) && v.attempts > 1 ? str(v?.retriedBecause) : undefined,
    tests: v?.tests && typeof v.tests === "object" ? v.tests : undefined,
    failures: Array.isArray(v?.failures) ? v.failures.map((f: any) => drop({ name: String(f.name ?? ""), location: str(f.location), message: str(f.message), history: str(f.history?.text) })) : undefined,
    errors: Array.isArray(v?.errors) ? v.errors.map(String) : undefined,
    error: str(v?.error) ?? (v?.noMatchingWorker ? str(v.waitingBecause) : undefined),
    waitingBecause: verdict === "queued" ? str(v?.waitingBecause) : undefined,
    next: verdict === "running" || verdict === "queued" ? next : undefined,
  });
}

/** The coordinator's worker list as a WorkersResult. */
export function workersResult(ws: any[]): z.infer<typeof WorkersResult> {
  return {
    workers: ws.map((w) => {
      const parts = String(w.os ?? "").split(" ");
      return drop({
        workerId: String(w.workerId),
        online: !!w.online,
        os: parts[0] ?? "",
        arch: parts.length > 1 ? parts[parts.length - 1] : undefined,
        busy: num(w.load?.running),
        slots: num(w.load?.maxConcurrentJobs),
        upToDate: typeof w.upToDate === "boolean" ? w.upToDate : undefined,
        placement: str(w.placement),
        toolchains: (w.capabilities ?? []).filter((c: any) => c.type !== "shell" && c.type !== "agent").map((c: any) => ({ name: String(c.type), version: String(c.versions?.[0] ?? "") })),
        labels: Array.isArray(w.labels) && w.labels.length ? w.labels.map(String) : undefined,
      });
    }),
  };
}

/** One line per job, newest first: what list_jobs says in text. */
export function jobsText(jobs: z.infer<typeof JobsResult>["jobs"]): string {
  if (!jobs.length) return "no jobs yet";
  return jobs.map((j) => `${j.jobId} ${j.status}: ${[j.repo, j.task].filter(Boolean).join(" ")}${j.worker ? ` on ${j.worker}` : ""}, ${j.created}${j.tests?.total ? ` (${j.tests.failed ? `${j.tests.failed} of ${j.tests.total} tests failed` : `${j.tests.passed} tests passed`})` : ""}`).join("\n");
}

const clip2k = (t: string) => (t.length > 2000 ? `${t.slice(0, 2000)} [clipped]` : t);
const usageOf = (u: any) => drop({ turns: num(u?.turns) ?? 0, inputTokens: num(u?.inputTokens) ?? 0, outputTokens: num(u?.outputTokens) ?? 0, costUsd: num(u?.costUsd), credits: num(u?.credits), durationMs: num(u?.durationMs) ?? 0 });

/** The plugins view (the coordinator's, or the CLI's with the repository's own) as a PluginsResult. */
export function pluginsResult(r: { plugins: any[]; problems?: string[] }): z.infer<typeof PluginsResult> {
  return drop({
    plugins: r.plugins.map((x) =>
      drop({
        name: String(x.name),
        description: String(x.description ?? ""),
        fromRepository: x.from === "repository" ? true : undefined,
        params: Object.entries<any>(x.params ?? {}).map(([k, p]) =>
          drop({ name: k, type: String(p.type ?? ""), required: p.required ? true : undefined, default: p.default !== undefined ? String(p.default) : undefined, values: Array.isArray(p.values) ? p.values.map(String) : undefined, description: str(p.description) }),
        ),
        tool: x.expose?.command ? String(x.expose.command).replace(/-/g, "_") : undefined,
        splitBy: Array.isArray(x.split?.by) ? x.split.by.map(String) : undefined,
        disabled: x.disabled ? true : undefined,
        runsOn: (x.runsOn ?? []).map(String),
        notOn: (x.notOn ?? []).map(String),
      }),
    ),
    problems: r.problems?.length ? r.problems.map(String) : undefined,
  });
}

/** A managed session's view (session, machine, events, approvals waiting) as a SessionResult. */
export function sessionResult(s: any, machine: string | undefined, events: any[], pending: any[], diff?: string): z.infer<typeof SessionResult> {
  return drop({
    sessionId: String(s.id),
    agent: String(s.agent),
    machine: str(machine),
    repo: str(s.repo),
    status: String(s.status),
    stopped: str(s.stopped),
    usage: usageOf(s.usage),
    events: events.filter((e) => e.kind !== "approval").slice(-20).map((e) => ({ seq: Number(e.seq), kind: String(e.kind), text: clip2k(String(e.text ?? "")) })),
    approvals: pending.map((a) => drop({ approvalId: String(a.id), title: String(a.title), detail: str(a.detail) })),
    diff,
  });
}

/** Shared sessions (the helpers') and managed ones as a SessionsResult. */
export function sessionsResult(shared: any[], managed: any[]): z.infer<typeof SessionsResult> {
  return {
    shared: shared.slice(0, 50).map((r) => drop({ sessionId: String(r.id), agent: String(r.agent), machine: String(r.machine), project: String(r.project), title: str(r.title), state: String(r.state), lastActive: new Date(Number(r.lastActive)).toISOString() })),
    managed: managed.slice(0, 30).map((r) => drop({ sessionId: String(r.id), agent: String(r.agent), machine: str(r.machine), title: String(r.title ?? ""), status: String(r.status), approvalsWaiting: r.pending?.length ? r.pending.length : undefined, stopped: str(r.stopped), usage: usageOf(r.usage) })),
  };
}

/** A local model's answer (the gateway's request) as an AnswerResult. */
export function answerResult(a: { id: string; status: string; text?: string; error?: string; model?: string; workerId?: string } | undefined): z.infer<typeof AnswerResult> {
  if (!a) return { status: "unavailable" };
  return drop({ status: String(a.status), requestId: a.id, text: str(a.text), error: str(a.error), model: str(a.model), worker: str(a.workerId) });
}
