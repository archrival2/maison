#!/usr/bin/env node
import { KeptResults, keptFile } from "@maison/shared/kept";
import { plural, homePaths, AGENT_CHOICES, AGENT_NAMES, orList } from "@maison/shared";
import "@maison/shared/node-check"; // first: an old Node gets a plain sentence
import dns from "node:dns";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keysListText, keyCreatedText, keyRevokedText, runsTable } from "@maison/shared";
import { setVerbose, cliFile, readCliConfig, knowsPool } from "./core.js";
import { terminalSafe, buildInfo, gpuBenchText, seesGpusOf, sharedBench, hardwareShort, hardwareText, writeSecretJson, readJsonFile, resolveCoordinatorUrl, ensureTrusted, fetchCoordinatorCa, discoverCoordinator, lanAddresses, PinMismatch, type PushResult, budgetLog, logOverview, OVERVIEW_TAIL_LINES, MAX_WAIT_SEC, DEFAULT_WAIT_SEC, LOG_BUDGET, parseJsonc } from "@maison/shared";
import { appAnswer, appClosed, closeApp, doInApp, openApp, saveAppPictures } from "./app.js";
import { agentsText, uncommittedDiff, api, clientConfig, MaisonError, outcomeOf, pushDir, bisectTask, runTask, waitJob, waitGroup, groupOutcome, workersText, cancelJob, OLD_FOR_SAME, getArtifacts, artifactsList, forgetArtifacts } from "./core.js";
import { serveMcp } from "./mcp.js";
import { completionScript, SHELLS, type Shell } from "./completion.js";
import { waitsUntilDone } from "./waitmode.js";
import { paramOption, pluginCommandSpec, pluginForCommand, pluginTask, pluginsData, pluginsText, sentLine, type PluginInfo, type PluginParams } from "./plugin.js";
import { sheetOf } from "./sheet.js";
import { checkPlugin, newPlugin, nextStep } from "./plugin-new.js";
import { initAgentDocs } from "./agentDocs.js";
import { login, AGENTS } from "./access.js";
import { defaultIo, setupCommand, SetupError } from "./setup.js";
import { okLine, update } from "./update.js";
import { startProxy } from "./proxy.js";
import { changesText, installedVersions } from "./changes.js";
import { indicatorCommand } from "./indicator.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { modelsText } from "./models.js";
import { COMMANDS, PROGRAM_COMMANDS, TOP_LEVEL, commandDef, flagsOf, resolveCommand, subcommandsOf, type CommandDef } from "./commands.js";
import { allHelp, commandHelp, didYouMean, overview } from "./help.js";
import { inRelease, selfCommand } from "@maison/shared";

dns.setDefaultResultOrder("ipv4first"); // .local names may resolve to IPv6 link-local first

const COMMAND_LINE = process.argv.slice(2);
// `maison --version` and `-V` are `maison version`, as most CLIs have it.
const argv = COMMAND_LINE[0] === "--version" || COMMAND_LINE[0] === "-V" ? ["version", ...COMMAND_LINE.slice(1)] : COMMAND_LINE;

// Everything printed is text from jobs, workers and agents as much as Maison's: no terminal control sequences or
// control characters in it, but in `maison logs --raw` and the MCP server's protocol stream.
if (argv[0] !== "mcp" && !(argv[0] === "logs" && argv.includes("--raw")))
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (...a: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) => write(typeof chunk === "string" ? terminalSafe(chunk) : chunk, ...rest)) as typeof stream.write;
  }

const isHelp = (a?: string) => a === "--help" || a === "-h";
/** Groups that act with no subcommand: `maison keys` lists the keys. The others print their help. */
const DEFAULT_SUB: Record<string, string> = { keys: "keys list", secrets: "secrets list", schedule: "schedule list" };
/** Commands with subcommands that also take arguments of their own: maison update v0.3.0, maison update list. */
const OWN_ARGS = new Set(["artifacts", "update"]);

/** The command an error is about, when it isn't one of the definitions (a plugin's own command). */
let who: string | undefined;
/** A word that isn't a command: one line, with the likely one, and exit 2. */
function unknownCommand(word: string, group?: string, more = ""): never {
  const choices = group ? subcommandsOf(group).map((c) => c.name.split(" ").at(-1)!) : [...TOP_LEVEL, ...COMMANDS.flatMap((c) => c.shortForms ?? [])];
  const like = didYouMean(word, choices);
  const full = (w: string) => `${group ? `${group} ` : ""}${w}`;
  console.error(`maison: ${full(word)} isn't a command.${like ? ` Did you mean maison ${full(like)}?` : ""} Run maison ${group ? `${group} --help` : "help"} for the list.${more}`);
  process.exit(2);
}

/**
 * The command the line names, and the words after its name. `def` stays undefined for a word that may be a plugin's
 * own command (maison render).
 */
let def: CommandDef | undefined;
let rest: string[] = [];
let help: CommandDef | "overview" | "all" | undefined;
let toProgram: keyof typeof PROGRAM_COMMANDS | undefined;
if (!argv.length || isHelp(argv[0])) help = "overview";
else if (argv[0] === "help") {
  if (argv[1] === "--all") help = "all";
  else if (!argv[1]) help = "overview";
  else help = resolveCommand(argv.slice(1))?.def ?? unknownCommand(argv[1]);
} else {
  const r = resolveCommand(argv);
  if (r) {
    if (r.oldName) console.error(`maison: ${r.oldName} is now maison ${r.def.name}. The old name works until the next release.`);
    def = r.def;
    rest = argv.slice(r.used);
    // maison worker hardware, maison coordinator key ...: the program's own command (a release's launcher sends
    // these straight to the program; in a checkout the CLI runs it).
    if (def.program) (toProgram = def.program), (rest = [...def.name.split(" ").slice(1), ...rest]);
    else if (def.name in PROGRAM_COMMANDS && rest[0] === "--version") toProgram = def.name as keyof typeof PROGRAM_COMMANDS;
    const subs = subcommandsOf(def.name).filter((c) => c.name.split(" ").length === def!.name.split(" ").length + 1);
    if (subs.length && !OWN_ARGS.has(def.name) && !toProgram) {
      if (!rest.length && DEFAULT_SUB[def.name]) def = commandDef(DEFAULT_SUB[def.name])!;
      else if (!rest.length || isHelp(rest[0])) help = def;
      else if (rest[0]!.startsWith("-") && !DEFAULT_SUB[def.name]) {
        console.error(`maison ${def.name}: unknown option ${rest[0]}. Run maison ${def.name} --help for the options.`);
        process.exit(2);
      } else if (!rest[0]!.startsWith("-")) unknownCommand(rest[0]!, def.name);
      else def = commandDef(DEFAULT_SUB[def.name])!;
    }
  }
}

/** Options whose values go to the job as they are, even when they look like options (--arg --filter). */
const PASS_THROUGH = ["--arg", "--command"];
const parsed = { flags: new Set<string>(), values: new Map<string, string[]>(), positional: [] as string[] };

/** Refuse unknown options and extra arguments (exit 2), and print the help for --help or -h (exit 0). */
function checkArgs(): void {
  if (!def || def.ownArgs) return;
  const f = flagsOf(def);
  checkArgsWith(rest, f.value, f.bool, f.optional, def.args ?? [0, 0, ""], () => commandHelp(def!), def.name, f.short);
}

function checkArgsWith(args: string[], vals: string[], bools: string[], optional: string[], [min, max, name]: [number, number, string], usage: () => string, label: string, short = new Map<string, string>()): void {
  who = label;
  const positional: string[] = [];
  const isNumber = (x: string | undefined) => x !== undefined && /^-?\d+(\.\d+)?$/.test(x);
  const add = (k: string, v: string) => parsed.values.set(k, [...(parsed.values.get(k) ?? []), v]);
  const long = (a: string) => short.get(a) ?? a;
  // --help anywhere wins, unless it is a value passed through to the job.
  for (let i = 0; i < args.length; i++) {
    if (PASS_THROUGH.includes(args[i]!) || vals.includes(long(args[i]!))) i++;
    else if (isHelp(args[i])) {
      console.log(usage());
      process.exit(0);
    }
  }
  for (let i = 0; i < args.length; i++) {
    const a = long(args[i]!);
    if (vals.includes(a)) {
      const v = args[i + 1];
      // Values for the job (--arg --filter, --command "--x") may look like options; the CLI's own may not.
      if (v === undefined || (!PASS_THROUGH.includes(a) && v.startsWith("--") && !isNumber(v))) die(`${a} needs a value. Run maison ${label} --help for the options.`, 2);
      add(a, v);
      i++;
    } else if (optional.includes(a)) {
      if (isNumber(args[i + 1])) add(a, args[++i]!);
      else parsed.flags.add(a);
    } else if (bools.includes(a)) {
      parsed.flags.add(a);
    } else if (a.startsWith("-") && !isNumber(a) && a !== "-") {
      die(`unknown option ${a}. Run maison ${label} --help for the options.`, 2);
    } else positional.push(a);
  }
  parsed.positional = positional;
  if (positional.length > max) die(`unexpected argument ${positional[max]}. Run maison ${label} --help for the usage.`, 2);
  if (positional.length < min) die(`needs ${name}. Run maison ${label} --help for the usage.`, 2);
}
// What checkArgs() understood: a value passed to --arg is never read as one of the CLI's own options.
const flag = (n: string) => parsed.flags.has(n) || parsed.values.has(n);
const opt = (n: string) => parsed.values.get(n)?.at(-1);
const opts = (n: string) => parsed.values.get(n) ?? [];
/** An option of globs, given more than once or with commas. */
const globs = (n: string) => opts(n).flatMap((a) => a.split(",")).map((a) => a.trim()).filter(Boolean);

