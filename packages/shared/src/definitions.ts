// Declarative definitions: what Maison knows about a tool or a job comes from small files, not code. They
// use the shared file format (format.ts: JSON with comments, schemaVersion, migrations); docs/file-format.md has it all.
// One format for every kind, told apart by "kind":
//   tool    how to find a program on a machine (every install), its version and build fingerprint, and probes that
//           prove a capability (e.g. "renders on the GPU with OptiX") by running it
//   engine  a local model server: where it listens by default, how to tell which models are loaded and
//           what they can do, which OpenAI paths may be relayed to it, and parameters it may not accept
//   plugin  a job built on a tool: parameters, the command (a template), how to split the work into pieces, what it
//           outputs, how to read its progress and tell a broken machine from a bad input
//   adapter a build toolchain: how to detect it, recognise its projects, and the commands for each action
// Each definition is a folder with one tool.jsonc, plugin.jsonc, engine.jsonc or adapter.jsonc and the scripts it uses. Where they are read from, later ones overriding earlier:
//   <maison>/plugins/                  built in
//   <data>/config/plugins/             added by the user on that machine
//   folders listed in "definitions" in coordinator.json / worker.json
//   <repo>/.maison/plugins/            brought by a repository: only once the owner approved it (approvedPlugins)
//
// Templates are lists of arguments, run without a shell. In a string, {name} is replaced by a value: a parameter,
// or one of tool, def (the definition's folder), tmp, out, from, to, shard, count, items, input, start, duration,
// end, target, parts, list, item, stem. "{items:,}" joins a list with ","; "{shard:04}" pads a number to 4 digits;
// "{list:concat}" is a value of its own (a file in ffmpeg's concat format); an argument that is exactly "{items}",
// "{input}", "{parts}" or an args parameter becomes one argument per element. {"if": "param", "then": [...],
// "else": [...]} adds arguments when a parameter is set (with "is": when it is, or its list includes, that value);
// {"split": {"range": [...], "list": [...], "files": [...], "time": [...], "none": [...]}} picks by how the work was split.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { homePaths } from "./config.js";
import { FORMAT_VERSION, FormatError, parseJsonc, upgrade, type FormatKind } from "./format.js";
import { shippedFile } from "./runtime.js";

/** A definition's regular expression; a leading (?i) (as other tools write it) makes it ignore case. */
/** Programs that ship with the worker, which a tool's find.maison can name (imgdiff, the image comparison; oci, the container image builder). */
export const MAISON_PROGRAMS = ["imgdiff.js", "oci.js", "apple.js"] as const;

export function defRegex(src: string, flags = ""): RegExp {
  const m = /^\(\?([a-z]+)\)/.exec(src);
  return m ? new RegExp(src.slice(m[0].length), [...new Set(flags + m[1])].join("")) : new RegExp(src, flags);
}

export type Tpl =
  | string
  | { if: string; is?: string; then: Tpl[]; else?: Tpl[] }
  | { each: string; then: Tpl[] }
  | { split: { range?: Tpl[]; list?: Tpl[]; files?: Tpl[]; time?: Tpl[]; none?: Tpl[] } };

const Tpl: z.ZodType<Tpl> = z.lazy(() =>
  z.union([
    z.string().max(2000),
    z
      .object({
        if: z.string().describe("A parameter name; its arguments apply when the parameter is set"),
        is: z.string().optional().describe("Only when the parameter is this value (a list parameter: includes it)"),
        then: z.array(Tpl),
        else: z.array(Tpl).optional(),
      })
      .strict(),
    z
      .object({
        each: z.string().describe("A list value (e.g. items): its arguments once per entry, with {item} that entry (e.g. [\"-m\", \"{item}\"])"),
        then: z.array(Tpl),
      })
      .strict(),
    z
      .object({
        split: z
          .object({ range: z.array(Tpl).optional(), list: z.array(Tpl).optional(), files: z.array(Tpl).optional(), time: z.array(Tpl).optional(), none: z.array(Tpl).optional() })
          .strict()
          .describe("Arguments for each way of splitting: a range (from/to), a list of items, a list of input files, a time segment (start/duration), or not split"),
      })
      .strict(),
  ]),
);

const NAME = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "lower-case letters, digits, '.', '_' and '-'");

/** A command run to learn something about an install: its version, or whether a capability works. */
/** What a GPU benchmark's score stands for. */
export const GPU_BENCH_KINDS = ["render", "encode", "compute"] as const;
export type GpuBenchKind = (typeof GPU_BENCH_KINDS)[number];

const Run = z
  .object({
    args: z.array(Tpl).describe("Arguments after the program; {tool}, {def} and {tmp} are available"),
    timeoutSec: z.number().int().min(1).max(3600).default(60).describe("Give up after this long"),
  })
  .strict();

const schemaVersion = (kind: FormatKind) => z.literal(FORMAT_VERSION[kind]).describe(`Version of the file format (${FORMAT_VERSION[kind]} now); older files are upgraded when read`);

/** A value in a JSON reply, by a dotted path; "*" stands for every entry of an object or list ("outputs.*.images"). */
const JsonPath = z.string().regex(/^(\{\w+\}|[A-Za-z0-9_*-]+)(\.(\{\w+\}|[A-Za-z0-9_*-]+))*$/, "names joined by '.', '*' for every entry, {id} for the job's id");
/** A request path on the service, with {placeholders} filled from the job and the reply being read. */
const ReqPath = z.string().regex(/^\/[^\s]*$/, "a path starting with /");

const ServicePost = z.object({ path: ReqPath, body: z.record(z.string(), z.unknown()).optional() }).strict();

/**
 * A tool that is a local HTTP service (ComfyUI, an OpenAI-compatible image server), found by asking it, not by a
 * file, and driven by a request it answers asynchronously (submit, poll, fetch the files) or at once.
 */
export const ServiceDef = z
  .object({
    port: z.number().int().min(1).max(65535).describe("Its default port on 127.0.0.1"),
    probeByDefault: z.boolean().default(true).describe("Looked for on every worker; false: only at the URLs worker.json's tools gives"),
    probe: z
      .object({
        path: ReqPath.describe("GET; a JSON reply means the service is there"),
        version: JsonPath.optional().describe("The version in that reply (\"unknown\" without it)"),
        fingerprint: z.array(JsonPath).default([]).describe("Values that identify the build and the device it runs on"),
        timeoutMs: z.number().int().min(100).max(30_000).default(2000),
      })
      .strict(),
    capabilities: z
      .record(
        NAME,
        z
          .object({
            description: z.string().min(3).max(300),
            path: ReqPath.describe("GET; its reply (as text) is matched"),
            expect: z.string().describe("Regular expression the reply must match; its named groups become details"),
            gpu: z.boolean().optional(),
          })
          .strict(),
      )
      .default({}),
    submit: z
      .object({
        path: ReqPath,
        wrap: JsonPath.optional().describe("The plugin's request goes under this field (ComfyUI: prompt)"),
        id: JsonPath.optional().describe("The job's id in the reply; absent when the reply is the result"),
      })
      .strict(),
    poll: z
      .object({
        path: ReqPath.describe("GET, until done; {id} is the submitted job's id"),
        done: JsonPath.describe("Present (and not false) when the job has finished"),
        failed: z.object({ path: JsonPath, equals: z.string().optional().describe("Failed when the value equals this (default: when there is any value)") }).strict().optional(),
        reason: JsonPath.optional().describe("Why it failed, quoted (every value found)"),
        everyMs: z.number().int().min(50).max(60_000).default(500),
      })
      .strict()
      .optional(),
    files: z
      .object({
        list: JsonPath.describe("The made files in the result: each entry an object"),
        path: ReqPath.optional().describe("GET one file; {field} takes the entry's fields (ComfyUI: /view?filename={filename}&...)"),
        base64: JsonPath.optional().describe("Instead of path: the file's bytes in the entry, base64 (OpenAI: b64_json)"),
        ext: z.string().regex(/^\.[a-z0-9]{1,8}$/).default(".png"),
      })
      .strict(),
    cancel: z.union([ServicePost, z.array(ServicePost)]).optional().describe("POST to stop the job, or several in order; {id} in a body is the job's id"),
  })
  .strict();
