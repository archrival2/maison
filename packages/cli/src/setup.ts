// `maison setup`: the steps that finish an install, run by the user (packages lay down files only; see
// packaging/README.md, the contract with the packages). With no step it is the interactive wizard; each step is
// also a command with no prompts, and `--answers FILE` runs them unattended. Human-readable lines go to stderr;
// with --json, stdout is one JSON object. Exit codes: 0 done, 1 failed, 2 usage, 3 waiting for approval.
//
// Nothing here compiles or downloads anything by itself: a missing prerequisite is installed only by its own
// installer (winget, brew, apt, ...) after a yes.
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  askToPair,
  checkedPool,
  buildInfo,
  launchdLabel,
  layoutOf,
  launchdStart,
  legacyLaunchdLabel,
  discoverCoordinator,
  helperHome,
  inRelease,
  installedRoot,
  loadConfigFile,
  homePaths,
  maisonHome,
  PinMismatch,
  pollPairing,
  redeemCode,
  poolRequest,
  type PoolAddress,
  releaseRoot,
  NameRefused,
  resolveCoordinatorUrl,
  spkiPin,
  startedOn,
  trustCoordinatorCa,
  verifiableUrl,
  versionsHome,
  readJsonFile,
  writeSecretJson,
  taskName,
  taskRuns,
} from "@maison/shared";
import { chosenData, cliDir } from "./core.js";
import * as folders from "../../../scripts/folders.mjs";
import { certutilInstall, checkPrereqs, machine, type Prereq, type PrereqCache, type Probe, type Run } from "./setup-prereqs.js";
import { KeptResults, keptFile, keptLabel } from "@maison/shared/kept";
import { servicePlan, shown, stableNode, type Role, type ServicePlan, type WindowsAccount } from "./setup-service.js";
import { agentHelp, didYouMean, flagsOf, setupHelp, STEP_DEFS, stepHelp, termWidth, wrap, type StepName } from "./setup-help.js";
import { appIo, applyAgent, claudeChatConfig, connection, describePlan, findApps, lineChanges, planAgent, type AgentPlan, type AppIo, type FoundApp, type PlanOptions } from "./setup-agent.js";
import { AGENTS } from "./access.js";
import { ensureCurrent } from "./install.js";
import { askerOf, cliFileOf, forgetPool, forgetUser, saveJoined, saveWorker, userKey, workerFile, workerSettings, type FoundPool } from "./setup-join.js";
import { projectsOf } from "./setup-projects.js";
import { tryWindowsPassword, windowsPassword, type PasswordVerdict } from "./setup-password.js";
import { asAdministrator, askAdministrator, Declined, isAdministrator, NotStarted, type Administrator } from "./setup-admin.js";
import { indicatorHere, indicatorIo, indicatorOff, indicatorOn, type IndicatorIo } from "./setup-indicator.js";
import { connectIndicator } from "./indicator.js";
import { dropHelper, type HelperIo } from "./setup-extras.js";
import { browsersTrust, poolCa, trustedFor, trustInBrowsers, trustIo, untrustInBrowsers, type TrustIo } from "./setup-trust.js";
import { Refusal, type SetupSteps } from "./setup-flow.js";
import { screenOf, textSetup, type Screen, type TextOptions } from "./setup-text.js";
import { openForMe, openOnMac, openOnWindows } from "./setup-browser.js";
import { hasPages, webSetup, type WebOptions } from "./setup-web.js";

export const EXIT = { ok: 0, failed: 1, usage: 2, waiting: 3 } as const;

export class SetupError extends Error {
  constructor(
    message: string,
    readonly code: number = EXIT.failed,
  ) {
    super(message);
  }
}

export const STEPS = Object.keys(STEP_DEFS) as StepName[];
type Step = StepName;

/** The answers file's keys (camelCase flags), exactly; an unknown key is a usage error. */
export const ANSWER_KEYS = ["role", "url", "joinCode", "approval", "timeout", "name", "fingerprint", "data", "work", "user", "password", "runAsSystem", "port", "start", "removeData", "installPrereqs", "yes"] as const;

/** `maison setup --help`, wrapped to this terminal. */
export const usage = () => setupHelp(ANSWER_KEYS, AGENTS);

export interface Io {
  say: (s: string) => void;
  out: (s: string) => void;
  /** A question on the terminal; undefined when there is none (unattended). */
  ask?: (q: string) => Promise<string>;
  /** Asks Windows whether an account's password is right. Only defaultIo has it, on Windows. */
  tryPassword?: (account: string, password: string) => Promise<PasswordVerdict>;
  /** Whether a Windows task runs (tests). */
  taskRuns?: (name: string) => boolean;
  /** A question whose answer isn't echoed (a password). */
  askSecret?: (q: string) => Promise<string>;
  /** The terminal, when it can show more than plain lines (setup in the terminal). */
  screen?: Screen;
  probe: Probe;
  /** The machine's kept results; tests leave it out. */
  kept?: KeptResults;
  run: Run;
  /** Run a Maison program (coordinator, worker) with MAISON_HOME set; stdin from `input`. */
  program: (p: "coordinator" | "worker", args: string[], o: { data: string; input?: string }) => Promise<{ status: number | null; stdout: string; stderr: string }>;
  env: NodeJS.ProcessEnv;
  /** The home folder services are written under (tests use their own); the user's by default. */
  home?: string;
  /**
   * The home whose CLI settings (cli.json) record a data folder that isn't the default. Only the real one
   * (defaultIo) has it, so a test never writes the user's own settings; a test that checks it passes its own.
   */
  cliHome?: string;
  /** Opens an address in this machine's browser; left out when there is none to open (setup in the browser). */
  browser?: (url: string) => void | Promise<void>;
  /** This machine's browsers, for trusting the pool's certificate (tests pass a stand-in). */
  trust?: TrustIo;
  /** This user's desktop indicator. Only defaultIo has it, so a test never changes this desktop. */
  indicator?: IndicatorIo & { connect: () => Promise<unknown> };
  /** This user's helper and its settings. Only defaultIo has it, so a test never changes the user's own. */
  helper?: HelperIo;
  /** Where this machine's desktop apps are. Only defaultIo has it; without it, only commands on PATH are found. */
  apps?: AppIo;
  /** Hands the terminal back after a question, so Ctrl+C stops the program again. */
  release?: () => void;
  /** Called as each stage of the service step begins; "permission" while Windows asks for administrator rights. */
  progress?: (stage: "coordinator" | "worker" | "permission") => void;
  /** Asks for administrator rights (Windows): undefined when the person said no. Tests leave it out or pass their own. */
  administrator?: () => Promise<Administrator | undefined>;
  /** Where folder messages go (stderr without it). */
  folderSay?: (s: string) => void;
  /** Runs an agent's own command, such as `claude mcp add-json` (tests pass a stand-in). */
  agentRun?: typeof import("node:child_process").spawnSync;
}

// ------------------------------------------------------------------------------------------------- arguments

interface Args {
  step: Step | "wizard";
  values: Map<string, string>;
  flags: Set<string>;
}

export function parseSetupArgs(argv: string[]): Args {
  const first = argv[0];
  if (first && !first.startsWith("-") && !STEPS.includes(first as Step)) {
    const guess = didYouMean(first, [...STEPS, ...AGENTS]);
    throw new SetupError(`there is no step called "${first}". maison setup --help lists the steps.${guess ? `\nDid you mean: maison setup ${guess}` : ""}`, EXIT.usage);
  }
  const step = (first && !first.startsWith("-") ? first : "wizard") as Step | "wizard";
  const spec = flagsOf(step === "wizard" ? "wizard" : step);
  const name = step === "wizard" ? "maison setup" : `maison setup ${step}`;
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = step === "wizard" ? 0 : 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") throw new SetupError(step === "wizard" ? usage() : stepHelp(step), EXIT.ok);
    if (a === "--password") throw new SetupError("a password never goes on the command line, where others can read it. Put it in the answers file, or let setup ask for it.", EXIT.usage);
    if (spec.value.includes(a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new SetupError(`${a} needs a value. See ${name} --help.`, EXIT.usage);
      values.set(a, v);
      i++;
    } else if (spec.bool.includes(a)) flags.add(a === "-y" ? "--yes" : a);
    else if (a.startsWith("-")) {
      const guess = didYouMean(a.replace(/^-+/, ""), [...spec.value, ...spec.bool].map((f) => f.replace(/^-+/, "")));
      throw new SetupError(`there is no option ${a}. ${name} --help lists the options.${guess ? `\nDid you mean: --${guess}` : ""}`, EXIT.usage);
    } else throw new SetupError(`"${a}" isn't an option. Options come as --option VALUE; ${name} --help lists them.`, EXIT.usage);
  }
  return { step, values, flags };
}

/** An answers file as flags (its keys are the flags in camelCase). Unknown keys and wrong types are usage errors. */
export function readAnswers(file: string): Record<string, unknown> {
  let a: unknown;
  try {
    a = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new SetupError(`can't read the answers file ${file}: ${(e as Error).message}`, EXIT.usage);
  }
  if (!a || typeof a !== "object" || Array.isArray(a)) throw new SetupError(`${file} must hold a JSON object`, EXIT.usage);
  const unknown = Object.keys(a).filter((k) => !(ANSWER_KEYS as readonly string[]).includes(k));
  if (unknown.length) throw new SetupError(`${file}: unknown key${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}. The keys are ${ANSWER_KEYS.join(", ")}.`, EXIT.usage);
  const bools = ["approval", "runAsSystem", "start", "removeData", "installPrereqs", "yes"];
  const nums = ["timeout", "port"];
  for (const [k, v] of Object.entries(a)) {
    if (bools.includes(k) && typeof v !== "boolean") throw new SetupError(`${file}: ${k} must be true or false`, EXIT.usage);
    if (nums.includes(k) && !(typeof v === "number" && Number.isInteger(v) && v > 0)) throw new SetupError(`${file}: ${k} must be a positive whole number`, EXIT.usage);
    if (!bools.includes(k) && !nums.includes(k) && typeof v !== "string") throw new SetupError(`${file}: ${k} must be a string`, EXIT.usage);
  }
  return a as Record<string, unknown>;
}

