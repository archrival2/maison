// What `maison setup` does, from looking for a pool to a machine that runs jobs, without how it is shown. The browser
// (setup-web.ts) and the terminal (setup-text.ts) both show `view` and call `actions`, so they ask the same things and
// do the same work. The work is setup.ts's own steps, passed in.
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { NameRefused, askToLogin, askToPair, lanAddresses, loadConfigFile, PinMismatch, pollLogin, pollPairing, spkiPin, trustCoordinatorCa, verifiableUrl, type PairingAnswer } from "@maison/shared";
import * as folders from "../../../scripts/folders.mjs";
// @ts-expect-error the dashboard's own words for tools: a browser file, without types
import { formatCaps } from "../../coordinator/static/model.js";
import type { Io } from "./setup.js";
import { listDisks, machineWord, suggestedDisk, type Disk } from "./setup-disks.js";
import { certutilInstall, type Prereq } from "./setup-prereqs.js";
import { appForm, applyAgent, type AgentPlan, type FoundApp } from "./setup-agent.js";
import { addressesFor, askerOf, asUser, machineName, saveJoined, saveUserKey, saveWorker, userKey, workerFile, type FoundPool } from "./setup-join.js";
import { Declined, NotStarted, Refusal } from "./setup-admin.js";
import { setupExtras, type HelperIo } from "./setup-extras.js";
import type { Check, Plain } from "./doctor.js";
import type { projectsOf } from "./setup-projects.js";
import { versionsOnce, type Versions } from "./changes.js";
import type { Indicator } from "./setup-indicator.js";
import { browsersTrust, poolCa, trustInBrowsers, type TrustIo, type TrustResult } from "./setup-trust.js";

export type SetupRole = "worker" | "coordinator" | "both";
/** What a computer is to its pool, on its page. A client has this user's key for a pool, runs nothing and only sends jobs. */
export type PageRole = SetupRole | "client";

/** setup.ts's steps, as this flow uses them. Each throws an Error whose message says what went wrong. */
export interface SetupSteps {
  prereqs: () => Prereq[];
  /** The address of a coordinator on this network. */
  discover: () => Promise<string | undefined>;
  folders: (role: SetupRole, data: string, io: Io) => Promise<string>;
  service: (role: SetupRole, data: string, port: number | undefined, io: Io, password?: string) => Promise<void>;
  /** The pool at an address, with the certificate it will be held to. Throws when none answers. */
  pool: (url: string) => Promise<FoundPool>;
  /**
   * Windows: with --with-password, the password Maison runs with, asked for in a window of Windows' own, or in the terminal (it calls
   * `inTerminal` first), and tried at once: `wrong` is called before it is asked for again. null: the person cancelled.
   * undefined: none is needed.
   */
  password?: (inTerminal: () => void, wrong: () => void) => Promise<string | null | undefined>;
  serviceActive: (role: "coordinator" | "worker") => boolean;
  /** Makes a new pool's settings and certificate, before its service starts, so that browsers can be told to trust it. */
  prepare?: (data: string, port: number | undefined) => Promise<void>;
  /** This machine's browsers, to trust the pool with; without it setup leaves them alone. */
  trust?: TrustIo;
  /** The desktop indicator; left out where there is no desktop to show it on. */
  indicator?: { here: () => Promise<Indicator | undefined>; on: () => Promise<string | undefined>; off?: () => Promise<unknown> };
  /** The AI apps on this machine: which are here, what connecting one changes, and whether it is connected. */
  apps?: { find: () => Promise<FoundApp[]>; plan: (app: FoundApp, remove?: boolean) => AgentPlan; state: (app: FoundApp) => "yes" | "partly" | "no" };
  /** The per-user helper, for what Maison may do as this user; without it setup doesn't offer that. */
  helper?: HelperIo;
  /** Moves this machine's builds, clones and caches to another folder. Throws, with everything put back, when it can't. */
  move?: (data: string, to: string, io: Io) => Promise<void>;
  /** Takes this machine out of its pool; its files stay. */
  leave?: (data: string, io: Io) => Promise<void>;
  /** Takes Maison's services and files off this machine. With other files in its folders, says so and changes nothing. */
  remove?: (data: string, role: PageRole, io: Io) => Promise<string | undefined>;
  /** The projects that tell coding agents to use the pool. */
  projects?: ReturnType<typeof projectsOf>;
  /** What maison doctor finds: this machine's checks, or the pool's on one that only sends jobs (`sends`). */
  health?: (data: string, sends: boolean) => Promise<Check[]>;
  /** Writes the file for a bug report, and returns its path. */
  report?: (data: string) => Promise<string>;
  /** This version and the one it replaced; the installed release's unless a test gives another. */
  versions?: () => Versions | undefined;
  /** Runs a prerequisite's installer; true when it succeeded (tests pass a stand-in). */
  install?: (argv: string[]) => Promise<boolean>;
}

export interface FlowOptions {
  /** The data folder to offer. */
  data: string;
  /** The port a new pool tries first. */
  firstPort?: number;
  /** How often it asks the pool whether this machine was approved. */
  askMs?: number;
}

export type SetupResult = { role: PageRole; data: string; dashboard?: string; removed?: true };

interface Progress {
  id: "files" | "password" | "trust" | "coordinator" | "worker";
  label: string;
  done: string;
  detail?: string;
  /** skipped: it is over and didn't happen, and setup goes on without it. */
  state: "next" | "now" | "done" | "skipped";
}

type Phase = "looking" | "needs" | "welcome" | "already" | "working" | "waiting" | "approved" | "refused" | "ready" | "failed" | "removed";

/** When this machine takes jobs: the page's words for worker.json's placement. */
const MODES = { any: undefined, asked: "on-request", paused: "paused" } as const;
type Mode = keyof typeof MODES;
/** How long nobody must have used the computer, when jobs wait for that: what the dashboard sets too. */
const IN_USE_MINUTES = 10;
const PREREQ_NAMES: Record<Prereq["name"], string> = { node: "Node 24", git: "git" };

const TOOL_NAMES: Record<string, string> = { dotnet: ".NET", node: "Node", go: "Go", rust: "Rust", python: "Python", blender: "Blender", ffmpeg: "FFmpeg", godot: "Godot", xcode: "Xcode" };

/** How long the pool keeps a one-time sign-in link. */
const SIGN_IN_MINUTES = 5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function freeSpace(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 1000 ? `${(gb / 1024).toFixed(1)} TB free` : `${gb < 10 ? gb.toFixed(1) : Math.round(gb)} GB free`;
}
/** "a", "a and b", "a, b and c" */
const listed = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

export { Refusal };

