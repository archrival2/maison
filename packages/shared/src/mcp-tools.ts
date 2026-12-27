// One definition of Maison's MCP tools, for both surfaces: the coordinator's HTTP /mcp and `maison mcp` (stdio, which
// `maison setup` configures). Each tool has one name, one input schema and the scope a key needs to see it. "local"
// tools need the client's own files (sending a working tree, unpacking into a folder): only `maison mcp` has them.
// Everything else is answered by the coordinator; `maison mcp` forwards it there, or answers it itself where it adds
// something only the client has (the verdict text of job, the repository's own plugins).
import { z } from "zod";
import { AgentNameSchema, AgentChoiceSchema } from "./agents.js";
import { MAX_APP_STEPS } from "./app-steps.js";
import { AgentBudget, AgentChain, AgentFlowStep } from "./protocol.js";
import { Requirements } from "./protocol.js";
import { MAX_WAIT_SEC, DEFAULT_WAIT_SEC } from "./report.js";
import type { Scope } from "./auth.js";

export const SubmitInput = z.object({
  dryRun: z.boolean().optional().describe("Only check it: refused as the real submission would be (no machine can run it, bad parameters), else accepted; nothing is queued"),
  sends: z.boolean().optional().describe("With dryRun: input files will be sent with the real submission (assets)"),
  bundleId: z.string().optional().describe("Bundle id printed by `maison push` (preferred)."),
  assets: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional()
    .describe("For a plugin: the input files, as a manifest id (POST /api/assets/manifests; maison plugin run sends them), cached on each worker by hash"),
  ref: z
    .string()
    .optional()
    .describe("Instead of bundleId: a commit sha (prefix) previously pushed for repoName, or a branch/tag/sha when gitUrl is given."),
  gitUrl: z.string().optional().describe("Optional public https:// git address the workers fetch themselves, without signing in (used with ref)."),
  repoName: z.string().optional().describe("Repository name; defaults to the bundle's repo."),
  type: z.string().optional().describe('Toolchain: "dotnet", "node", "go", "rust", "python" or "shell" (not with plugin).'),
  action: z.string().optional().describe('What to run: "build", "test", "restore", "install", "lint", "publish", or "run" with command (not with plugin).'),
  plugin: z.string().max(64).optional().describe("Run a plugin (GET /api/plugins) instead of type/action, with its params and input files (assets)"),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("The plugin's parameters"),
  pluginFrom: z
    .object({
      repo: z.string().min(1).describe("The repository the plugin comes from (as maison names it)"),
      manifest: z.string().regex(/^[0-9a-f]{64}$/).describe("The plugin's folder (.maison/plugins/<name>), sent as input files"),
    })
    .strict()
    .optional()
    .describe("A plugin the repository brings with it: it runs only once the owner approved it for that repository (approvedPlugins in coordinator.json)"),
  command: z
    .string()
    .optional()
    .describe("Custom shell command to run instead of the default for type/action (runs in the repo root or cwd)."),
  args: z.array(z.string()).optional().describe("Extra arguments appended to the default or custom command, e.g. a project path or --filter."),
  cwd: z.string().optional().describe("Subdirectory of the repo to run in."),
  env: z.record(z.string(), z.string()).optional(),
  requirements: Requirements.optional().describe("Which machines may run it: OS, CPU arch, toolchain version, labels, a specific worker"),
  timeoutSec: z.number().int().min(10).max(48 * 3600).optional().describe("Kill the job (each piece of a sharded one) after this many seconds (10-172800; default per action; renders 6 hours)"),
  clean: z
    .boolean()
    .optional()
    .describe("Start from a clean checkout instead of the worker's warm workspace (which keeps build outputs and installed packages between jobs)"),
  artifacts: z
    .array(z.string().min(1).max(300))
    .max(20)
    .optional()
    .describe('Files to keep after the job, passed or failed, as globs from the repo top: "**/bin/Release/**", "**/publish/**", "*.trx" (a name without "/" matches at any depth; test results are under "results/"). Download with maison artifacts JOB.'),
  same: z
    .array(z.string().min(1).max(300))
    .min(1)
    .max(20)
    .optional()
    .describe('With allOs: files that every OS must write the same, as globs like those of artifacts ("out/*.txt"). The run fails when they differ. The files are kept as well'),
  keepOnFailure: z
    .boolean()
    .optional()
    .describe("Run in a fresh checkout and, if the job fails, keep it on the worker for a day to look at"),
  sandbox: z
    .boolean()
    .optional()
    .describe("Run in the sandbox: only its own folders writable, no secrets, network only to its package registries; on macOS and Linux machines"),
  agent: z
    .object({
      name: AgentChoiceSchema.describe("The agent (a machine where it is installed and signed in runs it); auto: Maison picks by preference, cost, today's quota left and free machines"),
      mode: z.enum(["patch", "ask", "review"]).describe("ask: a read-only question, returns text; review: diff in, findings out; patch: edit the snapshot, return the diff (never applied to your checkout)"),
      task: z.string().min(3).max(20_000).describe("What to do (review: what to look at in particular)"),
      test: z.string().max(1000).optional().describe('patch: a command run afterwards on the patched copy, e.g. "npm test": the job passes when it passes'),
      diff: z.string().max(2_000_000).optional().describe("review: the change, a unified diff (applied to the snapshot so the agent sees it in place); patch: a change to start from (applied first; the result includes it)"),
      model: z.string().max(100).optional().describe("The agent's model, as its CLI names it"),
      maxTurns: z.number().int().positive().max(200).optional().describe("The most turns the agent may take (same as budget.turns)"),
      budget: AgentBudget.optional().describe("Limits for this task: turns, tokens, minutes, costUsd (Claude), credits (Copilot); over one, the agent is stopped and the result says so. Default: the owner's (agents.budget), else 30 turns and 20 minutes"),
      chain: AgentChain.optional().describe("Loop protection: the chain this delegation is part of (from the job that asked) and its depth"),
      flow: AgentFlowStep.optional().describe("Set by Maison on the steps of a multi-agent flow; not for clients"),
    })
    .strict()
    .optional()
    .describe("An AI coding agent's job, in the sandbox on a snapshot of the repository; no type or action"),
  flow: z
    .object({
      kind: z.enum(["compete", "pipeline"]).describe("compete: several agents each propose a patch, each is tested, passing ones ranked; pipeline: one agent implements, the test runs, another reviews, the first fixes"),
      agents: z.array(AgentNameSchema).min(2).max(5).optional().describe("compete: these agents (default: the best `count` the pool offers)"),
      count: z.number().int().min(2).max(5).optional().describe("compete: how many agents when none are named (default 2)"),
      reviewer: AgentChoiceSchema.optional().describe("pipeline: who reviews (default auto: another agent than the implementer when the pool has one)"),
      rounds: z.number().int().min(1).max(5).optional().describe("pipeline: the most review-and-fix rounds (default 2)"),
    })
    .strict()
    .optional()
    .describe("A multi-agent flow around agent (mode patch, with test): returns a group (g-...)"),
  allOs: z
    .boolean()
    .optional()
    .describe("Run it once on every OS that has a worker able to run it (the best worker of each); returns a group (g-...) with one job per OS"),
  shards: z
    .object({
      frames: z.string().max(2000).optional().describe('Numbers to split: a range "1-400", or a list "1,5,10-20"'),
      items: z.array(z.string().max(500)).max(100_000).optional().describe("Or explicit items (test names, parameter values)"),
      files: z.array(z.string().max(500)).max(100_000).optional().describe("Or input files (paths among the files sent), one or more per piece"),
      size: z.number().int().min(1).max(100_000).optional().describe("Items per piece (default: many small pieces, handed out as workers free up)"),
      time: z.boolean().optional().describe("A plugin that splits by time: cut its input file into segments (the default for such a plugin); false runs it as one job"),
      name: z.string().max(100).optional().describe("The sweep's name for a value (results say \"failed for NAME=...\")"),
      failFast: z.boolean().optional().describe("Stop starting pieces once one fails. Default: true for plugins, false for commands (a sweep runs every value and reports which failed)"),
      tests: z.number().int().min(1).max(64).optional().describe("Split a test action into this many pieces by its test units (classes, files, packages ...), run in parallel, one merged result"),
    })
    .strict()
    .optional()
    .describe("Split the job into pieces run in parallel on every eligible worker (a command sees MAISON_SHARD_START/END or MAISON_SHARD_ITEMS); returns a group (g-...)"),
});