export type ServiceDef = z.infer<typeof ServiceDef>;

export const ToolDef = z
  .object({
    $schema: z.string().optional(),
    schemaVersion: schemaVersion("tool"),
    kind: z.literal("tool"),
    name: NAME.describe("How plugins and needs refer to the tool"),
    description: z.string().min(3).max(500),
    helper: z
      .enum(["screenshots"])
      .optional()
      .describe("A tool the machine's per-user helper provides (screenshots of desktop programs, taken as the signed-in user): a machine has it while its helper is connected, has the feature on and found that pictures can be taken. Nothing is found or probed by the worker"),
    find: z
      .object({
        names: z.array(z.string()).default([]).describe("Program names looked up on PATH (every match counts)"),
        windows: z.array(z.string()).default([]).describe("Paths to try on Windows; * matches within one folder name, %VAR% is expanded"),
        macos: z.array(z.string()).default([]).describe("Paths to try on macOS; * matches within one folder name, $VAR and ~ are expanded"),
        linux: z.array(z.string()).default([]).describe("Paths to try on Linux; * matches within one folder name, $VAR and ~ are expanded"),
        maison: z
          .array(z.enum(MAISON_PROGRAMS))
          .default([])
          .describe("Programs that ship with Maison's worker (run with the worker's own runtime), found on every machine; their probes still have to pass"),
      })
      .strict()
      .default({ names: [], windows: [], macos: [], linux: [], maison: [] }),
    env: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(1000))
      .default({})
      .describe("Variables set for the tool's probes and the plugin runs that use it (e.g. DOTNET_ROLL_FORWARD: Major); {dir} is the folder of the install's program, links followed"),
    paths: z
      .array(z.string())
      .default([])
      .describe("Folders put first on PATH for the tool's probes and runs, where they exist (~, $VAR and %VAR% expanded; e.g. ~/.dotnet/tools); a change in them makes the worker probe again"),
    version: Run.extend({
      match: z.string().describe("Regular expression with a named group 'version'"),
      fingerprint: z.array(z.string()).default([]).describe("Regular expressions whose named groups identify the build (hash, configuration; a value over 40 characters is shortened to a hash of it); pieces of one job only mix installs with the same fingerprint"),
    })
      .strict()
      .optional()
      .describe("How to read a program's version (every tool but a service)"),
    service: ServiceDef.optional().describe("The tool is a local HTTP service, not a program: how to find it, what it can do, and how a job is sent to it"),
    inventory: Run.optional().describe("A cheap run listing what the install was built with (e.g. ffmpeg -encoders): capabilities with \"listed\" are probed only when it lists them"),
    capabilities: z
      .record(
        NAME,
        Run.extend({
          description: z.string().min(3).max(300),
          expect: z.string().describe("Regular expression the output must match for the capability to count; its named groups become details"),
          explain: z.string().optional().describe("Regular expression whose first group says what happened instead, when expect does not match"),
          gpu: z.boolean().optional().describe("The capability uses a GPU: jobs needing it count against the worker's maxGpuJobs"),
          listed: z.string().optional().describe("Regular expression the inventory's output must match, or the capability is \"not built in\" without running the probe"),
          unlisted: z.string().min(3).max(200).optional().describe("What a capability the inventory doesn't list is called instead of \"not built in\" (e.g. \"another OS: Native AOT doesn't cross OSes\")"),
          cacheHours: z.number().min(0).max(24 * 90).optional().describe("A costly probe (a real build): its result is kept this long for the same install, build and definition, across restarts; a requested rebench probes again"),
          provides: NAME.optional().describe("The capability stands for a fact of this name (e.g. libx265 in ffmpeg provides x265), with the version the expect pattern's group 'version' reads, so needs like x265>=3.5 are met by it"),
          copy: z
            .string()
            .regex(/^[\w.-]+(\/[\w.-]+)*$/, "a folder of the definition, e.g. probe/project")
            .optional()
            .describe("A folder of the definition copied to a fresh folder for this probe ({copy}, also its working folder), for a tool that writes into what it is given (a game engine's project); removed afterwards"),
          bench: Run.extend({
            kind: z.enum(GPU_BENCH_KINDS).describe("What the score stands for in placement: render, encode or compute jobs on this capability"),
            score: z.string().describe("Regular expression over the output whose group 'score' is the result (higher is faster); the last match counts"),
            unit: z.string().min(1).max(30).describe("The score's unit, for people (fps, Mpx samples/s, TFLOPS)"),
          })
            .strict()
            .optional()
            .describe("A GPU benchmark of this capability: run where the capability passed, only while the GPU is idle, kept until the install, the definition or the GPUs change; placement of jobs on this capability uses its score"),
        }).strict(),
      )
      .default({}),
  })
  .strict();
export type ToolDef = z.infer<typeof ToolDef>;

export const Param = z
  .object({
    type: z.enum(["string", "int", "number", "bool", "enum", "file", "args"]).describe("args: a list of arguments passed through (an argument exactly \"{name}\" becomes them); local files among them are sent"),
    description: z.string().min(3).max(300),
    required: z.boolean().optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    values: z.array(z.string()).optional().describe("enum: the allowed values"),
    pattern: z.string().optional().describe("string: a regular expression the value must match"),
    min: z.number().optional(),
    max: z.number().optional(),
    ext: z.array(z.string()).optional().describe("file: allowed extensions, e.g. [\".blend\"]; the file is one of the job's input files"),
    stream: z
      .boolean()
      .optional()
      .describe(
        "file, args: the program reads this input (an args parameter: its input files) where it is, a part at a time, instead of the worker copying it first: a piece of a time split reads only its slice, and a job can start while the file is still being sent. For programs that read files by URL (FFmpeg). Big files only (from 256 MB); a sandboxed job gets a copy",
      ),
    needs: z.record(z.string(), z.string()).optional().describe("enum: the tool capability each value needs, e.g. {\"OPTIX\": \"optix\"}"),
    choose: z.record(z.string(), z.array(z.string())).optional().describe("enum: values that stand for the first of a list the machine can do, e.g. {\"GPU\": [\"OPTIX\", \"CUDA\"]}"),
    gpu: z.array(z.string()).optional().describe("enum: values that run on the GPU (counted against maxGpuJobs)"),
    list: z.boolean().optional().describe("enum: the value is a comma-separated list of values (e.g. flac,mp3)"),
    caps: z
      .string()
      .optional()
      .describe("string or args: a regular expression whose group 'cap' names a capability of the tool the value asks for (e.g. an encoder after -c:v); a capability the tool defines must have passed on the machine"),
  })
  .strict();
export type Param = z.infer<typeof Param>;

export const SPLIT_KINDS = ["range", "list", "files", "time"] as const;
export type SplitKind = (typeof SPLIT_KINDS)[number];

/**
 * The CLI's command names, old names and short forms, which a plugin can't take as its own command (MCP tool names
 * have "_", so they can't clash). test/state/cli-help.test.mjs checks this against packages/cli/src/commands.ts.
 */
export const RESERVED_COMMANDS = [
  "agent", "app", "artifacts", "bisect", "cancel", "completion", "config", "coordinator", "dashboard", "discover", "gpus", "help", "helper", "indicator",
  "job", "keys", "login", "logs", "mcp", "models", "proxy", "push", "plugin", "run", "schedule", "secrets", "setup", "submit", "token",
  "doctor", "report-bundle", "update", "version", "whoami", "worker", "workers",
  // Old names, and names kept from before.
  "dashboard-link", "forget-artifacts", "forget-worker", "init-agent-docs", "join-code", "move-data", "rebench",
  "init", "jobs", "plugins", "status",
];