/** An error: "maison CMD: what happened and what to do", and with --verbose the HTTP request behind it. */
function die(msg: string, code = 2, detail?: string): never {
  const name = who ?? def?.name;
  console.error(`maison${name ? ` ${name}` : ""}: ${msg}`);
  if (detail && flag("--verbose")) console.error(`  (${detail})`);
  process.exit(code);
}

/** Progress lines go to stderr, and not at all with --quiet or --json. */
const progress = () => (flag("--json") || flag("--quiet") ? undefined : (l: string) => console.error(`maison: ${l}`));

/** Colour for a verdict's first word, at a terminal only, and never with NO_COLOR or --no-color. */
function paint(text: string): string {
  if (!process.stdout.isTTY || process.env.NO_COLOR || flag("--no-color")) return text;
  const colour: Record<string, number> = { passed: 32, failed: 31, error: 31, running: 33, queued: 33, cancelled: 33 };
  return text.replace(/^(passed|failed|error|running|queued|cancelled)\b/, (w) => `\u001b[${colour[w]}m${w}\u001b[0m`);
}

/**
 * Before a command that deletes: at a terminal, ask (y/N) unless --yes. Without a terminal nothing asks, so scripts
 * work as before; --no-input at a terminal stops and says to pass --yes.
 */
async function confirm(question: string): Promise<void> {
  if (flag("--yes") || !process.stdin.isTTY || !process.stderr.isTTY) return;
  if (flag("--no-input")) die(`${question} Add --yes to go ahead.`, 2);
  const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stderr });
  const a = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  if (a !== "y" && a !== "yes") die("nothing done", 1);
}

/** The options Maison takes for itself: never passed on to a program it runs. */
const OWN_FLAGS = new Set(["-y", "--yes", "-v", "--verbose", "-q", "--quiet", "--no-color", "--no-input"]);
const passOn = (args: string[]) => args.filter((a) => !OWN_FLAGS.has(a));

// ---------------- shared with maison mcp ----------------
const describePush = (r: PushResult) => {
  const describe = `${r.repoName} @ ${r.headSha.slice(0, 12)}${r.dirty ? " (HEAD + uncommitted changes)" : ""}`;
  const how = r.reused ? "already on coordinator, nothing uploaded" : `${(r.size / 1024).toFixed(1)} KiB uploaded${r.deltaOf ? ` (delta against ${r.deltaOf} earlier push${r.deltaOf > 1 ? "es" : ""})` : " (full)"}`;
  return `bundleId: ${r.bundleId}\nrepo: ${describe}\n${how}${r.note ? `\n${r.note}` : ""}`;
};

/** The --wait value, capped at MAX_WAIT_SEC (and saying so). */
function waitSec(def: number): number {
  const v = opt("--wait");
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) die(`--wait needs a number of seconds`, 2);
  if (n > MAX_WAIT_SEC) console.error(`maison: waiting at most ${MAX_WAIT_SEC} s (no call blocks longer; run the printed command to keep waiting)`);
  return Math.min(n, MAX_WAIT_SEC);
}

/** Print a job verdict-first (or as JSON) and set the exit code. */
async function finishWith(j: any) {
  const o = await outcomeOf(j);
  if (flag("--json")) console.log(JSON.stringify({ ...j, ...(o.code === 3 ? { continueWith: `maison job ${j.jobId} --wait ${DEFAULT_WAIT_SEC}` } : {}) }, null, 2));
  else console.log(paint(o.text));
  process.exitCode = o.code;
}

/** A positive whole number option, or undefined when absent. */
function posIntOpt(k: string): number | undefined {
  const v = opt(k);
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || Number(v) < 1) die(`${k} ${v}: expected a whole number of at least 1`, 2);
  return Number(v);
}

function untilDone(): boolean {
  return waitsUntilDone({ wait: opt("--wait"), json: flag("--json"), stdoutTTY: !!process.stdout.isTTY, stdinTTY: !!process.stdin.isTTY });
}

/** While waiting until the end: Ctrl-C says how to pick the job up again, and exits 3. */
function detachOnCtrlC(): (id: string) => void {
  let id: string | undefined;
  process.once("SIGINT", () => {
    if (!id) process.exit(130);
    console.error(`\nmaison: stopped waiting. ${id} keeps running: maison job ${id} --wait ${DEFAULT_WAIT_SEC} picks it up, and maison cancel ${id} stops it.`);
    process.exit(3);
  });
  return (x) => {
    id = x;
    if (!flag("--quiet")) console.error(`maison: waiting for ${x} to finish. Ctrl-C stops waiting, and the job keeps running.`);
  };
}

/** The first job of a repository that only runs once it is trusted. --yes doesn't answer this one. */
async function askTrust(repo: string): Promise<boolean> {
  console.error(`${repo} is new to your pool. If it is your own code, or code you trust, its jobs can run like any`);
  console.error("program you start yourself. Maison asks this once for each repository.");
  const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stderr });
  const a = (await rl.question(`Do you trust ${repo}? [y/N] `)).trim().toLowerCase();
  rl.close();
  return a === "y" || a === "yes";
}

async function run() {
  const toEnd = untilDone();
  const r = await runTask({
    ...(toEnd ? { onSubmitted: detachOnCtrlC() } : {}),
    ...(process.stdin.isTTY && process.stderr.isTTY && !flag("--json") && !flag("--no-input") ? { mayTrust: askTrust } : {}),
    dir: parsed.positional[0] ?? ".",
    type: opt("--type"),
    action: opt("--action"),
    command: opt("--command"),
    args: opts("--arg"),
    cwd: opt("--cwd"),
    os: opt("--os"),
    worker: opt("--worker"),
    version: opt("--version"),
    labels: opts("--label"),
    secrets: opts("--secret").flatMap((s) => s.split(",")).filter(Boolean),
    needs: opts("--needs").flatMap((n) => n.split(",")),
    allOs: flag("--all-os"),
    artifacts: globs("--artifacts"),
    same: globs("--same"),
    keepOnFailure: flag("--keep-on-failure"),
    sandbox: flag("--sandbox"),
    timeoutSec: posIntOpt("--timeout"),
    repo: opt("--repo"),
    full: flag("--full"),
    clean: flag("--clean"),
    waitSec: toEnd ? Infinity : waitSec(DEFAULT_WAIT_SEC),
    over: opt("--over"),
    shards: posIntOpt("--shards"),
    shardSize: posIntOpt("--shard-size"),
    out: opt("--out") ?? opt("-o"),
    force: flag("--force"),
    failFast: flag("--fail-fast"),
  });
  if (flag("--json")) {
    const cont = r.code === 3 ? { continueWith: `maison job ${r.job.groupId ?? r.job.jobId} --wait ${DEFAULT_WAIT_SEC}` } : {};
    console.log(JSON.stringify({ verdict: r.verdict, exitCode: r.code, push: r.push, task: r.task, job: r.job, ...(r.download ? { download: r.download } : {}), ...cont }, null, 2));
  } else console.log(paint(r.text));
  process.exitCode = r.code;
}

/**
 * A pass-through plugin command (expose.passthrough, e.g. maison ffmpeg -i in.mov -c:v libx265 out.mp4): Maison's own
 * options first, then the program's arguments as typed.
 */
