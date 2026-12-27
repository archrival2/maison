// `maison mcp`: an MCP server over stdio for any agent client (Claude Code, Codex, Copilot CLI, local-model hosts).
// Its tools are the one catalogue in @maison/shared (MCP_TOOLS), the same as the coordinator's /mcp, filtered by the
// key's scopes the same way: the tools that need this machine's files (run, run_plugin, fetch_artifacts, and one tool
// per plugin that declares a command, e.g. "render") run here; job and list_plugins run here too, for the verdict
// text and the repository's own plugins; the rest are forwarded to the coordinator. Nothing but the protocol goes to
// stdout.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MAX_WAIT_SEC, DEFAULT_WAIT_SEC, buildInfo, MCP_TOOLS, MCP_OUTPUTS, JobResult, allows, instructionsFor, jobResult, msessionText, pluginsListText, pluginsResult, sessionResult, mcpOk as ok, mcpFail as fail, mcpNext as NEXT, mcpWait as wait } from "@maison/shared";
import { MaisonError, api, apiTry, clientConfig, coordinatorList, coordinatorTool, bisectTask, pushDir, getArtifacts, groupOutcome, outcomeOf, runTask, uncommittedDiff, waitGroup, waitJob, type Hints } from "./core.js";
import { APP_TOOL_PICTURES, appAnswer, appClosed, appPictures, closeApp, doInApp, openApp } from "./app.js";
import { pluginNamed, plugins, pluginsData, pluginTask, sentLine, takesFrom, type PluginInfo } from "./plugin.js";
import { sheetOf } from "./sheet.js";


const HINTS: Hints = {
  bisectHint: (id, test) => `find the commit: call bisect with job "${id}"${test ? ` and test "${test}"` : ""}`,
  continueHint: (id) => `job ${id} is still running: call the job tool with jobId "${id}" (it waits up to ${MAX_WAIT_SEC} s) until it reports passed, failed or error.`,
  logHint: (id) => `job ${id}; the full log: \`maison logs ${id}\` in a shell`,
};

const COMPARE = z.string().optional().describe("An earlier run's jobId or groupId: the picture in the answer then has that run's pictures above the new ones, by file name");

/** A run's answer, with its pictures as one when it has passed and its plugin makes pictures to look at. */
async function withPicture(answer: ReturnType<typeof ok>, job: any, o: { compare?: string; asked: number; pictures?: boolean }) {
  const passed = job?.groupId ? job.done && groupOutcome(job).code === 0 : job?.status === "passed";
  if (!passed || !(o.pictures ?? (job.plugin && (await pluginNamed(job.plugin.name))?.expose?.pictures))) return answer;
  // Within the call's own time: no call takes longer than MAX_WAIT_SEC.
  const { png, text } = await sheetOf(job.groupId ?? job.jobId, { compare: o.compare, until: o.asked + MAX_WAIT_SEC * 1000 });
  if (text) answer.content[0]!.text += `\n${text}`;
  return png ? { ...answer, content: [...answer.content, { type: "image" as const, data: png.toString("base64"), mimeType: "image/png" }] } : answer;
}