export const PluginDef = z
  .object({
    $schema: z.string().optional(),
    schemaVersion: schemaVersion("plugin"),
    kind: z.literal("plugin"),
    name: NAME,
    description: z.string().min(3).max(500),
    network: z
      .array(z.string().regex(/^(\*\.)?[A-Za-z0-9.-]+(:\d{1,5})?$/, "a host name, *.domain for any of its subdomains, or host:port"))
      .max(50)
      .optional()
      .describe("Hosts a sandboxed job may reach: its package registries, e.g. registry.npmjs.org or *.nuget.org"),
    expose: z
      .object({
        command: z
          .string()
          .regex(/^[a-z][a-z0-9-]{1,31}$/, "lower-case letters, digits and '-'")
          .refine((c) => !RESERVED_COMMANDS.includes(c), "is a maison command; rename it")
          .describe("Short name for the plugin: the CLI command `maison <command>` and the MCP tool of that name"),
        summary: z.string().min(3).max(120).describe("One line: the command's help and the MCP tool's title"),
        description: z.string().max(1500).optional().describe("For agents: when to use the tool (default: the plugin's description)"),
        positional: z.string().optional().describe("A parameter given as the command's first argument, e.g. the scene file"),
        rest: z.string().optional().describe("An args parameter that takes what follows two dashes on the command line, as typed"),
        out: z.string().optional().describe("Default folder for the outputs (default <plugin>-out)"),
        pictures: z.boolean().optional().describe("The outputs are pictures to look at: an agent gets the PNG files of a run as one picture in the answer"),
        passthrough: z
          .string()
          .optional()
          .describe("An args parameter that takes the command's arguments as typed (maison ffmpeg -i in.mov ... out.mp4): local files among them are sent, the last one names the output when it is no file"),
        unavailable: z.string().min(3).max(120).optional().describe("What a refusal says first when no machine can run it now (e.g. \"no image generator available\"), before the reasons per machine"),
      })
      .strict()
      .optional()
      .describe("Make the plugin a command of its own (`maison plugin run <name>` always works)"),
    idempotent: z
      .boolean()
      .default(false)
      .describe("Running a piece twice is harmless (it only writes its outputs): late pieces may be copied onto an idle machine, first result wins"),
    tool: NAME.describe("The tool definition the command runs"),
    outputSize: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe("How big its outputs are compared with its input files, for the free-space check (default 1: as big as the inputs)"),
    sendFolder: z
      .boolean()
      .default(true)
      .describe("Send the other files of a file parameter's folder too (textures, linked files); false: only the files the parameters name"),
    ownFolder: z
      .boolean()
      .default(false)
      .describe("The program may write in the folder of files sent: each run gets its own copy, and starts in it. Files it leaves there are named in the result, not kept (without this, jobs that sent the same files share one folder)"),
    needs: z.array(z.string()).default([]).describe("Further needs, e.g. [\"blender>=4.2\"]"),
    params: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), Param).default({}),
    oneOf: z.array(z.array(z.string()).min(2)).default([]).describe("Sets of parameters of which a job gives exactly one each (e.g. a page sent or a web address)"),
    /** How the work may be split; without it the plugin runs as one job. */
    split: z
      .object({
        by: z.array(z.enum(SPLIT_KINDS)).min(1).describe("Ways the work may be split: a numeric range, a list of items, a list of input files, or a file's time (segments)"),
        unit: z.string().default("item").describe("What one item is called, e.g. frame"),
        units: z.string().default("items"),
        pieceSec: z.number().min(1).max(3600).default(20).describe("Aim for pieces about this long once the time per item is known"),
        pieceParam: NAME.optional().describe("An int parameter that, when given, fixes each piece's size in units (e.g. seconds per segment) instead of sizing them for the pool"),
        perSlot: z.number().int().min(1).max(100).default(8).describe("Otherwise about this many pieces per worker slot"),
        maxPiece: z.number().int().min(1).optional().describe("Never more items per piece than this"),
        inputs: z.enum(["all", "piece"]).default("all").describe("files split: send each piece all input files, or only its own"),
        each: z.boolean().default(false).describe("Run the command once per item of a piece, with {item} (and {input} and {stem} for a file)"),
        sameVersion: z
          .union([z.literal(true), z.string().regex(/^[a-z][a-z0-9_]{0,31}$/)])
          .optional()
          .describe("All pieces on one version of the tool (with sameBuild false: builds differ per OS, the version doesn't): the newest every piece's machine has, or refused naming what each version lacks. A parameter's name: that parameter pins the version (e.g. sdk)"),
        machines: z
          .boolean()
          .default(false)
          .describe("list split over `param`: its values are machines (worker ids), one piece pinned to each; default: every online machine that can run it, except those that take only pinned jobs"),
        sameBuild: z.boolean().default(true).describe("All pieces on installs of one build (fingerprint), so their outputs match. false: any install that can run it, for outputs that stand alone (a file each)"),
        of: z.string().optional().describe("time split: the file parameter whose length is split (it is {target} for the length step)"),
        param: z
          .string()
          .regex(/^[a-z][a-z0-9_]{0,31}$/)
          .optional()
          .describe("list split over a list enum parameter's values: one piece per value, which becomes that piece's value, so a value's needs (e.g. a target's capability) pick its machine; with no items given, the items are the parameter's value"),
        repo: z.boolean().default(false).describe("The work is on the caller's repository: it is pushed and the job runs in its folder (implied by repoFiles)"),
        repoFiles: z
          .object({
            include: z.array(z.string()).min(1).describe("Globs from the repository top, e.g. \"**/*.cs\"; {name} takes a parameter"),
            exclude: z.array(z.string()).default([]).describe("Globs to leave out, e.g. \"**/*Tests*/**\", \"**/obj/**\""),
          })
          .strict()
          .optional()
          .describe("list split on a repository: with no items given, the items are the repository's files matching these globs at the commit sent"),
        length: z
          .object({
            tool: NAME.optional().describe("The tool that measures (default: the plugin's tool)"),
            args: z.array(Tpl).describe("Arguments that print the length of {target}"),
            match: z.string().describe("Regular expression with a group 'seconds': the length"),
            keyframe: z.string().optional().describe("Regular expression matched on every line, with a group 't': a time segments may start at (segments are cut there)"),
            count: z.string().optional().describe("Regular expression with a group 'count' (e.g. frames): the joined result must have as many"),
            check: z.array(Tpl).optional().describe("Arguments for checking the joined result instead of args (e.g. decoding all of it, beyond counting); they print the same values"),
            quick: z
              .array(Tpl)
              .optional()
              .describe("Arguments that print the length from the file's header alone, used when a streamed input isn't on the measuring machine (it may still be being sent): no keyframes or count, so the pieces are cut at even times and the check compares lengths"),
            bad: z.string().optional().describe("Regular expression: output of the check that fails it (e.g. decoder errors); its first line is the reason"),
            timeoutSec: z.number().int().min(1).max(3600).default(300),
            describe: z
              .array(Tpl)
              .optional()
              .describe("Arguments that describe {target} (its tracks, chapters, HDR...), run after the length and the check; `keep` reads them"),
            keep: z
              .array(
                z
                  .object({
                    match: z.string().describe("Regular expression, matched on every line; its named groups fill `what`"),
                    what: z.string().describe("What it is, e.g. \"audio {lang} {codec}\""),
                    must: z.boolean().default(true).describe("A result without it fails; false: it is only named (something an encode can't carry)"),
                    why: z.string().optional().describe("Said when it is missing from the result"),
                  })
                  .strict(),
              )
              .max(40)
              .optional()
              .describe("What the result must keep of the input: each match in the input's description must be in the result's too; what isn't is named"),
            scene: z
              .object({
                param: NAME.describe("The parameter that asks for it"),
                value: z.string().describe("Its value that does"),
                tool: NAME.optional(),
                args: z.array(Tpl),
                match: z.string().describe("The length: a group 'seconds', or groups 'h', 'm', 's'"),
                keyframe: z.string().describe("Every scene change, with a group 't': the pieces are cut there"),
                count: z.string().optional(),
                timeoutSec: z.number().int().min(1).max(86_400).default(7200),
              })
              .strict()
              .optional()
              .describe("An opt-in measuring step that finds scene changes (it reads all of the input); pieces are cut at the nearest one instead of at keyframes"),
          })
          .strict()
          .optional()
          .describe("time split: how to learn the input's length (and where it may be cut); run once, first, on one machine"),
      })
      .strict()
      .optional(),
    command: z.array(Tpl).default([]).describe("Arguments after the program (not for a service tool)"),
    serves: z.enum(["images"]).optional().describe("The plugin answers a standard API of the gateway: images = /v1/images/generations (prompt, negative, size, count, seed, steps parameters)"),
    request: z.string().regex(/^[\w.-]+\.json$/).optional().describe("For a service tool: a JSON file in the plugin's folder, sent as the job; a string that is exactly \"{name}\" becomes the value with its type, {size:w}/{size:h} split a WxH value"),
    repeat: z
      .object({
        count: NAME.describe("The int parameter saying how many times"),
        seed: NAME.optional().describe("An int parameter: each time gets the next seed (a random first one when unset); every result reports its seed"),
      })
      .strict()
      .optional()
      .describe("Send the request this many times, one result each"),
    outputs: z
      .object({
        globs: z.array(z.string()).default(["**"]).describe("Files kept from {out}"),
        perItem: z.boolean().default(false).describe("Each item makes one output file: a piece with fewer failed"),
      })
      .strict()
      .default({ globs: ["**"], perItem: false }),
    join: z
      .object({
        tool: NAME.optional().describe("The tool that joins (default: the plugin's tool)"),
        command: z.array(Tpl).min(1).describe("Arguments: {parts} are the pieces' outputs in order, {list} a file listing them, {list:concat} the same in ffmpeg's concat format"),
        outputs: z.array(z.string()).default(["**"]).describe("Files kept from {out}: the job's result"),
        keepFailed: z.boolean().default(false).describe("A failed join's outputs are the job's result too (the pictures of what differs matter most when the comparison fails)"),
        note: z.string().optional().describe("A regular expression for a line of the join's output whose group `note` becomes the result's note (the last such line)"),
        check: z.boolean().default(true).describe("time split: measure the result with the length step and fail unless it matches the input's length (and count)"),
        seams: z
          .object({
            tool: NAME.optional().describe("The tool that scores (default: the plugin's tool); the check's machine's own install of it"),
            args: z
              .array(Tpl)
              .min(1)
              .describe("Arguments scoring the result against the input over one window: {target} the result, {from} the window's start in it, {window} its length; {from_pad} and {window_pad} the same window in the input widened by {pad} (3 frames) each side, for the score to find the alignment; the job's params as usual"),
            match: z.string().describe("Regular expression matched on every line: one frame's score (group v) in the series of one alignment tried (group a, optional); each side of the seam takes its best series"),
            higherIsBetter: z.boolean().default(true),
            worse: z.number().positive().describe("A seam fails when its 2 frames each side score this much worse than the rest of their side, or when its sides line up with the input differently by this much (a slipped frame)"),
            unit: z.string().max(20).default("").describe("The score's unit, for people (\"dB PSNR\")"),
            scale: z
              .enum(["linear", "db"])
              .default("linear")
              .describe("db: scores are decibels of an error (PSNR), so frames are averaged as errors, not as numbers"),
            window: z.number().positive().max(60).default(2).describe("Seconds scored around each seam, frame by frame"),
            most: z.number().int().min(1).max(500).default(40).describe("The most seams scored (spread evenly over the result when there are more)"),
            timeoutSec: z.number().int().min(1).max(48 * 3600).default(1800).describe("Added to the check's time limit"),
            compare: z
              .object({ param: NAME, value: z.string().min(1), ext: z.string().regex(/^\.[A-Za-z0-9]{1,8}$/).optional().describe("The whole encode's file type (its output's extension replaced): one the score seeks in well (FFmpeg seeks badly in MPEG-TS)") })
              .strict()
              .optional()
              .describe("Opt-in: when the job's parameter `param` is `value`, the check also encodes each seam's surroundings whole (the pieces' own command, a window either side of the seam, with the pieces' encoder) and scores the seam's frames split against whole; the verdict is the same `worse` limit, against the whole encode. The check then runs only where the pieces' encoder is"),
          })
          .strict()
          .optional()
          .describe("Score each seam of a time split against the input frame by frame (e.g. PSNR): the frames at the seam against those around them; part of the check, which then gets the input too"),
        retry: z
          .array(z.object({ match: z.string(), add: z.array(z.string()).min(1), why: z.string().optional() }).strict())
          .max(8)
          .optional()
          .describe("When the join fails with output matching `match`, it runs once more with `add` before its output (e.g. MP4 text subtitles converted for Matroska); `why` is said in the result"),
        timeoutSec: z.number().int().min(1).max(48 * 3600).optional(),
      })
      .strict()
      .optional()
      .describe("A final stage, run once on one machine after every piece passed, with every piece's outputs as its input"),
    remark: z
      .object({
        label: z.string().min(2).max(40).describe("What the remark is about, e.g. \"tests\""),
        match: z.string().describe("Regular expression on the output with a named group state (e.g. \"run\" or \"not run\") and optionally why; the last match counts"),
      })
      .strict()
      .optional()
      .describe("One remark per piece read from its output, listed per piece value in the group's result (e.g. which targets ran their tests and why not)"),
    tally: z
      .object({
        json: z.string().describe("A JSON file the run writes, under {out} (e.g. \"{out}/reports/mutation-report.json\")"),
        values: JsonPath.describe("The values to count, by a dotted path with * (e.g. \"files.*.mutants.*.status\"): each distinct value is counted"),
        score: z
          .object({
            label: z.string().min(3).max(60).describe("What the score is called, e.g. \"mutation score\""),
            detected: z.array(z.string()).min(1).describe("Values that count for the score"),
            total: z.array(z.string()).min(1).describe("Values it is out of (the detected ones among them)"),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional()
      .describe("Counts read from each run's JSON report, summed over every piece into one result, with an optional score"),
    progress: z
      .object({
        item: z.string().optional().describe("Regular expression matched once per finished item (its first group, if any, names it)"),
        fraction: z.string().optional().describe("Regular expression with named groups done and total"),
        time: z.string().optional().describe("time split: regular expression with a group 'seconds', 'us' (microseconds) or 'hms' (00:01:02.5): how far into its segment a piece is"),
      })
      .strict()
      .optional(),
    note: z.string().optional().describe("A regular expression for a line of the program's output whose group `note` becomes the result's note (the last such line), e.g. ^MAISON_NOTE (?<note>.+)$"),
    failures: z
      .array(
        z
          .object({
            match: z.string().describe("Regular expression for an output line"),
            kind: z
              .enum(["machine", "gpu-memory", "input", "note"])
              .describe("machine: try the piece on another worker; gpu-memory: out of GPU memory: try it where more is free, and expect the job to need more than there was; input: the job itself is wrong, whatever the program's exit code; note: no failure, the message is shown with a job that passed"),
            message: z.string().describe("Shown as the reason; {name} takes a named group of the match, {0} the whole line"),
          })
          .strict(),
      )
      .default([]),
    timeoutSec: z.number().int().min(1).max(48 * 3600).optional().describe("Default time limit per piece"),
    resources: z
      .object({
        gpuMemMB: z.number().int().min(0).max(1_000_000).optional().describe("Free GPU memory a piece needs before anything is learned about the job (then its measured peak, with headroom)"),
        encoderSessions: z.number().int().min(0).max(64).optional().describe("Hardware video encoder sessions a GPU piece opens: placed only where the GPU's sessions in use (by anything) leave room under the worker's maxEncoderSessions"),
        gpu: z.boolean().optional().describe("Every job of the plugin uses the GPU (image generation): counted against maxGpuJobs and placed by free GPU memory"),
      })
      .strict()
      .optional()
      .describe("What a piece needs free on a machine to start there"),
  })
  .strict();
export type PluginDef = z.infer<typeof PluginDef>;

/** A JSON field, by a dotted path ("architecture.input_modalities"). */
const FieldPath = z.string().regex(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/, "a field name, or names joined by '.'");
/** A model can do something when a field of its entry equals a value, or is a list that includes it. */
const CapRule = z.object({ field: FieldPath, equals: z.string().optional(), includes: z.string().optional() }).strict();
const RELAY_PATHS = ["/models", "/chat/completions", "/completions", "/embeddings", "/responses"] as const;

export const EngineDef = z
  .object({
    $schema: z.string().optional(),
    schemaVersion: schemaVersion("engine"),
    kind: z.literal("engine"),
    name: NAME.describe("How config refers to the engine (e.g. in models.expose: \"worker/ollama\")"),
    description: z.string().min(3).max(500),
    port: z.number().int().min(1).max(65535).optional().describe("Its default port on 127.0.0.1; absent for the generic profile"),
    base: z.string().regex(/^(\/[A-Za-z0-9._-]+)*$/).default("/v1").describe("Path of the OpenAI-compatible API root on that port"),
    probeByDefault: z.boolean().default(true).describe("Looked for on every worker without any config. False for ports many other programs use (8080, 8000, 5000): probed only when the owner names the engine in llmServers"),
    loaded: z
      .discriminatedUnion("how", [
        z.object({ how: z.literal("list"), path: z.string().describe("GET, from the server's root (not the API root)"), items: FieldPath.describe("The array in the reply"), id: FieldPath.describe("A loaded model's id, as /models lists it"), when: z.object({ field: FieldPath, equals: z.string() }).strict().optional().describe("Only entries where this field has this value") }).strict(),
        z.object({ how: z.literal("all") }).strict().describe("Whatever /models lists is loaded (the server runs one model it loaded at start)"),
        z.object({ how: z.literal("gpu") }).strict().describe("Not reported: the server's processes holding GPU memory means a model is loaded, and only the pinned (or only listed) model counts"),
      ])
      .describe("How to tell which models are loaded now. Never by asking for one: a request for a model that isn't loaded makes the server load it"),
    info: z
      .object({
        from: z.enum(["models", "loaded"]).default("models").describe("Read the fields from /models entries, or from the loaded list's entries"),
        contextLength: z.array(FieldPath).default([]).describe("Fields holding the context length; the first number found wins"),
        tools: z.array(CapRule).default([]),
        vision: z.array(CapRule).default([]),
        embeddings: z.array(CapRule).default([]),
      })
      .strict()
      .default({ from: "models", contextLength: [], tools: [], vision: [], embeddings: [] })
      .describe("Model metadata, where the engine reports it"),
    relay: z.array(z.enum(RELAY_PATHS)).default(["/models", "/chat/completions", "/completions", "/embeddings"]).describe("The only paths (under the API root) Maison relays to it; never admin paths such as Ollama's /api/pull"),
    summaryParams: z.record(z.string(), z.unknown()).default({}).describe("Extra request fields for AI summaries (e.g. reasoning_effort: none); dropped for good if the server rejects them"),
    optionalParams: z.array(z.string()).default(["reasoning_effort", "parallel_tool_calls", "stream_options", "service_tier", "store", "metadata"]).describe("Request fields a server may reject: one that does gets them dropped and the request retried once (remembered)"),
  })
  .strict();
export type EngineDef = z.infer<typeof EngineDef>;

// ---------------- adapters ----------------
// A toolchain (dotnet, node, go ...): how to see it is installed, how to recognise its projects, and the shell
// commands for each action. Logic that a file can't say well (which package manager a lockfile means, whether a
// solution uses Microsoft.Testing.Platform) lives in code as a named project helper that only adds variables.

/** The first thing in a program's output that looks like a version (1.2, 1.2.3, 10.0.100-rc.1). */
export const VERSION_RE = "\\d+\\.\\d+(?:\\.\\d+)?(?:[-.][\\w.]+)?";

/** A command run through the shell to learn an install's version; the first group (or group "version") is it. */
const Detect = z
  .object({
    run: z.string().max(500).describe("Shell command"),
    windows: z.string().max(500).optional().describe("Instead of run, on Windows"),
    match: z.string().default(VERSION_RE).describe("Regular expression; group 'version' or the first group is the version (or the whole match); by default the first thing that looks like a version"),
    all: z.boolean().default(false).describe("Every match is a version (e.g. one per installed SDK); otherwise only the first is"),
    timeoutSec: z.number().int().min(1).max(120).default(15),
  })
  .strict();

/** Shell command pieces, joined with spaces; {name} and {name:q} (quoted for the shell) are filled from variables. */
const StepRun = z.array(Tpl).min(1);

const AdapterStep = z
  .object({
    name: NAME.describe("Shown in the job's steps (install, build, test ...)"),
    run: StepRun.describe("The command, as pieces joined with spaces; {\"if\": \"var\", \"then\": [...], \"else\": [...]} adds pieces when a variable is set"),
    cwd: z.string().optional().describe("Where to run it, when not the job's folder (e.g. {installDir})"),
    path: z.array(z.string()).optional().describe("Folders searched for programs before PATH (e.g. {installDir}/node_modules/.bin)"),
    if: z.string().optional().describe("Only when this variable is set"),
    unless: z.string().optional().describe("Only when this variable is not set"),
    okExit: z.array(z.number().int()).min(1).optional().describe("Exit codes besides 0 that mean the step went well"),
    okExitWithTests: z.array(z.number().int()).min(1).optional().describe("The same for a test step, but only if at least one test passed and none failed"),
    skipWhenUnchanged: z
      .object({
        file: z.string().describe("A marker file written after the step succeeds"),
        value: z.string().describe("What it holds; the step is skipped while it still holds this (e.g. a hash of the lockfile)"),
        why: z.string().describe("Shown as the reason it was skipped"),
      })
      .strict()
      .optional(),
  })
  .strict();

const EnvValue = z.union([
  z.string(),
  z
    .object({
      value: z.string(),
      if: z.string().optional().describe("Only when this variable is set"),
      unless: z.string().optional().describe("Only when this variable is not set"),
      notFor: z.array(z.string()).optional().describe("Not for these actions"),
    })
    .strict(),
]);

const Marker = z
  .object({
    file: z.string().describe("Regular expression for a file name"),
    depth: z.number().int().min(0).max(3).default(0).describe("How many folders down to look (0: the folder itself)"),
    has: FieldPath.optional().describe("The file is JSON and must have this field (e.g. scripts.test)"),
    unclear: z.boolean().default(false).describe("When the file is there but lacks `has`: stop looking (nothing is obvious) rather than try other adapters"),
  })
  .strict();

const OnlyFilter = z
  .object({
    each: z.string().min(1).max(500).default("{id}").describe("One unit in the filter: a template with {id} (and {id:q}, quoted)"),
    join: z.string().max(20).default(" "),
  })
  .strict();

export const AdapterDef = z
  .object({
    $schema: z.string().optional(),
    schemaVersion: schemaVersion("adapter"),
    kind: z.literal("adapter"),
    name: NAME.describe("The job type (--type) it handles"),
    description: z.string().min(3).max(500),
    detect: z
      .object({
        versions: Detect.optional().describe("The toolchain's versions; no match means it isn't installed"),
        tool: z
          .object({
            name: NAME.describe("A tool definition (kind tool) whose installs this adapter runs"),
            needs: NAME.optional().describe("A capability of the tool an install must have proved to count (e.g. headless)"),
          })
          .strict()
          .optional()
          .describe("Instead of versions: the toolchain is a tool's installs (worker.json tools, PATH and the usual folders), each counted once its probe passed; their versions are the type's and the steps get {tool.NAME.path}"),
        installs: z
          .object({
            run: z.string().max(500).describe("Lists one install's versions, as versions.run does for the one on PATH; {exe:q} is its program. versions.match reads it: its group 'root' is the install's folder"),
            windows: z.array(z.string()).default([]).describe("Programs to try on Windows; * matches within one folder name, %VAR% is expanded"),
            macos: z.array(z.string()).default([]).describe("Programs to try on macOS; * matches within one folder name, $VAR and ~ are expanded"),
            linux: z.array(z.string()).default([]).describe("Programs to try on Linux; * matches within one folder name, $VAR and ~ are expanded"),
          })
          .strict()
          .optional()
          .describe("The dotnet adapter only: installs besides the one on PATH (worker.json's tools.dotnet are tried first)"),
        tools: z.record(z.string(), Detect).default({}).describe("Related programs whose versions are reported too (e.g. pnpm); an action can need one"),
      })
      .strict(),
    project: z.string().optional().describe("A built-in project helper that adds variables from the project's files (dotnet, node)"),
    network: z
      .array(z.string().regex(/^(\*\.)?[A-Za-z0-9.-]+(:\d{1,5})?$/, "a host name, *.domain for any of its subdomains, or host:port"))
      .max(50)
      .optional()
      .describe("Hosts a sandboxed job may reach: its package registries, e.g. registry.npmjs.org or *.nuget.org"),
    infer: z
      .object({
        priority: z.number().int().default(50).describe("Lower is tried first when a folder could be several kinds of project"),
        markers: z.array(Marker).min(1),
        action: z.string().default("test"),
      })
      .strict()
      .optional()
      .describe("How `maison run` with no --type recognises a project of this kind"),
    prepare: z.array(AdapterStep).default([]).describe("Steps before every action (and before a custom command), e.g. installing dependencies"),
    actions: z
      .record(
        NAME,
        z
          .object({
            steps: z.array(AdapterStep).min(1).describe("The job's extra arguments go on the last one"),
            prepare: z.boolean().default(true).describe("Run the prepare steps first"),
            needs: z.union([z.string(), z.array(z.string()).min(1)]).optional().describe("Offered only when this detect.tools entry was found (a list: any of them)"),
            sandbox: z
              .object({
                needs: z.array(z.string()).min(1).describe('Worker facts a sandboxed run of this action needs besides "sandbox", e.g. "sandbox=bwrap"'),
                why: z.string().min(3).max(300).describe("Why, for the refusal when no machine meets them"),
              })
              .strict()
              .optional()
              .describe("What a sandboxed run of this action needs (a sandbox it can't run in is refused at once, with why)"),
          })
          .strict(),
      )
      .describe("What the type can do; \"run\" (a custom --command) is always offered"),
    env: z.record(z.string(), EnvValue).default({}).describe("Variables for every build job (any type, so a shell command calling the toolchain gets them too); {cache} is the worker's cache folder"),
    results: z.array(z.enum(["trx", "junit"])).default([]).describe("Test report formats read from {resultsDir}; the console output is read too"),
    reportDirs: z.array(z.string()).default([]).describe("Folders (relative to the job's folder) where the tools write their own reports, read as well (e.g. target/surefire-reports)"),
    caches: z.array(z.string()).default([]).describe("Folders under {cache} it fills (kept warm between jobs, trimmed by the disk caps)"),
    shard: z
      .object({
        unit: z.string().min(1).max(40).default("test").describe('What a piece gets a share of: "class", "file", "package", "test"'),
        list: z
          .object({
            steps: z.array(AdapterStep).min(1).describe("Print the units (after the prepare steps); their output is matched line by line"),
            match: z.union([z.string().min(1).max(500), z.array(z.object({ match: z.string().min(1).max(500), if: z.string().optional(), unless: z.string().optional() }).strict()).min(1)]).describe("A regex for a line naming a unit; its first capture (or the whole match) is the unit's id. A line that matches without its capture is a test no unit can be named for: the list job then fails and shows it, rather than leave it out. A list: the first whose if/unless holds"),
          })
          .strict()
          .optional()
          .describe("List the units first; the coordinator splits them by learned durations, and the test step gets {only}"),
        only: z
          .union([OnlyFilter, z.array(OnlyFilter.extend({ if: z.string().optional(), unless: z.string().optional() }).strict()).min(1)])
          .default({ each: "{id}", join: " " })
          .describe("How a piece's units become {only} for the test step; a list: the first whose if/unless holds (e.g. one form per test runner)"),
        partition: z.boolean().default(false).describe("No list: the runner splits by itself, given {shard} (from 1) and {shards} (e.g. nextest --partition)"),
        needs: z.string().optional().describe("A detect.tools entry the split needs (e.g. nextest); a machine without it says so"),
        times: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe("A regex for a test step's output line giving one test's time: named groups dur (e.g. 1m 2s 345ms) and unit; summed per unit, learned as each unit's time"),
      })
      .strict()
      .optional()
      .describe("How a test action is split across machines (maison run --shards N)"),
  })
  .strict();
export type AdapterDef = z.infer<typeof AdapterDef>;
export type AdapterStep = z.infer<typeof AdapterStep>;

export const Definition = z.discriminatedUnion("kind", [ToolDef, PluginDef, EngineDef, AdapterDef]);
export type Definition = z.infer<typeof Definition>;

/** JSON Schema of the definition files (plugins/schema.json), for editors and the dashboard. */
export function definitionJsonSchema(): unknown {
  return z.toJSONSchema(Definition, { io: "input", unrepresentable: "any" });
}

export type Loaded<T> = T & { dir: string; file: string; hash: string };

type LengthDef = NonNullable<NonNullable<PluginDef["split"]>["length"]>;
/** A time split's measuring step for these parameters: its scene-change variant when they ask for it. */
export function lengthDef(plugin: PluginDef, params: Record<string, string> = {}): (Omit<LengthDef, "scene"> & { scene?: true }) | undefined {
  const L = plugin.split?.length;
  if (!L) return undefined;
  const s = L.scene;
  if (s && params[s.param] === s.value) return { ...L, tool: s.tool ?? L.tool, args: s.args, match: s.match, keyframe: s.keyframe, count: s.count, quick: undefined, timeoutSec: s.timeoutSec, scene: true };
  const { scene: _s, ...plain } = L;
  return plain;
}
export type Definitions = {
  tools: Map<string, Loaded<ToolDef>>;
  plugins: Map<string, Loaded<PluginDef>>;
  engines: Map<string, Loaded<EngineDef>>;
  adapters: Map<string, Loaded<AdapterDef>>;
  problems: string[];
};

/** plugins/ at the top of the Maison checkout. */
export function builtinDefinitionsDir(): string {
  return shippedFile("share/plugins", () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins"));
}

/**
 * What a definition folder's hash and a sent folder leave out: version control, caches, OS litter, Blender backups,
 * and the asset cache's ".complete" marker. The CLI sends exactly the files this keeps, so the hash the coordinator
 * and workers compute over what they received is the hash of what runs.
 */
export function skippedDir(name: string): boolean {
  return name === ".git" || name === ".svn" || name === "__pycache__" || name === "node_modules";
}
export function skippedFile(name: string): boolean {
  return /\.blend\d+$/i.test(name) || name === ".DS_Store" || name === "Thumbs.db" || name === ".complete";
}
/**
 * A relative path ("a/b/c") that the hash leaves out: in a skipped folder, or a skipped file. Such a file is never
 * sent, and a manifest naming one is refused: it would run beside an approved plugin without being in its hash.
 */
export function skippedPath(rel: string): boolean {
  const parts = rel.split("/");
  return parts.slice(0, -1).some((p) => skippedDir(p) || skippedDir(p.toLowerCase())) || skippedFile(parts.at(-1)!);
}

/** The short form of a definition hash, for messages (approvals compare the full hash). */
export const shortHash = (h: string) => h.slice(0, 16);

/**
 * Full SHA-256 over every file under a definition's folder, subfolders and dotfiles included: each entry is its
 * kind, its path from the folder (with "/"), its length and its bytes, in path order, so no two layouts hash alike.
 * Text files are hashed with LF line ends, so a Windows checkout (CRLF) hashes the same as the coordinator's.
 * Symbolic links count by their target (they are not followed).
 */
const TEXT = /\.(json|jsonc|py|js|mjs|cjs|ts|sh|ps1|bat|cmd|txt|md|lua|toml|yaml|yml|ini|cfg)$/i;

export function folderHash(dir: string): string {
  const h = crypto.createHash("sha256");
  h.update("maison-definition-hash/2\0");
  const walk = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = path.join(abs, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        const t = Buffer.from(fs.readlinkSync(p), "utf8");
        h.update(`L\0${r}\0${t.length}\0`).update(t);
      } else if (e.isDirectory()) {
        if (!skippedDir(e.name)) walk(p, r);
      } else if (e.isFile() && !skippedFile(e.name)) {
        const raw = fs.readFileSync(p);
        // As bytes (latin1 keeps each one): decoded as UTF-8, every invalid byte would read, and hash, the same.
        const data = TEXT.test(e.name) ? Buffer.from(raw.toString("latin1").replace(/\r\n/g, "\n"), "latin1") : raw;
        h.update(`F\0${r}\0${data.length}\0`).update(data);
      }
    }
  };
  walk(dir, "");
  return h.digest("hex");
}

/** Definitions the user added on this machine: <data>/config/plugins. */
export function userDefinitionsDir(): string {
  return path.join(homePaths().config, "plugins");
}

/** The folders definitions are read from on this machine, in order (later override earlier). */
export function definitionDirs(extra: string[] = []): string[] {
  return [builtinDefinitionsDir(), userDefinitionsDir(), ...extra];
}

const DEF_FILE = /^(?!.*\.schema\.json$)(?!schema\.json$).+\.jsonc?$/;

/** Parse one definition file (JSONC, upgraded to the current format version) and check it. */
export function parseDefinition(text: string, file: string): { def?: Definition; problem?: string; skip?: boolean } {
  let raw: unknown;
  try {
    raw = parseJsonc(text);
  } catch (e: any) {
    return { problem: `${file}: not valid JSON (comments allowed): ${e.message}` };
  }
  if (!raw || typeof raw !== "object" || !("kind" in raw)) return { skip: true };
  const kind = (raw as { kind: unknown }).kind;
  if (kind !== "tool" && kind !== "plugin" && kind !== "engine" && kind !== "adapter") return { problem: `${file}: unknown kind ${JSON.stringify(kind)} (tool, plugin, engine or adapter)` };
  let up: Record<string, unknown>;
  try {
    up = upgrade(kind, raw, file).data;
  } catch (e: any) {
    return { problem: e instanceof FormatError ? e.message : `${file}: ${e.message}` };
  }
  const r = Definition.safeParse(up);
  if (!r.success) return { problem: `${file}: ${r.error.issues.map((i) => `${i.path.join(".") || "(top)"}: ${i.message}`).join("; ")}` };
  const bad =
    regexProblems(r.data) ??
    (r.data.kind === "plugin"
      ? pluginProblem(r.data)
      : r.data.kind === "adapter"
        ? adapterProblem(r.data)
        : r.data.kind === "tool" && [r.data.version, r.data.service, r.data.helper].filter(Boolean).length !== 1
          ? "a tool has one of version (a program), service (an HTTP service) or helper (provided by the per-user helper)"
          : undefined);
  if (bad) return { problem: `${file}: ${bad}` };
  return { def: r.data };
}

/** Read every definition in these folders (each file at most two levels down); later folders override earlier ones. */
export function loadDefinitions(dirs: string[]): Definitions {
  const out: Definitions = { tools: new Map(), plugins: new Map(), engines: new Map(), adapters: new Map(), problems: [] };
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const n of names) {
      if (n.startsWith(".") || n === "node_modules") continue;
      const p = path.join(dir, n);
      const st = fs.statSync(p);
      if (st.isDirectory() && depth < 2) walk(p, depth + 1);
      else if (st.isFile() && DEF_FILE.test(n)) files.push(p);
    }
  };
  for (const d of dirs) walk(d, 0);
  for (const file of files) {
    const r = parseDefinition(fs.readFileSync(file, "utf8"), file);
    if (r.problem) out.problems.push(r.problem);
    if (!r.def) continue;
    const d = { ...r.def, dir: path.dirname(file), file, hash: folderHash(path.dirname(file)) };
    if (d.kind === "tool") out.tools.set(d.name, d as Loaded<ToolDef>);
    else if (d.kind === "engine") out.engines.set(d.name, d as Loaded<EngineDef>);
    else if (d.kind === "adapter") out.adapters.set(d.name, d as Loaded<AdapterDef>);
    else out.plugins.set(d.name, d as Loaded<PluginDef>);
  }
  for (const r of out.plugins.values()) {
    for (const t of [r.tool, r.split?.length?.tool, r.join?.tool]) if (t && !out.tools.has(t)) out.problems.push(`${r.file}: plugin ${r.name} uses tool ${t}, which no definition describes`);
    const svc = out.tools.get(r.tool)?.service;
    if (svc && !r.request) out.problems.push(`${r.file}: plugin ${r.name} uses the service ${r.tool}: it needs a request file, not a command`);
    if (!svc && out.tools.has(r.tool) && !r.command.length) out.problems.push(`${r.file}: plugin ${r.name} needs a command`);
    if (r.request) {
      try {
        JSON.parse(fs.readFileSync(path.join(r.dir, r.request), "utf8"));
      } catch (e: any) {
        out.problems.push(`${r.file}: request ${r.request}: ${e.message}`);
      }
    }
    if (r.repeat && (r.params[r.repeat.count]?.type !== "int" || (r.repeat.seed && r.params[r.repeat.seed]?.type !== "int"))) out.problems.push(`${r.file}: repeat must name int parameters`);
  }
  const commands = new Map<string, string>();
  for (const r of out.plugins.values()) {
    const c = r.expose?.command;
    if (!c) continue;
    if (commands.has(c)) out.problems.push(`${r.file}: command "${c}" is also plugin ${commands.get(c)}'s; neither gets it`), commands.set(c, "");
    else commands.set(c, r.name);
    if (r.expose!.positional && !r.params[r.expose!.positional]) out.problems.push(`${r.file}: expose.positional names no parameter: ${r.expose!.positional}`);
    for (const k of ["passthrough", "rest"] as const) if (r.expose![k] && r.params[r.expose![k]]?.type !== "args") out.problems.push(`${r.file}: expose.${k} must name an args parameter: ${r.expose![k]}`);
  }
  for (const r of out.plugins.values()) if (r.expose && commands.get(r.expose.command) === "") (r as any).expose = undefined;
  return out;
}

