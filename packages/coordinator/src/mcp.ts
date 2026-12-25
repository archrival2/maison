import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { applyToJob, offeredModel, ProfileError, type Applied } from "./profiles.js";
import { z } from "zod";
import { answerResult, instructionsFor, formatVerdict, jobResult, jobsText, MCP_OUTPUTS, pluginsResult, sessionResult, sessionsResult, verdictOf, workersResult, mcpOk, mcpFail, mcpNext as NEXT } from "@maison/shared";
import { buildInfo, MAX_WAIT_SEC, DEFAULT_WAIT_SEC, LOG_BUDGET, budgetLog, logOverview, OVERVIEW_TAIL_LINES, workerLine, TERMINAL_STATUSES, allows, MCP_TOOLS, pluginsListText } from "@maison/shared";
import { artifactsView, groupView, jobView, type Coordinator } from "./core.js";
import { modelName } from "./summary.js";
import { ApiError, fromMcpSubmit, submitOrRefuse, withRepoItems } from "./api.js";
import { agentOffers } from "./agents.js";
import { agentsListText, msessionsListText, msessionText, sessionsText } from "@maison/shared";
import { pendingApprovals, type Actor } from "./msessions.js";


/** The summary for the agent to read, verdict first, and the same result as data (MCP_OUTPUTS). */
const both = (summary: string, data: Record<string, unknown>): Result => mcpOk(summary, data);
/** A job's or group's view: its verdict text and its JobResult. */
const viewResult = (v: any): Result => {
  const id = v.groupId && !v.jobId ? v.groupId : v.jobId;
  const summary = v.dryRun ? `accepted: a dry run; nothing was queued${v.note ? `. ${v.note}` : ""}` : v.groupId && !v.jobId ? String(v.text ?? `group ${v.groupId}`) : formatVerdict(v, { continueHint: (j) => `job ${j} is still running: ${NEXT(j)}` });
  return both(summary, jobResult(v, NEXT(id)));
};
const fail = (msg: string): Result => mcpFail(msg);