/** The answers merged under the command line's own flags (the command line wins). */
function withAnswers(args: Args, answers: Record<string, unknown>): Args & { password?: string } {
  const flag = (k: string) => `--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
  const rename: Record<string, string> = { joinCode: "--code", name: "--name", installPrereqs: "--install" };
  const values = new Map(args.values);
  const flags = new Set(args.flags);
  for (const [k, v] of Object.entries(answers)) {
    if (k === "password") continue;
    const f = rename[k] ?? flag(k);
    if (typeof v === "boolean") {
      if (v) flags.add(f);
    } else if (!values.has(f)) values.set(f, String(v));
  }
  return { ...args, values, flags, password: typeof answers.password === "string" ? answers.password : undefined };
}

// ------------------------------------------------------------------------------------------------- helpers

/** This checkout's root (a development install), from packages/cli/dist/<file>. */
const checkoutRoot = () => path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");

/**
 * The file a service runs for `role`: lib/<role>.mjs in a release, packages/<role>/dist/index.js in a checkout. A
 * release among versions runs through the `current` link beside it, so `maison update` only moves the link.
 */
export function programEntry(role: Role, o: { makeLink?: boolean } = {}): string {
  if (!inRelease()) return path.join(checkoutRoot(), "packages", role, "dist", "index.js");
  const root = (o.makeLink === false ? undefined : ensureCurrent(releaseRoot())) ?? installedRoot()!;
  return path.join(root, "lib", `${role}.mjs`);
}

/** Runs `maison helper ARGS`. The address comes from its settings, never from this terminal's MAISON_URL. */
function runHelper(args: string[]): ReturnType<HelperIo["run"]> {
  const entry = inRelease() ? path.join(path.dirname(programEntry("worker")), "helper.mjs") : path.join(checkoutRoot(), "packages", "worker", "dist", "helper", "index.js");
  const { MAISON_URL: _u, ...env } = process.env;
  return new Promise((resolve) => execFile(serviceNode(), [entry, ...args], { env, windowsHide: true, timeout: 60_000 }, (e, stdout, stderr) => resolve({ status: e ? (typeof e.code === "number" ? e.code : null) : 0, stdout, stderr: stderr || (e?.message ?? "") })));
}

/** The Node the services will run: MAISON_NODE, else the one running setup (Homebrew's stable path for it). */
export function serviceNode(env: NodeJS.ProcessEnv = process.env): string {
  return env.MAISON_NODE || stableNode(process.execPath);
}

/**
 * How to open a page in this machine's browser, or undefined when there is no browser to open: over SSH, on Linux
 * without a desktop, or in WSL without a way to reach the Windows one.
 */
export function browserOpener(p: Pick<Probe, "platform" | "which">, env: NodeJS.ProcessEnv): ((url: string) => void | Promise<void>) | undefined {
  if (env.SSH_CONNECTION || env.SSH_TTY) return undefined;
  if (p.platform === "darwin") return openOnMac;
  if (p.platform === "win32") return openOnWindows;
  const opener = env.DISPLAY || env.WAYLAND_DISPLAY ? p.which("xdg-open") : undefined;
  return opener ? (url) => openForMe(opener, url) : undefined;
}

export function defaultIo(): Io {
  // Through sudo -u, systemctl --user doesn't find this user's services unless it is told where they are.
  const session = `/run/user/${process.getuid?.()}`;
  if (process.platform === "linux" && !process.env.XDG_RUNTIME_DIR && fs.existsSync(session)) process.env.XDG_RUNTIME_DIR = session;
  const tty = process.stdin.isTTY && process.stderr.isTTY;
  let rl: readline.Interface | undefined;
  const ask = (q: string) =>
    new Promise<string>((resolve) => {
      rl ??= readline.createInterface({ input: process.stdin, output: process.stderr });
      // Ctrl+C or Ctrl+D at a question: without this the program would end with no word, as if all went well.
      const gone = () => (process.stderr.write("\nStopped.\n"), process.exit(130));
      rl.once("close", gone);
      rl.question(q, (a) => (rl!.off("close", gone), resolve(a)));
    });
  const askSecret = (q: string) =>
    new Promise<string>((resolve) => {
      rl?.close();
      rl = undefined;
      process.stderr.write(q);
      const r = readline.createInterface({ input: process.stdin, output: undefined, terminal: true });
      const stdin = process.stdin as NodeJS.ReadStream;
      stdin.setRawMode?.(true);
      let s = "";
      const onData = (b: Buffer) => {
        for (const ch of b.toString("utf8")) {
          if (ch === "\r" || ch === "\n") {
            stdin.off("data", onData);
            stdin.setRawMode?.(false);
            r.close();
            process.stderr.write("\n");
            return resolve(s);
          }
          if (ch === "\u0003") process.exit(130);
          if (ch === "\u007f" || ch === "\b") s = s.slice(0, -1);
          else s += ch;
        }
      };
      stdin.on("data", onData);
    });
  const probe = machine();
  return {
    // MAISON_FIND_APPS=0: tests that run the whole program don't look at this machine's apps.
    apps: process.env.MAISON_FIND_APPS === "0" ? undefined : appIo({ platform: probe.platform }),
    indicator: { ...indicatorIo({ platform: probe.platform, which: probe.which }), connect: connectIndicator },
    helper: { file: path.join(helperHome(), "helper.json"), platform: probe.platform, home: os.homedir(), which: probe.which, run: runHelper, disks: probe.platform === "win32" ? ["C", "D", "E", "F", "G"].map((l) => `${l}:\\`) : [] },
    tryPassword: probe.platform === "win32" ? tryWindowsPassword : undefined,
    browser: browserOpener(probe, process.env),
    release: () => {
      rl?.close();
      rl = undefined;
    },
    say: (s) => process.stderr.write(wrap(s, termWidth(process.stderr)) + "\n"),
    out: (s) => process.stdout.write(s + "\n"),
    ask: tty ? ask : undefined,
    askSecret: tty ? askSecret : undefined,
    screen: tty ? screenOf(process.stderr, process.env, probe.platform) : undefined,
    probe,
    cliHome: os.homedir(),
    kept: new KeptResults(keptFile(homePaths())),
    run: probe.run,
    administrator: probe.platform === "win32" ? () => askAdministrator() : undefined,
    // Asynchronous, so this process keeps answering while the program runs (a coordinator in it, in tests).
    program: (p, args, o) =>
      new Promise((resolve) => {
        const c = spawn(serviceNode(), [programEntry(p), ...args], { env: { ...process.env, MAISON_HOME: o.data }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        c.stdout.on("data", (d) => (stdout += d));
        c.stderr.on("data", (d) => (stderr += d));
        c.on("error", (e) => resolve({ status: null, stdout, stderr: stderr + e.message }));
        c.on("close", (status) => resolve({ status, stdout, stderr }));
        c.stdin.on("error", () => {}); // a program exiting before reading its input; the exit status says why
        c.stdin.end(o.input ?? "");
      }),
    env: process.env,
  };
}

/**
 * A yes/no question. --yes answers it. Without a terminal, or with --no-input, nobody can answer, so the step
 * stops and names --yes (clig.dev: prompt only on a terminal).
 */
const yes = async (io: Io, a: Args, q: string) => {
  if (a.flags.has("--yes")) return true;
  if (!io.ask) throw new SetupError(`this step asks "${q}" and ${a.flags.has("--no-input") ? "--no-input is set" : "there is no terminal to answer it"}. Pass --yes to answer yes.`, EXIT.usage);
  return /^y/i.test((await io.ask(`${q} [y/N] `)).trim());
};

function dataDir(a: Args, io: Io): string {
  return a.values.has("--data") ? folders.absolute(a.values.get("--data")!) : defaultData(io);
}

/** This machine's data folder: the one setup was given, else the default. */
export function defaultData(io: Io): string {
  return (io.cliHome ? chosenData(io.env, io.cliHome, io.probe.platform) : undefined) ?? maisonHome();
}

/** Keep the chosen data folder in cli.json when it isn't the default, so the CLI finds this machine's own. */
function recordData(io: Io, data: string): void {
  if (!io.cliHome || io.env.MAISON_HOME) return;
  const file = path.join(cliDir(io.env, io.cliHome, io.probe.platform), "cli.json");
  const prev = readJsonFile<Record<string, unknown>>(file) ?? {};
  const isDefault = path.resolve(data) === path.resolve(maisonHome());
  if (isDefault ? !("data" in prev) : prev.data === data) return;
  const { data: _old, ...rest } = prev;
  writeSecretJson(file, isDefault ? rest : { ...rest, data });
}

function roleOf(a: Args, fallback?: "worker" | "coordinator" | "both"): "worker" | "coordinator" | "both" {
  const r = a.values.get("--role") ?? fallback;
  if (r !== "worker" && r !== "coordinator" && r !== "both") throw new SetupError(`--role is worker, coordinator or both${r ? `, not ${r}` : ""}`, EXIT.usage);
  return r;
}

const rolesOf = (r: "worker" | "coordinator" | "both"): Role[] => (r === "both" ? ["coordinator", "worker"] : [r]);

type Runner = (...a: Parameters<Administrator["run"]>) => ReturnType<Run> | ReturnType<Administrator["run"]>;

/**
 * Does `work` with something that runs commands with the rights that services need. On Windows that is an
 * administrator: this program when it is one, or else a helper that Windows asks the person about.
 */
async function withServiceRights<T>(io: Io, work: (run: Runner) => Promise<T>): Promise<T> {
  if (!io.administrator || isAdministrator(io.run)) return work(io.run);
  if (cantAsk(io)) throw new SetupError("Adding Maison to Windows needs an administrator, and Windows can't ask for one over SSH. Sign in as an administrator, or run this at the PC itself.");
  io.progress?.("permission");
  io.say("Windows is asking for permission to change how Maison starts.");
  const admin = await io.administrator();
  if (!admin) throw new Declined("Windows needs your permission to change how Maison starts, so setup stopped there.");
  try {
    return await work(admin.run);
  } finally {
    admin.close();
  }
}

/** Apply a plan's files and commands; false (with what failed said) on the first failing command. */
async function applyPlan(p: ServicePlan, io: Io, o: { start: boolean; dryRun?: boolean; run: Runner }): Promise<boolean> {
  for (const f of p.files) {
    if (o.dryRun) {
      io.say(`would write ${f.path}`);
      continue;
    }
    fs.mkdirSync(path.dirname(f.path), { recursive: true });
    fs.writeFileSync(f.path, f.content, { mode: 0o600 });
    io.say(`wrote ${f.path}`);
  }
  for (const c of [...p.commands, ...(o.start ? p.start : [])]) {
    if (o.dryRun) {
      io.say(`would run ${shown(c)}`);
      continue;
    }
    const r =
      c.argv[0] === "launchctl" && c.argv[1] === "bootstrap"
        ? await launchdStart(async (cmd, args) => o.run(cmd, args), { domain: c.argv[2]!, label: p.name, file: c.argv[3]! })
        : await o.run(c.argv[0]!, c.argv.slice(1), c.input === undefined ? undefined : { input: c.input });
    const out = `${r.stdout}${r.stderr}`.trim();
    if ((r.error || r.status !== 0) && !c.mayFail) {
      io.say(`this command failed with ${r.error ? r.error.message : `exit code ${r.status}`}: ${shown(c)}${out ? `\n  ${out.split("\n").slice(-3).join("\n  ")}` : ""}`);
      return false;
    }
    if (!c.mayFail) io.say(shown(c));
  }
  return true;
}

/** Why a removed service may still run, as the OS says (Windows says it with the removal itself). */
function stillThere(p: ServicePlan, io: Io): { text: string; unknown?: boolean } | undefined {
  if (p.os === "macos") return p.remove.some((c) => io.run("launchctl", ["print", c.argv[2]!]).stdout.trim()) ? { text: `${p.name} is still running` } : undefined;
  if (p.os !== "linux") return undefined;
  const r = io.run("systemctl", ["--user", "is-active", `${p.name}.service`]);
  if (/^(active|activating|reloading|deactivating)/.test(r.stdout)) return { text: `${p.name} is still running` };
  // No answer. Without a systemd of this user's there is nothing that could run it.
  const theirs = path.join(io.env.XDG_RUNTIME_DIR ?? "/nowhere", "systemd", "private");
  if (r.status !== 0 && !r.stdout.trim() && fs.existsSync(theirs)) return { text: `systemctl --user doesn't answer (${r.stderr.trim().split("\n").pop()}), and ${p.name} may still be running`, unknown: true };
  return undefined;
}