/** Adapter rules the schema can't say: "shell" is built in; a project helper must exist; an action's need must be detected. */
export const PROJECT_HELPERS = ["dotnet", "node", "python", "java", "swift", "godot"] as const;
export function adapterProblem(a: AdapterDef): string | undefined {
  // Only a .NET job switches to another install: another type would be sent to a machine and run with the wrong one.
  if (a.detect.installs && a.name !== "dotnet") return "detect.installs works only in the dotnet adapter";
  if (a.name === "shell") return `"shell" is built in; an adapter can't be named that`;
  if (a.project && !(PROJECT_HELPERS as readonly string[]).includes(a.project)) return `project: no built-in helper ${JSON.stringify(a.project)} (${PROJECT_HELPERS.join(", ")})`;
  if (a.actions.run) return `actions.run: "run" is the custom command, offered by every type`;
  if (!a.detect.versions === !a.detect.tool) return `detect: give versions (a command) or tool (a tool's installs), one of them`;
  for (const [k, act] of Object.entries(a.actions)) for (const n of [act.needs ?? []].flat()) if (!a.detect.tools[n]) return `actions.${k}.needs: no detect.tools entry ${n}`;
  return undefined;
}

/** What a plugin's fields can't say on their own: a time split names a file parameter and how to measure it. */
export function pluginProblem(r: PluginDef): string | undefined {
  const sp = r.split;
  if (sp?.by.includes("time")) {
    if (!sp.of || r.params[sp.of]?.type !== "file") return `split.of must name a file parameter (the input whose time is split)`;
    if (!sp.length) return `a time split needs split.length (how to measure the input)`;
  }
  if (sp?.each && !sp.by.some((b) => b === "files" || b === "list")) return `split.each runs the command once per item of a list or files split`;
  for (const [k, p] of Object.entries(r.params)) if (p.list && p.type !== "enum") return `params.${k}.list is for enum parameters`;
  for (const set of r.oneOf) for (const k of set) if (!r.params[k] || r.params[k].required || r.params[k].default !== undefined) return `oneOf: ${k} must be a parameter of the plugin that is not required and has no default`;
  if (typeof sp?.sameVersion === "string" && r.params[sp.sameVersion]?.type !== "string") return `split.sameVersion must name a string parameter (the version to pin)`;
  if (sp?.machines && (!sp.param || !sp.by.includes("list") || r.params[sp.param]?.type !== "string" || r.params[sp.param].default !== undefined)) return `split.machines needs split.param naming a string parameter without a default (the machines), in a list split`;
  if (sp?.param && !sp.machines && (!sp.by.includes("list") || r.params[sp.param]?.type !== "enum" || !r.params[sp.param].list)) return `split.param must name a list enum parameter of a list split`;
  return undefined;
}

