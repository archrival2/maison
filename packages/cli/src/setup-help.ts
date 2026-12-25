// `maison setup`'s help, in this template:
// a one-line summary, usage, 2–4 examples, options grouped and one per line, exit codes, see also. Each step is
// defined once here; its flags, its help and the parser's checks all come from that definition, so they can't drift.

import { termWidth, wrap, didYouMean, optionLines, exampleLines } from "./help.js";
export { termWidth, wrap, didYouMean };

import type { OptionDef } from "@maison/shared/commands";

export interface StepDef {
  summary: string;
  usage: string[];
  examples: [string, string][];
  options: OptionDef[];
  /** Extra lines after the options (a short note, never a manual). */
  notes?: string[];
}

/** Every step takes these. */
export const COMMON_OPTIONS: OptionDef[] = [
  { flag: "--data DIR", desc: "this machine's data folder. The default is $MAISON_HOME, or else the usual folder for this OS." },
  { flag: "--json", desc: "print one JSON object on stdout instead of text" },
  { flag: "--yes", desc: "answer yes to every question; -y for short" },
  { flag: "--no-input", desc: "never ask a question; a step that needs an answer fails and names the option to pass" },
  { flag: "--answers FILE", desc: "take the options from a JSON file; maison setup --help lists its keys", advanced: true },
  { flag: "--verbose", desc: "show the full output of anything that fails", advanced: true },
];

/** The wizard's own. */
export const WIZARD_OPTIONS: OptionDef[] = [
  { flag: "--browser", desc: "open setup in the browser without asking first; the installers do this" },
  { flag: "--terminal", desc: "ask the questions in the terminal, not in the browser" },
  { flag: "--with-password", desc: "Windows: ask for your password too, so that jobs can use shared folders and sign-ins that Windows saved", advanced: true },
];