/** POST /api/bisects: a failed job, or files (bundleId) with what to test. */
export const BisectInput = SubmitInput.pick({ bundleId: true, type: true, action: true, command: true, args: true, cwd: true, env: true, requirements: true, timeoutSec: true })
  .extend({
    job: z.string().regex(/^[jg]-[0-9a-f]+$/).optional().describe("The failed job (j-...) or group (g-...)"),
    good: z.string().min(1).max(200).optional().describe("A commit where it worked; without it, the newest one where the pool saw it pass"),
    test: z.string().min(1).max(1000).optional().describe("The failed test's name, when the job had several"),
    os: z.enum(["windows", "macos", "linux"]).optional().describe("The system to test on, when it failed on several"),
    runs: z.number().int().min(1).max(100).optional().describe("Runs per commit, for a test that fails only now and then"),
  })
  .strict();
export type BisectInput = z.infer<typeof BisectInput>;

/** SubmitInput as an MCP tool schema: only JSON-Schema basics (strict clients reject records and huge bounds). */
export const McpSubmitInput = SubmitInput.omit({ env: true, timeoutSec: true, params: true })
  .extend({
    env: z.array(z.string()).optional().describe('Environment variables for the job, as "NAME=value" strings'),
    params: z.array(z.string()).optional().describe('The plugin\'s parameters, as "name=value" strings'),
    timeoutSec: z.number().min(10).max(48 * 3600).optional().describe("Kill the job after this many seconds (10-172800; default per action)"),
  })
  .strict();

export type SubmitInput = z.infer<typeof SubmitInput>;

/** An MCP tool's text result, and the same result as data when it has one. */
export const mcpOk = (text: string, structuredContent?: Record<string, unknown>) => ({ content: [{ type: "text" as const, text }], ...(structuredContent ? { structuredContent } : {}) });
/** A tool error the agent reads: plain English, never a stack trace. */
export const mcpFail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
/** The run to compare a run's pictures with. (Only `maison mcp` answers with pictures.) */
export const mcpCompare = z.string().optional().describe("An earlier run's jobId or groupId, for a run that made pictures: the picture in the answer then has the earlier ones above the new ones, by file name. maison mcp only");
/** What to do next for a job still running. */
export const mcpNext = (id: string) => `call job with jobId "${id}" (it waits up to ${MAX_WAIT_SEC} s)`;
/** A tool's wait parameter, the same for the coordinator's tools and the CLI's own (`maison mcp`). */
export const mcpWait = (what: string, def: number) =>
  z
    .number()
    .min(0)
    .max(MAX_WAIT_SEC)
    .optional()
    .describe(`Seconds to wait for ${what} before returning (0-${MAX_WAIT_SEC}, default ${def}). If it is not done by then you get its progress and can call again.`);

export type McpToolDef = {
  name: string;
  scope: Scope;
  /** Needs the client's files: only `maison mcp` (stdio) has it. */
  local?: boolean;
  title: string;
  description: string;
  input: z.ZodObject<any>;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
};