function regexProblems(d: Definition): string | undefined {
  const res: [string, string | undefined][] =
    d.kind === "engine"
      ? []
      : d.kind === "adapter"
      ? [...(d.detect.versions ? [["detect.versions.match", d.detect.versions.match] as [string, string]] : []), ...Object.entries(d.detect.tools).map(([k, t]) => [`detect.tools.${k}.match`, t.match] as [string, string]), ...(d.infer?.markers ?? []).map((m, i) => [`infer.markers.${i}.file`, m.file] as [string, string])]
      : d.kind === "tool"
      ? [["version.match", d.version?.match], ...(d.version?.fingerprint ?? []).map((f, i) => [`version.fingerprint.${i}`, f] as [string, string]), ...Object.entries(d.service?.capabilities ?? {}).map(([k, c]) => [`service.capabilities.${k}.expect`, c.expect] as [string, string]), ...Object.entries(d.capabilities).flatMap(([k, c]) => [[`capabilities.${k}.expect`, c.expect], [`capabilities.${k}.explain`, c.explain], [`capabilities.${k}.listed`, c.listed], [`capabilities.${k}.bench.score`, c.bench?.score]] as [string, string | undefined][])]
      : [
          ["progress.item", d.progress?.item],
          ["progress.fraction", d.progress?.fraction],
          ["progress.time", d.progress?.time],
          ["split.length.match", d.split?.length?.match],
          ["split.length.keyframe", d.split?.length?.keyframe],
          ["split.length.count", d.split?.length?.count],
          ["split.length.bad", d.split?.length?.bad],
          ...d.failures.map((f, i) => [`failures.${i}.match`, f.match] as [string, string]),
          ...Object.entries(d.params).flatMap(([k, p]) => [[`params.${k}.pattern`, p.pattern], [`params.${k}.caps`, p.caps]] as [string, string | undefined][]),
        ];
  for (const [where, re] of res) {
    if (re === undefined) continue;
    try {
      defRegex(re);
    } catch (e: any) {
      return `${where}: not a regular expression: ${e.message}`;
    }
  }
  return undefined;
}