async function removePlan(p: ServicePlan, io: Io, run: Runner) {
  for (const c of p.remove) {
    const r = await run(c.argv[0]!, c.argv.slice(1));
    io.say(`${shown(c)}: ${r.status === 0 ? "ok" : r.error ? r.error.message : `exit code ${r.status}`}`);
    if (p.os !== "windows") continue;
    // sc stop returns at once; the service lets go of its files only when it has stopped.
    const state = () => /STATE\s*:\s*\d+\s+(\w+)/.exec(io.run("sc.exe", ["query", p.name]).stdout)?.[1];
    if (c.argv[1] === "stop" && r.status === 0) for (let i = 0; i < 120 && !["STOPPED", undefined].includes(state()); i++) await new Promise((f) => setTimeout(f, 250));
    if (!c.mayFail && (r.error || r.status !== 0)) throw new SetupError(`Windows didn't remove ${p.name} (${r.error ? r.error.message : `exit code ${r.status}`}), so nothing more was removed.`);
  }
  // On macOS it may take its 20 seconds to stop. Nothing is deleted under a program that runs.
  let why = stillThere(p, io);
  for (let i = 0; why && i < 25 && !why.unknown; i++) {
    await sleep(1000);
    why = stillThere(p, io);
  }
  if (why) throw new SetupError(`${why.text}, so nothing more was removed.`);
  for (const f of p.removeFiles)
    try {
      fs.rmSync(f);
      io.say(`removed ${f}`);
    } catch {}
  if (p.os === "linux") io.run("systemctl", ["--user", "daemon-reload"]);
}

/** Whether a role's service is installed and running, as the OS says. */
export function serviceState(role: Role, io: Io, o: { home?: string; uid?: number } = {}): { installed: boolean; active: boolean; unit: string; detail: string; was?: "service" | "task" } {
  const platform = io.probe.platform;
  o = { home: io.home, ...o };
  if (platform === "darwin") {
    // The current label, else the one an older install used.
    const agents = path.join(o.home ?? os.homedir(), "Library", "LaunchAgents");
    const unit = [launchdLabel(role), legacyLaunchdLabel(role)].find((l) => fs.existsSync(path.join(agents, `${l}.plist`))) ?? launchdLabel(role);
    const file = path.join(agents, `${unit}.plist`);
    if (!fs.existsSync(file)) return { installed: false, active: false, unit, detail: "not installed" };
    const r = io.run("launchctl", ["print", `gui/${o.uid ?? process.getuid?.() ?? 501}/${unit}`]);
    const pid = /\bpid = (\d+)/.exec(r.stdout)?.[1];
    return { installed: true, active: !!pid, unit, detail: r.status === 0 ? (pid ? `running (pid ${pid})` : "loaded, not running") : "installed, not loaded" };
  }
  if (platform === "win32") {
    const unit = taskName(role);
    if (io.run("schtasks.exe", ["/query", "/tn", unit]).status === 0) {
      const active = (io.taskRuns ?? taskRuns)(unit);
      return { installed: true, active, unit, detail: active ? "running" : "not running", was: "task" };
    }
    // A service, as earlier versions made: it works until setup, or a repair, puts a task in its place.
    const r = io.run("sc.exe", ["query", unit]);
    if (r.status !== 0) return { installed: false, active: false, unit, detail: "not installed" };
    const st = /STATE\s*:\s*\d+\s+(\w+)/.exec(r.stdout)?.[1] ?? "?";
    return { installed: true, active: st === "RUNNING", unit, detail: st.toLowerCase(), was: "service" };
  }
  const unit = `maison-${role}.service`;
  const r = io.run("systemctl", ["--user", "is-active", unit]);
  const st = r.stdout.trim() || "unknown";
  const configHome = process.env.XDG_CONFIG_HOME && !o.home ? process.env.XDG_CONFIG_HOME : path.join(o.home ?? os.homedir(), ".config");
  const installed = fs.existsSync(path.join(configHome, "systemd", "user", unit));
  return { installed, active: st === "active", unit, detail: installed ? st : "not installed" };
}