const RO = { readOnlyHint: true, openWorldHint: false };
const RW = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

export const MCP_TOOLS: readonly McpToolDef[] = [
  {
    name: "run",
    scope: "submit",
    local: true,
    title: "Build or test on the Maison pool",
    description:
      "Build or test a project on another machine of the user's build pool (macOS, Linux or Windows) and return the result. " +
      "It snapshots the git repository containing `path` (committed files plus uncommitted changes; the branch and index are not touched), " +
      "uploads what is new, runs the job and waits for it. The type is inferred when obvious (.sln/.slnx/.csproj: dotnet; package.json with a test script: node) and the action defaults to test. " +
      `Returns text whose first line is the verdict: "passed", "failed" (then the failing tests with file:line and message, or the first compiler errors) or "error" (e.g. no worker can run it). ` +
      `Waits at most ${MAX_WAIT_SEC} s (default ${DEFAULT_WAIT_SEC} s); if the job is still running it returns its jobId and you call \`job\` to keep waiting. ` +
      'With allOs it runs once on every OS (the best machine of each) and returns one combined result: each OS\'s verdict, then the failures grouped by where they happen ("fails on linux only: ..."); keep waiting with `job` and the group id (g-...). ' +
      'With over it runs a command over many values in parallel across the whole pool in this one call (a parameter sweep, seeds, inputs): e.g. over "n=1..200", command "python sweep.py --n {n}", out "results" runs the command once per value on every machine able to, and returns one result naming the values that failed (a failing value doesn\'t stop the others); each piece\'s output lands in results/logs/piece-N.log and the files kept (artifacts) in results/. Leave worker out: the pool spreads the pieces. ' +
      "Use it instead of building or testing locally, after each change you want checked. " +
      "Following a job that is still running needs a key with the read scope.",
    input: z
      .object({
        path: z.string().optional().describe("Folder of the project to build or test, inside a git repository. Relative paths resolve against the client's workspace root (or where this server started). Default: that folder."),
        type: z.string().optional().describe('Toolchain: "dotnet", "node", "go", "rust", "python" or "shell". Omit to infer it from the project files.'),
        action: z.string().optional().describe('What to do: "test" (default), "build", "restore", "install", "lint", or "run" with a shell type.'),
        command: z.string().max(4000).optional().describe('A shell command to run in the project folder instead of a build or test (type shell, action run), e.g. "python sweep.py --n {n}". One line.'),
        args: z.array(z.string()).optional().describe("Arguments added after the command (each quoted for the shell); with over, an argument that is exactly {NAME} becomes one argument per value of the piece"),
        over: z
          .string()
          .max(100_000)
          .optional()
          .describe('Split the command over these values, run in parallel across the pool, one combined result: "n=1..200" (a range), "size=small,medium,large" or "seed=3,17,42" (a list). The command runs once per value with {n} being that value; every value runs, and the result lists the values whose run failed ("failed for n=166,190; 198 of 200 passed"). Also: {values} (all of a piece\'s values in one command), {from} and {to} (its range), {shard} (its number, from 1) and {shards}.'),
        shards: z.number().int().min(1).max(10_000).optional().describe("With over: split into this many pieces (omit for many small pieces handed out as machines free up, usually fastest). Without over, on a test action: split the test suite into this many pieces run in parallel on different machines (by test class, file or package, balanced by how long each took before); one merged result, as if run whole. For a long suite and several machines."),
        shardSize: z.number().int().min(1).max(100_000).optional().describe("With over: this many values per piece (instead of shards)."),
        failFast: z.boolean().optional().describe("With over: stop starting pieces once one fails. By default every value runs and the result lists the values that failed."),
        force: z.boolean().optional().describe("With out: replace the logs and files of an earlier run there. Only when the user asked to."),
        out: z.string().optional().describe('With over: a local folder (relative to the workspace root) to gather the outputs into when it finishes: each piece\'s output as logs/piece-N.log, and the files kept (artifacts globs) all in the folder. Files already there are not overwritten.'),
        os: z.enum(["macos", "linux", "windows"]).optional().describe("Run on a machine with this OS. Omit to let the pool choose the fastest suitable machine."),
        worker: z.string().optional().describe("Only when the user asks for one machine by name: run there. Otherwise omit it: the pool places work on the best suitable machine from live load, and describe what the job needs with os or needs instead."),
        needs: z
          .array(z.string().describe('One fact: "name" (the machine has it), "name=value" (equal; "16" matches 16.2) or "name>=version"'))
          .optional()
          .describe('Facts the machine must have, e.g. ["linux"], ["docker"], ["xcode>=16"], ["node=24"], ["cpu.avx2"], ["virt.kvm"], ["disk.nvme"], ["disk.seqreadmbps>=1000"], ["gpu.vram>=20000"], ["gpu.metal"], ["gpu.cuda>=12"]: OS, arch, toolchain versions, labels, hardware (cpu.<feature>, cpu.vendor, virt.*, disk.*, gpu.vendor, gpu.vram in MB, gpu.discrete, gpu.cuda, gpu.rocm, gpu.oneapi, gpu.metal, gpu.vulkan, gpu.opencl, gpu.directml, gpu.nvenc, gpu.qsv, gpu.amf, gpu.videotoolbox) and whatever the machines probe for. Refused at once, naming the entry, if no machine has them.'),
        allOs: z.boolean().optional().describe("Run on every OS that has a machine able to run it, one job each, and return one combined result."),
        artifacts: z
          .array(z.string().describe('A glob from the repository top, e.g. "**/publish/**" or "*.trx" (a name without "/" matches at any depth)'))
          .optional()
          .describe("Files to keep after the job, passed or failed (build outputs, test results); the result says when they are stored. Get them with `list_artifacts` or `fetch_artifacts`."),
        same: z.array(z.string()).optional().describe('With allOs: files that every OS must write the same, as globs like those of artifacts, e.g. ["out/*.txt"]. The run fails when they differ and says which; the files are kept as well.'),
        keepOnFailure: z.boolean().optional().describe("Use a fresh checkout and, if the job fails, keep it on that machine for a day; the result says where."),
        sandbox: z.boolean().optional().describe("Run sandboxed: the job can write only its own folders, can't read the machine's keys or credentials, and reaches only its package registries. Use it for code you don't trust (macOS and Linux machines)."),
        timeout: z.number().int().min(10).max(48 * 3600).optional().describe("Stop the job (each piece of a split one) after this many seconds and fail it on its timeout (10-172800). Default per action."),
        clean: z.boolean().optional().describe("Build from a clean checkout instead of the machine's warm workspace (which keeps build outputs and installed packages between runs, so repeat runs are fast). Use it if a result looks stale."),
        secrets: z
          .array(z.string())
          .optional()
          .describe("Names of secrets the job gets as environment variables, e.g. [\"NPM_TOKEN\"]: only ones the user stored and allowed for this repository. Their values never appear in the result."),
        wait: mcpWait("the job to finish", DEFAULT_WAIT_SEC),
      })
      .strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "bisect",
    scope: "submit",
    local: true,
    title: "Find the commit that broke a test",
    description:
      "Find the commit that broke a test, a command or a build: give the failed job, or good and a test or command for the project in `path`. " +
      "The pool tests commits between a good one and the failing code, several at once on machines of the system where it failed, then runs the commit it found and the one before it again to be sure. " +
      `The result names the commit ("broken by c4d5e6f ..."), or lists the few that are left when some can't be tested, or says that the test is unsteady. It can take many minutes: it waits at most ${MAX_WAIT_SEC} s (default ${DEFAULT_WAIT_SEC} s) and returns a group id (g-...), and you call \`job\` with it to keep waiting. ` +
      "Use it when a test failed that passed at an earlier commit and the cause isn't plain from the changes. Uncommitted changes count as the newest commit.",
    input: z
      .object({
        job: z.string().optional().describe('The failed job ("j-...") or group ("g-..."). Its command, arguments and environment are used for every commit.'),
        good: z.string().optional().describe("A commit, tag or branch where it worked. Default: the newest one where the pool saw it pass; without such a run it has to be given."),
        test: z.string().optional().describe("The test's name as the result showed it, when several failed or no job is given"),
        command: z.string().max(4000).optional().describe("Instead of a test: a command that ends with 0 when it works, 125 when a commit can't be tested, and anything else when it's broken"),
        os: z.enum(["macos", "linux", "windows"]).optional().describe("The system to test on, when it failed on several or no job is given"),
        runs: z.number().int().min(1).max(100).optional().describe("Run each commit this many times, for a test that fails only now and then (one failure counts as broken)"),
        path: z.string().optional().describe("Without job: the project's folder, inside a git repository. It is also where good is looked up. Relative paths resolve against the client's workspace root. Default: that folder."),
        type: z.string().optional().describe('Without job: the toolchain, such as "dotnet" or "node". Omit to infer it from the project files.'),
        timeout: z.number().int().min(10).max(48 * 3600).optional().describe("Stop each run after this many seconds. Default: the job's, else per action."),
        wait: mcpWait("the search", DEFAULT_WAIT_SEC),
      })
      .strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "use_app",
    scope: "submit",
    local: true,
    title: "Open an app and look at it",
    description:
      "Open a desktop app or game on the user's machines (Windows and macOS) and see it: the answer holds a picture of its front window from each machine. Use it to check with your own eyes what you changed on a screen. " +
      "First give `program` with `inputs` (a folder with the built app) or `from` (a run that kept it with artifacts). The answer has an id: give it as `app` with `steps` to look again, and with `close` when you're done. " +
      "An app can only be looked at, not clicked. It opens only where the user allows it and nobody has used the machine for 5 minutes, and it closes when someone comes back. Machines that can't open it are listed with the reason; don't try again on one where someone is working. " +
      "It closes by itself when no step came for 10 minutes, and after an hour.",
    input: z
      .object({
        program: z.string().max(1000).optional().describe('To open an app: its path inside inputs or from, such as "Game" (Maison also looks for Game.exe and Game.app), or without them its full path on the machine'),
        args: z.array(z.string().max(4000)).max(64).optional().describe("With program: the app's arguments"),
        inputs: z.string().optional().describe("With program: the folder that holds the app, which is sent to each machine. Relative paths resolve against the client's workspace root."),
        from: z.string().optional().describe('With program: a finished job ("j-...") or group ("g-...") that kept the app\'s files. Each machine gets the files from its own system.'),
        os: z.array(z.enum(["macos", "windows"])).optional().describe("With program: only on these systems. Default: all."),
        app: z.string().optional().describe('An app that is open: the id from the first answer ("g-..."). Alone, it gives the last answer again.'),
        on: z.array(z.string()).optional().describe("Only on these machines, by name"),
        steps: z
          .array(z.string())
          .max(MAX_APP_STEPS)
          .optional()
          .describe('With app: what to do, in order: "look" (a picture of the front window), \'look "Save as"\' (the window with that title) and "wait 2000" (milliseconds). There is always a picture after the last step.'),
        close: z.boolean().optional().describe("With app: close it, after the steps if there are any"),
        wait: mcpWait("the pictures", DEFAULT_WAIT_SEC),
      })
      .strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "submit_job",
    scope: "submit",
    title: "Submit a build/test job",
    description:
      "Queue a build or test of a pushed snapshot (bundleId from `maison push`) on the best matching worker, or a plugin (plugin, params, assets) split into pieces with shards. Returns immediately with a jobId (or a group id g-... for split and all-OS jobs); then call `job` with wait. With a local checkout, `maison run` in a shell does all of this in one call.",
    input: McpSubmitInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "job",
    scope: "read",
    title: "Check a Maison job",
    description:
      "Status and summary of a job (j-...) or group (g-...), waiting for it to finish if it is still running: passed, failed (with the failing tests, file:line and message, or the first compiler errors) or error; while running, its progress and current stage. " +
      `Waits at most ${MAX_WAIT_SEC} s (default ${DEFAULT_WAIT_SEC} s); call it again while it is still running.`,
    input: z
      .object({
        jobId: z.string().describe('The id a submission returned: a job, e.g. "j-0123456789", or a group ("g-...").'),
        wait: mcpWait("the job to finish", DEFAULT_WAIT_SEC),
        compare: mcpCompare,
      })
      .strict(),
    annotations: RO,
  },
  {
    name: "get_logs",
    scope: "read",
    title: "Read job logs",
    description:
      `Read a page of a job's output, line-based, when the summary from \`job\` is not enough. offset < 0 reads from the end (e.g. -200 = last 200 lines). A page longer than budget characters keeps its head and tail with "… N lines omitted (lines a-b) …" between; read those with offset/limit. Returns nextOffset for paging. waitSec (max ${MAX_WAIT_SEC}) waits for new lines after offset while the job runs. stderr lines are prefixed [err], maison lines [maison].`,
    input: z
      .object({
        jobId: z.string().describe("The job id"),
        offset: z.number().optional().describe("First line (0-based); negative counts from the end. Omit for the start and end of the whole log"),
        limit: z.number().min(1).max(2000).optional().describe("Max lines, default 200"),
        stream: z.enum(["stdout", "stderr", "system"]).optional().describe("Only lines of this stream"),
        budget: z.number().min(0).max(1_000_000).optional().describe("Max characters of log text (0 = no limit)"),
        waitSec: z.number().min(0).max(MAX_WAIT_SEC).optional().describe("Follow: wait up to this many seconds for lines after offset (while the job runs)"),
      })
      .strict(),
    annotations: RO,
  },
  {
    name: "cancel",
    scope: "submit",
    title: "Cancel a Maison job",
    description:
      "Stop a job (j-...) or every unfinished job of a group (g-...), whether it is still waiting for a machine or already running (its processes are killed on the machine). " +
      "Use it when a job is no longer needed, e.g. after starting a newer run. Returns at once with what happened; a running job finishes as cancelled within a few seconds.",
    input: z.object({ jobId: z.string().describe('The job or group id, e.g. "j-0123456789".') }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "list_jobs",
    scope: "read",
    title: "List recent jobs",
    description: "The most recent jobs of the pool, newest first: id, status, repository, type/action, the machine it ran on, when it was created and its test counts. Use it to find a job id you lost, or to see what else is running.",
    input: z.object({ limit: z.number().min(1).max(100).optional().describe("How many jobs, newest first (default 15)") }).strict(),
    annotations: RO,
  },
  {
    name: "workers",
    scope: "read",
    title: "List the Maison build machines",
    description:
      "List the machines of the user's build pool, one line each: name, OS and CPU architecture, online or not, how many job slots are busy, whether its software is up to date, and its main toolchains with versions. detail: true gives everything as JSON (toolchain versions and actions, benchmark, load, disk, labels, hardware: CPU model and features, virtualization, each disk's kind and measured speed, memory, each GPU of any vendor with its memory and the interfaces it offers, used by a tool or only listed; and facts, the names needs can use). " +
      "Use it to pick an os for a job, or to see why a job is waiting. Returns immediately.",
    input: z
      .object({
        os: z.enum(["macos", "linux", "windows"]).optional().describe("Only workers of this OS family"),
        type: z.string().optional().describe('Only workers with this toolchain, e.g. "dotnet"'),
        action: z.string().optional().describe("With type: only workers supporting this action"),
        label: z.string().optional().describe("Only workers with this label"),
        onlineOnly: z.boolean().optional().describe("Only workers that are online (default true)"),
        detail: z.boolean().optional().describe("Full detail as JSON instead of one line per worker"),
      })
      .strict(),
    annotations: RO,
  },
  {
    name: "rebench_worker",
    scope: "settings",
    title: "Re-run a worker's benchmark",
    description: "Ask an idle worker to re-measure its CPU benchmark now (takes ~5 s) and return the new score. Use when workers shows a bench measured under load (loaded/stale) or a score that looks wrong.",
    input: z.object({ workerId: z.string().describe("The worker to re-measure (a name from workers)") }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "list_artifacts",
    scope: "read",
    title: "List a Maison job's artifacts",
    description:
      "The files a job kept (the artifacts globs of its submission): status (uploading, stored, over cap, none...), names and sizes, and URLs to download them all (a tar.zst archive) or one file. They are kept 7 days. " +
      `If they are still uploading it waits up to wait seconds (default 0, at most ${MAX_WAIT_SEC}).`,
    input: z.object({ jobId: z.string().describe('The job id, e.g. "j-0123456789".'), wait: mcpWait("the artifacts to be stored", 0) }).strict(),
    annotations: RO,
  },
  {
    name: "fetch_artifacts",
    scope: "read",
    local: true,
    title: "Download a Maison job's artifacts into a folder",
    description:
      "Unpack the files a job kept (the artifacts option of its submission, or a render's frames) into a folder, keeping their relative paths. " +
      "For a render or other split job (g-... with pieces) all pieces go into the one folder; for an all-OS group, one subfolder per OS. " +
      `Waits up to wait seconds (default ${DEFAULT_WAIT_SEC}) while they upload.`,
    input: z
      .object({
        id: z.string().describe('A job id ("j-...") or group id ("g-...").'),
        out: z
          .string()
          .optional()
          .describe("Folder to unpack into (default: a new folder artifacts-<id>); a relative path is resolved against the workspace root. Files already there are not overwritten unless force is set; nothing is ever written into .git, .claude, .vscode, .github or other tool configuration."),
        force: z.boolean().optional().describe("Replace files that already exist in out. Only when the user asked to."),
        wait: mcpWait("the artifacts to be stored", DEFAULT_WAIT_SEC),
      })
      .strict(),
    annotations: RW,
  },
  {
    name: "list_plugins",
    scope: "read",
    title: "List the jobs the Maison pool can run from plugins",
    description:
      "List the plugins of the user's pool: ready-made jobs such as rendering a Blender animation, each with its parameters, how its work can be split (frames, items, input files), and which machines can run it now and why the others can't. " +
      "Use it before running a plugin, to see its parameters. Returns immediately.",
    input: z.object({}).strict(),
    annotations: RO,
  },
  {
    name: "run_plugin",
    scope: "submit",
    local: true,
    title: "Run a plugin on the Maison pool, split across machines",
    description:
      "Run a plugin (see `list_plugins`), e.g. blender-render to render frames of a .blend file. File parameters are local paths: the file and the other files in its folder are sent by content hash (unchanged ones are not sent again). " +
      "With frames, items or files the work is cut into many small pieces that the pool hands to whichever suitable machine has room, moving work away from machines the user is busy on; there is no machine to choose. " +
      `Returns after wait seconds (default ${DEFAULT_WAIT_SEC}, at most ${MAX_WAIT_SEC}): "passed" with how many items each machine did and why it was used, "failed" naming the piece and why, or "running" with progress (then call \`job\` with the id until it is done). ` +
      "When it has passed, call `fetch_artifacts` with the id to bring the outputs (e.g. all frames, in order) into one folder.",
    input: z
      .object({
        plugin: z.string().describe('The plugin\'s name from `list_plugins`, e.g. "blender-render".'),
        params: z.array(z.string()).optional().describe('Its parameters as "name=value", e.g. ["scene=shots/a.blend", "device=GPU"]; a file parameter is a path, relative to the workspace root.'),
        frames: z.string().optional().describe('Split by numbers: "1-120", or a list "1,5,10-20" (for a render: the frames).'),
        items: z.array(z.string()).optional().describe("Or split by a list of values, one or more per piece."),
        files: z.array(z.string()).optional().describe("Or split by input files (paths relative to the workspace root), one or more per piece."),
        needs: z
          .array(z.string().describe('One need: "linux", "ffmpeg>=7", "blender:optix" (a capability the machine proved) or "blender@nightly" (a named install)'))
          .optional()
          .describe("What the machines must have, if the plugin's own needs aren't enough. Describe needs instead of naming machines."),
        wait: mcpWait("the work", DEFAULT_WAIT_SEC),
      })
      .strict(),
    annotations: RW,
  },
  {
    name: "list_agents",
    scope: "read",
    title: "List AI coding agents",
    description:
      "List the AI coding agents (Claude Code, Codex, Copilot CLI) the pool offers: the machines where each is installed, signed in and able to run sandboxed, with its version; and where one is installed but not offered, and why (signed out, its sign-in out of the sandbox's reach, a Windows service account).",
    input: z.object({}).strict(),
    annotations: RO,
  },
  {
    name: "list_sessions",
    scope: "read",
    title: "List coding-agent sessions",
    description:
      "List the coding-agent sessions (Claude Code, Codex, Copilot CLI) people are running on the pool's machines, read-only, newest first: agent, machine, project folder, session id, started and last active, state (active, waiting for you, idle, finished) and the last few messages. Only sessions whose machine's helper shares them (opted in per project folder). Then the live sessions started from Maison (status, approvals waiting, usage), and where each agent can be started and why not elsewhere.",
    input: z
      .object({
        agent: AgentNameSchema.optional().describe("Only this agent's sessions"),
        machine: z.string().optional().describe("Only sessions on this machine (its worker id)"),
        state: z.enum(["active", "waiting", "idle", "finished"]).optional().describe("Only sessions in this state (waiting: its turn is done and it waits for the person)"),
      })
      .strict(),
    annotations: RO,
  },
  {
    name: "start_session",
    scope: "submit",
    local: true,
    title: "Start a live coding-agent session",
    description:
      "Start an interactive session of Claude Code, Codex or Copilot CLI on one of the pool's machines, run by that machine's helper as its user, in a snapshot of a git repository (never the user's checkout): the repository containing `path` (pushed with its uncommitted changes), or `machinePath`, a folder on that machine the helper lets sessions start from. " +
      "It returns the session id and the agent's first answer (or what it is waiting for). Then `session_send` sends follow-ups, `session_control` answers its approvals (every tool beyond reading files asks; no answer within the helper's timeout denies), interrupts, stops it or gets its diff, which Maison never applies. " +
      "A budget (turns, minutes, tokens, costUsd, credits) stops it when passed (default: the owner's agents.budget, else 50 turns and 60 minutes). Without `machine`, Maison picks one where that agent can start and has the fewest sessions; `list_sessions` says where each agent can start and why not elsewhere. Agents cost real credits.",
    input: z
      .object({
        agent: AgentNameSchema.describe("Which agent"),
        prompt: z.string().min(1).max(20_000).describe("The first message"),
        path: z.string().optional().describe("A folder inside the git repository to snapshot, on this machine (relative: the client's workspace root). Default: that root. Not with machinePath"),
        machinePath: z.string().max(1000).optional().describe("Instead of path: a folder on the session's machine (inside the helper's agentStart.folders)"),
        machine: z.string().optional().describe("The machine (its worker id); default: one that can start the agent"),
        model: z.string().max(80).optional().describe("The agent's model, as its CLI names it"),
        budget: AgentBudget.optional().describe("Limits for the session; past one it is stopped and says so"),
        chain: AgentChain.optional().describe("When this call is itself made by an agent: the chain it belongs to and its depth (loop protection)"),
        wait: z.number().int().min(0).max(MAX_WAIT_SEC).optional().describe(`Seconds to wait for the first answer (default ${MAX_WAIT_SEC}; 0 returns at once)`),
      })
      .strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "session_send",
    scope: "submit",
    title: "Send a follow-up to a live session",
    description: "Send a message to a live session (ms-...), sent after the turn in progress if there is one, and wait for the agent's answer or an approval request. Returns the new events and any approvals waiting.",
    input: z
      .object({
        sessionId: z.string().regex(/^ms-[0-9a-f]{10}$/).describe("The session (ms-...)"),
        text: z.string().min(1).max(20_000).describe("The message"),
        wait: z.number().int().min(0).max(MAX_WAIT_SEC).optional().describe(`Seconds to wait for the answer (default ${MAX_WAIT_SEC})`),
      })
      .strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "session_control",
    scope: "submit",
    title: "Read, approve, deny, interrupt, stop or get the diff of a live session",
    description:
      "read: the session's events after `after` (waits up to `wait` for new ones). approve / deny: answer approval `approvalId`. Only the owner's key may approve (a person decides what the agent may run or change; ask them, or they answer on the dashboard's Sessions page); any key that may act on the session may deny. Only the key that started a session, or the owner, may act on it. interrupt: stop the current turn, keep the session. stop: end it (approvals waiting are denied). diff: everything it changed in its snapshot since it started, as a unified diff; Maison never applies it.",
    input: z
      .object({
        sessionId: z.string().regex(/^ms-[0-9a-f]{10}$/).describe("The session (ms-...)"),
        action: z.enum(["read", "approve", "deny", "interrupt", "stop", "diff"]).describe("What to do"),
        approvalId: z.string().max(100).optional().describe("approve, deny: the approval's id (ap-...)"),
        after: z.number().int().min(-1).max(1_000_000_000).optional().describe("read: events after this one (from the last answer's 'next read'; default: all)"),
        wait: z.number().int().min(0).max(MAX_WAIT_SEC).optional().describe(`read: seconds to wait for new events (default 0). approve, deny: for what the agent does next (default ${MAX_WAIT_SEC}).`),
      })
      .strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "delegate",
    scope: "submit",
    local: true,
    title: "Delegate a task to an AI coding agent",
    description:
      "Give an AI coding agent on the pool a task on a snapshot of the git repository containing `path` (committed files plus uncommitted changes), run in the sandbox with its own config folder. " +
      "mode ask: a read-only question, returns its answer. review: a change in (diff, default the uncommitted changes of path), findings out (file:line, severity, what and why). patch: it edits the snapshot and returns the diff as the artifact maison-patch.diff, never applied to your checkout (`fetch_artifacts` gets it; review it before applying: repository content can steer an agent). " +
      'Budget: turns, tokens, minutes, costUsd (Claude) or credits (Copilot); over one it is stopped and the result says so. Returns the verdict, then the findings or answer and what it used; never the transcript. With no agent available it returns "agent unavailable" and nothing else is affected. ' +
      "Agents cost real credits (one trivial prompt can use tens of thousands of tokens): batch work into fewer, larger tasks, and send small questions to a local model where the pool has one.",
    input: z
      .object({
        agent: AgentChoiceSchema.describe("Which agent; `list_agents` says which the pool offers. auto: Maison picks by preference, cost, today's quota left and free machines"),
        mode: z.enum(["ask", "review", "patch"]).describe("ask: a question (read-only); review: diff in, findings out; patch: edits, diff out"),
        task: z.string().min(3).max(20_000).describe("The question, what to look for in the review, or what to change"),
        path: z.string().optional().describe("Folder inside the git repository to snapshot. Relative paths resolve against the client's workspace root. Default: that folder."),
        diff: z.string().max(2_000_000).optional().describe("review: the change, a unified diff (default: the uncommitted changes of the repository at path, new files included)"),
        test: z.string().max(1000).optional().describe('patch: a command run on the patched copy afterwards, e.g. "npm test"; the result says whether it passes'),
        model: z.string().max(100).optional().describe("The agent's model, as its CLI names it"),
        budget: AgentBudget.optional().describe("Limits for this task (default: the owner's, else 30 turns and 20 minutes)"),
        worker: z.string().optional().describe("Only when the user asks for one machine by name"),
        chain: AgentChain.optional().describe("When this call is itself made by a delegated agent: the chain it belongs to and its depth (loop protection)"),
        wait: mcpWait("the agent to finish", DEFAULT_WAIT_SEC),
      })
      .strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "compete_fixes",
    scope: "submit",
    local: true,
    title: "Competing fixes from several AI coding agents",
    description:
      "Have several AI coding agents each propose a patch for the same task, in parallel, on a snapshot of the git repository containing `path`; each patch is tested with `test` on its own patched copy, and the passing ones are ranked (smallest and least risky first; a patch that edits tests counts as risky). " +
      "Returns a group (g-...): each candidate's verdict, size, risk and what it used, and the passing diffs, in at most 2,000 characters; the full diffs are each job's artifact maison-patch.diff (`fetch_artifacts`), never applied to your checkout. " +
      'With fewer than two agents available it says so ("agent unavailable") and starts nothing. Every candidate costs real credits; budget applies to each.',
    input: z
      .object({
        task: z.string().min(3).max(20_000).describe("What to change or fix"),
        test: z.string().min(1).max(1000).describe('The command that says whether a patch works, e.g. "npm test"'),
        path: z.string().optional().describe("Folder inside the git repository to snapshot. Relative paths resolve against the client's workspace root. Default: that folder."),
        agents: z.array(AgentNameSchema).min(2).max(5).optional().describe("Which agents (default: the best `count` the pool offers, by preference, cost and today's quota)"),
        count: z.number().int().min(2).max(5).optional().describe("How many agents when none are named (default 2)"),
        budget: AgentBudget.optional().describe("Limits for each candidate (default: the owner's, else 30 turns and 20 minutes)"),
        chain: AgentChain.optional().describe("When this call is itself made by a delegated agent: the chain it belongs to and its depth (loop protection)"),
        wait: mcpWait("every candidate to finish", DEFAULT_WAIT_SEC),
      })
      .strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "agent_pipeline",
    scope: "submit",
    local: true,
    title: "Implement, test, review and fix with AI coding agents",
    description:
      "One AI coding agent implements a task on a snapshot of the git repository containing `path`; `test` runs on the result; a second agent reviews the change (findings with file:line); the first fixes what the tests or the review found, for at most `rounds` rounds. " +
      "Every step goes through the same budgets, daily caps and chain limits as `delegate`; when one is reached the pipeline stops and says which. " +
      "Returns a group (g-...): each step's verdict and what it used, and the final diff (each patch step's artifact maison-patch.diff holds the whole change so far), never applied to your checkout.",
    input: z
      .object({
        task: z.string().min(3).max(20_000).describe("What to change or fix"),
        test: z.string().min(1).max(1000).describe('The command that says whether the change works, e.g. "npm test"'),
        path: z.string().optional().describe("Folder inside the git repository to snapshot. Relative paths resolve against the client's workspace root. Default: that folder."),
        agent: AgentChoiceSchema.optional().describe("Who implements and fixes (default auto)"),
        reviewer: AgentChoiceSchema.optional().describe("Who reviews (default auto: another agent when the pool has one)"),
        rounds: z.number().int().min(1).max(5).optional().describe("The most review-and-fix rounds (default 2)"),
        budget: AgentBudget.optional().describe("Limits for each step (default: the owner's, else 30 turns and 20 minutes)"),
        chain: AgentChain.optional().describe("When this call is itself made by a delegated agent: the chain it belongs to and its depth (loop protection)"),
        wait: mcpWait("the pipeline to finish", DEFAULT_WAIT_SEC),
      })
      .strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "list_models",
    scope: "models",
    title: "List local models",
    description:
      "List the local language models the pool can answer with: each loaded model, the machines serving it, how many requests each is handling, its context length and abilities, and whether it may write failure summaries. Also the model servers found but not usable now, and why. Only loaded models can be used: asking for another would make a server load it (18-220 s for everyone), so Maison refuses.",
    input: z.object({}).strict(),
    annotations: RO,
  },
  {
    name: "ask_local_model",
    scope: "models",
    title: "Ask a local model",
    description:
      "Send a prompt to a local language model in the pool (free, private, slower and weaker than you; good for bulk text work such as summarizing or classifying). Returns a requestId at once, or the answer if it is ready within waitSec; then call `get_answer` with the requestId. With no local model available it says so plainly (not an error): carry on without one.",
    input: z
      .object({
        prompt: z.string().min(1).max(200_000).describe("The whole prompt"),
        model: z.string().max(300).optional().describe("A model from `list_models` (id or short name); default: the first one"),
        maxTokens: z.number().int().min(1).max(8192).optional().describe("Longest answer in tokens (default 1024)"),
        waitSec: z.number().int().min(0).max(MAX_WAIT_SEC).optional().describe(`Wait this long for the answer before returning the requestId (default 0, at most ${MAX_WAIT_SEC})`),
      })
      .strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "get_answer",
    scope: "models",
    title: "Get a local model's answer",
    description: `The answer to an \`ask_local_model\` request, with the model and machine that gave it: waits up to waitSec (default ${MAX_WAIT_SEC}) for it to finish. While it is still running it says so; call it again. Answers are kept for an hour.`,
    input: z
      .object({
        requestId: z.string().max(40).describe("The requestId `ask_local_model` returned"),
        waitSec: z.number().int().min(0).max(MAX_WAIT_SEC).optional().describe(`How long to wait (default ${MAX_WAIT_SEC})`),
      })
      .strict(),
    annotations: RO,
  },
];

/** The plugin list as text (both surfaces; `maison mcp` adds the repository's own plugins first). */
export function pluginsListText(r: { plugins: any[]; problems?: string[] }): string {
  const out: string[] = [];
  for (const x of r.plugins) {
    out.push(`${x.name}: ${x.description}`);
    if (x.from === "repository") out.push(`  from this repository (.maison/plugins): runs only once the owner approved it`);
    if (x.expose) out.push(`  command: maison ${x.expose.command}${x.expose.positional ? ` ${String(x.expose.positional).toUpperCase()}` : ""} ... (and the MCP tool ${x.expose.command.replace(/-/g, "_")}): ${x.expose.summary}`);
    for (const [k, p] of Object.entries<any>(x.params ?? {})) out.push(`  ${k}${p.required ? " (required)" : ""}: ${p.type}${p.values ? ` ${p.values.join("|")}` : ""}${p.default !== undefined ? `, default ${p.default}` : ""}: ${p.description}`);
    if (x.split) out.push(`  split by: ${x.split.by.join(", ")} (${x.split.units})`);
    out.push(`  runs on: ${x.runsOn?.join("; ") || "no worker now"}`);
    if (x.notOn?.length) out.push(`  not on: ${x.notOn.join("; ")}`);
  }
  if (r.problems?.length) out.push(`definition problems: ${r.problems.join("; ")}`);
  return out.join("\n") || "no plugins";
}