export type TplVars = Record<string, string | string[] | number | boolean | undefined>;
/** What {name} can be in a command besides the plugin's own parameters (the table in docs/file-format.md). */
export const PLACEHOLDERS = [
  "tool", "def", "tmp", "arch", "out", "from", "to", "shard", "count", "items", "input", "start", "duration", "end", "item", "stem",
  "target", "parts", "list",
];

/** Replace {name} / {name:,} / {name:04} in one string. */
export function fill(s: string, vars: TplVars): string {
  return s.replace(/\{(\w+)(?::([^}]*))?\}/g, (_, name: string, mod?: string) => {
    // A value named with its format ("list:concat") is a value of its own.
    if (mod !== undefined && vars[`${name}:${mod}`] !== undefined) return String(vars[`${name}:${mod}`]);
    const v = vars[name];
    if (v === undefined || v === false) throw new Error(`no value for {${name}}`);
    if (Array.isArray(v)) return v.join(mod && !/^\d+$/.test(mod) ? mod : " ");
    const t = String(v);
    if (mod && /^0\d+$/.test(mod) && /^-?\d+$/.test(t)) return t.padStart(Number(mod), "0");
    return t;
  });
}

const isSet = (v: TplVars[string]) => v !== undefined && v !== false && v !== "" && !(Array.isArray(v) && !v.length);
/** The value is `want`, or a list (array or "a,b") that includes it; case is ignored. */
const isValue = (v: TplVars[string], want: string) => (Array.isArray(v) ? v.map(String) : String(v).split(",")).some((x) => x.trim().toLowerCase() === want.toLowerCase());