const tail = (file: string, n = 20) => {
  try {
    return fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-n).join("\n");
  } catch {
    return `(no log at ${file})`;
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function listening(port: number, ms = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

const coordinatorPort = (data: string) => Number((loadConfigFile(path.join(data, "config", "coordinator.json"), "coordinator").data as any)?.port ?? 7878);
const workerConfig = (data: string) => (loadConfigFile(path.join(data, "config", "worker.json"), "worker").data ?? undefined) as Record<string, any> | undefined;

/** A network error in words a user can act on, not fetch's "fetch failed" or a Node error code. */
export function plainNetError(e: unknown): string {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  const code = err.cause?.code ?? (err as any).code;
  const msg = `${err.message} ${err.cause?.message ?? ""}`;
  if (code === "ECONNREFUSED") return "nothing is listening there";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "that name isn't known on this network";
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || /timed out/i.test(msg)) return "it didn't answer in time";
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "that network can't be reached from here";
  if (/certificate|self.signed|CERT_|pin/i.test(msg)) return "its HTTPS key isn't the one this machine trusts";
  return err.cause?.message ?? err.message;
}

/** Why joining with a code failed, in one line. */
function joinFailure(e: Error): string {
  if (/HTTP 40[13]/.test(e.message)) return "the join code was refused: it is used up, expired or mistyped. Make a new one with maison worker join-code on the coordinator, or its dashboard.";
  return `${plainNetError(e).replace(/:?\s*HTTP \d{3}/g, "").replace(/[.\s]+$/, "")}.`;
}

// ------------------------------------------------------------------------------------------------- steps

type Result = Record<string, unknown>;

async function stepPrereqs(a: Args, io: Io): Promise<Result> {
  // Versions found in the last day are used while the programs are unchanged; --fresh checks again.
  const kept: PrereqCache | undefined = io.kept ? { cache: io.kept, fresh: a.flags.has("--fresh") } : undefined;
  let list = checkPrereqs(io.probe, io.env, kept);
  // The report is output, on stdout, unwrapped so its columns line up (with --json, stdout is the JSON: it goes
  // to stderr). The cache note and errors are on stderr.
  const line = a.flags.has("--json") ? io.say : io.out;
  const show = (l: Prereq[]) => {
    for (const p of l) line(`${p.ok ? "ok     " : "MISSING"}  ${p.name.padEnd(15)} ${p.found ?? ""}${p.ok ? "" : `\n         to install: ${p.install ? p.install.join(" ") : p.how}${p.install && p.how ? `  (${p.how})` : ""}`}`);
  };
  show(list);
  if (kept?.oldest !== undefined && !a.flags.has("--json")) io.say(`(The versions are ${keptLabel(kept.oldest)}. Run with --fresh to check again.)`);
  const missing = list.filter((p) => !p.ok);
  const installed: string[] = [];
  if (missing.length && a.flags.has("--install")) {
    for (const p of missing) {
      if (!p.install) {
        io.say(`${p.name}: setup has no command that installs it here. ${p.how}`);
        continue;
      }
      if (!(await yes(io, a, `install ${p.name} with: ${p.install.join(" ")}?`))) {
        io.say(`${p.name}: not installed. To install it yourself: ${p.install.join(" ")}`);
        continue;
      }
      io.say(`running ${p.install.join(" ")}`);
      const r = io.run(p.install[0]!, p.install.slice(1), { inherit: true });
      if (r.error || r.status !== 0) io.say(`${p.name}: the installer failed with ${r.error ? r.error.message : `exit code ${r.status}`}. Fix the problem in the installer's output above, then run maison setup prereqs again.`);
      else installed.push(p.name);
    }
    list = checkPrereqs(io.probe, io.env, kept && { ...kept, fresh: true });
    if (installed.length) {
      io.say("After the installers ran:");
      show(list);
    }
    // A Node installed just now isn't the one running setup: a new terminal finds it.
    if (installed.includes("node") && !list.find((p) => p.name === "node")!.ok)
      io.say("Node is installed. Open a new terminal, so that PATH includes the new Node, and run maison setup again there.");
  }
  const ok = list.every((p) => p.ok);
  if (!ok && !a.flags.has("--json")) io.say(`\nMissing prerequisites: ${list.filter((p) => !p.ok).map((p) => p.name).join(", ")}. ${a.flags.has("--install") ? "" : "maison setup prereqs --install offers to install them."}`);
  return { ok, prereqs: list, installed, exit: ok ? EXIT.ok : EXIT.failed };
}

async function stepDiscover(_a: Args, io: Io): Promise<Result> {
  io.say("Looking for a coordinator on this network for 5 seconds...");
  const url = await discoverCoordinator(5000);
  io.say(url ? `found ${url}` : "none answered (give its address with --url; a firewall may block mDNS, UDP 5353)");
  return { coordinators: url ? [url] : [], exit: url ? EXIT.ok : EXIT.failed };
}

/** The coordinator's CA certificate and its key's fingerprint (the pin), checked against `expect` when given. */
async function coordinatorKey(url: string, expect?: string): Promise<PoolAddress & { fingerprint?: string }> {
  try {
    const k = await checkedPool(url, expect);
    return { ...k, fingerprint: k.pin };
  } catch (e) {
    if (e instanceof PinMismatch) throw new SetupError(`the coordinator at ${url} has the key fingerprint ${e.got}, not the expected ${expect}, so setup refuses it. Check the address, and compare the fingerprint on the coordinator's Access page. If that pool was reinstalled, run this again with --fingerprint and the one shown there.`);
    if (e instanceof NameRefused) throw e;
    if (/tls off|HTTP 404/.test((e as Error).message)) throw new SetupError(`the coordinator at ${url} has HTTPS turned off, so it has no key to compare with ${expect}. Check the address, or turn HTTPS on at the coordinator.`);
    throw new SetupError(`can't reach a coordinator at ${url}: ${plainNetError(e)}. Check the address, the port and that the coordinator is running. maison setup discover looks for a coordinator on this network.`);
  }
}

/**
 * The pool at `url` for setup in the browser. The address kept is the machine's own name when it can be looked up
 * here, since a home router may give that machine another number later.
 */
async function foundPool(url: string): Promise<FoundPool> {
  const k = await coordinatorKey(url);
  const given = new URL(url);
  if (k.ca) given.protocol = "https:";
  if (net.isIP(given.hostname) && k.ca) {
    const { body } = await poolRequest(k, "GET", "/api/ca");
    const name = (Array.isArray(body.names) ? body.names : []).find((n: unknown) => typeof n === "string" && /^[a-z0-9-]+\.local$/i.test(n));
    if (name && (await dns.lookup(name, { family: 4 }).catch(() => undefined))?.address === given.hostname) given.hostname = name;
  }
  return { base: k.base, ca: k.ca, pin: k.fingerprint, url: given.toString().replace(/\/+$/, "") };
}

const browsersHere = (io: Io): TrustIo => io.trust ?? trustIo({ platform: io.probe.platform, which: io.probe.which, home: io.home });

/** Over SSH a Mac's or a Windows PC's own question would show on that machine's screen, or nowhere. */
const cantAsk = (io: Io) => io.probe.platform !== "linux" && !!(io.env.SSH_CONNECTION || io.env.SSH_TTY);

/** `trust --browsers`: this user's browsers open the dashboard of this machine's pool without a warning. */
async function trustHere(a: Args, io: Io): Promise<Result> {
  const data = dataDir(a, io);
  const ca = poolCa(data);
  if (!ca) throw new SetupError(`there is no pool certificate in ${data} that browsers can trust. Set this machine up first with maison setup. A pool with your own certificate, or with HTTPS off, has none.`);
  if (cantAsk(io)) throw new SetupError(`${io.probe.platform === "darwin" ? "the Mac asks for your password in a window of its own" : "Windows asks about the certificate in a window of its own"}, which SSH can't show. Run this at the machine itself.`);
  const here = browsersHere(io);
  let result = "trusted";
  if (!(await browsersTrust(here, data, ca))) {
    if (io.probe.platform !== "linux") io.say(io.probe.platform === "darwin" ? "Your Mac asks for your password in a window of its own." : "Windows asks about a certificate in a window of its own. Choose Yes.");
    result = await trustInBrowsers(here, data, ca, (s) => io.say(s));
  }
  if (result === "no-certutil") throw new SetupError(`adding a certificate to Chrome and Firefox takes certutil, which isn't installed.${certutilInstall(io.probe) ? ` Install it with ${certutilInstall(io.probe)!.join(" ")}, then try again.` : ""}`);
  if (result !== "trusted") throw new SetupError(result === "cancelled" ? "it was cancelled, so browsers still warn about the dashboard." : "the certificate wasn't added, so browsers still warn about the dashboard.");
  io.say("This user's browsers trust the pool. If one still warns about the dashboard, close it and open it again.");
  return { data, trusted: true, exit: EXIT.ok };
}

async function stepTrust(a: Args, io: Io): Promise<Result> {
  if (a.flags.has("--browsers")) return trustHere(a, io);
  const url = a.values.get("--url");
  if (!url) throw new SetupError("maison setup trust needs --url URL, the coordinator's address. maison setup discover finds it. To have browsers trust this machine's pool, use --browsers.", EXIT.usage);
  const k = await coordinatorKey(url, a.values.get("--accept"));
  if (!k.fingerprint) {
    io.say(`${k.base} has HTTPS turned off, so there is no key to trust and its traffic isn't encrypted.`);
    return { url: k.base, fingerprint: null, https: false, accepted: false, exit: EXIT.ok };
  }
  io.say(`the coordinator at ${k.base} has the key fingerprint\n  ${k.fingerprint}\nCompare it with the one on the coordinator's Access page, or with \`maison-coordinator key\` on its machine.`);
  let accepted = a.values.get("--accept") === k.fingerprint;
  if (!accepted && io.ask && !a.flags.has("--json")) accepted = await yes(io, a, "is it the same?");
  return { url: k.base, fingerprint: k.fingerprint, https: true, accepted, exit: accepted || !a.values.has("--accept") ? EXIT.ok : EXIT.failed };
}

/** The data folder, made (and checked) with the folders step's rules when it isn't there yet. */
async function ensureData(a: Args, io: Io, role: "worker" | "coordinator" | "both"): Promise<string> {
  const data = dataDir(a, io);
  if (fs.existsSync(path.join(data, "config"))) return data;
  const r = await folders.choose({ role, data, work: a.values.get("--work"), defaultData: data, say: io.folderSay }, undefined);
  io.say(`data folder: ${r.data}`);
  return r.data;
}

async function stepJoin(a: Args & { password?: string }, io: Io): Promise<Result> {
  const url = a.values.get("--url");
  const code = a.values.get("--code");
  const approval = a.flags.has("--approval");
  if (!url) throw new SetupError("maison setup join needs --url URL, the coordinator's address. maison setup discover finds it.", EXIT.usage);
  if (!!code === approval) throw new SetupError("maison setup join needs --code CODE or --approval.", EXIT.usage);
  const data = await ensureData(a, io, "worker");
  const name = a.values.get("--name") ?? workerConfig(data)?.workerId ?? os.hostname().replace(/\.local$/, "").toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name)) throw new SetupError(`--name ${name} isn't a valid name. Use up to 64 letters, digits, dots, dashes and underscores.`, EXIT.usage);
  const host = (u: unknown) => (typeof u === "string" && URL.canParse(u) ? new URL(u).host : undefined);
  const existing = workerFile(data);
  // The pool this machine is in already must still be that one, unless its new fingerprint is given.
  const k = await coordinatorKey(url, a.values.get("--fingerprint") ?? (host(existing.coordinatorUrl) === host(url) ? (existing.coordinatorPin as string | undefined) : undefined));
  if (k.fingerprint) io.say(`coordinator ${k.base}, key fingerprint ${k.fingerprint}`);
  const changed = "the coordinator's key changed while joining, so setup stopped. Run maison setup trust --url URL to see the key it has now.";
  const file = path.join(data, "config", "worker.json");
  if (code) {
    const answer = await redeemCode(k, { code, workerId: name }).catch((e) => {
      throw new SetupError(e instanceof PinMismatch ? changed : `${name} couldn't join ${k.base}: ${joinFailure(e)}`);
    });
    if (existing.enrollmentToken) writeSecretJson(`${file}.bak`, existing);
    saveJoined(data, { base: k.base, ca: k.ca, pin: k.pin, url }, name, answer);
    io.say(`${name} joined ${k.base}. The worker's key is saved in ${file}.`);
    return { joined: true, url: k.base, name, fingerprint: k.fingerprint ?? null, data, exit: EXIT.ok };
  }
  // By approval, as the worker asks itself: the request's secret is kept in worker.json, so if this times
  // out the worker service carries on with the same request when it starts.
  const samePool = existing.coordinatorPin ? existing.coordinatorPin === k.fingerprint : [undefined, host(url), host(k.base)].includes(host(existing.coordinatorUrl));
  // A key for another pool, or one that was revoked, is no use here.
  const works = !!existing.enrollmentToken && samePool && (await poolRequest(k, "GET", "/api/whoami", { key: existing.enrollmentToken })).status !== 401;
  if (works && !existing.pairingSecret) {
    if (host(existing.coordinatorUrl) !== host(url)) saveWorker(data, { ...existing, coordinatorUrl: url });
    io.say(`${name} already has its own key in ${file}, so it doesn't need to ask again.`);
    return { joined: true, url: k.base, name, already: true, data, exit: EXIT.ok };
  }
  if (existing.enrollmentToken && !works) {
    writeSecretJson(`${file}.bak`, existing);
    delete existing.enrollmentToken;
  }
  if (!samePool) for (const f of ["pairingSecret", "pairingNonce", "coordinatorPin", "coordinatorCa"]) delete existing[f];
  const timeout = Number(a.values.get("--timeout") ?? 600);
  if (!(timeout > 0)) throw new SetupError("--timeout needs a number of seconds, such as 600.", EXIT.usage);
  const settings = workerSettings(existing, name, url);
  const pool: FoundPool = { base: k.base, ca: k.ca, pin: k.fingerprint, url: settings.coordinatorUrl };
  const lost = (e: unknown) => {
    if (e instanceof PinMismatch) throw new SetupError(changed);
    throw new SetupError(`the connection to the coordinator at ${k.base} failed: ${plainNetError(e)}. Run this command again. The coordinator keeps the request.`);
  };
  const req = await askToPair(pool, askerOf(name), { secret: existing.pairingSecret, nonce: existing.pairingNonce }, (p) => saveWorker(data, { ...settings, pairingSecret: p.secret, pairingNonce: p.nonce })).catch(lost);
  if (!req.ok) throw new SetupError(`the coordinator at ${k.base} didn't accept the request to join: ${req.error || `it answered ${req.status}`}. ${req.status === 404 || /older Maison/.test(req.error) ? "Update it, or join with a code." : req.status === 429 ? "Too many requests; wait a minute and run this again." : "Try again, or join with a code."}`);
  await pollPairing(pool, req.id, req.secret, true).catch(lost); // the dashboard has the code from here on
  io.say(`${name} asked to join. On the coordinator's dashboard, approve ${name} if it shows the code ${req.code}. The Access page has the request too: ${req.approveAt}`);
  const end = Date.now() + timeout * 1000;
  while (Date.now() < end) {
    await sleep(Math.min(3000, Math.max(0, end - Date.now())));
    const p = await pollPairing(pool, req.id, req.secret).catch(lost);
    if (p.state === "approved" && p.key) {
      saveJoined(data, pool, name, p);
      io.say(`The owner approved ${name}. The worker's key is saved in ${file}.`);
      return { joined: true, url: k.base, name, fingerprint: k.fingerprint ?? null, data, exit: EXIT.ok };
    }
    if (p.state === "denied") throw new SetupError("the owner denied the request on the coordinator's dashboard. Ask the owner, then run this command again, or join with a code.");
    if (p.state === "unknown") throw new SetupError("the coordinator no longer has this request: the request expired, or the coordinator restarted. Run this command again to send a new request.");
  }
  io.say(`${name} wasn't approved within ${timeout} seconds. The request stays open, so the owner can still approve it on the dashboard. To wait in the background, run maison setup service --role worker --start. The worker service keeps asking with the same request.`);
  return { joined: false, waiting: true, url: k.base, name, code: req.code, data, exit: EXIT.waiting };
}