/** The MCP tool a plugin declares (expose.command): its parameters as fields, its split as frames/items/files. */
function registerPluginTool(server: McpServer, r: PluginInfo, resolveDir: (p?: string) => Promise<{ dir: string }>) {
  const e = r.expose!;
  const shape: Record<string, z.ZodTypeAny> = {};
  const pt = e.passthrough;
  for (const [k, p] of Object.entries(r.params)) {
    if (k === pt) {
      shape[k] = z
        .array(z.string())
        .min(1)
        .describe(`${p.description} The arguments as you would type them; files among them are paths relative to the workspace root and are sent; the last argument, when it is no file, names the output. A file already on a worker is written worker:PATH (e.g. worker:D:/Videos/film.mkv): read there in place, nothing uploaded, only inside the folders that worker shares, and the job runs on that worker.`);
      continue;
    }
    let f: z.ZodTypeAny =
      p.type === "args"
        ? z.array(z.string())
        : p.type === "enum" && p.values?.length && !(p as { list?: boolean }).list
        ? z.enum(p.values as [string, ...string[]])
        : p.type === "int" || p.type === "number"
          ? z.number()
          : p.type === "bool"
            ? z.boolean()
            : z.string();
    const desc = `${p.description}${p.type === "file" ? " (a path relative to the workspace root; the other files of its folder are sent too)" : ""}${p.default !== undefined ? ` Default ${p.default}.` : ""}`;
    f = f.describe(desc);
    shape[k] = p.required && p.default === undefined ? f : f.optional();
  }
  const by = r.split?.by ?? [];
  if (r.split?.repo) {
    shape.path = z.string().optional().describe("The project folder, in a git repository (relative to the workspace root; default: the root). It is pushed, and the " + r.split.units + " are picked from it.");
    shape.items = z.array(z.string()).optional().describe(`Only these ${r.split.units} (paths from the repository top); default: all the plugin picks.`);
  } else if (by.includes("range") || by.includes("list")) shape.frames = z.string().optional().describe(`The ${r.split!.units} to do: "1-120", or a list "1,5,10-20". Cut into small pieces across the pool.`);
  if (by.includes("list") && !r.split?.repo) shape.items = z.array(z.string()).optional().describe(`Or a list of ${r.split!.units} by name.`);
  if (by.includes("files")) shape.files = z.array(z.string()).optional().describe("Input files (relative to the workspace root), one or more per piece.");
  const sends = !pt && Object.values(r.params).some((p) => p.type === "file");
  if (sends) shape.inputs = z.string().optional().describe("The folder to send, relative to the workspace root, when the file needs others outside its own folder (default: the file's folder)");
  if (takesFrom(r)) shape.from = z.string().optional().describe("Use the files that an earlier run kept instead of sending any: its jobId or groupId. The file is then a path among those, as `list_artifacts` shows it");
  shape.needs = z.array(z.string()).optional().describe('Extra needs, e.g. "linux" or "blender>=5". Describe needs instead of naming machines.');
  if (e.pictures) shape.compare = COMPARE;
  if (pt) shape.worker = z.string().optional().describe("The worker a worker:PATH file is on, when more than one shares that folder, or when the user names a machine");
  shape.wait = wait("the work", DEFAULT_WAIT_SEC);
  server.registerTool(
    e.command.replace(/-/g, "_"),
    {
      title: e.summary,
      description:
        `${e.description ?? r.description} ` +
        `(Plugin ${r.name}.) There is no machine to choose: the pool places the pieces. ` +
        `Returns after wait seconds (default ${DEFAULT_WAIT_SEC}, at most ${MAX_WAIT_SEC}): "passed" with where each piece ran and why, "failed" naming the piece, or "running" with progress (then call \`job\` with the id). ` +
        (e.pictures ? "When it has passed, the answer has its PNG pictures as one picture, numbered or named, at most 12 of them. " : "") +
        "When it has passed, call `fetch_artifacts` with the id to bring the outputs into one folder.",
      inputSchema: z.object(shape).strict(),
      outputSchema: JobResult,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (a: Record<string, any>) =>
      guard(async () => {
        const asked = Date.now();
        const params: Record<string, string> = {};
        for (const [k, p] of Object.entries(r.params)) {
          if (a[k] === undefined || k === pt) continue;
          params[k] = p.type === "file" && !a.from ? (await resolveDir(String(a[k]))).dir : p.type === "args" ? JSON.stringify(a[k]) : String(a[k]);
        }
        const files = a.files ? await Promise.all((a.files as string[]).map(async (f) => (await resolveDir(f)).dir)) : undefined;
        const base = pt ? (await resolveDir(".")).dir : undefined;
        const res = await pluginTask({
          plugin: r.name,
          params,
          ...(r.split?.repo ? { dir: (await resolveDir(a.path)).dir } : {}),
          frames: a.frames,
          items: a.items,
          files,
          ...(a.inputs ? { inputs: (await resolveDir(a.inputs)).dir } : {}),
          from: a.from,
          needs: a.needs,
          ...(a.worker ? { worker: a.worker } : {}),
          waitSec: a.wait ?? DEFAULT_WAIT_SEC,
          download: false, stays: true,
          ...(pt ? { passthrough: a[pt] as string[], resolvePath: (x: string) => path.resolve(base!, x) } : {}),
        });
        const text = res.job?.groupId ? groupOutcome(res.job, HINTS).text : res.text;
        return withPicture(ok(`${text}${res.sent ? `\n${sentLine(res.sent)}` : ""}`, asResult(res.job)), res.job, { compare: a.compare, asked, pictures: !!e.pictures });
      }),
  );
}

/** A job's or group's result as data (JobResult), beside the verdict text. */
const asResult = (v: any) => jobResult(v, NEXT(v?.groupId && !v?.jobId ? v.groupId : v?.jobId));

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Result = { content: Content[]; isError?: boolean; structuredContent?: Record<string, unknown> };

/** Plain-English tool errors, never stack traces. */
async function guard(fn: () => Promise<Result>) {
  try {
    return await fn();
  } catch (e: any) {
    if (e instanceof MaisonError) return fail(e.message);
    return fail(`maison: unexpected error: ${e?.message ?? String(e)}`);
  }
}


export async function serveMcp() {
  // The key's scopes decide which tools exist, as on the coordinator. With the coordinator unreachable at start, all
  // are offered and each call says what is wrong.
  let scopes: readonly string[] = ["owner"];
  let tools: string[] | undefined;
  try {
    const w = await Promise.race([apiTry<any>("GET", "/api/whoami"), new Promise<never>((_, no) => setTimeout(() => no(new Error("timeout")), 4000))]);
    if (w.ok && Array.isArray(w.data?.scopes)) scopes = w.data.scopes;
    // A key that may use no tool at all (a worker's): none, as on the coordinator. (Without a key, 401, every tool
    // stays and each call says how to configure one.)
    else if (!w.ok && w.status === 403) scopes = [];
    // The profile's tools, when it names them.
    if (w.ok && Array.isArray(w.data?.tools)) tools = w.data.tools;
  } catch {}
  const offered = MCP_TOOLS.filter((t) => allows(scopes, t.scope) && (!tools || tools.includes(t.name))).map((t) => t.name);
  const server = new McpServer({ name: "maison", version: buildInfo().version ?? "0" }, { instructions: instructionsFor(offered, "stdio") });

  /** Where a relative path points: the client's first root if it shares roots, else where this server started. */
  async function resolveDir(p?: string): Promise<{ dir: string; base: string }> {
    if (p && path.isAbsolute(p)) return { dir: p, base: "absolute path given" };
    let base = process.cwd();
    let how = "the folder this MCP server was started in";
    if (server.server.getClientCapabilities()?.roots) {
      try {
        const { roots } = await server.server.listRoots(undefined, { timeout: 5000 });
        const first = roots.find((r) => r.uri.startsWith("file:"));
        if (first) {
          base = fileURLToPath(first.uri);
          how = `the client's workspace root${roots.length > 1 ? ` (the first of ${roots.length})` : ""}`;
        }
      } catch {
        /* the client did not answer: keep the start folder */
      }
    }
    return { dir: path.resolve(base, p ?? "."), base: how };
  }

  // The tools answered here (the rest of the catalogue is forwarded to the coordinator).
  const here: Record<string, (a: any) => Promise<Result>> = {
    run: (a) =>
      guard(async () => {
        const where = await resolveDir(a.path);
        // Relative to the client's workspace root (where.base is a label for the note, not a path).
        const out = a.out === undefined ? undefined : path.isAbsolute(a.out) ? a.out : path.resolve((await resolveDir(".")).dir, a.out);
        const r = await runTask({ dir: where.dir, type: a.type, action: a.action, command: a.command, args: a.args, over: a.over, shards: a.shards, shardSize: a.shardSize, failFast: a.failFast, out, force: a.force, os: a.os, worker: a.worker, needs: a.needs, allOs: a.allOs, artifacts: a.artifacts, same: a.same, keepOnFailure: a.keepOnFailure, sandbox: a.sandbox, clean: a.clean, secrets: a.secrets, timeoutSec: a.timeout, waitSec: a.wait ?? DEFAULT_WAIT_SEC, hints: HINTS });
        const p = r.push;
        const note = `(pushed ${p.top} as ${p.repoName} @ ${p.headSha.slice(0, 12)}${p.dirty ? " with uncommitted changes" : ""}; ran ${r.task.type}/${r.task.action}, ${r.task.from}${a.path && !path.isAbsolute(a.path) ? `; "${a.path}" resolved against ${where.base}` : !a.path ? `; path defaulted to ${where.base}` : ""})`;
        return ok(`${r.text}\n${note}`, asResult(r.job));
      }),
    bisect: (a) =>
      guard(async () => {
        const { dir } = await resolveDir(a.path);
        const r = await bisectTask({ dir, job: a.job, good: a.good, test: a.test, command: a.command, os: a.os, runs: a.runs, type: a.type, timeoutSec: a.timeout, waitSec: a.wait ?? DEFAULT_WAIT_SEC, hints: HINTS });
        return ok(r.text, asResult(r.job));
      }),
    // An app that stays open: its pictures are in the answer, for the agent to see.
    use_app: (a) =>
      guard(async () => {
        const sec = a.wait ?? DEFAULT_WAIT_SEC;
        const opening = ["program", "args", "inputs", "from", "os"].filter((k) => a[k] !== undefined);
        if (a.app && opening.length) throw new MaisonError(`app names one that is open, so ${opening.join(", ")} can't go with it`);
        if (!a.app && !a.program) throw new MaisonError("give program to open an app, or app with the id of one that is open");
        if (!a.app && (a.steps?.length || a.close)) throw new MaisonError("open the app first; steps and close go with app, the id from that answer");
        let v = a.app
          ? a.close && !a.steps?.length ? undefined : await doInApp({ id: a.app, steps: a.steps ?? [], on: a.on, waitSec: sec })
          : await openApp({ program: a.program, args: a.args, inputs: a.inputs && (await resolveDir(a.inputs)).dir, from: a.from, os: a.os, on: a.on, waitSec: sec });
        const o = v && (await appAnswer(v));
        const images = v ? await appPictures(v, APP_TOOL_PICTURES) : [];
        if (a.close && !(o?.code === 3)) v = await closeApp(a.app);
        const end = !a.close ? "" : o?.code === 3 ? "\nIt isn't closed yet: a machine is still at work. Call use_app with app and close again." : `${o ? "\n" : ""}${((c) => (c.code ? c.text : "closed"))(await appClosed(v!))}`;
        const data = (await appAnswer(v!)).data;
        return { content: [{ type: "text", text: `${o?.text ?? ""}${end}` }, ...images.map((data) => ({ type: "image" as const, data: data.toString("base64"), mimeType: "image/png" }))], structuredContent: { ...data, ...(o ? { step: o.data.step, pictures: o.data.pictures } : { pictures: [] }) } };
      }),
    // An agent's task: the snapshot of path, the agent's verdict and findings or answer back.
    delegate: (a) =>
      guard(async () => {
        const where = await resolveDir(a.path);
        let diff: string | undefined = a.diff;
        if (a.mode === "review" && !diff?.trim()) {
          diff = uncommittedDiff(where.dir);
          if (!diff.trim()) throw new MaisonError(`nothing to review: no uncommitted changes in ${where.dir} (give diff)`);
        }
        if (a.mode !== "patch" && a.test) throw new MaisonError("test goes with patch mode");
        const r = await runTask({
          dir: where.dir,
          agent: { name: a.agent, mode: a.mode, task: a.task, ...(a.test ? { test: a.test } : {}), ...(diff && a.mode === "review" ? { diff } : {}), ...(a.model ? { model: a.model } : {}), ...(a.budget ? { budget: a.budget } : {}), ...(a.chain ? { chain: a.chain } : {}) },
          worker: a.worker,
          waitSec: a.wait ?? DEFAULT_WAIT_SEC,
          hints: HINTS,
        });
        return ok(`${r.text}\n(snapshot of ${r.push.top} @ ${r.push.headSha.slice(0, 12)}${r.push.dirty ? " with uncommitted changes" : ""})`, asResult(r.job));
      }),
    // A live session: the repository pushed (or a folder on that machine), started by its helper; the first
    // answer, or the approval it waits for, comes back.
    start_session: (a) =>
      guard(async () => {
        if (a.path && a.machinePath) throw new MaisonError("give path or machinePath, not both");
        let src: { bundleId?: string; path?: string } = {};
        let note = "";
        if (a.machinePath) src = { path: a.machinePath };
        else {
          const where = await resolveDir(a.path);
          const p = await pushDir(where.dir);
          src = { bundleId: p.bundleId };
          note = `\n(snapshot of ${p.top} @ ${p.headSha.slice(0, 12)}${p.dirty ? " with uncommitted changes" : ""})${p.note ? `\n${p.note}` : ""}`;
        }
        const r = await api<any>("POST", "/api/msessions", { agent: a.agent, prompt: a.prompt, ...src, ...(a.machine ? { machine: a.machine } : {}), ...(a.model ? { model: a.model } : {}), ...(a.budget ? { budget: a.budget } : {}), ...(a.chain ? { chain: a.chain } : {}) });
        const id = r.session.id as string;
        const until = Date.now() + (a.wait ?? MAX_WAIT_SEC) * 1000;
        let v = await api<any>("GET", `/api/msessions/${id}?after=-1`);
        while (!(["waiting", "approval", "stopped", "failed"].includes(v.session.status) && v.events.some((e: any) => e.kind === "assistant" || e.kind === "approval" || e.kind === "error")) && Date.now() < until) {
          await api("GET", `/api/msessions/${id}?after=${v.events.at(-1)?.seq ?? -1}&wait=${Math.max(1, Math.min(10, Math.round((until - Date.now()) / 1000)))}`);
          v = await api<any>("GET", `/api/msessions/${id}?after=-1`);
        }
        const pending = ((await api<any>("GET", `/api/msessions?machine=${encodeURIComponent(v.machine)}`)).sessions.find((x: any) => x.id === id)?.pending ?? []) as any[];
        return ok(`${msessionText({ ...v.session, machine: v.machine }, v.events, pending)}${note}\nFollow-ups: session_send; approvals, stop, diff: session_control.`, sessionResult(v.session, v.machine, v.events, pending));
      }),
    compete_fixes: (a) =>
      guard(async () => {
        const where = await resolveDir(a.path);
        const r = await runTask({
          dir: where.dir,
          agent: { name: "auto", mode: "patch", task: a.task, test: a.test, ...(a.budget ? { budget: a.budget } : {}), ...(a.chain ? { chain: a.chain } : {}) },
          flow: { kind: "compete", ...(a.agents ? { agents: a.agents } : {}), ...(a.count ? { count: a.count } : {}) },
          waitSec: a.wait ?? DEFAULT_WAIT_SEC,
          hints: HINTS,
        });
        return ok(r.text, asResult(r.job));
      }),
    agent_pipeline: (a) =>
      guard(async () => {
        const where = await resolveDir(a.path);
        const r = await runTask({
          dir: where.dir,
          agent: { name: a.agent ?? "auto", mode: "patch", task: a.task, test: a.test, ...(a.budget ? { budget: a.budget } : {}), ...(a.chain ? { chain: a.chain } : {}) },
          flow: { kind: "pipeline", ...(a.reviewer ? { reviewer: a.reviewer } : {}), ...(a.rounds ? { rounds: a.rounds } : {}) },
          waitSec: a.wait ?? DEFAULT_WAIT_SEC,
          hints: HINTS,
        });
        return ok(r.text, asResult(r.job));
      }),
    // The verdict text (failing tests first, the log tail when there are none) is built here.
    job: (a) =>
      guard(async () => {
        const sec = a.wait ?? DEFAULT_WAIT_SEC;
        const o = { compare: a.compare, asked: Date.now() };
        if (a.jobId.startsWith("g-")) {
          const g = sec > 0 ? await waitGroup(a.jobId, sec) : await api("GET", `/api/groups/${encodeURIComponent(a.jobId)}`);
          return withPicture(ok(groupOutcome(g, HINTS).text, asResult(g)), g, o);
        }
        const j = sec > 0 ? await waitJob(a.jobId, sec) : await api("GET", `/api/jobs/${encodeURIComponent(a.jobId)}`);
        return withPicture(ok((await outcomeOf(j, HINTS)).text, asResult(j)), j, o);
      }),
    fetch_artifacts: (a) =>
      guard(async () => {
        // A fresh folder of its own by default, never the workspace root: a job's files are the repository's and the
        // worker's, not the user's.
        const { dir } = await resolveDir(a.out ?? `artifacts-${String(a.id).replace(/[^A-Za-z0-9-]/g, "")}`);
        const r = await getArtifacts(a.id, dir, a.wait ?? DEFAULT_WAIT_SEC, a.force === true);
        return r.code === 0 ? ok(r.text, { complete: true, jobs: r.jobs }) : fail(r.text);
      }),
    // The repository's own plugins (.maison/plugins) are only here.
    list_plugins: () =>
      guard(async () => {
        const d = await pluginsData();
        return ok(pluginsListText(d), pluginsResult(d));
      }),
    run_plugin: (a) =>
      guard(async () => {
        const params: Record<string, string> = {};
        for (const kv of a.params ?? []) {
          const k = kv.indexOf("=");
          if (k <= 0) throw new MaisonError(`params entry "${kv}" is not name=value`);
          params[kv.slice(0, k)] = kv.slice(k + 1);
        }
        // Files resolve against the workspace root; the plugin says which parameters are files.
        const def = await pluginNamed(a.plugin);
        for (const [k, v] of Object.entries(params)) if (def?.params[k]?.type === "file") params[k] = (await resolveDir(v)).dir;
        const files = a.files ? await Promise.all((a.files as string[]).map(async (f) => (await resolveDir(f)).dir)) : undefined;
        const r = await pluginTask({ plugin: a.plugin, params, frames: a.frames, items: a.items, files, needs: a.needs, waitSec: a.wait ?? DEFAULT_WAIT_SEC, download: false, stays: true });
        const text = r.job?.groupId ? groupOutcome(r.job, HINTS).text : r.text;
        return ok(`${text}${r.sent ? `\n${sentLine(r.sent)}` : ""}`, asResult(r.job));
      }),
  };
  for (const t of MCP_TOOLS) if (t.local && !here[t.name]) throw new Error(`MCP tool ${t.name} needs this machine but has no handler here`);

  // A forwarded tool declares its output schema only when the coordinator's does: an older coordinator returns text
  // alone, and a declared schema with no data would make every call fail.
  let structured = new Set<string>();
  try {
    const l = await Promise.race([coordinatorList(), new Promise<never>((_, no) => setTimeout(() => no(new Error("timeout")), 4000))]);
    structured = new Set(l.filter((t: any) => t.outputSchema).map((t: any) => t.name));
  } catch {}
  for (const t of MCP_TOOLS) {
    if (!offered.includes(t.name)) continue;
    const fn = here[t.name] ?? ((a: any) => guard(() => coordinatorTool(t.name, a)));
    const out = MCP_OUTPUTS[t.name] && (here[t.name] || structured.has(t.name)) ? { outputSchema: MCP_OUTPUTS[t.name] } : {};
    server.registerTool(t.name, { title: t.title, description: t.description, inputSchema: t.name === "job" ? t.input.extend({ compare: COMPARE }) : t.input, ...out, annotations: t.annotations }, fn as any);
  }

  // One tool per plugin that declares a command of its own. The coordinator may be unreachable at start: then
  // there are none, and run_plugin still works once it is back.
  let own: PluginInfo[] = [];
  try {
    own = (await Promise.race([plugins(), new Promise<never>((_, no) => setTimeout(() => no(new Error("timeout")), 4000))])).plugins.filter((r) => r.expose);
  } catch {}
  if (allows(scopes, "submit") && allows(scopes, "read") && (!tools || tools.includes("run_plugin"))) for (const r of own) registerPluginTool(server, r, resolveDir);

  await server.connect(new StdioServerTransport());
  process.stderr.write(`maison mcp: serving over stdio; coordinator ${clientConfig().url ?? "found by mDNS"}; started in ${process.cwd()}\n`);
}