/** A template's arguments for these values and this way of splitting. */
export function expand(tpl: Tpl[], vars: TplVars, split: SplitKind | "none" = "none"): string[] {
  const out: string[] = [];
  for (const t of tpl) {
    if (typeof t === "string") {
      const whole = t.match(/^\{(\w+)\}$/);
      const v = whole ? vars[whole[1]] : undefined;
      if (whole && Array.isArray(v)) out.push(...v.map(String));
      else out.push(fill(t, vars));
    } else if ("if" in t) out.push(...expand(isSet(vars[t.if]) && (t.is === undefined || isValue(vars[t.if], t.is)) ? t.then : (t.else ?? []), vars, split));
    else if ("each" in t) {
      const list = vars[t.each];
      for (const item of Array.isArray(list) ? list : list === undefined || list === "" ? [] : [list]) out.push(...expand(t.then, { ...vars, item: String(item) }, split));
    }
    else out.push(...expand(t.split[split] ?? [], vars, split));
  }
  return out;
}

/**
 * The environment a tool's probes and runs get: `base` with its variables and its folders first on PATH (those that
 * exist). In a variable, {dir} is the folder of the install's program, links followed (e.g. DOTNET_ROOT={dir}).
 */
export function toolEnv(def: Pick<ToolDef, "env" | "paths"> | undefined, base: NodeJS.ProcessEnv, installPath?: string): NodeJS.ProcessEnv {
  if (!def || (!Object.keys(def.env ?? {}).length && !(def.paths ?? []).length)) return base;
  let dir = "";
  if (installPath) {
    try {
      dir = path.dirname(fs.realpathSync(installPath));
    } catch {
      dir = path.dirname(installPath);
    }
  }
  const env = { ...base, ...Object.fromEntries(Object.entries(def.env ?? {}).map(([k, v]) => [k, v.split("{dir}").join(dir)])) };
  const dirs = (def.paths ?? []).flatMap((p) => globPaths(p, base, undefined, "dir"));
  if (dirs.length) {
    const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    env[key] = [...dirs, ...(env[key] ?? "").split(path.delimiter).filter(Boolean)].join(path.delimiter);
  }
  return env;
}

