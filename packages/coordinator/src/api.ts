import { z } from "zod";
import { type JobRequirements, namesDotnet, type SdkWant, sdkWant, unsafeEnvNames, factsOf, fill, globToRegExp, parseFrames, parseNeed, Requirements, safeRelative, sanitizeRepoName, type SourceSpec, normWorkerPath, workerPathInside, workerPathOf } from "@maison/shared";
import { sandboxReason, withSandbox } from "./sandbox.js";
import { ensureRoot, repoTrust, trustEntries } from "./trust.js";
import { agentOffers, AgentLimitError, checkAgentTask, routeAgents } from "./agents.js";
import { groupView, jobView, type Coordinator, type SubmitParams } from "./core.js";
import type { Sender } from "./secrets.js";

import { SubmitInput, McpSubmitInput, type AgentFlowStep } from "@maison/shared";
export { SubmitInput, McpSubmitInput };

/** McpSubmitInput -> SubmitInput (env strings to a record, whole seconds). */
export function fromMcpSubmit(i: z.infer<typeof McpSubmitInput>): SubmitInput {
  const env: Record<string, string> = {};
  for (const e of i.env ?? []) {
    const k = e.indexOf("=");
    if (k <= 0) throw new ApiError(400, `env entry "${e}" is not NAME=value`);
    env[e.slice(0, k)] = e.slice(k + 1);
  }
  const params: Record<string, string> = {};
  for (const e of i.params ?? []) {
    const k = e.indexOf("=");
    if (k <= 0) throw new ApiError(400, `params entry "${e}" is not name=value`);
    params[e.slice(0, k)] = e.slice(k + 1);
  }
  return { ...i, env: i.env ? env : undefined, params: i.params ? params : undefined, timeoutSec: i.timeoutSec === undefined ? undefined : Math.round(i.timeoutSec) };
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** More for the program that asked, beside the message. */
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/**
 * Why a job can't run anywhere in this pool, or undefined (Coordinator.needsProblem). When the only thing in the way is
 * the sandbox that a repository nobody has trusted yet needs, the answer says so and `untrusted` names the repository:
 * a new pool of Windows machines, or a Linux one without bubblewrap, would refuse its first job otherwise with nothing
 * to go on.
 */
export function cantRun(c: Coordinator, input: SubmitInput, params: SubmitParams): { error: string; untrusted?: string } | undefined {
  const error = c.needsProblem(params);
  if (!error) return undefined;
  const cfg = c.options.sandbox;
  const byRule = cfg?.untrustedRepos === "sandbox" && params.requirements?.sandbox && !input.sandbox && !input.agent && !params.plugin && !input.requirements?.sandbox;
  if (!byRule || trustEntries(cfg, params.repoName).length) return { error };
  const { sandbox: _, needs, ...rest } = params.requirements!;
  const own = input.requirements?.needs ?? [];
  if (c.needsProblem({ ...params, requirements: { ...rest, needs: needs?.filter((n) => own.includes(n)) } })) return { error };
  return {
    untrusted: params.repoName,
    // A reason of its own (.NET tests in macOS's sandbox) already says what helps.
    error: error.includes("sandbox.trustedRepos") ? error :
      `${params.repoName} is new to this pool. Its jobs run in a sandbox until the pool's owner trusts it, and no machine in the pool has a sandbox for this one. ` +
      `The owner can trust it by running maison run in its folder in a terminal, which asks once, or by adding it to the projects they trust on the dashboard's Settings page, under Jobs`,
  };
}

/**
 * "agent unavailable" (422) unless a machine offers this agent: the one the task is pinned to, else one that takes
 * unpinned jobs (a machine on request takes only jobs pinned to it); the reasons where it isn't offered.
 */
export function offeredOrThrow(c: Coordinator, a: string, worker?: string) {
  const ws = [...c.workers.values()].filter((w) => factsOf(w.info)[`agent.${a}`]);
  if (ws.some((w) => (worker ? w.info.workerId === worker : w.info.placement !== "on-request"))) return;
  const pinOnly = worker ? [] : ws.filter((w) => w.info.placement === "on-request").map((w) => w.info.workerId);
  if (pinOnly.length) throw new ApiError(422, `agent unavailable: no machine offers ${a} without a pin (${pinOnly.join(", ")} take${pinOnly.length > 1 ? "" : "s"} only jobs pinned to ${pinOnly.length > 1 ? "them" : "it"}: --worker ${pinOnly[0]})`);
  const not = agentOffers(c).find((o) => o.agent === a)?.notOffered ?? [];
  throw new ApiError(422, `agent unavailable: no machine ${worker ? `named ${worker} ` : ""}offers ${a} (installed, signed in, and able to sandbox it)${not.length ? `; ${not.map((n) => `${n.worker}: ${n.why}`).join("; ")}` : ""}`);
}

/** Routing: the best agent for a mode, or "agent unavailable" saying why each is not used. */
export function pickAgent(c: Coordinator, mode: string, worker?: string): string {
  const r = routeAgents(c, c.options.agents, mode, { worker });
  if (r.picked.length) return r.picked[0].agent;
  throw new ApiError(422, `agent unavailable: no agent is offered for ${mode}${r.skipped.length ? `; ${r.skipped.map((x) => `${x.agent}: ${x.why}`).join("; ")}` : ""}`);
}

/** The agents of a compete flow: the ones named (each must be offered), or the best `count` (default 2). */
export function competeAgents(c: Coordinator, input: SubmitInput): string[] {
  const f = input.flow!;
  if (f.agents) {
    if (new Set(f.agents).size !== f.agents.length) throw new ApiError(400, "each agent once (flow.agents)");
    f.agents.forEach((a) => offeredOrThrow(c, a, input.requirements?.workerId));
    return f.agents;
  }
  const n = f.count ?? 2;
  const r = routeAgents(c, c.options.agents, "patch", { worker: input.requirements?.workerId });
  if (r.picked.length < 2) throw new ApiError(422, `agent unavailable: competing fixes need at least two agents; the pool offers ${r.picked.map((p) => p.agent).join(", ") || "none"}${r.skipped.length ? `; ${r.skipped.map((x) => `${x.agent}: ${x.why}`).join("; ")}` : ""}`);
  return r.picked.slice(0, n).map((p) => p.agent);
}

/** At most this many repository files become a plugin's items (each its own unit of work). */
const MAX_REPO_ITEMS = 20_000;

/** What each submission's global.json asks for, from withRepoItems (which can wait for git) to resolveSubmit (which can't). */
const sdkOf = new WeakMap<SubmitInput, SdkWant>();

/** What the nearest global.json asks for, from the job's folder up to the top of the project, at a pushed commit. */
async function projectSdk(c: Coordinator, repo: string, sha: string, cwd = ""): Promise<SdkWant | undefined> {
  const parts = cwd.split(/[\\/]+/).filter((x) => x && x !== ".");
  if (parts.includes("..")) return undefined;
  const files = parts.map((_, i) => [...parts.slice(0, parts.length - i), "global.json"].join("/")).concat("global.json");
  const ls = await c.store.git(repo, ["ls-tree", "-l", "-z", sha, "--", ...files]);
  if (ls.code !== 0) return undefined;
  const found = new Map(ls.out.split("\0").flatMap((l) => (([, blob, size, file]) => (file ? [[file, { blob, size: Number(size) }] as const] : []))(/^\S+ blob (\S+) +(\d+)\t(.*)$/s.exec(l) ?? [])));
  const nearest = found.get(files.find((f) => found.has(f)) ?? "");
  if (!nearest || nearest.size > 1024 * 1024) return undefined;
  const text = await c.store.git(repo, ["cat-file", "blob", nearest.blob]);
  return text.code === 0 ? sdkWant(text.out) : undefined;
}

/**
 * A plugin that splits by the repository's files (split.repoFiles), sent with a pushed snapshot and no items:
 * the items become the files matching its globs at that commit. Refused when none match.
 */
export async function withRepoItems(c: Coordinator, input: SubmitInput): Promise<SubmitInput> {
  // A trusted name's push: its first commit, from the store, before resolveSubmit decides on the sandbox.
  const pushed = input.bundleId ? c.getBundle(input.bundleId) : input.ref && input.repoName ? c.findBundleByRef(sanitizeRepoName(input.repoName), input.ref) : undefined;
  if (pushed) await ensureRoot(c, pushed.repo_name, pushed.head_sha);
  // A job with its own PATH or DOTNET_ROOT brings its .NET: no machine can be judged for it.
  const own = Object.keys(input.env ?? {}).some((k) => /^(PATH|DOTNET_ROOT)$/i.test(k));
  if (pushed && !own && !input.plugin && (input.type === "dotnet" || namesDotnet(input.command) || namesDotnet(input.agent?.test))) {
    const sdk = await projectSdk(c, pushed.repo_name, pushed.head_sha, input.cwd);
    if (sdk) sdkOf.set(input, sdk);
  }
  const s = input.shards;
  if (!input.plugin || (s && (s.items || s.frames || s.files || s.tests || s.time !== undefined))) return input;
  const def = c.pluginOf({ name: input.plugin, ...(input.pluginFrom ? { from: input.pluginFrom } : {}) });
  // A split over a parameter's values: the items are the values asked for (or the default).
  const sp = def?.split?.param;
  if (sp && def!.split!.by.includes("list")) {
    const v = input.params?.[sp] ?? def!.params[sp]?.default;
    // A split over machines without machines named: every one that can run it ("*", settled at submit).
    if (v === undefined && def!.split!.machines) return { ...input, shards: { ...s, items: ["*"] } };
    const items = v === undefined ? [] : [...new Set(String(v).split(",").map((x) => x.trim()).filter(Boolean))];
    if (!items.length) throw new ApiError(400, `${def!.name}: say which ${sp} (${(def!.params[sp].values ?? []).join(", ")})`);
    return { ...input, shards: { ...s, items } };
  }
  if (!input.bundleId) return input;
  const rf = def?.split?.repoFiles;
  if (!rf || !def!.split!.by.includes("list")) return input;
  const b = c.getBundle(input.bundleId);
  if (!b) return input; // resolveSubmit says so
  const vars = Object.fromEntries(Object.entries({ ...Object.fromEntries(Object.entries(def!.params).map(([k, p]) => [k, p.default])), ...input.params }).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
  const re = (globs: string[]) => globs.map((g) => globToRegExp(fill(g, vars), false));
  const inc = re(rf.include);
  const exc = re(rf.exclude);
  const r = await c.store.git(b.repo_name, ["ls-tree", "-r", "--name-only", "-z", b.head_sha]);
  if (r.code !== 0) throw new ApiError(500, `could not list the files of ${b.repo_name} @ ${b.head_sha.slice(0, 12)}: ${(r.err || r.out).slice(0, 300)}`);
  const files = r.out.split("\0").filter((f) => f && inc.some((x) => x.test(f)) && !exc.some((x) => x.test(f)));
  if (!files.length) throw new ApiError(400, `${def!.name}: no file of ${b.repo_name} matches ${rf.include.map((g) => fill(g, vars)).join(", ")}${rf.exclude.length ? ` (leaving out ${rf.exclude.join(", ")})` : ""}`);
  if (files.length > MAX_REPO_ITEMS) throw new ApiError(400, `${def!.name}: ${files.length} files match, more than ${MAX_REPO_ITEMS}: narrow it`);
  return { ...input, shards: { ...s, items: files.sort() } };
}

export function resolveSubmit(c: Coordinator, input: SubmitInput, by?: Sender): SubmitParams {
  const sdk = sdkOf.get(input);
  if (input.same) {
    if (!input.allOs) throw new ApiError(400, "same compares the systems of an all-OS run: add allOs (--all-os)");
    input = { ...input, artifacts: [...new Set([...(input.artifacts ?? []), ...input.same])] };
  }
  const unsafe = unsafeEnvNames(input.env);
  if (unsafe.length) throw new ApiError(400, `env can't set ${unsafe.join(", ")}: variables that load code into the shell or sandbox that starts the job, or Maison's own, are refused (names are letters, digits and _)`);
  // An agent job: type agent, its mode the action, on a machine where that agent is installed and signed in.
  if (input.agent) {
    if (input.type || input.action || input.command || input.plugin) throw new ApiError(400, "an agent job has no type, action, command or plugin (the agent and its mode say what runs)");
    if (input.agent.flow) throw new ApiError(400, "agent.flow is set by Maison on a flow's steps; ask for a flow with flow");
    const pin = input.requirements?.workerId;
    // A multi-agent flow: its agents chosen now; the first job's agent says who starts.
    let flow: AgentFlowStep | undefined;
    if (input.flow) {
      if (input.agent.mode !== "patch" || !input.agent.test) throw new ApiError(400, "a flow is about a change: agent.mode patch, with agent.test (the command that says whether it works)");
      if (input.allOs || input.shards) throw new ApiError(400, "a flow doesn't go with allOs or shards");
      if (input.flow.kind === "compete") {
        if (input.flow.reviewer || input.flow.rounds) throw new ApiError(400, "reviewer and rounds go with a pipeline");
        const names = competeAgents(c, input);
        input = { ...input, agent: { ...input.agent, name: names[0] as any } };
        flow = { kind: "compete", step: "candidate", round: 0 };
      } else {
        if (input.flow.agents || input.flow.count) throw new ApiError(400, "agents and count go with compete (a pipeline has agent and reviewer)");
        const implementer = input.agent.name === "auto" ? pickAgent(c, "patch", pin) : input.agent.name;
        const reviewer = !input.flow.reviewer || input.flow.reviewer === "auto" ? (routeAgents(c, c.options.agents, "review", { exclude: [implementer], worker: pin }).picked[0]?.agent ?? implementer) : input.flow.reviewer;
        offeredOrThrow(c, reviewer, pin);
        input = { ...input, agent: { ...input.agent, name: implementer as any } };
        flow = { kind: "pipeline", step: "implement", round: 0, implementer, reviewer, rounds: input.flow?.rounds ?? 2 };
      }
    } else if (input.agent.name === "auto") input = { ...input, agent: { ...input.agent, name: pickAgent(c, input.agent.mode, pin) as any } };
    const a = input.agent!.name;
    offeredOrThrow(c, a, pin);
    if (flow) input = { ...input, agent: { ...input.agent!, flow } };
    if (input.agent!.mode === "review" && !input.agent!.diff?.trim()) throw new ApiError(400, "a review needs the change to review (agent.diff, a unified diff)");
    if (input.agent!.mode !== "patch" && input.agent!.test) throw new ApiError(400, "a test command goes with patch mode");
    let agent;
    try {
      agent = checkAgentTask(c, c.options.agents, input.agent!);
    } catch (e) {
      if (e instanceof AgentLimitError) throw new ApiError(e.status, e.message);
      throw e;
    }
    // The job's own timeout covers the agent's time budget and what comes after (the diff, the test).
    const minutes = agent.budget?.minutes;
    input = { ...input, agent, type: "agent", action: input.agent!.mode, ...(minutes && !input.timeoutSec ? { timeoutSec: Math.round(minutes * 60 + 600) } : {}), requirements: { ...input.requirements, needs: [...(input.requirements?.needs ?? []), `agent.${a}`] } };
  }
  let source: SourceSpec;
  let repoName = input.repoName ? sanitizeRepoName(input.repoName) : undefined;
  if (input.plugin && (input.type || input.action || input.command)) throw new ApiError(400, "a plugin job has no type, action or command (the plugin says what runs)");
  if (!input.plugin && (!input.type || !input.action)) throw new ApiError(400, "type and action are required (or a plugin)");
  if (input.params && !input.plugin) throw new ApiError(400, "params go with a plugin");
  if (input.assets) {
    if (!input.plugin) throw new ApiError(400, "input files (assets) go with a plugin; other jobs take a bundle (maison push)");
    if (!c.assets.manifest(input.assets)) throw new ApiError(404, `unknown asset manifest ${input.assets}; send the files first (maison plugin run does)`);
    source = { kind: "assets", manifest: input.assets };
  } else if (input.dryRun && input.sends && input.plugin) {
    // A check before the files are sent: placed as if they had been.
    source = { kind: "assets", manifest: "0".repeat(64) };
  } else if (input.plugin && !input.bundleId && !input.ref && !input.gitUrl) {
    source = { kind: "none" };
  } else if (input.bundleId) {
    const b = c.getBundle(input.bundleId);
    if (!b) throw new ApiError(404, `unknown bundleId ${input.bundleId}; run \`maison push\` in the repo first`);
    if (repoName && repoName !== b.repo_name) throw new ApiError(400, `bundle ${b.id} belongs to repo ${b.repo_name}, not ${repoName}`);
    repoName = b.repo_name;
    source = { kind: "bundle", bundleId: b.id, headSha: b.head_sha };
  } else if (input.gitUrl) {
    if (!input.ref) throw new ApiError(400, "gitUrl requires ref");
    // A worker fetches it as its own user, outside any sandbox: a folder, or an address it signs in to, would hand the
    // sender projects that only the worker may open.
    if (!/^https:\/\/[^/]/i.test(input.gitUrl)) throw new ApiError(400, "gitUrl must be a public https:// address; send any other project with maison run or maison push");
    repoName ??= sanitizeRepoName(input.gitUrl.split(/[/:]/).pop() ?? "repo");
    source = { kind: "git", url: input.gitUrl, ref: input.ref };
  } else if (input.ref) {
    if (!repoName) throw new ApiError(400, "ref without gitUrl requires repoName");
    const b = c.findBundleByRef(repoName, input.ref);
    if (!b) throw new ApiError(404, `no pushed bundle of ${repoName} has head ${input.ref}`);
    source = { kind: "bundle", bundleId: b.id, headSha: b.head_sha };
  } else {
    throw new ApiError(400, "one of bundleId, assets, ref or gitUrl+ref is required");
  }
  // Pinning to a worker that never registered is almost always a typo: refuse it rather than queue it for the grace
  // period. (A known worker that is offline still gets the grace.)
  const pinned = input.requirements?.workerId;
  if (pinned && !c.workers.has(pinned)) throw new ApiError(400, `unknown worker ${pinned}; known: ${[...c.workers.keys()].sort().join(", ") || "none"}`);
  // A type nothing defines is refused here, before any job exists.
  if (!input.plugin && input.type && input.type !== "plugin" && !c.knownTypes().includes(input.type))
    throw new ApiError(400, `no toolchain adapter named ${input.type} (known: ${c.knownTypes().join(", ")})`);
  for (const n of input.requirements?.needs ?? []) {
    try {
      parseNeed(n);
    } catch (e: any) {
      throw new ApiError(400, e.message);
    }
  }
  if (input.allOs && input.requirements?.workerId) throw new ApiError(400, "allOs runs on one worker per OS; it can't be pinned to a worker");
  if (input.command && /[\r\n]/.test(input.command)) throw new ApiError(400, "command must be a single line");
  if (input.shards && input.allOs) throw new ApiError(400, "shards and allOs don't go together");
  if (input.plugin && input.allOs) throw new ApiError(400, "a plugin runs wherever it can; allOs is for type/action jobs");
  if (input.shards && [input.shards.frames, input.shards.items, input.shards.files, input.shards.time].filter(Boolean).length > 1) throw new ApiError(400, "shards takes one of frames, items, files or time");
  if (input.shards?.tests && [input.shards.frames, input.shards.items, input.shards.files, input.shards.time].some(Boolean)) throw new ApiError(400, "shards.tests splits a test action; it doesn't go with frames, items, files or time");
  if (input.shards?.tests && input.plugin) throw new ApiError(400, "shards.tests is for test actions, not plugins");
  if (input.shards && !input.shards.tests && input.shards.time === undefined && ![input.shards.frames, input.shards.items, input.shards.files].some(Boolean)) throw new ApiError(400, "shards needs one of frames, items, files, time or tests");
  if (input.shards?.time && !input.plugin) throw new ApiError(400, "a time split is for plugins that split by time");
  if (input.shards?.files) {
    if (!input.assets) throw new ApiError(400, "shards by files need the files sent (assets)");
    const have = new Set(c.assets.manifest(input.assets)!.map((f) => f.path));
    const missing = input.shards.files.map((f) => safeRelative(f.replace(/\\/g, "/")) ?? f).filter((f) => !have.has(f));
    if (missing.length) throw new ApiError(400, `not among the files sent: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}`);
  }
  if (input.shards?.frames) {
    try {
      parseFrames(input.shards.frames);
    } catch (e: any) {
      throw new ApiError(400, e.message);
    }
  }
  if (input.cwd && (input.cwd.includes("..") || /^([/\\]|[A-Za-z]:)/.test(input.cwd))) throw new ApiError(400, "cwd must be a relative path inside the repo");
  // A plugin that splits by time does so unless told otherwise (or given other work).
  const byTime = !!input.plugin && (input.shards?.time ?? (!input.shards && !!c.pluginOf({ name: input.plugin, ...(input.pluginFrom ? { from: input.pluginFrom } : {}) })?.split?.by.includes("time")));
  const split = input.shards?.frames ? (/^[^,]*$/.test(input.shards.frames) ? "range" : "list") : input.shards?.items ? "list" : input.shards?.files ? "files" : byTime ? "time" : "none";
  if (input.pluginFrom && !input.plugin) throw new ApiError(400, "pluginFrom goes with plugin (its name)");
  const from = input.pluginFrom ? { repo: sanitizeRepoName(input.pluginFrom.repo), manifest: input.pluginFrom.manifest } : undefined;
  const plugin = input.plugin
    ? c.pluginSpec(input.plugin, input.params ?? {}, { manifest: input.assets, split: split === "range" && "items" in parseFrames(input.shards!.frames!) ? "list" : split, from })
    : undefined;
  // Files already on a worker (worker:PATH), read in place: only inside that worker's sharedFolders, and the
  // job runs only there.
  const onWorker = input.plugin ? Object.values(input.params ?? {}).flatMap((v) => (String(v).startsWith("[") ? (JSON.parse(String(v)) as unknown[]).map(String) : [String(v)])).map(workerPathOf).filter((x): x is string => !!x) : [];
  if (onWorker.length) {
    const ws = [...c.workers.values()].map((w) => w.info).sort((x, y) => x.workerId.localeCompare(y.workerId));
    const folders = (i: (typeof ws)[number]) => i.sharedFolders ?? [];
    const listed = (i: (typeof ws)[number]) => `${i.workerId}: ${folders(i).join(", ") || "none listed"}`;
    const bad = onWorker.find((p) => !normWorkerPath(p));
    if (bad) throw new ApiError(400, `worker:${bad}: give an absolute path on that machine, without ".." (e.g. worker:D:/Videos/film.mkv)`);
    const fits = (i: (typeof ws)[number]) => onWorker.every((p) => workerPathInside(p, folders(i), i.os.family));
    let pin = input.requirements?.workerId;
    if (pin) {
      const i = c.workers.get(pin)!.info;
      const out = onWorker.filter((p) => !workerPathInside(p, folders(i), i.os.family));
      if (out.length) throw new ApiError(400, `${out.map((p) => `worker:${p}`).join(", ")} ${out.length > 1 ? "are" : "is"} not inside a folder ${pin} shares (worker.json sharedFolders: ${folders(i).join(", ") || "none listed"})`);
    } else {
      const can = ws.filter(fits);
      if (can.length !== 1)
        throw new ApiError(400, can.length ? `${onWorker.map((p) => `worker:${p}`).join(", ")} could be on ${can.map((i) => i.workerId).join(" or ")}: say which with --worker (MCP worker)` : `no worker shares a folder with ${onWorker.map((p) => `worker:${p}`).join(", ")} (worker.json sharedFolders; ${ws.map(listed).join("; ") || "no workers"})`);
      pin = can[0].workerId;
    }
    input = { ...input, requirements: { ...input.requirements, workerId: pin } };
  }
  // The free space it needs: its input files, plus its outputs (as big as the inputs unless the plugin says).
  let requirements: JobRequirements | undefined = sdk ? { ...input.requirements, sdk } : input.requirements;
  if (input.assets && requirements?.minDiskMB === undefined) {
    const bytes = c.assets.manifest(input.assets)!.reduce((a, f) => a + f.size, 0);
    const factor = c.pluginOf({ name: input.plugin!, ...(from ? { from } : {}) })?.outputSize ?? 1;
    const mb = Math.ceil((bytes * (1 + factor)) / 1048576);
    if (mb > 0) requirements = { ...requirements, minDiskMB: mb };
  }
  // The tool's own arguments, as the sender writes them (maison ffmpeg): with those, FFmpeg reads and writes any file.
  const freeArgs = !!plugin && Object.values(c.pluginOf(plugin)?.params ?? {}).some((p) => p.type === "args");
  // The helper starts the program as the signed-in user, outside any sandbox.
  if (plugin && (requirements?.sandbox || input.sandbox) && c.defs.tools.get(c.pluginOf(plugin)?.tool ?? "")?.helper)
    throw new ApiError(403, `${plugin.name} can't run sandboxed, as this job must: a machine's helper starts the program outside the sandbox, as the signed-in user`);
  if (plugin) repoName ??= sanitizeRepoName(plugin.title.split(" ").slice(1).join(" ").replace(/\.[^.]+$/, "") || plugin.name);
  return {
    repoName: repoName!,
    source,
    type: plugin ? "plugin" : input.type!,
    action: plugin ? plugin.name : input.action!,
    command: input.command,
    args: input.args,
    cwd: input.cwd,
    env: input.env,
    // Sandboxed when asked, an agent, or from a repository the coordinator doesn't trust (when it says so).
    requirements: sandboxReason(
      c.options.sandbox,
      { repoName: repoName!, type: plugin ? "plugin" : input.type!, ownArgs: freeArgs && !(by && by !== "pool" && by.owner), requirements: { ...requirements, ...(input.sandbox ? { sandbox: true } : {}) } },
      () => repoTrust(c, repoName!, source.kind === "bundle" ? source.headSha : undefined),
    )
      ? withSandbox(requirements, plugin ? undefined : c.defs.adapters.get(input.type!)?.actions[input.action!]?.sandbox?.needs)
      : requirements,
    ...(input.agent ? { agent: input.agent } : {}),
    timeoutSec: input.timeoutSec,
    clean: input.clean,
    ...(input.artifacts?.length ? { artifacts: input.artifacts } : {}),
    ...(input.same ? { same: { globs: input.same, notRun: [] } } : {}),
    ...(input.keepOnFailure ? { keepOnFailure: true } : {}),
    // An agent's diff and its answer come back as artifacts.
    ...(input.agent ? { artifacts: [...new Set([...(input.artifacts ?? []), ...(input.agent.mode === "patch" ? ["maison-patch.diff"] : []), "maison-agent.json"])] } : {}),
    // A plugin keeps its outputs (the plugin's globs) unless told otherwise.
    ...(plugin ? { plugin, artifacts: input.artifacts?.length ? input.artifacts : (c.pluginOf(plugin)?.outputs.globs ?? ["**"]) } : {}),
  };
}

/**
 * Take a submission, or refuse it and remember that for the dashboard (a dry run too: the CLI asks with one before it
 * sends files). `from` is where it came from, as originOf says it.
 */
export function submitOrRefuse(c: Coordinator, input: SubmitInput, from: string, by?: Sender): any {
  let params: SubmitParams | undefined;
  const what = () => (params?.plugin?.title ?? input.plugin ?? input.command ?? (input.type ? `${input.type}/${input.action}` : "a job")).split("\n")[0].slice(0, 200);
  const project = () => params?.repoName ?? input.repoName ?? "";
  try {
    params = { ...resolveSubmit(c, input, by), origin: from, ...(by ? { by } : {}) };
    // needs no registered worker meets: refuse now, naming the entry, rather than queue it forever.
    const unmet = cantRun(c, input, params);
    if (unmet) throw new ApiError(422, unmet.error, unmet.untrusted ? { untrusted: unmet.untrusted } : undefined);
    const view = submitResolved(c, input, params);
    c.refusals.taken(project(), what());
    return view;
  } catch (e) {
    // Only what the pool can't do (422): a mistake in the request is for whoever typed it.
    if (e instanceof ApiError && e.status === 422) {
      const untrusted = (e.extra as { untrusted?: string } | undefined)?.untrusted;
      c.refusals.add({ project: project(), what: what(), error: e.message, from: from.split("@")[0], ...(untrusted ? { untrusted } : {}) });
    }
    throw e;
  }
}

/** What a split runs over when the request names it: a range of numbers, values as they are, or files, whose names have "/". */
function given(c: Coordinator, { shards }: SubmitInput, { plugin }: SubmitParams): { start: number; end: number } | { items: string[] } | undefined {
  if (shards?.frames) return parseFrames(shards.frames);
  const files = shards?.files ?? (plugin && c.pluginOf(plugin)?.split?.repoFiles ? shards?.items : undefined);
  const items = files ? files.map((f) => f.replace(/\\/g, "/")) : shards?.items;
  return items && { items };
}

/** Queue a resolved submission: one job, one per OS (allOs), or a split job (shards, or a plugin); its view. */
export function submitResolved(c: Coordinator, input: SubmitInput, params: SubmitParams): any {
  if (input.dryRun) return checkResolved(c, input, params);
  if (params.agent?.flow) return c.flows.start(params, params.agent.flow.kind === "compete" ? competeAgents(c, input) : []);
  if (input.allOs) return groupView(c, c.submitGroup(params).groupId);
  if (input.shards?.tests) return groupView(c, c.testSplits.submit(params, input.shards.tests).groupId);
  if (params.plugin?.split === "time") {
    const g = c.submitWork(params, { time: true });
    return { ...groupView(c, g.groupId!), ...(g.note ? { note: g.note } : {}) };
  }
  const what = given(c, input, params);
  if (what && input.shards) {
    const g = c.submitWork(params, what, { size: input.shards.size, keepGoing: !(input.shards.failFast ?? !!input.plugin), ...(input.shards.name ? { valueName: input.shards.name } : {}) });
    return { ...groupView(c, g.groupId!), ...(g.note ? { note: g.note } : {}) };
  }
  const r = params.plugin ? c.submitWork(params) : { jobs: [c.submitJob(params)] };
  return { ...jobView(c, r.jobs[0]), ...("note" in r && r.note ? { note: r.note } : {}) };
}

/** A dry run: the real submission's checks and refusals, nothing queued. */
function checkResolved(c: Coordinator, input: SubmitInput, params: SubmitParams): { dryRun: true; ok: true; note?: string } {
  let note: string | undefined;
  if (params.plugin && !input.allOs && !input.shards?.tests && !params.agent?.flow) {
    const what = params.plugin.split === "time" ? { time: true as const } : given(c, input, params);
    note = c.submitWork(params, what, { dryRun: true }).note;
  }
  return { dryRun: true, ok: true, ...(note ? { note } : {}) };
}