async function passthroughCommand(r: PluginInfo) {
  const own = ["--worker", "--needs", "--out", "-o", "--wait", "--timeout", "--inputs"];
  const ownBool = ["--json", "--no-download", "--force"];
  const args = argv.slice(1);
  let i = 0;
  let dashdash = false;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (own.includes(a)) {
      if (args[i + 1] === undefined) die(`${a} needs a value`, 2);
      parsed.values.set(a, [...(parsed.values.get(a) ?? []), args[++i]!]);
    } else if (ownBool.includes(a)) parsed.flags.add(a);
    else if (a === "--") {
      i++;
      dashdash = true;
      break;
    } else break;
  }
  const rest = args.slice(i);
  // "maison ffmpeg -i a.wav o.opus --wait 120": a Maison option after the program's arguments is almost surely
  // meant for Maison, and the program would fail on it. (After "--", everything is the program's.)
  const late = dashdash ? undefined : rest.find((a) => a.startsWith("--") && (own.includes(a) || ownBool.includes(a)));
  if (late) die(`${late} is maison's own option: put it before the ${r.expose!.command} arguments (maison ${r.expose!.command} ${late}${own.includes(late) ? " VALUE" : ""} ARGS...), or put "--" first if the program should get it`, 2);
  if (!rest.length || (rest.length === 1 && ["-h", "--help"].includes(rest[0]))) {
    console.log(
      [
        `Usage: maison ${r.expose!.command} [--worker W] [--needs FACT] [--out DIR] [--wait SEC] [--timeout SEC] [--json] [--no-download] [--force] ARGS...`,
        `  ${r.expose!.summary} (plugin ${r.name}). ARGS go to the program as typed; local files among them are sent (by content`,
        `  hash), and the last argument, when it is no file here, names the output, downloaded next to where it points.`,
      ].join("\n"),
    );
    process.exit(rest.length ? 0 : 2);
  }
  const wait = opt("--wait");
  const res = await pluginTask({
    plugin: r.name,
    params: {},
    passthrough: rest,
    inputs: opt("--inputs"),
    from: opt("--from"),
    out: opt("--out") ?? opt("-o"),
    force: flag("--force"),
    worker: opt("--worker"),
    needs: (parsed.values.get("--needs") ?? []).flatMap((n) => n.split(",")).map((n) => n.trim()).filter(Boolean),
    timeoutSec: opt("--timeout") ? Number(opt("--timeout")) : undefined,
    waitSec: wait === undefined ? undefined : Number(wait),
    download: !flag("--no-download"),
    progress: progress(),
  });
  if (flag("--json")) console.log(JSON.stringify({ verdict: res.verdict, exitCode: res.code, sent: res.sent, result: res.job, download: res.download }, null, 2));
  else console.log(paint([res.text, ...(res.download ? [res.download] : []), ...(res.sent ? [sentLine(res.sent)] : [])].join("\n")));
  process.exitCode = res.code;
}

/** maison <command> for a plugin that declares it: its parameters as options, its positional parameter first. */
async function pluginCommand(r: PluginInfo) {
  if (r.expose?.passthrough) return passthroughCommand(r);
  const spec = pluginCommandSpec(r);
  // A positional that is one of a set (a page or --url) may be left out.
  const pos = r.expose?.positional;
  const either = !!pos && (r.oneOf ?? []).some((set) => set.includes(pos));
  // A project folder defaults to here, as the usage says.
  const optionalPath = !pos && !!r.split?.repo;
  // What follows "--" is the program's own (expose.rest).
  const cut = r.expose?.rest ? argv.indexOf("--") : -1;
  checkArgsWith(argv.slice(1, cut < 0 ? undefined : cut), spec.vals, [...spec.bools, "--verbose", "--quiet", "--no-color", "--no-input"], [], [either || optionalPath ? 0 : spec.positional, spec.positional, spec.posName], () => spec.usage, argv[0]!, new Map([["-v", "--verbose"], ["-q", "--quiet"]]));
  const list = (k: string) => opts(k).flatMap((n) => n.split(",")).map((n) => n.trim()).filter(Boolean);
  const params: Record<string, string> = {};
  for (const kv of opts("--param")) {
    const k = kv.indexOf("=");
    if (k <= 0) die(`--param ${kv}: expected NAME=VALUE`, 2);
    params[kv.slice(0, k)] = kv.slice(k + 1);
  }
  if (r.expose!.positional && parsed.positional[0] !== undefined) params[r.expose!.positional] = parsed.positional[0];
  const repoDir = r.split?.repo && !r.expose!.positional ? (parsed.positional[0] ?? ".") : undefined;
  for (const [k, p] of Object.entries(r.params)) {
    if (k === r.expose!.positional) continue;
    if (p.type === "bool") {
      if (flag(paramOption(k))) params[k] = "true";
    } else if (opt(paramOption(k)) !== undefined) params[k] = opt(paramOption(k))!;
  }
  if (cut >= 0 && cut + 1 < argv.length) params[r.expose!.rest!] = JSON.stringify(argv.slice(cut + 1));
  const wait = opt("--wait");
  const sheet = opt("--sheet");
  if (opt("--compare") && !sheet) die("--compare goes with --sheet FILE, the picture to make", 2);
  if (sheet && fs.existsSync(sheet) && !flag("--force")) die(`${sheet} exists (--force replaces it)`, 2);
  const res = await pluginTask({
    plugin: r.name,
    params,
    ...(repoDir ? { dir: repoDir } : {}),
    frames: spec.rangeOpt ? opt(spec.rangeOpt) : undefined,
    ...(opts("--items").length ? { items: list("--items") } : {}),
    ...(list("--files").length ? { files: list("--files") } : {}),
    inputs: opt("--inputs"),
    from: opt("--from"),
    out: opt("--out") ?? opt("-o"),
    force: flag("--force"),
    chunk: opt("--chunk") ? Number(opt("--chunk")) : undefined,
    worker: opt("--worker"),
    needs: list("--needs"),
    timeoutSec: opt("--timeout") ? Number(opt("--timeout")) : undefined,
    waitSec: wait === undefined ? undefined : Number(wait),
    download: !flag("--no-download"),
    progress: progress(),
  });
  if (sheet && res.code === 0) {
    const made = await sheetOf(res.job.groupId ?? res.job.jobId, { compare: opt("--compare"), until: Date.now() + 120_000 });
    if (made.png) fs.writeFileSync(sheet, made.png);
    else res.code = 2;
    res.text += `\n${made.png ? `${made.text} -> ${path.resolve(sheet)}` : made.text || "no picture: the run made no PNG files"}`;
  }
  if (flag("--json")) console.log(JSON.stringify({ verdict: res.verdict, exitCode: res.code, sent: res.sent, result: res.job, download: res.download }, null, 2));
  else console.log(paint([res.text, ...(res.download ? [res.download] : []), ...(res.sent ? [sentLine(res.sent)] : [])].join("\n")));
  process.exitCode = res.code;
}

/** `maison coordinator|worker|helper ARGS` in a checkout: that program, with the same arguments. */
function runProgram(p: keyof typeof PROGRAM_COMMANDS, args: string[]): never {
  const dev = { coordinator: "../../coordinator/dist/index.js", worker: "../../worker/dist/index.js", helper: "../../worker/dist/helper/index.js" }[p];
  const [exe, first] = selfCommand(p, () => fileURLToPath(new URL(dev, import.meta.url)));
  process.exit(spawnSync(exe, [...first, ...args], { stdio: "inherit" }).status ?? 1);
}