export const STEP_DEFS = {
  prereqs: {
    summary: "check Maison's prerequisites: Node and git",
    usage: ["maison setup prereqs [--install] [--yes] [--fresh]"],
    examples: [
      ["maison setup prereqs", "what is installed, and the command for anything missing"],
      ["maison setup prereqs --install", "install what is missing, asking before each one"],
    ],
    options: [
      { flag: "--install", desc: "run each missing prerequisite's own installer, such as winget, brew, apt or dnf, after you say yes" },
      { flag: "--fresh", desc: "check each version again instead of using what was found in the last day" },
    ],
    notes: ["Nothing is installed without a yes. Node must be 22.19 or newer, or 24.5 or newer on Node 24. A version found in the last day is used while its program is unchanged; a missing program is looked for each time."],
  },
  discover: {
    summary: "look for a coordinator on this network (5 seconds)",
    usage: ["maison setup discover"],
    examples: [["maison setup discover", "prints the address of the coordinator that answers"]],
    options: [],
    notes: ["If setup finds nothing, a firewall may block mDNS on UDP port 5353. Give the address with --url instead."],
  },
  trust: {
    summary: "have browsers trust the pool, or show a coordinator's key fingerprint",
    usage: ["maison setup trust --browsers", "maison setup trust --url URL [--accept FINGERPRINT]"],
    examples: [
      ["maison setup trust --browsers", "the dashboard opens without a warning"],
      ["maison setup trust --url https://mac-mini:7878", "shows the fingerprint"],
      ["maison setup trust --url https://mac-mini:7878 --accept 2gKQ…", "fails unless it matches"],
    ],
    options: [
      { flag: "--browsers", desc: "add the certificate of this machine's pool to the ones your browsers trust" },
      { flag: "--url URL", desc: "the coordinator's address" },
      { flag: "--accept FINGERPRINT", desc: "the fingerprint you expect, from the coordinator's Access page" },
    ],
  },
  join: {
    summary: "join this machine to a coordinator as a worker",
    usage: ["maison setup join --url URL --code CODE [--name NAME]", "maison setup join --url URL --approval [--timeout SECONDS]"],
    examples: [
      ["maison setup join --url https://mac-mini:7878 --code 4KQ7-PX2M", "with a join code"],
      ["maison setup join --url https://mac-mini:7878 --approval", "ask the owner to approve it"],
    ],
    options: [
      { flag: "--url URL", desc: "the coordinator's address (maison setup discover finds it)" },
      { flag: "--code CODE", desc: "a join code: `maison worker join-code` on the coordinator, or its dashboard" },
      { flag: "--approval", desc: "ask to join instead, and wait for the owner to approve it on the dashboard" },
      { flag: "--name NAME", desc: "the worker's name. The default is this computer's name." },
      { flag: "--timeout SECONDS", desc: "how many seconds --approval waits. The default is 600.", advanced: true },
      { flag: "--fingerprint F", desc: "refuse a coordinator whose key fingerprint isn't F", advanced: true },
    ],
    notes: ["If the owner doesn't approve the request in time, --approval ends with exit code 3. The request stays open."],
  },
  folders: {
    summary: "choose the data folder and, for a worker, the work folder",
    usage: ["maison setup folders [--data DIR] [--work DIR] [--role ROLE]"],
    examples: [
      ["maison setup folders", "asks, showing each folder's free space"],
      ["maison setup folders --data ~/maison --work /mnt/big/maison-work", "without asking"],
    ],
    options: [
      { flag: "--work DIR", desc: "the worker's work folder for clones, job folders and caches. The folder grows large, so another disk is fine." },
      { flag: "--role ROLE", desc: "worker, coordinator or both. The default is worker. A coordinator has no work folder." },
    ],
  },
  service: {
    summary: "install this machine's coordinator or worker as a service, and start it",
    usage: ["maison setup service --role ROLE [--start] [--user current|NAME] [--with-password | --run-as-system] [--port N]"],
    examples: [
      ["maison setup service --role worker --start", "after joining"],
      ["maison setup service --role both --start", "a coordinator, and a worker on the same machine"],
      ["maison setup service --role coordinator --port 7979 --start", "a coordinator on another port"],
    ],
    options: [
      { flag: "--role ROLE", desc: "worker, coordinator or both" },
      { flag: "--start", desc: "start the service now and wait until it is online. Without --start, it starts at the next sign-in, or on Windows within a minute." },
      { flag: "--port N", desc: "a new coordinator's port. The default is 7878." },
      { flag: "--user current|NAME", desc: "Windows: the account Maison runs as. The default is yours, and no password is needed.", advanced: true },
      { flag: "--with-password", desc: "Windows: ask for the account's password, so that jobs can use shared folders and sign-ins that Windows saved", advanced: true },
      { flag: "--run-as-system", desc: "Windows: run Maison as the LocalSystem account", advanced: true },
    ],
    notes: ["Run this step again to refresh the service. On macOS and Linux, services belong to the user who runs setup."],
  },
  status: {
    summary: "show what is set up on this machine",
    usage: ["maison setup status [--all-users]"],
    examples: [
      ["maison setup status", "role, coordinator, fingerprint, folders, services, version"],
      ["sudo maison setup status --all-users --json", "every user's Maison services (macOS, Linux)"],
    ],
    options: [{ flag: "--all-users", desc: "show every user's services. Run it as root.", advanced: true }],
  },
  uninstall: {
    summary: "remove this machine's services, and its data if you ask",
    usage: ["maison setup uninstall --role ROLE [--remove-data] [--yes]"],
    examples: [
      ["maison setup uninstall --role worker", "the worker's service; its data stays"],
      ["maison setup uninstall --role both --remove-data", "everything, after asking"],
    ],
    options: [
      { flag: "--role ROLE", desc: "worker, coordinator or both" },
      { flag: "--remove-data", desc: "also delete the data and work folders: settings, keys, the job database and logs" },
    ],
  },
} satisfies Record<string, StepDef>;

export type StepName = keyof typeof STEP_DEFS;

/** The flags a step takes: those with a value, and those without. */
export function flagsOf(step: StepName | "wizard"): { value: string[]; bool: string[] } {
  const opts = [...(step === "wizard" ? WIZARD_OPTIONS : (STEP_DEFS[step].options as OptionDef[])), ...COMMON_OPTIONS];
  const value = opts.filter((o) => /\s/.test(o.flag)).map((o) => o.flag.split(/\s/)[0]!);
  const bool = opts.filter((o) => !/\s/.test(o.flag)).map((o) => o.flag);
  return { value, bool: [...bool, "-y"] };
}


const EXIT_LINES = ["  0  done", "  1  failed: the message says why and what to do", "  2  wrong arguments", "  3  still waiting for approval, after join --approval"];

/** One step's help, in the template. */
export function stepHelp(step: StepName, width = termWidth()): string {
  const d: StepDef = STEP_DEFS[step];
  const common = d.options.filter((o) => !o.advanced);
  const advanced = [...d.options.filter((o) => o.advanced), ...COMMON_OPTIONS];
  return [
    wrap(`maison setup ${step}: ${d.summary}`, width),
    "",
    "Usage:",
    ...d.usage.map((u) => wrap(`  ${u}`, width, 4)),
    "",
    "Examples:",
    ...exampleLines(d.examples, width),
    ...(common.length ? ["", "Options:", ...optionLines(common, width)] : []),
    "",
    "Advanced:",
    ...optionLines(advanced, width),
    ...(d.notes?.length ? ["", ...d.notes.map((n) => wrap(n, width))] : []),
    "",
    "Exit codes:",
    ...EXIT_LINES,
    "",
    wrap("See also: maison setup --help for every step, maison setup status, docs/releases.md", width),
  ].join("\n");
}