/** "%ProgramFiles%\\Blender Foundation\\Blender *\\blender.exe" -> existing files, newest-looking version first. */
export function globPaths(pattern: string, env: NodeJS.ProcessEnv = process.env, home = env.HOME ?? env.USERPROFILE ?? "", kind: "file" | "dir" = "file"): string[] {
  const expanded = pattern
    .replace(/%([^%]+)%/g, (m, k) => env[k] ?? env[Object.keys(env).find((x) => x.toLowerCase() === String(k).toLowerCase()) ?? ""] ?? m)
    .replace(/\$\{?(\w+)\}?/g, (m, k) => env[k] ?? m)
    .replace(/^~(?=$|[\\/])/, home);
  if (/%[^%]+%|\$\w/.test(expanded)) return [];
  const parts = expanded.split(/[\\/]+/);
  const absolute = /^[\\/]/.test(expanded);
  let found = [absolute ? path.sep : parts[0] + (/^[A-Za-z]:$/.test(parts[0]) ? path.sep : "")];
  for (const part of parts.slice(1)) {
    if (!part) continue;
    const next: string[] = [];
    for (const base of found) {
      if (!part.includes("*")) {
        next.push(path.join(base, part));
        continue;
      }
      const re = new RegExp("^" + part.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i");
      try {
        next.push(
          ...fs
            .readdirSync(base)
            .filter((n) => re.test(n))
            .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
            .map((n) => path.join(base, n)),
        );
      } catch {}
    }
    found = next;
  }
  return found.filter((p) => {
    try {
      return kind === "dir" ? fs.statSync(p).isDirectory() : fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}