async function main() {
  if (help === "overview") return console.log(overview());
  if (help === "all") return console.log(allHelp());
  if (help) return console.log(commandHelp(help));
  // --help is never passed on: a program given `run --help` would start (the worker does).
  if (toProgram) return rest.some(isHelp) ? console.log(commandHelp(def!)) : runProgram(toProgram, rest);
  checkArgs();
  if (flag("--verbose")) setVerbose(true);
  switch (def?.name) {
    case "mcp":
      if (opt("--profile")) process.env.MAISON_PROFILE = opt("--profile");
      return serveMcp();
    case "gpus": {
      // This machine's GPUs, read here: the worker's own reader, from the same checkout, so it works where only
      // the CLI is on PATH. Nothing is sent anywhere.
      let mod: { gpusCommand: (scratch: string, args: string[], cache?: KeptResults) => Promise<number> };
      // A release: the worker's bundle beside this one reads them.
      if (inRelease()) {
        const [exe, first] = selfCommand("worker", () => "");
        process.exit(spawnSync(exe, [...first, "gpus", ...rest], { stdio: "inherit" }).status ?? 1);
      }
      try {
        mod = await import(new URL("../../worker/dist/gpus.js", import.meta.url).href);
      } catch {
        console.error("maison gpus needs the worker package of this checkout (npm run build)");
        process.exit(2);
      }
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "maison-gpus-"));
      let code = 1;
      try {
        code = await mod.gpusCommand(scratch, argv.slice(1), new KeptResults(keptFile(homePaths())));
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
      process.exit(code);
    }
    case "version": {
      if (flag("--coordinator")) {
        // The coordinator's own build (canary deploys check a coordinator-only machine with this).
        const c = (await api<any>("GET", "/api/status")).coordinator ?? {};
        if (flag("--json")) return console.log(JSON.stringify(c, null, 2));
        return console.log(`coordinator ${c.version ?? "?"} ${c.commit ?? "unknown"}${c.tag ? ` (${c.tag})` : ""} on ${c.host ?? "?"}`);
      }
      const b = buildInfo();
      if (flag("--changes")) {
        const v = installedVersions();
        if (!v) die("this Maison runs from a checkout: CHANGELOG.md has what changed", 2);
        return console.log(flag("--json") ? JSON.stringify(v, null, 2) : changesText(v!));
      }
      if (flag("--json")) return console.log(JSON.stringify(b, null, 2));
      return console.log(`maison ${b.version} ${b.commit}${b.tag ? ` (${b.tag})` : ""}${b.builtAt ? `, built ${b.builtAt}` : ""}`);
    }
    case "agent init-docs": {
      let dir = path.resolve(parsed.positional[0] ?? ".");
      if (!parsed.positional[0]) {
        const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { windowsHide: true, encoding: "utf8" });
        if (top.status === 0) dir = path.resolve(top.stdout.trim());
      }
      for (const l of initAgentDocs(dir, { dryRun: flag("--dry-run") })) console.log(l);
      return;
    }
    case "push": {
      const r = await pushDir(".", { repo: opt("--repo"), full: flag("--full"), note: true });
      return console.log(flag("--json") ? JSON.stringify(r) : describePush(r));
    }
    case "run":
      return run();
    case "bisect": {
      const id = parsed.positional[0];
      const only = ["--type", "--action", "--arg", "--cwd", "--repo"].find((o) => id && opt(o) !== undefined);
      if (only) die(`${only} goes with a folder, not with a job: ${id} is run again as it was`);
      const toEnd = untilDone();
      const o = await bisectTask({
        dir: ".", job: id, good: opt("--good"), test: opt("--test"), command: opt("--command"), os: opt("--os"), runs: posIntOpt("--runs"),
        type: opt("--type"), action: opt("--action"), args: opts("--arg"), cwd: opt("--cwd"), repo: opt("--repo"), timeoutSec: posIntOpt("--timeout"),
        waitSec: toEnd ? Infinity : waitSec(DEFAULT_WAIT_SEC), ...(toEnd ? { onSubmitted: detachOnCtrlC() } : {}),
      });
      const cont = o.code === 3 ? { continueWith: `maison job ${o.job.groupId} --wait ${DEFAULT_WAIT_SEC}` } : {};
      console.log(flag("--json") ? JSON.stringify({ verdict: o.verdict, exitCode: o.code, bisect: o.job, ...cont }, null, 2) : paint(o.text));
      process.exitCode = o.code;
      return;
    }
    case "app open":
    case "app do":
    case "app close": {
      const [what, ...steps] = parsed.positional as [string, ...string[]];
      const list = (n: string) => (globs(n).length ? globs(n) : undefined);
      const sec = waitSec(DEFAULT_WAIT_SEC);
      const v =
        def.name === "app open"
          ? await openApp({ program: what, args: opts("--arg"), inputs: opt("--inputs"), from: opt("--from"), os: list("--os"), on: list("--on"), waitSec: sec, progress: (l) => flag("--quiet") || console.error(`maison: ${l}`) })
          : def.name === "app do"
            ? await doInApp({ id: what, steps, on: list("--on"), waitSec: sec })
            : await closeApp(what);
      const o = def.name === "app close" ? await appClosed(v) : await appAnswer(v);
      const out = opt("--out");
      const saved = out ? await saveAppPictures(v, out, def.name === "app close") : 0;
      if (flag("--json")) console.log(JSON.stringify({ exitCode: o.code, ...v, ...(out ? { out: path.resolve(out), saved } : {}) }, null, 2));
      else console.log(paint(`${o.text}${out ? `\n${saved} ${plural("picture", saved)} in ${path.resolve(out)}` : ""}`));
      process.exitCode = o.code;
      return;
    }
    case "agent list":
      return console.log(flag("--json") ? JSON.stringify(await api("GET", "/api/agents"), null, 2) : await agentsText());
    case "agent ask":
    case "agent review":
    case "agent patch":
    case "agent compete":
    case "agent pipeline": {
      const sub = def.name.split(" ")[1]!;
      const flowKind = sub === "compete" || sub === "pipeline" ? sub : undefined;
      const AGENT_WORDS: readonly string[] = AGENT_CHOICES;
      // The old order, maison agent ask AGENT TASK [PATH], works for one release.
      let [task, dir]: (string | undefined)[] = parsed.positional;
      let name: string = opt("--agent") ?? "auto";
      if (!flowKind && parsed.positional.length >= 2 && AGENT_WORDS.includes(parsed.positional[0]!)) {
        [name, task, dir] = parsed.positional as [string, string, string | undefined];
        if (opt("--agent")) die(`the agent is named twice: ${name} and --agent ${opt("--agent")}`, 2);
        console.error(`maison: the agent goes in --agent now, as in: maison agent ${sub} "TASK" --agent ${name}${dir ? ` --path ${dir}` : ""}\nThe old order works until the next release.`);
      } else if (parsed.positional.length > (flowKind ? 2 : 1)) die(`unexpected argument ${parsed.positional.at(-1)} for maison ${def.name}: put the task in quotes, and the folder in --path`, 2);
      dir = opt("--path") ?? dir;
      const mode = (flowKind ? "patch" : sub) as "ask" | "review" | "patch";
      if (flowKind && !opt("--test")) die("needs --test CMD, the command that says whether a change works", 2);
      if (!task) return die("needs a TASK, in quotes", 2);
      const AGENTS: readonly string[] = AGENT_NAMES;
      if (!AGENT_WORDS.includes(name)) die(`--agent ${name}: ${orList(AGENT_CHOICES)}`, 2);
      const agentList = opt("--agents")?.split(",").map((x) => x.trim()).filter(Boolean);
      for (const a of agentList ?? []) if (!AGENTS.includes(a)) die(`--agents ${a}: ${orList(AGENT_NAMES)}`, 2);
      const reviewer = opt("--reviewer");
      if (reviewer && !AGENT_WORDS.includes(reviewer)) die(`--reviewer ${reviewer}: ${orList(AGENT_CHOICES)}`, 2);
      const count = posIntOpt("--count");
      const rounds = posIntOpt("--rounds");
      const flow = flowKind === "compete" ? { kind: "compete" as const, ...(agentList ? { agents: agentList as any } : {}), ...(count ? { count } : {}) } : flowKind === "pipeline" ? { kind: "pipeline" as const, ...(reviewer ? { reviewer: reviewer as any } : {}), ...(rounds ? { rounds } : {}) } : undefined;
      const turns = posIntOpt("--turns") ?? posIntOpt("--max-turns");
      const num = (k: string) => {
        const v = opt(k);
        if (v === undefined) return undefined;
        const n = Number(v);
        if (!(n > 0)) die(`${k} ${v}: a positive number`, 2);
        return n;
      };
      const budget = Object.fromEntries(
        Object.entries({ turns, minutes: num("--minutes"), tokens: num("--tokens"), costUsd: num("--cost"), credits: num("--credits") }).filter(([, v]) => v !== undefined),
      );
      // review: the change from a file, else the uncommitted changes of the repository at PATH.
      let diff: string | undefined;
      if (mode === "review") {
        const f = opt("--diff");
        diff = f ? fs.readFileSync(f === "-" ? 0 : f, "utf8") : uncommittedDiff(dir ?? ".");
        if (!diff.trim()) die(f ? `${f} is empty` : "nothing to review: there are no uncommitted changes. Give the change with --diff FILE.", 2);
      }
      const r = await runTask({
        dir: dir ?? ".",
        agent: {
          name: name as any,
          mode,
          task,
          ...(opt("--test") ? { test: opt("--test")! } : {}),
          ...(diff ? { diff } : {}),
          ...(opt("--model") ? { model: opt("--model")! } : {}),
          ...(Object.keys(budget).length ? { budget } : {}),
        },
        ...(flow ? { flow } : {}),
        worker: opt("--worker"),
        repo: opt("--repo"),
        waitSec: waitSec(DEFAULT_WAIT_SEC),
      });
      console.log(paint(r.text));
      if (flow) {
        process.exitCode = r.code;
        return;
      }
      // The diff, never applied: into a folder of its own for the user to read and apply (git apply).
      if (mode === "patch" && r.job?.jobId && r.code !== 3 && !flag("--no-download")) {
        const out = opt("--out") ?? `maison-patch-${r.job.jobId}`;
        const g = await getArtifacts(r.job.jobId, out, 30);
        console.log(g.text);
        const diff = path.join(out, "results", "maison-patch.diff");
        if (fs.existsSync(diff) && fs.statSync(diff).size) console.log(`the patch: ${diff} (look it over, then: git apply ${diff})`);
      }
      process.exitCode = r.code;
      return;
    }
    case "plugin list":
      return console.log(flag("--json") ? JSON.stringify(await pluginsData(), null, 2) : await pluginsText());
    case "plugin new": {
      const name = parsed.positional[0]!;
      newPlugin(name, process.cwd());
      return console.log(`Created ${name} with a plugin and a Python script that already work. Change them, then run:\n  maison plugin check ${name}`);
    }
    case "plugin check": {
      const dir = path.resolve(parsed.positional[0] ?? ".");
      const { says, problems } = checkPlugin(dir);
      if (problems.length) process.exitCode = 1;
      return console.log(problems.length ? problems.join("\n") : `${says}\n${nextStep(dir)}`);
    }
    case "plugin run": {
      const wait = opt("--wait");
      const list = (k: string) => opts(k).flatMap((n) => n.split(",")).map((n) => n.trim()).filter(Boolean);
      const params: Record<string, string> = {};
      for (const kv of opts("--param")) {
        const k = kv.indexOf("=");
        if (k <= 0) die(`--param ${kv}: expected NAME=VALUE`, 2);
        params[kv.slice(0, k)] = kv.slice(k + 1);
      }
      const files = [...list("--files"), ...parsed.positional.slice(1)];
      const p: PluginParams = {
        plugin: parsed.positional[0]!,
        params,
        frames: opt("--frames"),
        ...(opts("--items").length ? { items: list("--items") } : {}),
        ...(files.length ? { files } : {}),
        inputs: opt("--inputs"),
        from: opt("--from"),
        out: opt("--out") ?? opt("-o"),
        force: flag("--force"),
        chunk: opt("--chunk") ? Number(opt("--chunk")) : undefined,
        worker: opt("--worker"),
        needs: list("--needs"),
        timeoutSec: opt("--timeout") ? Number(opt("--timeout")) : undefined,
        waitSec: wait === undefined ? undefined : Number(wait),
        download: !flag("--no-download"),
        progress: progress(),
      };
      const r = await pluginTask(p);
      if (flag("--json")) console.log(JSON.stringify({ verdict: r.verdict, exitCode: r.code, sent: r.sent, result: r.job, download: r.download }, null, 2));
      else console.log(paint([r.text, ...(r.download ? [r.download] : []), ...(r.sent ? [sentLine(r.sent)] : [])].join("\n")));
      process.exitCode = r.code;
      return;
    }
    case "discover": {
      // Look for coordinators on this network as a worker would (mDNS), N times; no saved address is used.
      const times = Math.max(1, Math.min(50, Number(opt("--times") ?? 1) || 1));
      const ms = Math.max(1000, Math.min(30_000, Number(opt("--timeout") ?? 5) * 1000 || 5000));
      const runs: { url?: string; ms: number }[] = [];
      for (let i = 0; i < times; i++) {
        const t0 = Date.now();
        const url = await discoverCoordinator(ms);
        runs.push({ ...(url ? { url } : {}), ms: Date.now() - t0 });
        if (!flag("--json")) console.log(url ? `found ${url} in ${runs[i].ms} ms` : `none answered within ${ms / 1000} s`);
      }
      const found = runs.filter((r) => r.url).length;
      const lan = lanAddresses().map((a) => `${a.name} ${a.cidr ?? a.address}`);
      if (flag("--json")) console.log(JSON.stringify({ times, found, runs, lan }));
      else console.log(`${found} of ${times} found a coordinator; this machine's LAN: ${lan.join(", ") || "none"}`);
      if (!found) console.error("none answered: see docs/networks.md (a fixed address with --url, or why mDNS doesn't reach here)");
      return process.exit(found === times ? 0 : 1);
    }
    case "models": {
      // The pool's model servers and models (from /api/status; nothing loads a model).
      const st = (await api<any>("GET", "/api/status")).models ?? {};
      return console.log(flag("--json") ? JSON.stringify(st, null, 2) : modelsText(st));
    }
    case "worker list": {
      if (flag("--json")) return console.log(JSON.stringify(await api<any[]>("GET", `/api/workers${flag("--all") ? "?all=1" : ""}`), null, 2));
      if (flag("--hardware")) {
        // Each machine's CPU, virtualization, disks and memory, as its worker reported them.
        const ws = await api<any[]>("GET", `/api/workers${flag("--all") ? "?all=1" : ""}`);
        // The GPU benchmarks; a worker on another's hardware (WSL) shows that machine's where it has none.
        const benchLines = (w: any) => {
          const h = w.sharesHardwareWith ? ws.find((x) => x.workerId === w.sharesHardwareWith) : undefined;
          const host = h && seesGpusOf(w.hardware, h.hardware) ? h : undefined;
          // Only the host's results whose capability passed here too.
          const bench = sharedBench(w.tools, host?.gpuBench);
          const t = gpuBenchText(w.gpuBench, "  ", host ? { workerId: host.workerId, bench } : undefined);
          return t ? `\n${t}` : "";
        };
        return console.log(
          ws
            .map((w) => `${w.workerId}${w.online ? "" : " (offline)"}: ${w.hardware ? `${hardwareShort(w.hardware)}\n${hardwareText(w.hardware, "  ")}` : "  no hardware details (an older worker)"}${benchLines(w)}`)
            .join("\n\n"),
        );
      }
      return console.log(await workersText(flag("--all")));
    }
    case "submit": {
      const body: any = {
        bundleId: opt("--bundle"),
        ref: opt("--ref"),
        repoName: opt("--repo"),
        type: opt("--type") ?? die("needs --type T, such as node or dotnet", 2),
        action: opt("--action") ?? die("needs --action A: build, test or run", 2),
        command: opt("--command"),
        args: opts("--arg"),
        cwd: opt("--cwd"),
        timeoutSec: opt("--timeout") ? Number(opt("--timeout")) : undefined,
        ...(flag("--clean") ? { clean: true } : {}),
        ...(opts("--artifacts").length ? { artifacts: globs("--artifacts") } : {}),
        ...(flag("--keep-on-failure") ? { keepOnFailure: true } : {}),
        ...(flag("--sandbox") ? { sandbox: true } : {}),
      };
      const req: any = {};
      if (opt("--os")) req.os = opt("--os");
      if (opt("--worker")) req.workerId = opt("--worker");
      if (opt("--version")) req.version = opt("--version");
      if (opts("--label").length) req.labels = opts("--label");
      if (opts("--secret").length) req.secrets = opts("--secret").flatMap((s) => s.split(","));
      if (Object.keys(req).length) body.requirements = req;
      if (parsed.flags.has("--wait")) console.error(`maison: --wait now takes a number of seconds, such as --wait ${DEFAULT_WAIT_SEC}. Until the next release, --wait on its own waits ${DEFAULT_WAIT_SEC} s.`);
      let j = await api("POST", "/api/jobs", body);
      if (!flag("--wait")) return console.log(flag("--json") ? JSON.stringify(j, null, 2) : `${j.jobId} ${j.status}${j.waitingBecause ? ` (${j.waitingBecause})` : ""}\nwait for it: maison job ${j.jobId} --wait ${DEFAULT_WAIT_SEC}`);
      j = await waitJob(j.jobId, waitSec(DEFAULT_WAIT_SEC));
      return finishWith(j);
    }
    case "artifacts":
    case "artifacts list": {
      const id = parsed.positional[0]!;
      if (flag("--list")) console.error(`maison: artifacts ID --list is now maison artifacts list ID. The old form works until the next release.`);
      if (def.name === "artifacts list" && flag("--json")) return console.log(JSON.stringify(await api("GET", `/api/jobs/${encodeURIComponent(id)}/artifacts`), null, 2));
      if (flag("--list") || def.name === "artifacts list") {
        const l = await artifactsList(id, waitSec(0));
        console.log(l.text);
        process.exitCode = l.code;
        return;
      }
      const r = await getArtifacts(id, opt("-o") ?? opt("--out") ?? `artifacts-${id}`, waitSec(DEFAULT_WAIT_SEC), flag("--force"));
      console.log(r.text);
      process.exitCode = r.code;
      return;
    }
    case "artifacts forget":
      if (parsed.positional[0]!.startsWith("g-")) await confirm(`Delete the kept files of every job in ${parsed.positional[0]}?`);
      return console.log(await forgetArtifacts(parsed.positional[0]!));
    case "job": {
      const id = parsed.positional[0] ?? die("job id required");
      const sec = waitSec(0);
      if (id.startsWith("g-")) {
        const o = groupOutcome(sec > 0 ? await waitGroup(id, sec) : await api("GET", `/api/groups/${id}`));
        console.log(flag("--json") ? JSON.stringify(o.job, null, 2) : paint(o.text));
        process.exitCode = o.code;
        return;
      }
      return finishWith(sec > 0 ? await waitJob(id, sec) : await api("GET", `/api/jobs/${id}`));
    }
    case "logs": {
      const id = parsed.positional[0] ?? die("job id required");
      let offset = Number(opt("--offset") ?? 0);
      const limit = Number(opt("--limit") ?? 5000);
      const budget = Number(opt("--budget") ?? LOG_BUDGET);
      if (!flag("--follow") && opt("--offset") === undefined && opt("--limit") === undefined && budget > 0) {
        // No options: the whole log at a glance, its start and as much of its end as fits.
        const head = await api("GET", `/api/jobs/${id}/logs?offset=0&limit=30`);
        const tail = await api("GET", `/api/jobs/${id}/logs?offset=-${OVERVIEW_TAIL_LINES}&limit=${OVERVIEW_TAIL_LINES}`);
        const o = logOverview(head.lines, tail.lines, tail.offset, tail.totalLines, budget);
        if (o.text) console.log(o.text);
        if (o.omitted) console.error(`maison: lines ${o.omittedFrom}-${o.omittedFrom! + o.omitted - 1} omitted; read them with --offset ${o.omittedFrom} --limit ${o.omitted} --budget 0`);
        return;
      }
      if (!flag("--follow")) {
        // One page with --limit; otherwise everything from --offset to the end (then cut to the budget).
        let page = await api("GET", `/api/jobs/${id}/logs?offset=${offset}&limit=${limit}`);
        const first = page.offset;
        const lines: string[] = [...page.lines];
        while (opt("--limit") === undefined && page.lines.length && page.nextOffset < page.totalLines) {
          page = await api("GET", `/api/jobs/${id}/logs?offset=${page.nextOffset}&limit=${limit}`);
          lines.push(...page.lines);
        }
        const cut = budgetLog(lines, budget, first);
        if (cut.text) console.log(cut.text);
        if (cut.omitted) console.error(`maison: ${cut.omitted} lines omitted; read them with --offset ${cut.omittedFrom} --limit ${cut.omitted} --budget 0`);
        if (page.nextOffset < page.totalLines) console.error(`maison: more lines from --offset ${page.nextOffset}`);
        return;
      }
      // Follow, for at most --wait seconds.
      const until = Date.now() + waitSec(DEFAULT_WAIT_SEC) * 1000;
      for (;;) {
        const page = await api("GET", `/api/jobs/${id}/logs?offset=${offset}&limit=${limit}`);
        for (const l of page.lines) console.log(l);
        offset = page.nextOffset;
        if (page.done) return;
        if (Date.now() >= until) {
          console.error(`maison: still running; continue with: maison logs ${id} --offset ${offset} --follow`);
          process.exitCode = 3;
          return;
        }
        if (!page.lines.length) await new Promise((r) => setTimeout(r, 1000));
      }
    }
    case "worker rebench": {
      const id = parsed.positional[0] ?? die("worker id (or 'all') required");
      const ids = id === "all" ? (await api<any[]>("GET", "/api/workers")).map((w) => w.workerId) : [id];
      const rs = await Promise.all(ids.map(async (w) => ({ workerId: w, ...(await api<any>("POST", `/api/workers/${encodeURIComponent(w)}/rebench`).catch((e) => ({ ok: false, message: String(e) }))) })));
      if (flag("--json")) return console.log(JSON.stringify(rs, null, 2));
      for (const r of rs) console.log(`${r.workerId}: ${r.ok ? "" : `${r.message}; `}bench ${r.benchScore ?? "?"}${r.bench ? ` (single ${r.bench.single}, multi ${r.bench.multi}, ${r.bench.threads} threads, busy ${Math.round((r.bench.busy ?? 0) * 100)}%${r.bench.loaded ? ", LOADED" : ""}${r.bench.stale ? ", STALE" : ""})` : ""}`);
      return;
    }
    case "worker rescan": {
      const id = parsed.positional[0]!;
      const ids = id === "all" ? (await api<any[]>("GET", "/api/workers")).map((w) => w.workerId) : [id];
      progress()?.(`asking ${ids.length === 1 ? ids[0] : `${ids.length} workers`} to check their tools again`);
      const rs = await Promise.all(ids.map(async (w) => ({ workerId: w, ...(await api<any>("POST", `/api/workers/${encodeURIComponent(w)}/rescan`).catch((e) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }))) })));
      if (flag("--json")) console.log(JSON.stringify(rs, null, 2));
      else for (const r of rs) console.log(r.ok && r.tools ? `${r.message}: ${r.tools.length ? r.tools.join(", ") : "no tools found"}` : r.message);
      if (rs.some((r) => !r.ok)) process.exitCode = 2;
      return;
    }
    case "worker forget": {
      const id = parsed.positional[0]!;
      const w = (await api<any[]>("GET", "/api/workers?all=1")).find((x) => x.workerId === id);
      if (!w) die(`no worker ${id}. Run maison workers --all to see them all.`, 2);
      if (w.online) die(`${id} is online, so it would join again. Stop its worker first, then run this again.`, 2);
      if (flag("--dry-run")) return console.log(`${id} is offline and would be removed. It could join again with a join code.`);
      await confirm(`Remove ${id} from the pool?`);
      const r = await api("DELETE", `/api/workers/${encodeURIComponent(id)}`);
      return console.log(flag("--json") ? JSON.stringify(r, null, 2) : `${id} removed. It can join again with a join code.`);
    }
    case "cancel": {
      const id = parsed.positional[0]!;
      const r = await cancelJob(id);
      // Nothing by that ID: an error, as job says it (stderr, exit 2). Already finished: said, and nothing to do.
      if (!r.ok && !r.status) die(`no such job ${id}`, 2);
      return console.log(flag("--json") ? JSON.stringify(r, null, 2) : `${id}: ${r.message}`);
    }
    case "config": {
      const file = cliFile();
      if (!opt("--url")) {
        if (opt("--token-file") || flag("--token-stdin")) die("a key is saved with the coordinator's address: add --url URL", 2);
        const saved = readCliConfig() ?? {};
        const shown = { file, url: saved.url ?? null, key: saved.token ? "saved" : "none", pinned: !!saved.coordinatorPin };
        if (flag("--json")) return console.log(JSON.stringify(shown, null, 2));
        return console.log(saved.url ? `${saved.url}, ${saved.token ? "with a key" : "with no key"}${saved.coordinatorPin ? ", certificate pinned" : ""} (${file})` : `Nothing is saved yet. Run maison login, or maison config --url URL. (${file})`);
      }
      const url = opt("--url")!;
      const tf = opt("--token-file");
      const token = tf ? fs.readFileSync(tf === "-" ? 0 : tf, "utf8").trim() : flag("--token-stdin") ? fs.readFileSync(0, "utf8").trim() : undefined;
      // Over https the coordinator's key is pinned now (trust on first use, as `maison login` does): kept when the
      // address is the same and it still matches, else the key seen now. Every later call checks it.
      const prev = readCliConfig() ?? {};
      const same = prev.url?.replace(/\/+$/, "") === url.replace(/\/+$/, "");
      let trust: Record<string, string> = {};
      const base = (await resolveCoordinatorUrl(url, undefined, { pin: same ? prev.coordinatorPin : undefined })).replace(/\/+$/, "");
      if (base.startsWith("https:")) {
        const st = same ? { coordinatorPin: prev.coordinatorPin, coordinatorCa: prev.coordinatorCa } : {};
        try {
          const seen = await ensureTrusted(base, st, (m) => console.error(m));
          trust = (seen ?? st) as Record<string, string>;
        } catch (e: any) {
          if (e instanceof PinMismatch) die(e.message);
          die(`cannot reach the Maison coordinator at ${base} to pin its key: ${e.cause?.message ?? e.message}`);
        }
      } else {
        // An http:// address of a coordinator that serves HTTPS (its publicUrl as written in coordinator.json,
        // or an address typed by hand): pin its key now, as the worker does, so every later call goes over https.
        try {
          const got = await fetchCoordinatorCa(base, same ? prev.coordinatorPin : undefined, 5000);
          trust = { coordinatorPin: got.pin, coordinatorCa: got.ca };
          console.error(`the coordinator serves HTTPS: the CLI uses it and keeps its key pin ${got.pin} (trusted on first use)`);
        } catch (e: any) {
          if (e instanceof PinMismatch) die(e.message);
          // Known by its certificate until now: saved without it, the next command would send the key to whatever answers.
          if (same && prev.coordinatorPin) die(`could not check the pool at ${base} (${e.message}), so nothing was changed. If you turned its HTTPS off, delete ${file} and run maison login again.`);
          if (!/tls off|HTTP 404/.test(e.message)) console.error(`could not read the coordinator's certificate at ${base} (${e.message}); saved the address as given`);
        }
      }
      writeSecretJson(file, { url, token: token ?? (same ? prev.token : undefined), ...trust, ...(prev.data ? { data: prev.data } : {}) });
      return console.log(`saved ${file}`);
    }
    case "token":
      return process.stdout.write((clientConfig().token ?? "") + "\n");
    case "whoami": {
      const w = await api<any>("GET", "/api/whoami");
      if (flag("--json")) return console.log(JSON.stringify(w, null, 2));
      return console.log(`${w.name}: ${w.scopes.join(", ")}${w.requireAuth ? "" : " (the coordinator doesn't require keys)"}`);
    }
    case "secrets list":
    case "secrets set":
    case "secrets rm": {
      // Write-only: a value goes in from stdin and never comes back out.
      const sub = def.name.split(" ")[1]!;
      const name = parsed.positional[0];
      if (sub === "list") {
        const { secrets } = await api<any>("GET", "/api/secrets");
        if (flag("--json")) return console.log(JSON.stringify(secrets, null, 2));
        if (!secrets.length) return console.log("no secrets (add one: maison secrets set NAME --repos REPO < value-file)");
        for (const s of secrets) console.log(`${s.name}  repos: ${s.repos.join(",") || "-"}  plugins: ${s.plugins.join(",") || "-"}  machines: ${s.workers.join(",") || "any"}  keys: ${s.keys?.join(",") || "the owner's"}  (set ${new Date(s.updatedAt).toLocaleString()} by ${s.by})`);
        return;
      }
      if (!name) return die(`secrets ${sub} NAME`);
      if (sub === "rm") {
        await confirm(`Delete the secret ${name}? Jobs that ask for it fail after this.`);
        return console.log((await api<any>("DELETE", `/api/secrets/${encodeURIComponent(name)}`)).removed + " removed");
      }
      if (sub !== "set") return die("secrets list | set NAME [--repos A,B] [--plugins P] [--workers W] [--keys K] < value | rm NAME");
      const split = (f: string) => (opt(f) === undefined ? undefined : opt(f)!.split(",").map((x) => x.trim()).filter(Boolean));
      // The value: from FILE, from standard input with - (or when input is piped), else unchanged.
      const from = parsed.positional[1];
      const readStdin = () => new Promise<string>((ok) => { let d = ""; process.stdin.on("data", (c) => (d += c)); process.stdin.on("end", () => ok(d)); });
      const value = (from && from !== "-" ? fs.readFileSync(from, "utf8") : from === "-" || !process.stdin.isTTY ? await readStdin() : undefined)?.replace(/\r?\n$/, "");
      const s = await api<any>("PUT", `/api/secrets/${encodeURIComponent(name)}`, { ...(value ? { value } : {}), repos: split("--repos"), plugins: split("--plugins"), workers: split("--workers"), keys: split("--keys") });
      return console.log(`${s.name} saved; repos: ${s.repos.join(",") || "-"}; plugins: ${s.plugins.join(",") || "-"}; machines: ${s.workers.join(",") || "any"}; keys: ${s.keys?.join(",") || "the owner's"}`);
    }
    case "schedule list":
    case "schedule show":
    case "schedule runs":
    case "schedule run":
    case "schedule add":
    case "schedule rm":
    case "schedule digest":
      return scheduleCommand(def.name.split(" ")[1]!, parsed.positional[0]);
    case "worker move-data": {
      // Runs on the worker's own machine: the worker program of this checkout does it.
      const [exe, first] = selfCommand("worker", () => path.join(path.dirname(fileURLToPath(import.meta.url)), "../../worker/dist/index.js"));
      if (!flag("--dry-run")) await confirm(`Move this worker's folders to ${opt("--to") ?? parsed.positional[0]}? The worker stops while they move.`);
      const r = spawnSync(exe, [...first, "move-data", ...passOn(rest)], { stdio: "inherit" });
      process.exit(r.status ?? 1);
    }
    case "keys list":
    case "keys create":
    case "keys revoke": {
      const sub = def.name.split(" ")[1]!;
      const arg = parsed.positional[0];
      if (sub === "list") {
        const { keys } = await api<any>("GET", "/api/keys");
        return console.log(flag("--json") ? JSON.stringify(keys, null, 2) : keysListText(keys));
      }
      if (sub === "create") {
        const k = await api<any>("POST", "/api/keys", { name: arg ?? die("keys create NAME --scopes ..."), scopes: opt("--scopes") ?? die("needs --scopes, such as submit,read. The scopes are owner, settings, submit, read, models and worker.", 2), ...(opt("--profile") ? { profile: opt("--profile") } : {}) });
        console.error(keyCreatedText(k));
        return process.stdout.write(k.key + "\n");
      }
      if (sub === "revoke") {
        await confirm(`Revoke the key ${arg}? Everything that uses it stops working.`);
        const k = await api<any>("DELETE", `/api/keys/${encodeURIComponent(arg ?? die("keys revoke ID|NAME"))}`);
        return console.log(keyRevokedText(k));
      }
      return die(`keys: unknown subcommand ${sub} (list, create, revoke)`);
    }
    case "login": {
      const r = await login({ url: opt("--url"), name: opt("--name"), fingerprint: opt("--fingerprint"), say: (m) => console.error(m) });
      return console.log(`logged in: the key (${r.scopes.join(", ")}) is saved in ${r.file}`);
    }
    case "setup":
      process.exit(await setupCommand(rest));
    case "update": {
      // Progress on stderr; the result last, which canary-deploy.sh reads.
      const io = defaultIo();
      io.say = (m) => (flag("--json") ? undefined : console.error(`maison: ${m}`));
      try {
        const r = await update({ ref: parsed.positional[0], rollback: flag("--rollback"), check: flag("--check"), timeoutSec: opt("--timeout") ? Number(opt("--timeout")) : undefined, data: opt("--data"), archive: opt("--archive"), service: flag("--service"), restoreDatabase: flag("--restore-database") }, io);
        if (flag("--json")) return console.log(JSON.stringify({ ok: true, ...r }, null, 2));
        return console.log(r.changed || !flag("--check") ? okLine(r) : `would update ${r.from} to ${r.to}`);
      } catch (e) {
        if (!(e instanceof SetupError)) throw e;
        if (flag("--json")) {
          console.log(JSON.stringify({ ok: false, error: e.message }, null, 2));
          process.exit(e.code);
        }
        return die(e.message, e.code);
      }
    }
    case "doctor": {
      const { machineChecks, poolChecks, doctorText } = await import("./doctor.js");
      const checks = [...(await machineChecks(defaultIo(), opt("--data") ? path.resolve(opt("--data")!) : undefined)), ...(flag("--machine") ? [] : await poolChecks())];
      if (flag("--json")) console.log(JSON.stringify({ ok: !checks.some((c) => c.status === "fail"), checks: checks.map(({ plain: _, ...c }) => c) }, null, 2));
      else console.log(doctorText(checks));
      return process.exit(checks.some((c) => c.status === "fail") ? 1 : 0);
    }
    case "report-bundle": {
      const { reportBundle } = await import("./report-bundle.js");
      try {
        const r = await reportBundle(defaultIo(), { out: opt("--out") ?? opt("-o"), lines: opt("--lines") ? Number(opt("--lines")) : undefined, pool: !flag("--machine"), data: opt("--data") ? path.resolve(opt("--data")!) : undefined });
        return console.log(`wrote ${r.file} (${Math.max(1, Math.round(r.bytes / 1024))} KB). Read it before you send it: secrets, names and addresses were replaced as well as they could be.`);
      } catch (e: any) {
        return die(`couldn't write the report bundle: ${e.message}`, 2);
      }
    }
    case "update list": {
      const r = await api<any>("GET", "/api/releases");
      if (flag("--json")) return console.log(JSON.stringify(r, null, 2));
      if (!r.releases.length) return console.log("no releases yet (add one: maison update upload DIR)");
      const own = String(r.coordinator?.commit ?? "");
      for (const x of r.releases)
        console.log(`${x.id}${x.tag ? `  ${x.tag}` : ""}${x.testBuild ? "  test build" : ""}  ${x.complete ? `${x.archives.length} archives` : "incomplete"}  uploaded ${x.uploadedAt}${own && x.commit.startsWith(own.slice(0, 7)) ? "  (the coordinator runs this)" : ""}`);
      return;
    }
    case "update upload": {
      const dir = path.resolve(parsed.positional[0] ?? "release");
      let index: any;
      try {
        index = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"));
      } catch {
        return die(`${dir} has no release.json: build the release, then run node scripts/release/index.mjs ${parsed.positional[0] ?? "release"}`, 1);
      }
      const id = `${index.version}-${String(index.commit ?? "").slice(0, 7)}`;
      const raw = (f: string) => fs.readFileSync(path.join(dir, f));
      await api("PUT", `/api/releases/${encodeURIComponent(id)}/release.json`, undefined, raw("release.json"));
      let r: any;
      for (const a of index.archives ?? []) {
        progress()?.(`sending ${a.file} (${(a.bytes / 1048576).toFixed(1)} MB)`);
        r = await api("PUT", `/api/releases/${encodeURIComponent(id)}/${encodeURIComponent(a.file)}`, undefined, raw(a.file));
      }
      if (flag("--json")) return console.log(JSON.stringify(r, null, 2));
      return console.log(`release ${id}${index.tag ? ` (${index.tag})` : ""} is on the coordinator${r?.complete ? "" : ", but not complete"}: machines update to it with maison update ${index.tag ?? id}`);
    }
    case "update rm": {
      const id = parsed.positional[0]!;
      await confirm(`Remove release ${id} from the coordinator? Machines can't update to it after this.`);
      return console.log((await api<any>("DELETE", `/api/releases/${encodeURIComponent(id)}`)).removed + " removed");
    }
    case "proxy":
      await startProxy({ port: Number(opt("--port") ?? 11435), say: (m) => console.error(m) });
      return await new Promise<void>(() => {}); // runs until stopped
    case "worker join-code": {
      const c = await api<any>("POST", "/api/join-codes", { ...(opt("--uses") ? { uses: Number(opt("--uses")) } : {}), ...(opt("--expires") ? { expiresMin: Number(opt("--expires")) } : {}) });
      if (flag("--json")) return console.log(JSON.stringify(c, null, 2));
      console.error(`join code ${c.id}: ${c.uses} use(s), valid until ${new Date(c.expiresAt).toISOString()}; on the new machine: maison setup join --url URL --code CODE`);
      return process.stdout.write(c.code + "\n");
    }
    case "indicator":
      return indicatorCommand(parsed.positional[0]);
    case "completion": {
      const sh = parsed.positional[0]!;
      if (!(SHELLS as readonly string[]).includes(sh)) die(`${sh} isn't a shell it knows: bash, zsh, fish or powershell`, 2);
      return process.stdout.write(completionScript(sh as Shell));
    }
    case "dashboard link": {
      const l = await api<any>("POST", "/api/signin-links", {});
      if (flag("--json")) return console.log(JSON.stringify(l, null, 2));
      return console.log(`${l.url}\n(valid ${Math.round(l.expiresInSec / 60)} minutes, once)`);
    }
    case "worker run":
    case "worker init":
    case "worker detect":
      if (rest.some(isHelp)) return console.log(commandHelp(def));
      return runProgram("worker", [def.name.split(" ")[1]!, ...rest]);
    case "coordinator":
    case "helper":
      if (!rest.length || rest.some(isHelp)) return console.log(commandHelp(def));
      return runProgram(def.name, rest);
    default: {
      // A plugin's own command (expose.command), e.g. maison render. A plugin can't take a command's name, so a word
      // a plugin exposes is that plugin even when it is one letter from a command (release, releases); any other word
      // close to a command is a typo of it.
      const word = argv[0]!;
      // Only a pool knows those. A typo is no reason to search the network for one, and to trust what answers.
      if (!knowsPool()) unknownCommand(word, undefined, " This computer isn't connected to a pool yet, and a pool can have more commands: run maison login.");
      const r = /^[a-z][a-z0-9-]{1,31}$/.test(word) ? await pluginForCommand(word).catch(() => undefined) : undefined;
      if (!r) unknownCommand(word);
      return pluginCommand(r);
    }
  }
}