type Result = { content: { type: "text"; text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> };

export function createMcpServer(c: Coordinator, publicUrl = "", scopes: readonly string[] = ["owner"], prof: Applied = { names: [], needs: {} }, origin?: string, actor?: Actor): McpServer {
  // The tools this key and profile get, and instructions that name only those.
  const offeredTools = MCP_TOOLS.filter((t) => !t.local && allows(scopes, t.scope) && (!prof.tools || prof.tools.has(t.name))).map((t) => t.name);
  const mcp = new McpServer({ name: "maison", version: buildInfo().version }, { instructions: instructionsFor(offeredTools, "coordinator") });
  /** A model this client's profile offers (all, without a profile that names models). */
  const offered = (id: string) => offeredModel(prof, id, c.models.targets());
  // Every tool of the catalogue that needs no client files; those the key doesn't allow are not registered at all
  // (a call to one is "unknown tool").
  const handlers: Record<string, (a: any) => Promise<Result>> = {};
  const server = {
    registerTool: (name: string, _meta: unknown, fn: (a: any) => Promise<Result> | Result) => {
      handlers[name] = async (a) => fn(a);
    },
  };

  server.registerTool(
    "workers",
    {},
    async ({ detail, ...f }) => {
      const ws = c.listWorkers({ ...f, onlineOnly: f.onlineOnly ?? true });
      const data = workersResult(ws);
      if (detail) return both(JSON.stringify(ws, null, 2), data);
      if (!ws.length) return both("no workers match", data);
      const pad = Math.max(...ws.map((w) => w.workerId.length));
      return both(ws.map((w) => workerLine(w, pad)).join("\n"), data);
    },
  );

  server.registerTool(
    "submit_job",
    {},
    async (input) => {
      try {
        const i = await withRepoItems(c, applyToJob(prof, fromMcpSubmit(input), c.options.defaultTimeoutSec));
        return viewResult(submitOrRefuse(c, i, origin ?? "", actor));
      } catch (e) {
        if (e instanceof ApiError || e instanceof ProfileError) return fail(e.message);
        throw e;
      }
    },
  );

  server.registerTool(
    "job",
    {},
    async ({ jobId, wait }) => {
      const ms = Math.min(MAX_WAIT_SEC, wait ?? DEFAULT_WAIT_SEC) * 1000;
      if (jobId.startsWith("g-")) {
        await c.waitForGroup(jobId, ms);
        const g = groupView(c, jobId);
        return g ? viewResult(g) : fail(`no such group ${jobId}`);
      }
      await c.waitForJob(jobId, ms);
      const j = c.getJob(jobId);
      return j ? viewResult(jobView(c, j)) : fail(`no such job ${jobId}`);
    },
  );

  server.registerTool(
    "list_artifacts",
    {},
    async ({ jobId, wait }) => {
      let j = c.getJob(jobId);
      if (!j) return fail(`no such job ${jobId}`);
      const until = Date.now() + Math.min(MAX_WAIT_SEC, wait ?? 0) * 1000;
      while (Date.now() < until && ["pending", "uploading"].includes(String(artifactsView(c, j)?.status ?? ""))) {
        await new Promise((r) => setTimeout(r, 500));
        j = c.getJob(jobId)!;
      }
      const v = artifactsView(c, j) as any;
      if (!v) return both(`${jobId}: none asked: the job didn't ask for artifacts`, { jobId, status: "none asked", message: "the job didn't ask for artifacts" });
      const data: Record<string, unknown> = {
        jobId,
        status: String(v.status),
        ...(v.message ? { message: String(v.message) } : {}),
        ...(Array.isArray(v.globs) ? { globs: v.globs.map(String) } : {}),
        ...(typeof v.files === "number" ? { fileCount: v.files } : {}),
        ...(typeof v.bytes === "number" ? { bytes: v.bytes } : {}),
        ...(v.expiresAt ? { expiresAt: String(v.expiresAt) } : {}),
      };
      if (v.status !== "stored") return both(`${jobId}: ${v.status}${v.message ? `: ${v.message}` : ""}`, data);
      const files = c.artifacts.manifest(jobId);
      const base = `${publicUrl.replace(/\/+$/, "")}/api/jobs/${jobId}/artifacts`;
      Object.assign(data, { files: files.slice(0, 200).map((f) => ({ path: f.path, size: f.size })), ...(files.length > 200 ? { moreFiles: files.length - 200 } : {}), archiveUrl: `${base}/archive`, fileUrl: `${base}/file?path=` });
      const list = files.slice(0, 200).map((f) => `  ${f.path} (${f.size} bytes)`);
      return both([`${jobId}: stored, ${files.length} file${files.length === 1 ? "" : "s"}${v.expiresAt ? `, kept until ${v.expiresAt}` : ""}`, ...list, ...(files.length > 200 ? [`  and ${files.length - 200} more`] : []), `all of them as one archive: ${base}/archive`, `one file: ${base}/file?path=<path>`].join("\n"), data);
    },
  );

  server.registerTool(
    "get_logs",
    {},
    async (a) => {
      const { jobId, stream, waitSec } = a;
      const offset = a.offset === undefined ? undefined : Math.trunc(a.offset);
      const limit = a.limit === undefined ? undefined : Math.trunc(a.limit);
      const budget = a.budget === undefined ? undefined : Math.trunc(a.budget);
      let j = c.getJob(jobId);
      if (!j) return fail(`no such job ${jobId}`);
      if (offset === undefined && limit === undefined && !waitSec) {
        // No offset: the whole log at a glance, its start and as much of its end as fits.
        const total = c.getLogs(jobId, 0, 0, stream)!.totalLines;
        const head = c.getLogs(jobId, 0, 30, stream)!.lines;
        const tailStart = Math.max(0, total - OVERVIEW_TAIL_LINES);
        const page = c.getLogs(jobId, tailStart, OVERVIEW_TAIL_LINES, stream)!;
        const o = logOverview(head, page.lines, tailStart, page.totalLines, budget ?? LOG_BUDGET);
        const header = `job ${jobId} [${page.status}] ${page.totalLines} lines${page.done ? " (end)" : "; still running"}${o.omitted ? `; lines ${o.omittedFrom}-${o.omittedFrom! + o.omitted - 1} omitted: read them with offset ${o.omittedFrom}, limit up to 2000` : ""}`;
        return both([header, o.text].join("\n"), { jobId, status: String(page.status), totalLines: page.totalLines, done: !!page.done, offset: 0, nextOffset: page.totalLines, ...(o.omitted ? { omittedFrom: o.omittedFrom, omitted: o.omitted } : {}), log: o.text });
      }
      let off = offset ?? 0;
      if (off < 0) off = Math.max(0, j.logLines + off);
      const until = Date.now() + Math.min(MAX_WAIT_SEC, waitSec ?? 0) * 1000;
      while (Date.now() < until && j && j.logLines <= off && !(TERMINAL_STATUSES as string[]).includes(j.status)) {
        await new Promise((r) => setTimeout(r, 500));
        j = c.getJob(jobId);
      }
      const page = c.getLogs(jobId, off, limit ?? 200, stream);
      if (!page) return fail(`no such job ${jobId}`);
      const cut = budgetLog(page.lines, budget ?? LOG_BUDGET, page.offset);
      const header = `job ${jobId} [${page.status}] lines ${page.offset}-${page.nextOffset - 1} of ${page.totalLines}${page.done ? " (end)" : `; next offset ${page.nextOffset}`}${cut.omitted ? `; ${cut.omitted} lines omitted from this page (offset ${cut.omittedFrom}, limit ${cut.omitted} reads them)` : ""}`;
      return both([header, cut.text].join("\n"), { jobId, status: String(page.status), totalLines: page.totalLines, done: !!page.done, offset: page.offset, nextOffset: page.nextOffset, ...(cut.omitted ? { omittedFrom: cut.omittedFrom, omitted: cut.omitted } : {}), log: cut.text });
    },
  );

  server.registerTool(
    "cancel",
    {},
    async ({ jobId }: any) => {
      const r: { ok: boolean; message: string; status?: string; cancelled?: number } = jobId.startsWith("g-") ? c.cancelGroup(jobId) : c.cancelJob(jobId);
      return both(r.message, { ok: r.ok, message: r.message, ...(r.status ? { status: r.status } : {}), ...(typeof r.cancelled === "number" ? { cancelled: r.cancelled } : {}) });
    },
  );

  server.registerTool(
    "rebench_worker",
    {},
    async ({ workerId }: any) => {
      const r = await c.rebench(workerId);
      return both(`${r.message}${r.benchScore !== undefined ? ` (score ${r.benchScore})` : ""}`, { ok: r.ok, message: r.message, ...(typeof r.benchScore === "number" ? { benchScore: r.benchScore } : {}) });
    },
  );

  server.registerTool(
    "list_jobs",
    {},
    async ({ limit }) => {
      const jobs = c.listJobs(Math.trunc(limit ?? 15)).map((j) => ({
        jobId: j.id,
        status: j.status,
        verdict: verdictOf(j.status),
        repo: j.repoName,
        task: `${j.type}/${j.action}`,
        ...(j.workerId ? { worker: j.workerId } : {}),
        created: new Date(j.createdAt).toISOString(),
        ...(j.summary?.tests ? { tests: j.summary.tests } : {}),
      }));
      return both(jobsText(jobs), { jobs });
    },
  );

  server.registerTool("list_plugins", {}, async () => {
    const v = c.pluginsView() as any;
    return both(pluginsListText(v), pluginsResult(v));
  });

  // ---------- local models ----------
  const NO_MODEL = "No local model is available: no exposed model server in the pool has a model loaded. Do the task without one.";

  server.registerTool(
    "list_models",
    {},
    async () => {
      const ms = c.gateway.models().filter((m) => offered(m.id));
      const meta = (m: { contextLength?: number; tools?: boolean; vision?: boolean; embeddings?: boolean }) =>
        [m.contextLength ? `context ${m.contextLength.toLocaleString("en-US")}` : "", m.tools ? "tools" : "", m.vision ? "vision" : "", m.embeddings ? "embeddings" : ""].filter(Boolean).join(", ");
      const usable = ms.map((m) => {
        const t = c.models.targets().find((x) => x.model === m.id)!;
        const ev = c.modelsStatus().servers.find((s) => s.key === t.key)?.models.find((x) => x.id === m.id)?.summaries;
        const extra = [meta(t.info), m.loaded ? "loaded" : "not loaded (this server may load it on request)", ev ? `summaries: ${ev.state}${ev.named !== undefined ? ` (${ev.named}/${ev.total})` : ""}` : ""].filter(Boolean).join("; ");
        return `${m.id}\n  short name ${m.name}; on ${m.servers.map((s) => `${s} (${c.gateway.inFlight(s)} running)`).join(", ")}${extra ? `\n  ${extra}` : ""}`;
      });
      // Servers found but not used, so an agent can tell the owner what to expose.
      const unusedServers = c.models.servers().filter((v) => v.online && (!v.exposed || !v.models.some((m) => m.loaded)));
      const why = (v: (typeof unusedServers)[number]) => v.note ?? (v.exposed ? "no model loaded now" : "found, not exposed");
      const unused = unusedServers.map((v) => `${v.key} (${v.engine}, ${v.models.length} model(s)): ${why(v)}`);
      const unusedRows = unusedServers.map((v) => ({ server: v.key, why: why(v) }));
      const data = {
        models: ms.map((m) => {
          const t = c.models.targets().find((x) => x.model === m.id)!;
          const ev = c.modelsStatus().servers.find((s) => s.key === t.key)?.models.find((x) => x.id === m.id)?.summaries;
          return {
            id: m.id,
            name: m.name,
            servers: m.servers.map((s) => ({ server: s, running: c.gateway.inFlight(s) })),
            loaded: !!m.loaded,
            ...(t.info.contextLength ? { contextLength: t.info.contextLength } : {}),
            ...(t.info.tools ? { tools: true } : {}),
            ...(t.info.vision ? { vision: true } : {}),
            ...(t.info.embeddings ? { embeddings: true } : {}),
            ...(ev ? { summaries: ev.state } : {}),
          };
        }),
        ...(unusedRows.length ? { unusable: unusedRows } : {}),
      };
      if (!usable.length) return both([`No local models can answer now. ${NO_MODEL}`, ...(unused.length ? ["", "Model servers in the pool:", ...unused] : [])].join("\n"), data);
      return both([...usable, ...(unused.length ? ["", "Not usable now:", ...unused] : [])].join("\n"), data);
    },
  );

  const answerText = (a: { id: string; status: string; text?: string; error?: string; model?: string; workerId?: string; createdAt: number }) =>
    a.status === "running"
      ? `RUNNING: request ${a.id}, ${Math.round((Date.now() - a.createdAt) / 1000)} s so far. Call get_answer with requestId ${a.id} (waitSec up to ${MAX_WAIT_SEC}) to keep waiting.`
      : a.status === "failed"
        ? `FAILED: request ${a.id}: ${a.error}. The local model could not answer; continue without it.`
        : `ANSWER from ${a.model ? modelName(a.model) : "?"} on ${a.workerId} (a local model; check what matters):\n${a.text}`;

  server.registerTool(
    "ask_local_model",
    {},
    async ({ prompt, model, maxTokens, waitSec }) => {
      let a;
      if (prof.models) {
        if (model && !offered(c.gateway.models().find((m) => m.id === model || m.name === model)?.id ?? model)) return fail(`model ${model} isn't offered to this client (profile ${prof.names.join(", ")}); list_models shows the ones that are`);
        model ??= c.gateway.models().find((m) => offered(m.id))?.id;
        if (!model) return both(NO_MODEL, answerResult(undefined));
      }
      try {
        a = c.gateway.ask(prompt, model, maxTokens);
      } catch (e: any) {
        if (e?.code === "no_local_model") return both(NO_MODEL, answerResult(undefined));
        if (e?.code === "model_not_loaded") return fail(e.message);
        throw e;
      }
      if (waitSec) await c.gateway.answer(a.id, waitSec);
      return both(a.status === "running" ? `Started request ${a.id}. Call get_answer with requestId ${a.id} to get the answer (it waits up to ${MAX_WAIT_SEC} s).` : answerText(a), answerResult(a));
    },
  );

  server.registerTool("list_agents", {}, async () => {
    const list = agentOffers(c);
    return both(agentsListText(list, c.msessions?.options().options), { agents: list.map((a) => ({ agent: a.agent, offered: a.offered.map((o) => ({ ...o })), notOffered: a.notOffered.map((n) => ({ ...n })) })) });
  });
  server.registerTool("list_sessions", {}, async (f) => {
    const m = c.msessions;
    const rows = m ? m.list({ machine: f.machine, agent: f.agent }, actor) : [];
    const shared = c.helpers?.sessions(f, actor) ?? [];
    const managed = m ? `\n\n${rows.length ? "Managed sessions:\n" : ""}${msessionsListText(rows, m.options().options)}` : "";
    return both(sessionsText(shared) + managed, sessionsResult(shared, rows));
  });

  // Managed sessions: follow-ups wait for the turn's end (or an approval), then show what's new.
  const followed = async (id: string, after: number, waitSec: number) => {
    const m = c.msessions!;
    const until = Date.now() + waitSec * 1000;
    let v = await m.events(id, after, 0);
    for (;;) {
      const settled = ["waiting", "approval", "stopped", "failed"].includes(v.session.status) && v.events.some((e) => e.kind !== "user");
      if (settled || Date.now() >= until) break;
      await m.events(id, v.events.at(-1)?.seq ?? after, Math.min(5000, until - Date.now()));
      v = await m.events(id, after, 0);
    }
    const pending = pendingApprovals(m.get(id));
    return both(msessionText({ ...v.session, machine: v.machine }, v.events, pending), sessionResult(v.session, v.machine, v.events, pending));
  };
  server.registerTool("session_send", {}, async ({ sessionId, text: t, wait }) => {
    if (!c.msessions) return fail("managed sessions need the coordinator's server");
    const last = c.msessions.get(sessionId).events.at(-1)?.seq ?? -1;
    await c.msessions.act(sessionId, "msession.send", { text: t }, actor);
    return followed(sessionId, last, wait ?? MAX_WAIT_SEC);
  });
  server.registerTool("session_control", {}, async ({ sessionId, action, approvalId, after, wait }) => {
    const m = c.msessions;
    if (!m) return fail("managed sessions need the coordinator's server");
    if (action === "read") {
      const v = await m.events(sessionId, after ?? -1, Math.min(wait ?? 0, MAX_WAIT_SEC) * 1000, actor);
      const pending = pendingApprovals(m.get(sessionId));
      return both(msessionText({ ...v.session, machine: v.machine }, v.events, pending), sessionResult(v.session, v.machine, v.events, pending));
    }
    if (action === "diff") {
      const r = await m.act(sessionId, "msession.diff", undefined, actor);
      const diff = r.diff?.trim() ? (r.diff.length > 200_000 ? r.diff.slice(0, 200_000) + "\n[clipped at 200,000 characters]" : r.diff) : "";
      const v = await m.events(sessionId, -1, 0);
      return both(diff ? `The change so far in session ${sessionId}'s snapshot (not applied anywhere):\n${diff}` : `Session ${sessionId} hasn't changed anything yet.`, sessionResult(v.session, v.machine, [], pendingApprovals(m.get(sessionId)), diff));
    }
    if (action === "approve" || action === "deny") {
      if (!approvalId) return fail("approvalId is needed (from the session's APPROVAL line)");
      const last = m.get(sessionId).events.at(-1)?.seq ?? -1;
      await m.act(sessionId, "msession.approve", { approvalId, allow: action === "approve" }, actor);
      return followed(sessionId, last, wait ?? MAX_WAIT_SEC);
    }
    await m.act(sessionId, `msession.${action}` as "msession.stop", undefined, actor);
    const v = await m.events(sessionId, -1, 0);
    return both(msessionText({ ...v.session, machine: v.machine }, v.events.slice(-3), []), sessionResult(v.session, v.machine, v.events.slice(-3), []));
  });

  server.registerTool(
    "get_answer",
    {},
    async ({ requestId, waitSec }) => {
      const a = await c.gateway.answer(requestId, waitSec ?? MAX_WAIT_SEC);
      return a ? both(answerText(a), answerResult(a)) : fail(`no such request ${requestId} (answers are kept for an hour)`);
    },
  );

  for (const t of MCP_TOOLS) {
    if (t.local) continue;
    const fn = handlers[t.name];
    if (!fn) throw new Error(`MCP tool ${t.name} has no handler on the coordinator`);
    if (!offeredTools.includes(t.name)) continue;
    mcp.registerTool(t.name, { title: t.title, description: t.description, inputSchema: t.input, ...(MCP_OUTPUTS[t.name] ? { outputSchema: MCP_OUTPUTS[t.name] } : {}), annotations: t.annotations }, async (a: any) => {
      try {
        return await fn(a);
      } catch (e) {
        if (e instanceof ApiError) return fail(e.message);
        throw e;
      }
    });
  }
  for (const n of Object.keys(handlers)) if (!MCP_TOOLS.some((t) => t.name === n && !t.local)) throw new Error(`MCP tool ${n} is not in MCP_TOOLS`);
  return mcp;
}