async function stepFolders(a: Args, io: Io): Promise<Result> {
  const role = roleOf(a, "worker");
  const interactive = !!io.ask && !a.flags.has("--yes") && !a.flags.has("--json");
  const r = await folders.choose(
    { role, data: a.values.get("--data"), work: role === "coordinator" ? undefined : a.values.get("--work"), defaultData: defaultData(io), cacheFrom: maisonHome(), say: io.folderSay },
    interactive ? io.ask : undefined,
  );
  recordData(io, r.data);
  return { data: r.data, work: r.work, freeData: folders.freeAt(r.data) ?? null, freeWork: folders.freeAt(r.work) ?? null, exit: EXIT.ok };
}

/** The Windows account Maison runs as: LocalSystem, or a user. A password is only for --with-password or an answers file. */
async function windowsAccount(a: Args & { password?: string }, io: Io): Promise<WindowsAccount> {
  if (a.flags.has("--run-as-system")) return { system: true };
  const name = windowsUser(a, io);
  if (!a.password && !a.flags.has("--with-password")) return { name };
  const password = a.password ?? (io.askSecret ? await io.askSecret(`password for ${name}: `) : undefined);
  if (!password) throw new SetupError(`a service that runs as ${name} needs that account's password. Put "password" in the answers file, run setup in a terminal to type the password, or use --run-as-system.`, EXIT.usage);
  const verdict = await (io.tryPassword?.(name, password) ?? "unknown");
  if (verdict === "locked") throw new SetupError(LOCKED);
  if (verdict === "wrong") throw new SetupError(`Windows didn't accept the password for ${name}. It takes the account's password, not a PIN; for a Microsoft account, that account's password.`, EXIT.usage);
  return { name, password };
}

const windowsUser = (a: Args, io: Io): string => {
  const u = a.values.get("--user") ?? "current";
  return u === "current" ? io.run("whoami", []).stdout.trim() || `${os.hostname()}\\${os.userInfo().username}` : u;
};

const WHICH_PASSWORD = "Enter your Windows password, not your PIN. If you sign in with a Microsoft account, use that account's password.";
const LOCKED = "Windows has locked your account for a while, after too many wrong passwords. Wait ten minutes, then try again.";

/**
 * The wizard's question for the Windows password: Windows' own prompt, or the terminal's when that can't be shown. A
 * wrong one is asked for again, three times in all: Windows locks an account after ten wrong ones.
 */
export async function askWindowsPassword(
  account: string,
  askSecret: Io["askSecret"],
  say: { inTerminal: () => void; wrong: () => void },
  o: { prompt?: (account: string, ask: string) => Promise<string | null | undefined>; check?: (account: string, password: string) => Promise<PasswordVerdict> } = {},
): Promise<string | null | undefined> {
  let prompt = o.prompt;
  for (let left = 3; ; ) {
    const again = left < 3 ? "Incorrect password. " : "";
    let typed = await prompt?.(account, `${again}${WHICH_PASSWORD} Windows stores it, so that jobs can use shared folders and saved sign-ins.`);
    if (typed === undefined) {
      if (!askSecret) return undefined;
      prompt = undefined;
      say.inTerminal();
      typed = (await askSecret(`Windows password for ${account}: `)) || null;
    }
    if (typed === null) return null;
    const verdict = await (o.check ?? tryWindowsPassword)(account, typed);
    if (verdict === "locked") throw new Refusal(LOCKED);
    if (verdict !== "wrong") return typed;
    if (!--left) throw new Refusal(`Windows didn't accept that password for ${account}. ${WHICH_PASSWORD} If you changed it recently, sign in to this PC with the new one first, then try again.`);
    say.wrong();
  }
}

/** The worker's name on the coordinator's own machine: at most 64 characters, as a key's name is (a host's can be 63). */
export const ownWorkerId = (host = os.hostname()): string => `${host.replace(/\.local$/, "").split(".")[0]!.toLowerCase().slice(0, 57)}-worker`;

async function stepService(a: Args & { password?: string }, io: Io, o: { dryRun?: boolean } = {}): Promise<Result> {
  const role = roleOf(a);
  const platform = io.probe.platform;
  if (platform !== "win32" && (a.flags.has("--run-as-system") || (a.values.get("--user") && a.values.get("--user") !== "current" && a.values.get("--user") !== os.userInfo().username)))
    throw new SetupError(`on ${platform === "darwin" ? "macOS" : "Linux"}, services belong to the user who runs setup. Run maison setup as that user, for example with sudo -u NAME maison setup.`, EXIT.usage);
  const data = await ensureData(a, io, role);
  const node = serviceNode(io.env);
  // Started now with --start (the wizard always); a launchd agent starts when it is loaded either way.
  const start = a.flags.has("--start") || platform === "darwin";
  const account = platform === "win32" ? await windowsAccount(a, io) : undefined;
  const results: Result[] = [];
  let setupLink: string | undefined;
  if (platform === "win32" && !inRelease() && !o.dryRun) {
    try {
      folders.restrictCheckout(checkoutRoot(), io.say);
    } catch (e) {
      io.say(`warning: other accounts of this PC may be able to change ${checkoutRoot()}, which the service runs: ${(e as Error).message}`);
    }
  }
  const install = async (run: Runner) => {
    for (const r of rolesOf(role)) {
      io.progress?.(r);
      if (r === "coordinator") {
        const fresh = !fs.existsSync(path.join(data, "config", "coordinator.json"));
        // Before anything is written: a new coordinator keeps the port it is made with.
        const port = fresh ? Number(a.values.get("--port") ?? 7878) : coordinatorPort(data);
        if (start && !o.dryRun && !serviceState("coordinator", io).active && (await listening(port)))
          throw new SetupError(`another program uses port ${port} on this machine, so the coordinator can't start. ${fresh ? "Choose another one with --port N." : `Stop that program, or change "port" in ${path.join(data, "config", "coordinator.json")}.`}`);
        const init = await io.program("coordinator", ["init", ...(a.values.has("--port") ? ["--port", a.values.get("--port")!] : [])], { data });
        if (init.status !== 0) throw new SetupError(`the coordinator's first-time setup, maison-coordinator init, failed: ${(init.stdout + init.stderr).trim().split("\n").slice(-3).join(" ")}`);
        io.say(fresh ? `a new coordinator in ${data} (keys and HTTPS on)` : `the coordinator in ${data} is kept`);
        if (fresh) setupLink = path.join(data, "config", "setup-link.txt");
      } else {
        const w = workerConfig(data);
        if (!w?.enrollmentToken && !w?.pairingSecret) {
          if (role !== "both") throw new SetupError(`this worker hasn't joined a coordinator yet. Run maison setup join --url URL --code CODE first, or join with --approval.`);
          // --with-worker: the local worker gets a worker key like any other, over http://127.0.0.1 with the pin.
          const port = coordinatorPort(data);
          const id = ownWorkerId();
          // One made earlier, by a setup that was closed before the worker had it, is of no use to anyone.
          await io.program("coordinator", ["key", "revoke", id, "--yes"], { data });
          const key = await io.program("coordinator", ["key", "create", id, "--scopes", "worker"], { data });
          if (key.status !== 0 || !key.stdout.trim()) throw new SetupError(`the coordinator couldn't make a key for the worker on this machine: ${key.stderr.trim().split("\n").pop()}`);
          // The key goes from one program's stdout to the other's stdin, never a command line.
          const init = await io.program("worker", ["init", "--token-stdin", "--url", `http://127.0.0.1:${port}`, "--id", id], { data, input: key.stdout.trim() + "\n" });
          if (init.status !== 0) throw new SetupError(`the worker's first-time setup, maison-worker init, failed: ${(init.stdout + init.stderr).trim().split("\n").slice(-3).join(" ")}`);
          io.say(`this machine's worker ${id} has its own key`);
        }
      }
      const plan = servicePlan({ role: r, node, entry: programEntry(r), data, platform, account, home: io.home, env: io.env });
      const existed = serviceState(r, io).installed;
      const since = Date.now();
      if (!(await applyPlan(plan, io, { start, dryRun: o.dryRun, run }))) throw new SetupError(`installing ${plan.name} failed. The end of its log:\n${tail(plan.log)}`);
      io.say(`${existed ? "refreshed" : "installed"} ${plan.name} (log: ${plan.log})`);
      if (plan.note) io.say(`note: ${plan.note}`);
      results.push({ role: r, unit: plan.name, log: plan.log, refreshed: existed });
      if (o.dryRun || !start) continue;
      // Online within a minute, or the log's tail.
      const online = await waitOnline(r, data, plan.log, since, io);
      if (!online) throw new SetupError(`${plan.name} didn't come online: its log stopped changing. The end of its log:\n${tail(plan.log)}`);
    }
  };
  await (o.dryRun ? install(io.run) : withServiceRights(io, install));
  if (setupLink) {
    for (let i = 0; i < 40 && !fs.existsSync(setupLink); i++) await sleep(500);
    if (fs.existsSync(setupLink)) io.say(`To become the coordinator's owner, open the one-time setup link in ${setupLink} within 30 minutes.`);
  }
  return { role, data, node, services: results, setupLink: setupLink && fs.existsSync(setupLink) ? setupLink : null, exit: EXIT.ok };
}

/**
 * Waits for the service to come online. A worker checks this machine's tools before it joins, which can take minutes
 * the first time: it waits while the log keeps growing, at most 10 minutes, and says what it's checking.
 * One check says nothing until it ends, which may take 3 minutes (a render on a GPU, a build).
 */