const configOf = (data: string, role: "coordinator" | "worker") => (loadConfigFile(path.join(data, "config", `${role}.json`), role).data ?? undefined) as Record<string, any> | undefined;

/** This machine's own coordinator, asked as its administrator (with the key in its config file). */
export function ownPool(data: string) {
  const cfg = configOf(data, "coordinator");
  const port = Number(cfg?.port ?? 7878);
  const caFile = path.join(data, "config", "tls", "ca.crt");
  let base: string | undefined;
  const address = async () => {
    if (base) return base;
    if (!cfg?.tls || !fs.existsSync(caFile)) return (base = `http://127.0.0.1:${port}`);
    const ca = fs.readFileSync(caFile, "utf8");
    trustCoordinatorCa(ca);
    return (base = (await verifiableUrl(`https://127.0.0.1:${port}`, { coordinatorCa: ca, coordinatorPin: spkiPin(ca) })).replace(/\/+$/, ""));
  };
  const call = async (method: string, p: string): Promise<any> => {
    const r = await fetch(`${await address()}${p}`, { method, headers: { authorization: `Bearer ${cfg?.clientToken ?? ""}`, "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`the pool answered ${r.status}`);
    return r.json();
  };
  return {
    call,
    hasOwner: async () => ((await call("GET", "/api/keys")).keys as { scopes: string[]; revokedAt?: unknown }[]).some((k) => !k.revokedAt && k.scopes.includes("owner")),
  };
}

/** The name of the machine a pool runs on, for people: from its certificate's names, else its address. */
async function poolName(url: string): Promise<string> {
  const host = new URL(url).hostname;
  try {
    const { names } = (await (await fetch(`${url.replace(/^https:/, "http:").replace(/\/+$/, "")}/api/ca`, { signal: AbortSignal.timeout(2000) })).json()) as { names?: unknown };
    const own = Array.isArray(names) ? names.find((n): n is string => typeof n === "string" && /^[a-z0-9-]{1,63}$/i.test(n) && !/^\d+$/.test(n)) : undefined;
    return own ?? host;
  } catch {
    return host;
  }
}

/** Where the pool says its dashboard is, by name; else the address this machine reached it at. */
function dashboardAt(approveAt: string, pool: FoundPool): string {
  try {
    const u = new URL(approveAt);
    return pool.pin ? `https://${u.host}` : u.origin;
  } catch {
    return pool.url;
  }
}

/**
 * `url` with an address instead of its name, when the name can't be looked up here: `host`, or this machine's own
 * network address when the pool runs here.
 */
async function openable(url: string, host = lanAddresses().find((a) => a.family === "IPv4")?.address): Promise<string> {
  const u = new URL(url);
  try {
    await dns.lookup(u.hostname.replace(/^\[|\]$/g, ""));
  } catch {
    if (host) u.hostname = host;
  }
  return u.toString();
}

/**
 * The dashboard's address, which signs the browser that opens it in: the owner's one-time setup link while the pool
 * has no owner, a one-time sign-in link after that.
 */
export async function dashboardLink(data: string, io: Pick<Io, "program">): Promise<{ url: string; claims: boolean; minutes: number }> {
  const pool = ownPool(data);
  if (await pool.hasOwner()) return { url: await openable((await pool.call("POST", "/api/signin-links")).url), claims: false, minutes: SIGN_IN_MINUTES };
  const file = path.join(data, "config", "setup-link.txt");
  const [link, note] = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : [];
  const until = Date.parse(/valid until (\S+);/.exec(note ?? "")?.[1] ?? "");
  if (link && until > Date.now() + 60_000) return { url: await openable(link), claims: true, minutes: Math.floor((until - Date.now()) / 60_000) };
  const r = await io.program("coordinator", ["reset-owner"], { data });
  const fresh = r.stdout.trim().split("\n").pop();
  if (r.status !== 0 || !fresh) throw new Error(`the pool couldn't make a sign-in link: ${r.stderr.trim().split("\n").pop()}`);
  return { url: await openable(fresh), claims: true, minutes: 30 };
}

const answers = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => (s.destroy(), resolve(ok));
    s.setTimeout(1000, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });

/** A port for a new pool: 7878, or the next free one when another program has it. Another Maison there is refused. */
export async function freePoolPort(word: string, first = 7878): Promise<number> {
  for (let port = first; port < first + 20; port++) {
    if (!(await answers(port))) return port;
    const health = (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })
      .then((r) => r.json())
      .catch(() => undefined)) as { ok?: boolean } | undefined;
    if (health?.ok === true) throw new Refusal(`Another Maison pool is already running on this ${word}, from another folder or user account. Stop it first.`);
  }
  throw new Refusal(`No free port on this ${word}. Maison tried ports ${first} to ${first + 19}.`);
}