try {
  await main();
} catch (e) {
  if (e instanceof MaisonError) die(e.message, e.code, e.detail);
  // Anything else is Maison's trouble too, not a failed job (1): a settings file that can't be read, a full disk.
  die(e instanceof Error ? e.message : String(e), 2, e instanceof Error ? e.stack : undefined);
}

/** maison schedule: list, add, show, runs, run, rm, digest. */
async function scheduleCommand(sub: string, name?: string): Promise<void> {
  const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : "-");
  const runLine = (r: any) =>
    `${when(r.at)}  ${r.cause.padEnd(18)} ${r.outcome}${r.result ? ` ${r.result}` : ""}${r.groupId || r.jobId ? `  ${r.groupId ?? r.jobId}` : ""}${r.sha ? ` on ${r.sha.slice(0, 7)}` : ""}${r.reason ? `  (${r.reason})` : ""}`;
  const triggers = (s: any) => [s.when.cron && `cron ${s.when.cron}`, s.when.pollMin && `poll ${s.when.pollMin} min`, s.when.webhook && "webhook"].filter(Boolean).join(", ");
  const source = (s: any) => (s.source.url ? `${s.source.url} ${s.source.branch ?? "main"}` : `latest push of ${s.source.repo}`);
  if (sub === "list") {
    const { schedules } = await api<any>("GET", "/api/schedules");
    if (flag("--json")) return console.log(JSON.stringify(schedules, null, 2));
    if (!schedules.length) return console.log("no schedules (add one: maison schedule add NAME --cron @nightly --repo R --command 'npm test')");
    for (const s of schedules)
      console.log(`${s.name}${s.enabled ? "" : " (disabled)"}: ${triggers(s)}; on ${source(s)}${s.nextAt ? `; next ${when(s.nextAt)}` : ""}${s.pending?.waiting ? `; waiting: ${s.pending.waiting}` : ""}${s.lastRun ? `\n  last: ${runLine(s.lastRun)}` : ""}`);
    return;
  }
  if (sub === "digest") return console.log((await api<any>("GET", `/api/schedules/digest${opt("--hours") ? `?hours=${encodeURIComponent(opt("--hours")!)}` : ""}`)).digest);
  if (!name) return die(`schedule ${sub} NAME`);
  const at = `/api/schedules/${encodeURIComponent(name)}`;
  if (sub === "rm") return console.log(`${(await api<any>("DELETE", at)).removed} removed`);
  if (sub === "run") {
    const r = await api<any>("POST", `${at}/run`, {});
    return console.log(r.waiting ? `not run: ${r.waiting}` : runLine(r));
  }
  if (sub === "runs") {
    const { runs } = await api<any>("GET", `${at}/runs`);
    if (flag("--json")) return console.log(JSON.stringify(runs, null, 2));
    if (!runs.length) return console.log(`${name} has not run yet`);
    return console.log(runsTable(runs, when));
  }
  if (sub === "show") {
    const s = await api<any>("GET", at);
    if (flag("--json")) return console.log(JSON.stringify(s, null, 2));
    console.log(`${s.name}${s.enabled ? "" : " (disabled)"}${s.description ? `: ${s.description}` : ""}`);
    console.log(`  when: ${triggers(s)}${s.nextAt ? `; next ${when(s.nextAt)}` : ""}`);
    console.log(`  on: ${source(s)}${s.lastSha ? ` (last ran ${s.lastSha.slice(0, 7)})` : ""}`);
    console.log(`  runs: ${s.job.plugin ? `plugin ${s.job.plugin}` : `${s.job.type} ${s.job.action}${s.job.command ? `: ${s.job.command}` : ""}`}${s.job.allOs ? " on every OS" : ""}`);
    const rules = [s.rules.quietHours && `quiet ${s.rules.quietHours}`, s.rules.onlyWhenIdle && `only when idle ${s.rules.onlyWhenIdle} min`, `gives up after ${s.rules.deferMaxMin} min`].filter(Boolean);
    console.log(`  rules: ${rules.join("; ")}`);
    if (s.pending) console.log(`  due since ${when(s.pending.dueAt)} (${s.pending.cause})${s.pending.waiting ? `, waiting: ${s.pending.waiting}` : ""}`);
    else if (s.wouldWait) console.log(`  if due now it would wait: ${s.wouldWait}`);
    for (const r of s.runs ?? []) console.log(`  ${runLine(r)}`);
    return;
  }
  if (sub !== "add") return die(`schedule: unknown subcommand ${sub} (list, add, show, runs, run, rm, digest)`);
  let def: any;
  if (opt("--file")) def = parseJsonc(fs.readFileSync(opt("--file")!, "utf8"));
  else {
    const num = (f: string) => (opt(f) === undefined ? undefined : Number(opt(f)));
    const job: any = opt("--plugin")
      ? { plugin: opt("--plugin") }
      : { type: "shell", action: "run", command: opt("--command") ?? die("needs --command CMD or --plugin P, or the whole schedule in --file FILE", 2) };
    if (flag("--all-os")) job.allOs = true;
    if (opts("--same").length) job.same = globs("--same");
    if (opt("--timeout")) job.timeoutSec = Number(opt("--timeout"));
    const req: any = {};
    if (opt("--os")) req.os = opt("--os");
    if (opt("--worker")) req.workerId = opt("--worker");
    if (opt("--needs")) req.needs = opt("--needs")!.split(",").map((x) => x.trim()).filter(Boolean);
    if (Object.keys(req).length) job.requirements = req;
    def = {
      ...(opt("--description") ? { description: opt("--description") } : {}),
      when: { ...(opt("--cron") ? { cron: opt("--cron") } : {}), ...(num("--poll") ? { pollMin: num("--poll") } : {}), ...(flag("--webhook") ? { webhook: true } : {}) },
      source: { ...(opt("--repo") ? { repo: opt("--repo") } : {}), ...(opt("--url") ? { url: opt("--url") } : {}), ...(opt("--branch") ? { branch: opt("--branch") } : {}), ...(opt("--token-secret") ? { secret: opt("--token-secret") } : {}) },
      job,
      rules: { ...(opt("--quiet") ? { quietHours: opt("--quiet") } : {}), ...(num("--idle") ? { onlyWhenIdle: num("--idle") } : {}), ...(num("--defer-max") !== undefined ? { deferMaxMin: num("--defer-max") } : {}) },
      ...(flag("--disabled") ? { enabled: false } : {}),
    };
  }
  const s = await api<any>("PUT", at, def);
  if (def.job?.same && !s.job?.same) return die(`${s.name} is saved, but without --same: ${OLD_FOR_SAME}`);
  console.log(`${s.name} saved: ${triggers(s)}; on ${source(s)}${s.nextAt ? `; next ${when(s.nextAt)}` : ""}${s.wouldWait ? `\n  (if due now it would wait: ${s.wouldWait})` : ""}`);
}