async function waitOnline(r: Role, data: string, log: string, since: number, io: Io): Promise<boolean> {
  const started = Date.now();
  let lastChange = Date.now();
  let lastSize = -1;
  let lastSaid = Date.now();
  let tool: string | undefined;
  const before = fs.existsSync(log) ? fs.statSync(log).size : 0;
  if (r === "worker") io.say("Waiting for the worker to start. It checks this machine's tools first, which can take a minute or more the first time.");
  while (Date.now() - lastChange < (tool ? 200_000 : 60_000) && Date.now() - started < 600_000) {
    if (r === "coordinator" && startedOn(data, r, undefined, since)) return true;
    if (r === "worker") {
      let text = "";
      try {
        const fd = fs.openSync(log, "r");
        const size = fs.fstatSync(fd).size;
        const start = size >= before ? before : 0;
        const buf = Buffer.alloc(Math.min(size - start, 1 << 20));
        fs.readSync(fd, buf, 0, buf.length, start);
        fs.closeSync(fd);
        text = buf.toString("utf8");
      } catch {}
      if (text.length !== lastSize) {
        lastSize = text.length;
        lastChange = Date.now();
      }
      if (/registered as /.test(text)) return true; // (only connected, the pool doesn't know its tools yet)
      // The tool it's on: the worker logs "dotnet: dotnet@10.0.100 at ..." and each probe. Said every 10 seconds.
      tool = [...text.matchAll(/^(?:\S+ )?([a-z][\w.-]*): \S+@\S+/gm)].pop()?.[1];
      if (Date.now() - lastSaid >= 10_000) {
        lastSaid = Date.now();
        io.say(`still starting after ${Math.round((Date.now() - started) / 1000)} s${tool ? `: checking ${tool}` : ""}`);
      }
      if (/asked to join; approve this machine/.test(text)) {
        io.say("the worker is waiting for its approval on the coordinator's Access page");
        return true;
      }
    }
    if (!serviceState(r, io).installed) return false;
    await sleep(1000);
  }
  return false;
}

export function manifestInfo(): { version?: string; commit?: string; tag?: string; target: string } {
  if (inRelease())
    try {
      const m = JSON.parse(fs.readFileSync(path.join(releaseRoot()!, "manifest.json"), "utf8"));
      return { version: m.version, commit: m.commit, tag: m.tag, target: (m.targets ?? ["any"]).join(",") };
    } catch {}
  const b = buildInfo();
  return { version: b.version, commit: b.commit, tag: b.tag ?? undefined, target: "checkout" };
}

/** Every user's Maison services (root only): systemd user units named maison-*, launchd agents with Maison's label
 * (or an older install's com.maison.* label). */
export function allUsersServices(io: Io, roots: { homes?: string } = {}): { user: string; role: string; unit: string; active: boolean }[] {
  const out: { user: string; role: string; unit: string; active: boolean }[] = [];
  const homesDir = roots.homes ?? (io.probe.platform === "darwin" ? "/Users" : "/home");
  const homes = fs.existsSync(homesDir) ? fs.readdirSync(homesDir).map((u) => ({ user: u, home: path.join(homesDir, u) })) : [];
  if (io.probe.platform !== "darwin" && fs.existsSync("/root") && !roots.homes) homes.push({ user: "root", home: "/root" });
  for (const { user, home } of homes) {
    if (io.probe.platform === "darwin") {
      const dir = path.join(home, "Library", "LaunchAgents");
      for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        const role = (["coordinator", "worker", "helper"] as const).find((r) => f === `${launchdLabel(r)}.plist` || f === `${legacyLaunchdLabel(r)}.plist`);
        if (!role) continue;
        const unit = f.slice(0, -".plist".length);
        const uid = io.run("id", ["-u", user]).stdout.trim();
        const r = io.run("launchctl", ["print", `gui/${uid}/${unit}`]);
        out.push({ user, role, unit, active: /\bpid = \d+/.test(r.stdout) });
      }
    } else {
      const dir = path.join(home, ".config", "systemd", "user");
      for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        const m = /^maison-(coordinator|worker|helper)\.service$/.exec(f);
        if (!m) continue;
        const r = io.run("systemctl", ["--user", "--machine", `${user}@`, "is-active", f]);
        out.push({ user, role: m[1]!, unit: f, active: r.stdout.trim() === "active" });
      }
    }
  }
  return out;
}

/** What the coordinator says about this machine's worker. */
type WorkerState =
  | { state: "online" | "offline"; lastSeen?: string }
  | { state: "waiting" }
  | { state: "new" }
  | { state: "unknown" }
  | { state: "refused" }
  | { state: "unreachable"; why: string }
  | { state: "no-address" };

/**
 * Ask the coordinator about this worker, rather than guess from worker.json. A worker that asked to join and has no
 * key yet is waiting; otherwise its own key (none when the pool has keys off) reads GET /api/workers/ID.
 */