/** One run of setup on this machine. */
export function setupFlow(io: Io, steps: SetupSteps, o: FlowOptions) {
  const platform = io.probe.platform;
  const word = machineWord(platform);
  const host = os.hostname().replace(/\.local$/, "").split(".")[0]!;
  const roleAt = (data: string): SetupRole | undefined => {
    const co = fs.existsSync(path.join(data, "config", "coordinator.json"));
    const wcfg = configOf(data, "worker");
    // A worker that asked to join and has no key yet isn't set up.
    const w = !!wcfg && !(wcfg.pairingSecret && !wcfg.enrollmentToken);
    return co && w ? "both" : co ? "coordinator" : w ? "worker" : undefined;
  };

  let phase: Phase = "looking";
  let found: { url: string; name: string } | undefined;
  /** The pool this machine is asking to join. `silent`: it stopped answering. */
  let joining: { pool: FoundPool; poolName: string; name: string; id: string; secret: string; code: string; at: string; silent: boolean; client: boolean; answer?: PairingAnswer } | undefined;
  let password: string | undefined;
  /** What "Try again" does. */
  let again: (() => Promise<void>) | undefined;
  let missing: Prereq[] = [];
  let installing: string | undefined;
  let disks: Disk[] = [];
  let progress: Progress[] = [];
  let failure: { title: string; text: string; details: string } | undefined;
  let ready: { role: PageRole; can: string; keepRunning?: string } | undefined;
  let role: PageRole | undefined;
  let data = o.data;
  /** The port a new pool gets when 7878 is taken. */
  let port: number | undefined;
  /** The AI apps found here. `fresh`: connected on this page, so the app has to be started again. */
  let apps: (FoundApp & { state: "yes" | "partly" | "no"; fresh?: boolean })[] = [];
  /** The move of this machine's files, while it goes on and until the next one. */
  let moving: { to: string; going: boolean; detail?: string; problem?: string } | undefined;
  /** This machine leaving its pool. */
  let leaving: { going: boolean; detail?: string; problem?: string } | undefined;
  /** Maison's data being deleted. */
  let removing: typeof leaving;
  /** Files are moving, or Maison is on its way out: nothing else may change them. */
  const changing = () => !!(moving?.going || leaving?.going || removing?.going);
  /** The last check of this machine, and the file for a bug report. */
  let health: { going: boolean; at?: number; problems: Plain[] } = { going: false, problems: [] };
  let report: { going: boolean; file?: string; problem?: string } = { going: false };
  /** Whether this user's browsers open the dashboard without a warning; undefined when that isn't known or can't be. */
  let trustAsked = false;
  let trust: { trusted: boolean; asking?: boolean; fresh?: boolean; problem?: string } | undefined;
  /** Asked once: the page that says what an update brought keeps saying it until it is closed. */
  let versions: Versions | null | undefined;
  /** The desktop indicator, once it was looked for. `fresh`: turned on here; `next` is what the person still does. */
  let indicator: (Indicator & { asking?: boolean; fresh?: boolean; next?: string; problem?: string }) | undefined;
  const log: string[] = [];
  const note = (s: string) => {
    log.push(s);
    try {
      if (fs.existsSync(path.join(data, "logs"))) fs.appendFileSync(path.join(data, "logs", "setup.log"), `${new Date().toISOString()} ${s}\n`, { mode: 0o600 });
    } catch {}
  };

  let claimed: (() => Promise<boolean>) | undefined;
  let leavingSince = 0;

  /** What is looked up beside a page that is already up. */
  let lookups: Promise<unknown> = Promise.resolve();
  const check = () => {
    try {
      look();
    } catch (e) {
      // A settings file with a mistake in it: the message names the file and the place.
      note((e as Error).message);
      failure = { title: "Maison can't read its settings", text: `${(e as Error).message}. Correct the file, then try again.`, details: "" };
      again = async () => check();
      phase = "failed";
    }
  };
  const look = () => {
    failure = undefined;
    missing = steps.prereqs().filter((p) => !p.ok);
    if (missing.length) phase = "needs";
    else if ((role = roleAt(data) ?? (userKey(io) ? "client" : undefined))) {
      phase = "already";
      lookups = Promise.all([lookAtTrust(), lookForIndicator(), lookForApps(), lookForExtras()]);
      const url = role === "worker" || role === "client" ? joinedAt()?.url : undefined;
      if (url) {
        if (role === "client") found = { url, name: new URL(url).hostname };
        void poolName(url).then((name) => (found = { url, name }), () => {});
      }
    } else phase = "welcome";
  };

  // ------------------------------------------------------------------------------------------ doing the work

  const mark = (id: Progress["id"], detail?: string) => {
    let before = true;
    for (const p of progress) {
      if (p.id === id) before = false;
      if (p.state !== "skipped") p.state = p.id === id ? "now" : before ? "done" : "next";
      p.detail = p.id === id ? detail : undefined;
    }
  };
  const working: Io = {
    ...io,
    ask: undefined,
    folderSay: note,
    say: (s) => {
      note(s);
      const tool = /still starting after .*: checking (\S+)/.exec(s)?.[1];
      const now = progress.find((p) => p.state === "now");
      if (tool && now?.id === "worker") now.detail = `Checking ${TOOL_NAMES[tool.split("-")[0]!] ?? tool}`;
    },
    progress: (stage) => stage === "permission" ? mark(role === "worker" ? "worker" : "coordinator", "Windows is asking for permission to start Maison with this PC. Choose Yes. If you don't see the window, look for a flashing shield on the taskbar.") : mark(stage, stage === "worker" ? "This can take a few minutes the first time." : undefined),
  };

  const filesStep = (): Progress => ({ id: "files", label: "Create the folder for Maison's files", done: "Folder created", state: "done" });
  const passwordStep = (): Progress[] => (platform === "win32" && steps.password ? [{ id: "password", label: "Enter your Windows password", done: "Password accepted", state: "next" }] : []);
  /** Asks for the Windows password, unless it has been given already. */
  const askPassword = async () => {
    if (password !== undefined || !passwordStep().length) return;
    const why = "You chose to run Maison with your password, so that its jobs can use shared folders and saved sign-ins.";
    mark("password", `Enter it in the window that Windows opened. It may be behind this one. ${why}`);
    const p = await steps.password!(
      () => mark("password", `Enter it in the terminal where you started setup. ${why}`),
      () => mark("password", "Incorrect password. Enter your Windows password, not your PIN. If you sign in with a Microsoft account, use that account's password."),
    );
    if (p === null) throw new Refusal("Setup was cancelled because no password was entered. Maison wasn't started.");
    password = p;
  };

  const lookAtTrust = async () => {
    const ca = steps.trust && poolCa(data);
    trust = ca ? { trusted: await browsersTrust(steps.trust!, data, ca) } : undefined;
  };
  const lookForIndicator = async () => {
    indicator = await steps.indicator?.here().catch((e) => (note(`looking for the indicator: ${(e as Error).message}`), undefined));
  };
  const lookForApps = async () => {
    if (!steps.apps) return;
    try {
      const here = await steps.apps.find();
      apps = here.map((a) => {
        const state = steps.apps!.state(a);
        return { ...a, state, fresh: state === "yes" && !!apps.find((x) => x.id === a.id)?.fresh };
      });
    } catch (e) {
      note(`looking for AI apps: ${(e as Error).message}`);
    }
  };
  const TRUST: Partial<Record<TrustResult, string>> = {
    failed: `The certificate couldn't be added. Details: ${path.join(data, "logs", "setup.log")}`,
    "no-certutil": "certutil isn't installed yet.",
  };
  /** The step of a run that has this user's browsers trust the pool. The system asks the person, who may say no. */
  const trustStep = async () => {
    const step = progress.find((p) => p.id === "trust");
    const ca = steps.trust && poolCa(data);
    if (!step || !ca) return void (progress = progress.filter((p) => p !== step));
    trust = { trusted: await browsersTrust(steps.trust!, data, ca) };
    // Asked once: trying again after another step failed doesn't bring the system's question back.
    if (!trust.trusted && !trustAsked) {
      trustAsked = true;
      const why = `This removes the "not secure" warning in this ${word}'s browsers.`;
      if (platform === "darwin") step.label = "Enter your Mac's password";
      if (platform === "win32") step.label = "Confirm the pool's certificate";
      mark("trust", platform === "darwin" ? `${why} Maison works without it.` : platform === "win32" ? `Choose Yes in the Windows certificate window. It may be behind this one. ${why} Maison works without it.` : undefined);
      const trusted = (await trustInBrowsers(steps.trust!, data, ca, note)) === "trusted";
      trust = { trusted, fresh: trusted };
    }
    if (!trust.trusted) (step.state = "skipped"), (step.label = "Certificate not added. Browsers will show a warning");
  };

  const run = async (r: SetupRole) => {
    role = r;
    health = { going: false, problems: [] }; // it was about what this repairs
    again = () => run(r);
    failure = undefined;
    log.length = 0; // what a failure page shows is this attempt's
    progress = [
      filesStep(),
      ...passwordStep(),
      ...(steps.trust ? [{ id: "trust", label: `Trust the pool's certificate in this ${word}'s browsers`, done: `Browsers on this ${word} trust the pool`, state: "next" } as Progress] : []),
      ...(r === "worker" ? [] : [{ id: "coordinator", label: platform === "win32" ? "Start Maison, and set it to start with this PC" : "Start Maison, and set it to start when you sign in", done: "Maison is running", state: "next" } as Progress]),
      ...(r === "coordinator" ? [] : [{ id: "worker", label: "Check for installed tools", done: "Tools checked", state: "next" } as Progress]),
    ];
    phase = "working";
    try {
      await askPassword();
      if (r !== "worker") await steps.prepare?.(data, port);
      await trustStep();
      await steps.service(r, data, port, working, password);
      password = undefined;
      for (const p of progress) (p.state = p.state === "skipped" ? "skipped" : "done"), (p.detail = undefined);
      await extras?.start().catch((e) => note(`starting the helper: ${(e as Error).message}`));
      await Promise.all([lookForIndicator(), lookForApps(), lookForExtras()]);
      ready = { role: r, can: canDo(r, await capabilities(r)), keepRunning: lingerCommand() };
      phase = "ready";
    } catch (e) {
      const at = progress.find((p) => p.state === "now")?.id;
      password = undefined; // it may be the reason: ask again
      const message = (e as Error).message;
      note(message);
      // For a password that couldn't be tried before: Windows' numbers for it, in every language.
      const refused = platform === "win32" && log.some((l) => /8007052E|\b1326\b/i.test(l));
      failure = {
        title: at === "worker" && r !== "worker" ? `This ${word} can't run jobs yet` : "Maison didn't start",
        text:
          e instanceof Refusal || e instanceof Declined
            ? message
            : refused
              ? "Windows didn't accept the password. Enter your Windows password, not your PIN. If you sign in with a Microsoft account, use that account's password."
              : r === "worker"
                ? `This ${word} is in your pool, but Maison didn't start on it.`
                : at === "worker"
                  ? `Your pool is running, but the service that runs jobs on this ${word} didn't start.`
                  : "The files are installed, but Maison's services didn't start.",
        details: e instanceof Refusal || e instanceof Declined ? "" : [...log.slice(-15)].join("\n"),
      };
      phase = "failed";
    }
  };

  /** Runs jobs, and so has a service, extras and settings of its own. */
  const runsJobs = () => role === "worker" || role === "both";
  /** The address and certificate of the pool this machine joined. */
  const joinedAt = (): { url?: string; pin?: string } | undefined => {
    if (role === "client") return ((k) => k && { url: k.url, pin: k.coordinatorPin })(userKey(io));
    const w = configOf(data, "worker");
    return w && { url: w.coordinatorUrl, pin: w.coordinatorPin };
  };
  /** What answers at the address of the pool this machine joined, if it is that pool. */
  const samePool = async () => {
    const w = joinedAt();
    const pool = await steps.pool(String(w?.url));
    if (w?.pin && pool.pin !== w.pin) throw new Refusal("The pool's certificate doesn't match the pool this machine joined. Nothing was changed.");
    return pool;
  };

  /** The pool this machine joined, asked as its user; undefined without a key of the user's for it. */
  const joinedPool = () => {
    const w = joinedAt();
    const k = userKey(io);
    if (!w || !k || k.coordinatorPin !== w.pin) return undefined;
    const pool = samePool();
    pool.catch(() => {});
    return { call: async (method: "GET" | "POST", p: string) => asUser(await pool, k.token, method, p), host: async () => new URL((await pool).base).hostname };
  };

  /**
   * Ask the pool to let this machine in, show the code, and wait. The pool's owner approves it on the dashboard; then
   * the person here says that the dashboard showed this code (or a program posing as the pool could say yes itself).
   * `client`: only for a key that this user sends jobs with.
   */
  const askToJoin = async (pool: FoundPool, name: string, client: boolean): Promise<void> => {
    role = client ? "client" : "worker";
    again = () => askToJoin(pool, name, client);
    failure = undefined;
    joining = undefined;
    log.length = 0;
    progress = [...(client ? [] : [filesStep(), ...passwordStep()]), { id: "coordinator", label: "Send a request to join", done: "Request sent", state: "next" }];
    phase = "working";
    try {
      if (!client) await askPassword();
      mark("coordinator");
      const mine = userKey(io);
      const known = !!mine && mine.coordinatorPin === pool.pin;
      // A key for this user as well, unless there is one for this pool from before.
      const r = client ? await askForKey(pool, name, known && !!pool.pin) : await askToPair(pool, { ...askerOf(name), cli: !known });
      if (!r.ok) {
        note(`asking ${pool.base} to join: ${r.status} ${r.error}`);
        throw new Refusal(
          r.status === 429 || r.status === 503
            ? "The pool has too many requests waiting. Approve or deny them on the dashboard, then try again."
            : /older Maison/.test(r.error)
              ? "The pool runs an older version of Maison. Update it, then try again."
              : `The pool refused the request${r.error ? `: ${r.error}` : ""}.`,
        );
      }
      // The first poll shows the pool this machine's secret, and so gives the dashboard its code.
      if (!client) await pollPairing(pool, r.id, r.secret, true); // askToLogin did
      const me = (joining = { pool, poolName: found?.name ?? new URL(pool.url).hostname, name, id: r.id, secret: r.secret, code: r.code, at: dashboardAt(r.approveAt, pool), silent: false, client });
      phase = "waiting";
      note(`${name} asked ${pool.base} to join, with the code ${r.code}`);
      void waitForYes(me).catch((e) => note(String(e)));
    } catch (e) {
      note((e as Error).message);
      failure = {
        title: `This ${word} hasn't joined`,
        text: e instanceof Refusal ? e.message : `${found?.name ?? "The pool"} stopped responding. Check that it's on, then try again.`,
        details: e instanceof Refusal ? "" : log.slice(-15).join("\n"),
      };
      phase = "failed";
    }
  };
  /** askToLogin, with a refusal as askToPair gives it. */
  const askForKey = (pool: FoundPool, name: string, known: boolean) =>
    askToLogin(pool, name, known).then(
      (r) => ({ ok: true as const, ...r }),
      (e: Error & { status?: number; reason?: string }) => {
        if (e.status === undefined && !/older Maison/.test(e.message)) throw e;
        return { ok: false as const, status: e.status ?? 0, error: e.reason ?? e.message };
      },
    );
  const waitForYes = async (me: NonNullable<typeof joining>) => {
    while (joining === me && phase === "waiting") {
      await sleep(o.askMs ?? 3000);
      const a = await (me.client ? pollLogin(me.pool, me.id, me.secret) : pollPairing(me.pool, me.id, me.secret, true)).catch(() => undefined);
      if (joining !== me || phase !== "waiting") return;
      me.silent = !a;
      // The pool gives a user's key once, so it is held here until the person says that the codes matched.
      if (a?.state === "approved") (me.answer = a), (phase = "approved");
      else if (a?.state === "denied") refuse("The request was denied on the dashboard.");
      // The pool restarted, or a day went by: ask again, with a new code.
      else if (a?.state === "unknown") return askToJoin(me.pool, me.name, me.client);
    }
  };
  const refuse = (text: string) => {
    joining = undefined;
    failure = { title: `This ${word} hasn't joined`, text, details: "" };
    phase = "refused";
  };

  /** What this machine can build, as its worker told the pool; the page puts it in words. */
  const capabilities = async (r: SetupRole): Promise<unknown[]> => {
    if (r === "coordinator") return [];
    try {
      const id = configOf(data, "worker")?.workerId;
      const pool = r === "worker" ? joinedPool() : ownPool(data);
      return (await pool?.call("GET", `/api/workers/${encodeURIComponent(id)}`))?.capabilities ?? [];
    } catch (e) {
      note(`couldn't read this machine's tools from the pool: ${(e as Error).message}`);
      return [];
    }
  };

  const canDo = (r: SetupRole, capabilities: unknown[]): string => {
    if (r === "coordinator") return "Add a machine to start running jobs.";
    const tools = (formatCaps(capabilities) as string).split("; ").filter(Boolean);
    return tools.length ? `This ${word} can run ${listed(tools)} jobs.` : `This ${word} is ready to run jobs.`;
  };

  /** Linux stops a user's services at sign-out unless the user may "linger", which only an administrator can allow. */
  const lingerCommand = () => {
    if (platform !== "linux") return undefined;
    const user = os.userInfo().username;
    return fs.existsSync(path.join("/var/lib/systemd/linger", user)) ? undefined : `sudo loginctl enable-linger ${user}`;
  };

  /** The folder a person typed, or a refusal in words. */
  const typedFolder = (v: unknown, none = "Enter a folder, or choose a disk."): string => {
    const t = typeof v === "string" ? v.trim().replace(/^["']|["']$/g, "") : "";
    if (!t) throw new Refusal(none);
    if (!/^~([\\/]|$)/.test(t) && !path.isAbsolute(t)) throw new Refusal(`Enter the full path, such as ${path.join(os.homedir(), "Maison")}.`);
    return folders.absolute(t);
  };

  /** Why a folder that folders.problem() refuses can't be used, for the page. */
  const folderRefusal = (folder: string): string => {
    const vol = platform === "darwin" && /^\/Volumes\/([^/]+)/.exec(folder);
    if (vol && !fs.existsSync(vol[0])) return `The disk ${vol[1]} isn't connected. Connect it, or choose another location.`;
    if (!fs.statSync(folder).isDirectory()) return `${folder} is a file. Choose a folder.`;
    return `${folder} already contains other files. Choose a new folder, such as ${path.join(folder, "Maison")}.`;
  };

  const installs =
    steps.install ??
    ((argv: string[]) =>
      new Promise<boolean>((resolve) => {
        // On the terminal, so sudo can ask for the password there.
        const c = spawn(argv[0]!, argv.slice(1), { stdio: "inherit" });
        c.on("error", () => resolve(false));
        c.on("close", (code) => resolve(code === 0));
      }));

  /** Linux: how to install certutil, when it's missing and this system's package manager has it. */
  const needsCertutil = () => (platform === "linux" && steps.trust && !steps.trust.which("certutil") ? certutilInstall(io.probe) : undefined);

  const settled = () => phase === "ready" || phase === "already";
  /** What Maison may do here as this user (setup-extras.ts). It goes with a machine that runs jobs. */
  const extras =
    steps.helper &&
    setupExtras({
      helper: steps.helper,
      word,
      note,
      data: () => data,
      pool: samePool,
      poolName: () => (role === "worker" ? (found?.name ?? "The pool") : "The pool"),
      dashboardAt,
      approve: () => (role === "both" ? (id) => ownPool(data).call("POST", `/api/pairing/${encodeURIComponent(id)}/approve`) : undefined),
      call: () => (role === "both" ? ownPool(data).call : joinedPool()?.call),
      askMs: o.askMs,
    });
  const lookForExtras = async () => void (runsJobs() && (await extras?.find().catch((e) => note(`looking at the helper: ${(e as Error).message}`))));
  /** Where this machine's builds, clones and caches are. */
  const workFolder = () => folders.recordedWork(data) ?? data;
  /** Setup's own words go to the log, and Windows' question for permission to `detail`. */
  const quietly = (at: { detail?: string }): Io => ({
    ...working,
    progress: (stage) => void (at.detail = stage === "permission" ? "Windows is asking for permission. Choose Yes. If you don't see the window, look for a flashing shield on the taskbar." : undefined),
  });
  /** Where to read more; a computer that only sends jobs has no log. */
  const logged = () => `Details: ${role === "client" || !fs.existsSync(data) ? log.at(-1) : path.join(data, "logs", "setup.log")}`;

  const canLeave = () => phase === "already" && !!steps.leave && (role === "worker" || role === "client");
  /** A computer that only sends jobs has files here if it ran jobs before. */
  const canRemove = () => phase === "already" && !!steps.remove && !!role && (role !== "client" || folders.maisonOwn(data, "data"));
  const ending = (x: typeof leaving) => (x ? { going: x.going, detail: x.detail ?? null, problem: x.problem ?? null } : null);
  const disconnectApps = () => {
    for (const a of apps.filter((x) => x.state !== "no")) {
      try {
        note(applyAgent(steps.apps!.plan(a, true), { run: io.agentRun, remove: true }));
      } catch (e) {
        note(`disconnecting ${a.name}: ${(e as Error).message}`);
      }
    }
  };

  /** This machine's settings, for its page. */
  const machineView = () => {
    if (phase !== "already" || !runsJobs()) return null;
    const w = workerFile(data);
    const free = folders.freeAt(workFolder());
    const jobs = Number(w.maxConcurrentJobs ?? Math.max(1, Math.floor(os.cpus().length / 4)));
    return {
      mode: (Object.keys(MODES) as Mode[]).find((m) => MODES[m] === w.placement) ?? "any",
      jobs,
      most: Math.max(jobs, os.cpus().length),
      /** Whether renders and encodes wait while someone uses this machine. */
      wait: !!w.backOff?.inUseMin,
      free: free === undefined ? "" : freeSpace(free),
      files: workFolder(),
      moving: moving ? { to: moving.to, going: moving.going, detail: moving.detail ?? null, problem: moving.problem ?? null } : null,
      canMove: !!steps.move,
    };
  };

  /** A usable folder from what the page sent, or a refusal in words. */
  const chosenFolder = (v: unknown): string => {
    const folder = typedFolder(v);
    if (folders.problem(folder, "data")) throw new Refusal(folderRefusal(folder));
    return folder;
  };
  /** Makes the data folder, and says it for the page when that fails. */
  const makeFolder = async (r: SetupRole, folder: string) => {
    try {
      data = await steps.folders(r, folder, working);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ENOENT") throw new Refusal(`Maison can't create a folder at ${folder}. Choose a location you can write to.`);
      throw new Refusal((e as Error).message);
    }
  };

  const actions: Record<string, (b: Record<string, unknown>) => Promise<unknown>> = {
    "/api/check": async () => check(),
    "/api/install": async (b) => {
      const p = missing.find((x) => x.name === b.name);
      if (!p?.install || installing) return;
      installing = p.name;
      void installs(p.install)
        .then((ok) => {
          installing = undefined;
          check();
          const still = missing.find((x) => x.name === p.name);
          if (!ok && still) failure = { title: "", text: `${PREREQ_NAMES[p.name]} couldn't be installed. ${io.ask ? "See the terminal for details." : `For details, run this in a terminal: ${p.install!.join(" ")}`}`, details: "" };
        })
        .catch((e) => note(String(e)));
      failure = undefined;
    },
    "/api/start": async (b) => {
      if (phase !== "welcome" && phase !== "failed") return;
      const folder = chosenFolder(b.folder);
      const r: SetupRole = b.jobs === false ? "coordinator" : "both";
      // The page asks once; a second click must not start it twice.
      phase = "working";
      try {
        const free = roleAt(folder) || steps.serviceActive("coordinator") ? 7878 : await freePoolPort(word, o.firstPort);
        port = free === 7878 ? undefined : free;
        await makeFolder(r, folder);
        void run(r);
      } catch (e) {
        phase = "welcome";
        throw e;
      }
    },
    "/api/retry": async () => {
      if (phase === "failed" || phase === "refused") void again?.();
    },
    "/api/repair": async () => {
      if (phase === "already" && role && role !== "client" && !changing()) void run(role);
    },
    // The pool at an address the person typed.
    "/api/find": async (b) => {
      if (phase !== "welcome") return;
      const typed = String(b.address ?? "").trim();
      const urls = addressesFor(typed);
      if (!urls.length) throw new Refusal("Enter the name of the machine that runs the pool, such as mac-mini, or its address.");
      for (const url of urls) {
        try {
          const pool = await steps.pool(url);
          found = { url: pool.url, name: await poolName(pool.base) };
          return;
        } catch (e) {
          note(`${url}: ${(e as Error).message}`);
          if (e instanceof NameRefused) throw new Refusal(e.message);
        }
      }
      throw new Refusal(`No Maison pool found at ${typed}. Check the name, and that the machine is on and connected to this network.`);
    },
    "/api/join": async (b) => {
      if (phase !== "welcome" || !found) return;
      const client = b.jobs === false;
      const folder = client ? data : chosenFolder(b.folder);
      phase = "working";
      try {
        const pool = await steps.pool(found.url).catch((e) => {
          note((e as Error).message);
          throw new Refusal(`${found!.name} stopped responding. Check that it's on, then try again.`);
        });
        if (!client) await makeFolder("worker", folder);
        void askToJoin(pool, machineName(data), client);
      } catch (e) {
        phase = "welcome";
        throw e;
      }
    },
    // The person here, once the pool said yes: whether its dashboard showed this machine's code.
    "/api/confirm": async (b) => {
      const me = joining;
      if (phase !== "approved" || !me) return;
      if (b.same !== true) return refuse(`Setup stopped, and nothing from that pool runs on this ${word}. If you didn't approve the request yourself, another device may be posing as your pool. Check the pool's address before you try again.`);
      if (me.client) {
        saveUserKey(io, me.pool, me.answer!.key!);
        joining = undefined;
        phase = "working";
        await Promise.all([lookForIndicator(), lookForApps()]);
        ready = { role: "client", can: `This ${word} can send jobs to your pool.` };
        return void (phase = "ready");
      }
      const answer = await pollPairing(me.pool, me.id, me.secret).catch((e) => {
        if (e instanceof PinMismatch) return undefined;
        throw new Refusal(`${me.poolName} isn't responding. Check that it's on, then try again.`);
      });
      if (!answer) return refuse("Setup stopped because the pool's certificate changed while this machine was joining.");
      if (answer.state !== "approved" || !answer.key) return void askToJoin(me.pool, me.name, false);
      saveJoined(data, me.pool, me.name, answer);
      if (answer.cliKey) saveUserKey(io, me.pool, answer.cliKey);
      joining = undefined;
      void run("worker");
    },
    "/api/back": async () => {
      if (phase !== "waiting" && phase !== "refused" && !(phase === "welcome" && userKey(io))) return;
      joining = undefined;
      check();
    },
    // From only sending jobs to running them: joining the same pool, or another.
    "/api/run-jobs": async () => {
      if (phase !== "already" || role !== "client") return;
      role = undefined;
      disks = listDisks(io, data);
      phase = "welcome";
    },
    // Looks again, for an app installed or removed since.
    "/api/apps": async () => void (settled() && (await lookForApps())),
    // One app, or with `all` every one that isn't connected yet.
    "/api/connect": async (b) => {
      const wanted = settled() ? apps.filter((a) => (b.all === true ? a.state !== "yes" : a.id === b.agent)) : [];
      if (!wanted.length && b.all !== true) throw new Refusal("That app is no longer installed.");
      const failed: FoundApp[] = [];
      for (const a of wanted) {
        try {
          note(applyAgent(steps.apps!.plan(a), { run: io.agentRun }));
          (a.state = "yes"), (a.fresh = true);
        } catch (e) {
          note((e as Error).message);
          failed.push(a);
        }
      }
      if (failed.length) throw new Refusal(`${listed(failed.map((a) => a.name))} couldn't be connected. To see what would change, run maison setup ${failed[0]!.id} in a terminal.`);
    },
    "/api/disconnect": async (b) => {
      const a = settled() ? apps.find((x) => x.id === b.agent) : undefined;
      if (!a) throw new Refusal("That app is no longer installed.");
      try {
        note(applyAgent(steps.apps!.plan(a, true), { run: io.agentRun, remove: true }));
      } catch (e) {
        note((e as Error).message);
        throw new Refusal(`${a.name} couldn't be disconnected. ${logged()}`);
      }
      (a.state = steps.apps!.state(a)), (a.fresh = false);
      if (a.state !== "no") throw new Refusal(`${a.name} still has Maison in its settings. Remove it in the app.`);
    },
    // When this machine takes jobs, how many, and whether they wait for the person at it. The running service reads its file again within seconds.
    "/api/machine": async (b) => {
      const now = machineView();
      if (!now || leaving?.going || removing?.going) return;
      const next = { ...workerFile(data) };
      if (typeof b.mode === "string" && Object.hasOwn(MODES, b.mode)) {
        const placement = MODES[b.mode as Mode];
        if (placement) next.placement = placement;
        else delete next.placement;
      }
      if (b.jobs !== undefined) {
        const jobs = Number(b.jobs);
        if (!Number.isInteger(jobs) || jobs < 1 || jobs > now.most) throw new Refusal(`Enter a number from 1 to ${now.most}.`);
        next.maxConcurrentJobs = jobs;
      }
      if (typeof b.wait === "boolean" && b.wait !== now.wait) {
        const { inUseMin: _, ...limits } = next.backOff ?? {};
        next.backOff = b.wait ? { ...limits, inUseMin: IN_USE_MINUTES } : limits;
      }
      saveWorker(data, next);
    },
    "/api/move": async (b) => {
      if (!machineView() || !steps.move || changing()) return;
      const to = chosenFolder(b.folder);
      if (path.resolve(to) === path.resolve(workFolder())) throw new Refusal("Maison's files are already in that folder.");
      const me = (moving = { to, going: true } as NonNullable<typeof moving>);
      void steps.move(data, to, quietly(me)).then(
        () => (moving = undefined),
        (e) => {
          note(`moving the files to ${to}: ${(e as Error).message}`);
          moving = { to, going: false, problem: e instanceof NotStarted ? "The files were moved, but Maison didn't restart. To start it, choose Repair in Health." : e instanceof Declined ? "Permission was denied, so nothing was moved." : /not enough space/.test((e as Error).message) ? "Not enough space on that disk. Nothing was moved." : `The files couldn't be moved and stay where they were. ${logged()}` };
        },
      );
    },
    "/api/leave": async () => {
      if (!canLeave() || changing()) return;
      const me = (leaving = { going: true } as NonNullable<typeof leaving>);
      void (async () => {
        await steps.leave!(data, quietly(me));
        disconnectApps();
        leaving = role = ready = trust = indicator = undefined;
        extras?.forget();
        apps = [];
        disks = listDisks(io, data);
        phase = "welcome";
      })().catch((e) => {
        note(`leaving the pool: ${(e as Error).message}`);
        leaving = { going: false, problem: e instanceof Declined ? "Permission was denied, so nothing changed." : `This ${word} couldn't leave the pool. ${logged()}` };
      });
    },
    // The page shows the folder and asks twice; the call names it, so that nothing else can be meant.
    "/api/remove": async (b) => {
      if (!canRemove() || changing()) return;
      if (b.folder !== data) throw new Refusal(`Maison's data is in ${data}. Nothing was deleted.`);
      const me = (removing = { going: true } as NonNullable<typeof removing>);
      void (async () => {
        const others = await steps.remove!(data, role!, quietly(me));
        if (others) return void (removing = { going: false, problem: `${others}, so nothing was deleted. Move them to another folder, then try again.` });
        disconnectApps();
        removing = undefined;
        phase = "removed";
      })().catch((e) => {
        note(`removing Maison's data: ${(e as Error).message}`);
        removing = { going: false, problem: e instanceof Declined ? "Permission was denied, so nothing was deleted." : `Maison's data couldn't be removed. ${logged()}` };
      });
    },
    "/api/projects": async (b) => {
      if (phase !== "already" || !steps.projects) return;
      if (b.remove === true) steps.projects.remove(String(b.folder));
      else steps.projects.add(typedFolder(b.folder, "Enter the project's folder."));
    },
    "/api/health": async () => {
      if (phase !== "already" || !steps.health || health.going) return;
      const me = (health = { ...health, going: true });
      void steps.health(data, role === "client").then(
        (checks) => checks.flatMap((c) => (c.status !== "ok" && c.plain ? [c.plain] : [])),
        (e) => (note(`checking this machine: ${(e as Error).message}`), [{ what: "The check couldn't finish.", fix: logged() }]),
      ).then((problems) => void (health === me && (health = { going: false, at: Date.now(), problems })));
    },
    "/api/report": async () => {
      if (phase !== "already" || !steps.report || report.going) return;
      report = { going: true };
      void steps.report(data).then(
        (file) => (report = { going: false, file }),
        (e) => {
          note(`saving the file for a bug report: ${(e as Error).message}`);
          report = { going: false, problem: `The file couldn't be saved. ${logged()}` };
        },
      );
    },
    // Asked for on its own, when the person said no before, or this machine was set up without it.
    "/api/trust": async () => {
      const ca = steps.trust && poolCa(data);
      if (!settled() || !ca || trust?.asking) return;
      trust = { trusted: false, asking: true };
      void (async () => {
        const install = needsCertutil();
        if (install) await installs(install);
        const r = await trustInBrowsers(steps.trust!, data, ca, note);
        trust = { trusted: r === "trusted", fresh: r === "trusted", problem: TRUST[r] };
      })().catch((e) => {
        note(String(e));
        trust = { trusted: false, problem: TRUST.failed };
      });
    },
    "/api/indicator": async (b) => {
      const off = b.on === false;
      if (!settled() || !indicator || indicator.on !== off || indicator.asking) return;
      const { where, install } = indicator;
      if (off) {
        if (!steps.indicator!.off) return;
        indicator = { ...indicator, asking: true, problem: undefined };
        return void steps.indicator!.off().then(
          () => (indicator = { where, on: false }),
          (e) => {
            note(`turning the indicator off: ${(e as Error).message}`);
            indicator = { where, on: true, problem: `The icon couldn't be turned off. ${logged()}` };
          },
        );
      }
      indicator = { ...indicator, asking: true, problem: undefined };
      void (async () => {
        if (install) await installs(install);
        const now = await steps.indicator!.here();
        if (now?.install) indicator = { ...now, problem: "The .NET 10 Desktop Runtime isn't installed yet." };
        else indicator = { where, on: true, fresh: true, next: await steps.indicator!.on() };
      })().catch((e) => {
        note(`turning the indicator on: ${(e as Error).message}`);
        indicator = { where, on: false, install, problem: `The icon couldn't be turned on. ${logged()}` };
      });
    },
    ...Object.fromEntries(Object.entries(extras?.actions ?? {}).map(([p, f]) => [p, async (b: Record<string, unknown>) => (settled() && runsJobs() && !leaving?.going && !removing?.going ? f(b) : undefined)])),
    "/api/dashboard": async () => {
      if (role === "worker" || role === "client") {
        const pool = joinedPool();
        const signIn = await pool?.call("POST", "/api/signin-links").catch((e) => note(`a sign-in link from the pool: ${(e as Error).message}`));
        const url = signIn?.url ? await openable(signIn.url, await pool!.host()) : String(joinedAt()?.url ?? "");
        if (!url) throw new Refusal("The pool's address is unknown. Open the dashboard on the machine that runs the pool.");
        leavingSince ||= Date.now();
        claimed = async () => true;
        return { url: url.replace(/^http:/, "https:"), minutes: signIn?.url ? SIGN_IN_MINUTES : null };
      }
      try {
        const l = await dashboardLink(data, io);
        leavingSince ||= Date.now();
        claimed = l.claims ? () => ownPool(data).hasOwner() : async () => true;
        return { url: l.url, minutes: l.minutes };
      } catch (e) {
        note((e as Error).message);
        throw new Refusal("The dashboard isn't responding. Try again in a moment. If that doesn't help, run maison setup and choose Repair in Health.");
      }
    },
  };

  /** This machine's name in the pool; its own while the settings can't be read. */
  const nameHere = () => {
    try {
      return machineName(data);
    } catch {
      return host.toLowerCase();
    }
  };

  const view = () => ({
    phase,
    word,
    /** Whether a person can read and type in a terminal beside this. */
    terminal: !!io.ask,
    host,
    found: found?.name ?? null,
    missing: missing.map((p) => ({ name: p.name, label: PREREQ_NAMES[p.name], how: p.install ? p.install.join(" ") : p.how, canInstall: !!p.install, installing: installing === p.name })),
    name: nameHere(),
    joining: joining ? { pool: joining.poolName, code: joining.code, at: joining.at, silent: joining.silent } : null,
    askPassword: passwordStep().length > 0,
    disks: phase === "welcome" || phase === "failed" || (phase === "already" && steps.move) ? disks.map((d) => ({ folder: d.folder, name: d.name, space: d.free === undefined ? "" : `${freeSpace(d.free)}${d.low ? ", low on space" : ""}` })) : [],
    suggested: disks.length ? suggestedDisk(disks).folder : null,
    folder: data,
    version: phase === "already" ? (versions ??= (steps.versions ?? versionsOnce)() ?? null) : null,
    role: role ?? null,
    /** Setup of a computer that already sends jobs, to run them too. */
    client: phase === "welcome" && !!userKey(io),
    steps: progress,
    failure: failure ?? null,
    ready: ready ?? null,
    trust: trust && settled() ? { ...trust, install: trust.trusted ? null : needsCertutil()?.join(" ") ?? null } : null,
    indicator: indicator && settled() && (phase === "already" || !indicator.on || indicator.fresh) ? { where: indicator.where, on: indicator.on, asking: !!indicator.asking, canOff: !!steps.indicator?.off, next: indicator.next ?? null, problem: indicator.problem ?? null, install: indicator.install?.slice(0, 4).join(" ") ?? null } : null,
    agents: settled() ? apps.map((a) => ({ id: a.id, name: a.name, form: appForm(a), desktop: !!a.desktop, connected: a.state === "yes", partly: a.state === "partly", fresh: !!a.fresh })) : [],
    machine: machineView(),
    canLeave: canLeave(),
    canRemove: canRemove(),
    leaving: ending(leaving),
    removing: ending(removing),
    projects: phase === "already" && steps.projects ? steps.projects.list() : null,
    health: phase === "already" && steps.health ? { going: health.going, at: health.at ?? null, problems: health.problems, report: { going: report.going, file: report.file ?? null, problem: report.problem ?? null } } : null,
    extras: extras && settled() && runsJobs() ? extras.view() : null,
  });

  return {
    /** Looks for a pool on the network and at what this machine has already; the first page follows. */
    look: async (): Promise<void> => {
      const looking = steps.discover().catch(() => undefined);
      try {
        disks = listDisks(io, data);
        // Nothing to look for on a machine that has Maison already.
        const url = roleAt(data) || userKey(io) ? undefined : await looking;
        if (url) found = { url, name: await poolName(url) };
      } catch (e) {
        note(String(e));
      }
      if (phase === "looking") check();
    },
    /** Where setup has got to, for whoever shows it. */
    view,
    /** What a person can do about it. A Refusal is an answer for them; the rest goes on by itself, seen in `view`. */
    actions,
    note,
    /** Once everything on the page of a machine that has Maison is known. */
    known: () => lookups,
    /** Whether it is in the middle of something that must not be cut off, though nobody is looking. */
    busy: changing,
    /** When the person asked for the dashboard; 0 before that. */
    leavingSince: () => leavingSince,
    /** Whether the dashboard has them. */
    arrived: async (): Promise<boolean> => (await claimed?.().catch(() => false)) ?? false,
    result: (): SetupResult => {
      const at = role ?? "both";
      if (phase === "removed") return { role: at, data, removed: true };
      if (at === "client") return { role: at, data, dashboard: ((j) => (j?.pin ? j.url?.replace(/^http:/, "https:") : j?.url))(joinedAt()) };
      const c = configOf(data, at === "worker" ? "worker" : "coordinator");
      const url = String((at === "worker" ? c?.coordinatorUrl : c?.publicUrl) ?? "");
      // The config file's address may still say http; a pool with a certificate answers on https only.
      return { role: at, data, dashboard: (c?.tls || c?.coordinatorPin ? url.replace(/^http:/, "https:") : url) || undefined };
    },
  };
}
export type SetupFlow = ReturnType<typeof setupFlow>;
export type SetupView = ReturnType<SetupFlow["view"]>;