/** `maison setup --help`: the wizard, the steps, the answers file. */
export function setupHelp(answerKeys: readonly string[], agents: readonly string[], width = termWidth()): string {
  const steps = Object.entries(STEP_DEFS) as [StepName, StepDef][];
  const col = Math.max(...steps.map(([s]) => s.length)) + 4;
  return [
    wrap("maison setup: set up this machine as a Maison worker or coordinator, or connect a coding agent", width),
    "",
    "Usage:",
    "  maison setup                    set up this machine, in the browser or the terminal",
    "  maison setup STEP [options]     one step, without questions",
    "  maison setup --answers FILE     every step, unattended (installers use this)",
    "",
    "Examples:",
    "  maison setup",
    "  maison setup prereqs --install",
    "  maison setup join --url https://mac-mini:7878 --code 4KQ7-PX2M",
    "  maison setup service --role worker --start",
    "",
    "Terms:",
    ...[
      ["coordinator", "the machine that hands out jobs; it has a dashboard"],
      ["worker", "a machine that runs jobs for a coordinator"],
      ["join code", "a one-time code from the coordinator that lets a worker join"],
      ["fingerprint", "a short hash of the coordinator's key; compare it to know you reached the right coordinator"],
      ["Access page", "the dashboard page where the owner makes join codes and manages keys and requests to join"],
      ["service", "a program the OS starts at start-up or sign-in, and restarts if it stops"],
    ].map(([t, d]) => wrap(`  ${t!.padEnd(col)}${d}`, width, col + 2)),
    "",
    "Steps:",
    ...steps.map(([s, d]) => wrap(`  ${s.padEnd(col)}${d.summary}`, width, col + 2)),
    wrap(`  ${"AGENT".padEnd(col)}point a coding agent at Maison: ${agents.join(", ")}`, width, col + 2),
    "",
    "Options:",
    ...optionLines(WIZARD_OPTIONS, width),
    "",
    "Options for every step:",
    ...optionLines(COMMON_OPTIONS, width),
    "",
    wrap(`The answers file is a JSON object whose keys are the options in camelCase: ${answerKeys.join(", ")}. A Windows service account's password goes only here, never on the command line. Delete the file after setup: the service keeps the password.`, width),
    "",
    "Exit codes:",
    ...EXIT_LINES,
    "",
    wrap("See also: maison setup STEP --help, docs/releases.md, packaging/README.md", width),
  ].join("\n");
}

export const AGENT_DEF: StepDef = {
  summary: "set up a coding agent to use Maison's MCP server",
  usage: ["maison setup AGENT [--dry-run] [--yes]"],
  examples: [
    ["maison setup codex --dry-run", "show the lines setup would add to Codex's config"],
    ["maison setup claude", "show the change, ask, then make it"],
    ["maison setup opencode --yes", "make the change without asking"],
  ],
  options: [
    { flag: "--dry-run", desc: "show the file and the lines that would change, and change nothing" },
    { flag: "--yes", desc: "make the change without asking; -y for short" },
  ],
}

/** `maison setup AGENT --help`. */
export function agentHelp(agents: readonly string[], width = termWidth()): string {
  return [
    wrap(`maison setup AGENT: ${AGENT_DEF.summary}. AGENT is one of ${agents.join(", ")}.`, width),
    "",
    "Usage:",
    ...AGENT_DEF.usage.map((u) => `  ${u}`),
    "",
    "Examples:",
    ...AGENT_DEF.examples.map(([c, w]) => `  ${c}\n${wrap(`      ${w}`, width)}`),
    "",
    "Options:",
    ...optionLines([...AGENT_DEF.options, { flag: "--no-input", desc: "never ask; without --yes or --dry-run, setup stops and names them" }, { flag: "--json", desc: "print one JSON object on stdout instead of text" }], width),
    "",
    wrap("The agent runs maison mcp, which uses the key that maison login saved. No key goes into the agent's config. Setup keeps the old config file as FILE.bak.", width),
    "",
    "Exit codes:",
    "  0  done, or nothing to change",
    "  1  failed: the message says why and what to do",
    "  2  wrong arguments, or a question that --no-input or a missing terminal can't answer",
    "",
    wrap("See also: maison login, maison setup --help, docs/mcp.md", width),
  ].join("\n");
}