export async function askCoordinator(w: Record<string, any>, timeoutMs = 5000): Promise<WorkerState> {
  if (w.pairingSecret && !w.enrollmentToken) return { state: "waiting" };
  const url = typeof w.coordinatorUrl === "string" ? w.coordinatorUrl.replace(/\/+$/, "") : "";
  if (!url) return { state: "no-address" };
  if (w.coordinatorCa) trustCoordinatorCa(w.coordinatorCa);
  try {
    let base = await resolveCoordinatorUrl(url, undefined, { pin: w.coordinatorPin });
    // The worker on the coordinator's own machine is set to 127.0.0.1, which the pool's certificate doesn't name.
    if (w.coordinatorPin) base = await verifiableUrl(base.replace(/^http:/, "https:"), w);
    base = base.replace(/\/+$/, "");
    const r = await fetch(`${base}/api/workers/${encodeURIComponent(String(w.workerId ?? ""))}`, {
      headers: w.enrollmentToken ? { authorization: `Bearer ${w.enrollmentToken}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    // The coordinator checks the key before the route, so a 404 with a key means the key is good and the worker
    // hasn't connected yet. Without a key (a pool with keys off), the coordinator simply hasn't seen this worker.
    if (r.status === 404) return { state: w.enrollmentToken ? "new" : "unknown" };
    if (r.status === 401 || r.status === 403) return { state: "refused" };
    if (!r.ok) return { state: "unreachable", why: `the coordinator answered with an error, ${r.status}` };
    const v = (await r.json()) as { online?: boolean; lastSeen?: string };
    return { state: v.online ? "online" : "offline", ...(v.lastSeen ? { lastSeen: v.lastSeen } : {}) };
  } catch (e) {
    return { state: "unreachable", why: plainNetError(e) };
  }
}

/** The status line for a worker's state, in words. */
function stateWords(s: WorkerState, w: Record<string, any>): string {
  const name = w.workerId ?? "this worker";
  switch (s.state) {
    case "online":
      return `${name} is joined and online`;
    case "offline":
      return `${name} is joined but offline${s.lastSeen ? `, last seen ${s.lastSeen}` : ""}. Check that its service is running.`;
    case "waiting":
      return `${name} asked to join and is waiting for the owner's approval on the Access page`;
    case "new":
      return `${name} is joined, and its service hasn't connected yet. Start it with maison setup service --role worker --start.`;
    case "unknown":
      return `the coordinator doesn't know ${name} yet. Start the worker's service, and the worker registers.`;
    case "refused":
      return `the coordinator refused ${name}'s key. Join again with maison setup join.`;
    case "unreachable":
      return `can't reach the coordinator: ${s.why}. The coordinator may be off, or this machine may be on another network.`;
    case "no-address":
      return `${name} finds its coordinator by mDNS, so setup can't ask the coordinator about ${name}`;
  }
}

async function stepStatus(a: Args, io: Io): Promise<Result> {
  // What was asked for goes to stdout; with --json that is the JSON.
  const line = a.flags.has("--json") ? io.say : io.out;
  if (a.flags.has("--all-users")) {
    if (io.probe.platform === "win32") throw new SetupError("--all-users works on macOS and Linux only. Windows services belong to the whole machine, so maison setup status already shows them.", EXIT.usage);
    if (typeof process.getuid === "function" && process.getuid() !== 0) throw new SetupError("--all-users reads every user's services, so it needs root. Run it with sudo.", EXIT.usage);
    const list = allUsersServices(io);
    for (const s of list) line(`${s.user.padEnd(16)} ${s.role.padEnd(12)} ${s.unit.padEnd(28)} ${s.active ? "active" : "inactive"}`);
    if (!list.length) line("No user on this machine has Maison services.");
    return { services: list, exit: EXIT.ok };
  }
  const data = dataDir(a, io);
  const has = (f: string) => fs.existsSync(path.join(data, "config", f));
  const roles = [has("coordinator.json") && "coordinator", has("worker.json") && "worker"].filter(Boolean) as Role[];
  const w = workerConfig(data);
  let fingerprint: string | null = w?.coordinatorPin ?? null;
  if (!fingerprint && has("tls/ca.crt")) fingerprint = spkiPin(fs.readFileSync(path.join(data, "config", "tls", "ca.crt"), "utf8"));
  const services = (["coordinator", "worker"] as Role[]).map((r) => ({ role: r, ...serviceState(r, io) }));
  const tree = manifestInfo();
  const role = roles.length === 2 ? "both" : (roles[0] ?? null);
  const work = folders.recordedWork(data) ?? data;
  line(`role:        ${role ?? "not set up"}`);
  const ws = w ? await askCoordinator(w) : undefined;
  if (w) line(`coordinator: ${w.coordinatorUrl ?? "found by mDNS"}`);
  if (w && ws) line(`worker:      ${stateWords(ws, w)}`);
  if (fingerprint) line(`fingerprint: ${fingerprint}`);
  line(`data:        ${data}${fs.existsSync(data) ? "" : " (not there)"}`);
  if (roles.includes("worker")) line(`work:        ${work}`);
  for (const s of services) if (s.installed || roles.includes(s.role)) line(`${s.role.padEnd(12)} ${s.unit}: ${s.detail}`);
  line(`installed:   maison ${tree.version ?? "?"}, commit ${tree.commit ?? "?"}${tree.tag ? `, ${tree.tag}` : ""}${tree.target === "any" ? "" : `, ${tree.target}`}`);
  return {
    role,
    coordinator: w?.coordinatorUrl ?? null,
    // Joined: the coordinator knows this worker (online or not). Unknown when the coordinator can't be asked.
    joined: !ws ? null : ws.state === "online" || ws.state === "offline" || ws.state === "new" ? true : ws.state === "waiting" || ws.state === "unknown" || ws.state === "refused" ? false : null,
    worker: ws ?? null,
    fingerprint,
    folders: { data, work: roles.includes("worker") ? work : null },
    services,
    version: tree.version ?? null,
    commit: tree.commit ?? null,
    target: tree.target,
    exit: EXIT.ok,
  };
}

/**
 * The versions that updates put in this user's own folder, beside an installed Maison: with its last part they go. This
 * program may run from there, so it is the last thing done, and never when the machine only leaves its pool.
 */
function forgetVersions(io: Io) {
  if (!lastPart(io)) return;
  if (inRelease() && layoutOf(releaseRoot()).kind === "package") fs.rmSync(versionsHome(), { recursive: true, force: true });
}

/** Someone's own files in a folder of Maison's, which would go with it; undefined when there are none. */
const othersIn = (dir: string): string | undefined => ((first) => first && `${dir} has other files in it, such as ${first}`)(folders.othersIn(dir)[0]);

const lastPart = (io: Io) => !(["coordinator", "worker"] as const).some((r) => serviceState(r, io).installed);
async function dropIndicator(io: Io): Promise<void> {
  if (!io.indicator) return;
  const off = await indicatorOff(io.indicator).catch((e) => (io.say(`The desktop indicator couldn't be turned off: ${(e as Error).message}`), false));
  if (off) io.say("Turned off the desktop indicator.");
}

async function stepUninstall(a: Args, io: Io): Promise<Result> {
  const role = roleOf(a);
  const data = dataDir(a, io);
  const platform = io.probe.platform;
  // The data question comes first, so a "no", or no one to answer, changes nothing at all.
  let deleteData = false;
  let work = folders.recordedWork(data);
  // An empty folder is nobody's: setup made it.
  const strange = (dir: string, kind: "data" | "work") => fs.existsSync(dir) && fs.readdirSync(dir).length > 0 && !folders.maisonOwn(dir, kind);
  if (work && work !== data && (strange(work, "work") || othersIn(work))) {
    if (a.flags.has("--remove-data")) io.say(othersIn(work) ? `${othersIn(work)}, so it stays.` : `${work} doesn't look like Maison's work folder, so it stays.`);
    work = undefined;
  }
  const both = work && work !== data ? `${data} and ${work}` : data;
  // A mistyped --data, or a whole disk, is never deleted.
  if (a.flags.has("--remove-data") && strange(data, "data")) io.say(`${data} doesn't look like Maison's data folder, so nothing in it is deleted.`);
  else if (a.flags.has("--remove-data") && othersIn(data)) io.say(`${othersIn(data)}, so nothing in it is deleted.`);
  else if (a.flags.has("--remove-data")) {
    const has = (f: string) => fs.existsSync(path.join(data, "config", f));
    const other = rolesOf(role).includes("coordinator") ? !rolesOf(role).includes("worker") && has("worker.json") : has("coordinator.json");
    if (other) throw new SetupError(`${data} also holds this machine's ${role === "worker" ? "coordinator" : "worker"}. To delete the data, remove both with --role both. To keep it, leave out --remove-data.`, EXIT.usage);
    if (!fs.existsSync(data)) io.say(`${data} isn't there, so there is no data to delete.`);
    else deleteData = await yes(io, a, `Delete ${both}? That deletes the settings, keys, job database and logs${work ? ", and the work folder" : ""}, and it can't be undone.`);
    if (!deleteData && fs.existsSync(data)) io.say(`Keeping ${data}.`);
  }
  const removed: string[] = [];
  const here = rolesOf(role).filter((r) => {
    const st = serviceState(r, io);
    if (!st.installed) io.say(`${st.unit} isn't installed.`);
    return st.installed;
  });
  const remove = async (run: Runner) => {
    for (const r of here) {
      const plan = servicePlan({ role: r, node: serviceNode(io.env), entry: programEntry(r, { makeLink: false }), data, platform, was: serviceState(r, io).was, home: io.home, env: io.env });
      await removePlan(plan, io, run);
      removed.push(plan.name);
    }
  };
  if (here.length) await withServiceRights(io, remove);
  // What runs as this user goes with the worker, and its key with the data.
  if (io.helper && rolesOf(role).includes("worker")) {
    const off = await dropHelper(io.helper, data, deleteData).catch((e) => (io.say(`This user's helper couldn't be stopped: ${(e as Error).message}`), false));
    if (off) io.say("Stopped this user's helper.");
  }
  // The indicator and the pool's certificate go with the last part of Maison here.
  const last = lastPart(io);
  if (last) await dropIndicator(io);
  if (trustedFor(data) && last) {
    const gone = await untrustInBrowsers(browsersHere(io), data, () => {});
    io.say(gone ? "This user's browsers no longer trust the pool's certificate." : `The pool's certificate is still among this user's trusted ones, as "${trustedFor(data)}". ${platform === "darwin" ? "Delete it in Keychain Access." : platform === "win32" ? "Delete it in certmgr.msc, under Trusted Root Certification Authorities." : "Delete it in the browser's certificate settings."}`);
  }
  if (deleteData) {
    const pool = workerConfig(data)?.coordinatorUrl;
    if (forgetUser(io, data, typeof pool === "string" ? pool : undefined, workerConfig(data)?.coordinatorPin)) io.say("Deleted this user's key for the pool.");
    // Looked at again: stopping the services took a while.
    for (const [d, kind] of [[work, "work"], [data, "data"]] as const) {
      if (!d || !fs.existsSync(d)) continue;
      if (strange(d, kind) || othersIn(d)) io.say(`${d} was changed meanwhile, so it stays.`);
      else fs.rmSync(d, { recursive: true, force: true });
    }
    io.say(`Deleted ${both}.`);
  } else if (!a.flags.has("--remove-data")) io.say(`The data stays in ${data}, in case you set Maison up again. If you won't, delete that folder.`);
  return { role, removed, data, dataRemoved: deleteData, exit: EXIT.ok };
}

// ------------------------------------------------------------------------------------------------- wizard and answers

/** Setup that asks (setup-flow.ts), with this file's steps. */
function flowSteps(a: Args & { password?: string }, io: Io): SetupSteps {
  const with_ = (values: [string, string][], flags: string[] = []) => ({ ...a, values: new Map([...a.values, ...values]), flags: new Set([...a.flags, ...flags]) });
  return {
    prereqs: () => checkPrereqs(io.probe, io.env, io.kept && { cache: io.kept, fresh: a.flags.has("--fresh") }),
    discover: () => discoverCoordinator(5000),
    folders: async (role, data, wio) => String((await stepFolders(with_([["--role", role], ["--data", data]], ["--yes"]), wio)).data),
    service: async (role, data, port, wio, password) => void (await stepService({ ...with_([["--role", role], ["--data", data], ...(port ? [["--port", String(port)] as [string, string]] : [])], ["--start"]), password: password ?? a.password }, wio)),
    prepare: async (data, port) => {
      const init = await io.program("coordinator", ["init", ...(port ? ["--port", String(port)] : [])], { data });
      if (init.status !== 0) throw new SetupError(`the coordinator's first-time setup, maison-coordinator init, failed: ${(init.stdout + init.stderr).trim().split("\n").slice(-3).join(" ")}`);
    },
    trust: cantAsk(io) ? undefined : browsersHere(io),
    // Shown on this machine's own screen, so not offered over SSH.
    indicator: io.indicator && io.browser ? { here: () => indicatorHere(io.indicator!), on: () => indicatorOn(io.indicator!, io.indicator!.connect), off: () => indicatorOff(io.indicator!) } : undefined,
    pool: foundPool,
    password: a.password || !a.flags.has("--with-password") ? undefined : (inTerminal, wrong) => askWindowsPassword(windowsUser(a, io), io.askSecret, { inTerminal, wrong }, { prompt: cantAsk(io) ? undefined : windowsPassword, check: io.tryPassword }),
    serviceActive: (role) => serviceState(role, io).active,
    apps: { find: () => findApps(io.apps, io.probe.which), plan: (app, remove) => planAgent(app.id, appPlan(app, io, remove)), state: (app) => connection(app, appPlan(app, io)) },
    // Over SSH as well: nothing here shows on the machine's screen.
    helper: io.helper,
    move: (data, to, wio) => moveWork(data, to, wio),
    projects: cliFileOf(io) ? projectsOf(cliFileOf(io)!, io.home ?? os.homedir()) : undefined,
    health: async (data, sends) => {
      const { machineChecks, poolChecks } = await import("./doctor.js");
      return sends ? poolChecks() : machineChecks(io, data);
    },
    report: async (data) => {
      const { reportBundle } = await import("./report-bundle.js");
      const home = io.home ?? os.homedir();
      const downloads = path.join(home, "Downloads");
      return (await reportBundle(io, { data, out: path.join(fs.existsSync(downloads) ? downloads : home, `maison-report-${new Date().toISOString().slice(0, 10)}.tar.gz`) })).file;
    },
    remove: async (data, role, wio) => {
      // Before anything is touched.
      const others = othersIn(data) ?? othersIn(folders.recordedWork(data) ?? data);
      if (others) return others;
      // Its files are from when it ran jobs. A service that runs here now belongs to another folder.
      if (role === "client" && !lastPart(wio)) throw new SetupError("another Maison runs here");
      await stepUninstall(with_([["--role", role === "client" ? "worker" : role], ["--data", data]], ["--remove-data", "--yes"]), wio);
      if (fs.existsSync(data)) throw new SetupError(`${data} is still there`);
      if (role === "client") forgetKey(wio, data);
      return undefined;
    },
    leave: (data, wio) => leavePool(with_([["--role", "worker"], ["--data", data]]), data, wio),
  };
}

/** What connecting an app depends on here: its forms, its files, and a Node that it can start. */
function appPlan(app: FoundApp, io: Io, remove = false): PlanOptions {
  const node = serviceNode(io.env);
  // A desktop app on a Mac or Linux has the system's own PATH, not the one a terminal has.
  const hidden = io.probe.platform !== "win32" && !["/usr/bin", "/bin"].includes(path.dirname(node));
  return { home: io.apps?.home ?? io.home, app, remove, chatConfig: app.desktop && io.apps ? claudeChatConfig(io.apps) : undefined, node: hidden ? node : undefined };
}

/** Moves the bulky folders (builds, clones and caches) to `to`, as `maison worker move-data` does. */
async function moveWork(data: string, to: string, io: Io): Promise<void> {
  folders.prepare(to, io.say); // as this user, so that it is theirs also when an administrator's helper does the rest
  const args = ["move-data", "--to", to];
  let r: { status: number | null; stdout: string; stderr: string };
  // The user may stop and start their own task; a service takes an administrator.
  if (!io.administrator || serviceState("worker", io).was !== "service" || isAdministrator(io.run)) r = await io.program("worker", args, { data });
  else {
    // Stopping a Windows service takes an administrator, whose program gets no environment from this one.
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const script = `$env:MAISON_HOME = ${q(data)}; & ${[serviceNode(io.env), programEntry("worker", { makeLink: false }), ...args].map(q).join(" ")}; exit $LASTEXITCODE`;
    r = await withServiceRights(io, async (run) => run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]));
  }
  for (const l of r.stdout.split("\n")) if (l.trim()) io.say(l.trim());
  if (r.status !== 0) throw new SetupError(r.stderr.trim().split("\n").pop()?.replace(/^move-data: /, "") || `moving the files ended with exit code ${r.status}`);
  if (/^couldn't start /m.test(r.stdout)) throw new NotStarted("the files were moved, and the worker's service didn't start again");
}

/** The key of a computer that only sends jobs. */
const forgetKey = (io: Io, data: string): void => void forgetUser(io, data, userKey(io)?.url);

/** Takes this machine out of its pool: its service, its key and this user's key for the pool go; its files stay. */
async function leavePool(a: Args, data: string, io: Io): Promise<void> {
  const worker = workerConfig(data);
  if (!worker) {
    // Only this user's key: a service that runs here belongs to another data folder.
    if (lastPart(io)) await dropIndicator(io);
    return forgetKey(io, data);
  }
  await stepUninstall(a, io);
  if (io.helper) await dropHelper(io.helper, data, true);
  forgetUser(io, data, typeof worker.coordinatorUrl === "string" ? worker.coordinatorUrl : undefined, worker.coordinatorPin);
  recordData(io, data);
  forgetPool(data);
}

/** Setup in the browser (tests replace some steps). */
export async function browserWizard(a: Args & { password?: string }, io: Io, o: Partial<SetupSteps> & Partial<WebOptions> = {}): Promise<Result> {
  const r = await webSetup(io, { ...flowSteps(a, io), ...o }, { data: dataDir(a, io), ...o });
  if (!r) return { exit: EXIT.ok };
  if (r.removed) {
    io.say("Maison's data is removed.");
    forgetVersions(io); // the page was served from there
    return { role: r.role, data: r.data, removed: true, exit: EXIT.ok };
  }
  io.say(`Setup is finished.${r.dashboard ? ` The dashboard is at ${r.dashboard}, and maison dashboard link signs in another browser.` : ""}`);
  return { role: r.role, data: r.data, exit: EXIT.ok };
}

/** Setup in the terminal: the same questions (tests replace some steps). */
export async function terminalWizard(a: Args & { password?: string }, io: Io, o: Partial<SetupSteps> & Partial<TextOptions> = {}): Promise<Result> {
  const r = await textSetup(io, { ...flowSteps(a, io), ...o }, { data: dataDir(a, io), yes: a.flags.has("--yes"), ...o });
  return r ? { role: r.role, data: r.data, exit: EXIT.ok } : { exit: EXIT.failed };
}

async function wizard(a: Args & { password?: string }, io: Io): Promise<Result> {
  if (a.flags.has("--browser")) {
    if (!io.browser || !hasPages()) throw new SetupError("there is no browser to open here. Use maison setup --terminal.");
    return browserWizard(a, io, io.ask ? {} : { resume: path.join(cliDir(io.env, io.cliHome ?? os.homedir(), io.probe.platform), "setup-page.json") });
  }
  if (!io.ask) throw new SetupError("the wizard asks its questions in a terminal, and there is none here. Without a terminal, use maison setup --answers FILE, or run the steps one by one. maison setup --help lists the steps.", EXIT.usage);
  if (io.browser && !a.flags.has("--terminal") && !a.flags.has("--yes") && hasPages()) {
    const where = (await io.ask("Setup can run in your browser or here.\nEnter for the browser, t to stay here: ")).trim();
    if (!/^t/i.test(where)) return browserWizard(a, io);
  }
  return terminalWizard(a, io);
}

/** The install, unattended, from an answers file: prerequisites, folders, join (a worker), service. */
async function fromAnswers(a: Args & { password?: string }, io: Io): Promise<Result> {
  const role = roleOf(a);
  const pre = await stepPrereqs(a, io);
  if (!pre.ok) throw new SetupError(`prerequisites are missing. ${(pre.prereqs as Prereq[]).filter((p) => !p.ok).map((p) => `${p.name}: ${p.install?.join(" ") ?? p.how}`).join(". ")}.${a.flags.has("--install") ? "" : ' Add "installPrereqs": true to the answers file to install them.'}`);
  const f = await stepFolders({ ...a, flags: new Set([...a.flags, "--yes"]) }, io);
  const values = new Map([...a.values, ["--data", String(f.data)]]);
  let join: Result | undefined;
  if (role === "worker") {
    if (!values.has("--url")) throw new SetupError('a worker\'s answers file needs "url", the coordinator\'s address.', EXIT.usage);
    const w = workerConfig(String(f.data));
    if (w?.enrollmentToken && !w.pairingSecret) io.say(`This worker already joined ${w.coordinatorUrl}, so setup keeps its key.`);
    else {
      join = await stepJoin({ ...a, values }, io);
      if (join.exit === EXIT.waiting) return { role, prereqs: pre.prereqs, folders: f, join, exit: EXIT.waiting };
    }
  }
  const s = await stepService({ ...a, values }, io);
  return { role, prereqs: pre.prereqs, folders: f, join: join ?? null, ...s };
}

/**
 * An answers file that holds a Windows password: the service has the password now, so the file needn't keep it.
 * On a terminal, setup offers to delete the file; otherwise it says to. Returns the file's path if it is still there.
 */
async function answersPassword(file: string, io: Io, noInput: boolean): Promise<string | null> {
  io.say(`The answers file ${file} holds a Windows password, and the service has it now.`);
  if (!noInput && io.ask && /^y/i.test((await io.ask("Delete the answers file now? [y/N] ")).trim())) {
    fs.rmSync(file, { force: true });
    io.say(`Deleted ${file}.`);
    return null;
  }
  io.say(`Delete ${file} when you no longer need it.`);
  return file;
}

// ------------------------------------------------------------------------------------------------- entry

/** `maison setup ARGS` (not the agent subcommands): the exit code. */
export async function setupCommand(argv: string[], io: Io = defaultIo()): Promise<number> {
  let json = argv.includes("--json");
  if ((AGENTS as readonly string[]).includes(argv[0] ?? "")) return agentCommand(argv, io);
  try {
    // Not a step for people: the part of setup that Windows gives administrator rights (setup-admin.ts).
    if (argv[0] === "as-administrator" && argv.length === 3) return await asAdministrator(argv[1]!, argv[2]!, io.run);
    let a: Args & { password?: string } = parseSetupArgs(argv);
    json = a.flags.has("--json");
    if (a.values.has("--answers")) a = withAnswers(a, readAnswers(a.values.get("--answers")!));
    const noInput = json || a.flags.has("--no-input");
    const quiet: Io = noInput ? { ...io, ask: undefined, askSecret: a.password || a.flags.has("--no-input") ? undefined : io.askSecret } : io;
    const r =
      a.step === "wizard"
        ? a.values.has("--answers")
          ? await fromAnswers(a, quiet)
          : await wizard(a, quiet)
        : await { prereqs: stepPrereqs, discover: stepDiscover, trust: stepTrust, join: stepJoin, folders: stepFolders, service: stepService, status: stepStatus, uninstall: stepUninstall }[a.step](a, quiet);
    const code = typeof r.exit === "number" ? r.exit : EXIT.ok;
    delete r.exit;
    if (a.step === "uninstall") forgetVersions(io);
    if (a.password) r.answersHoldPassword = await answersPassword(a.values.get("--answers")!, io, noInput);
    if (json) io.out(JSON.stringify({ ok: code === EXIT.ok, exit: code, ...r }));
    return code;
  } catch (e) {
    const code = e instanceof SetupError ? e.code : EXIT.failed;
    const msg = (e as Error).message;
    if (code === EXIT.ok) {
      io.out(msg);
      return EXIT.ok;
    }
    if (json) io.out(JSON.stringify({ ok: false, exit: code, error: msg }));
    const step = argv[0] && STEPS.includes(argv[0] as Step) ? ` ${argv[0]}` : "";
    io.say(`maison setup${step}: ${msg}`);
    return code;
  }
}

/** `maison setup AGENT [--dry-run] [--yes] [--no-input] [--json]`: show the change to the agent's config, ask, make it. */
async function agentCommand(argv: string[], io: Io): Promise<number> {
  const [agent, ...rest] = argv as [string, ...string[]];
  const flags = new Set<string>();
  for (const f of rest) {
    if (f === "--help" || f === "-h") {
      io.out(agentHelp(AGENTS));
      return EXIT.ok;
    }
    if (!["--dry-run", "--yes", "-y", "--no-input", "--json"].includes(f)) {
      const guess = didYouMean(f.replace(/^-+/, ""), ["dry-run", "yes", "no-input", "json"]);
      io.say(`maison setup ${agent}: there is no option ${f}. maison setup ${agent} --help lists the options.${guess ? `\nDid you mean: --${guess}` : ""}`);
      return EXIT.usage;
    }
    flags.add(f === "-y" ? "--yes" : f);
  }
  const json = flags.has("--json");
  const fail = (msg: string, code: number) => {
    if (json) io.out(JSON.stringify({ ok: false, exit: code, error: msg }));
    io.say(`maison setup ${agent}: ${msg}`);
    return code;
  };
  let plan: AgentPlan;
  try {
    const app = (await findApps(io.apps, io.probe.which)).find((x) => x.id === agent);
    plan = planAgent(agent, app ? appPlan(app, io) : { home: io.home });
  } catch (e) {
    return fail((e as Error).message, EXIT.failed);
  }
  const summary = { agent, program: plan.program, changes: plan.changes.map((c) => ("argv" in c ? { run: c.argv } : { file: c.file, create: c.before === null, lines: lineChanges(c.before, c.after) })) };
  const nothing = plan.changes.every((c) => !("argv" in c) && c.before === c.after);
  io.say(describePlan(plan));
  if (flags.has("--dry-run") || nothing) {
    if (json) io.out(JSON.stringify({ ok: true, exit: EXIT.ok, ...summary, changed: false }));
    return EXIT.ok;
  }
  if (!flags.has("--yes")) {
    const ask = json || flags.has("--no-input") ? undefined : io.ask;
    if (!ask) return fail(`setup changes ${plan.program}'s config only after you agree, and ${flags.has("--no-input") || json ? "--no-input or --json is set" : "there is no terminal to ask"}. Pass --yes to make the change, or --dry-run to only see it.`, EXIT.usage);
    if (!/^y/i.test((await ask(`Make this change to ${plan.program}'s config? [y/N] `)).trim())) {
      io.say("Nothing changed.");
      return EXIT.ok;
    }
  }
  try {
    io.say(applyAgent(plan, { run: io.agentRun }));
  } catch (e) {
    return fail((e as Error).message, EXIT.failed);
  }
  if (json) io.out(JSON.stringify({ ok: true, exit: EXIT.ok, ...summary, changed: true }));
  return EXIT.ok;
}
