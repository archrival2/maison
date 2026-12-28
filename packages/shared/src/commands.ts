// Every `maison` command, defined once. The parser's checks, `maison help`, each command's --help, the docs'
// command reference (docs/cli.md, from scripts/gen-cli-docs.mjs) and the shell completions all come from here, so
// they can't drift apart. The text follows docs/writing-style.md, and test/state/cli-help.test.mjs lints all of it.
import { MAX_APP_STEPS } from "./app-steps.js";
import { DEFAULT_WAIT_SEC, MAX_WAIT_SEC } from "./report.js";
import { AGENT_CHOICES } from "./agents.js";

export const GROUPS = ["Start here", "Jobs", "Bigger work", "The pool", "Setup and admin", "Plumbing"] as const;
export type Group = (typeof GROUPS)[number];

export interface OptionDef {
  /** "--wait SEC" takes a value; "--json" doesn't. "-o, --out DIR" has a short form. */
  flag: string;
  desc: string;
  /** Listed under "Advanced", after the common options. */
  advanced?: boolean;
  /** The values it takes, when they're fixed (completions and the reference list them). */
  values?: readonly string[];
  /** Accepted, but not listed: an old spelling kept for one release. */
  hidden?: boolean;
  /** Takes a value only when one follows that looks like a number (submit --wait). */
  optionalValue?: boolean;
  /** Takes a comma-separated list of the values, not just one ("Any of:"). */
  list?: boolean;
}

export interface CommandDef {
  /** The words after `maison`: "run", "worker forget". */
  name: string;
  group: Group;
  /** One sentence, under 70 characters, no full stop. */
  summary: string;
  usage: string[];
  /** Positional arguments after the name: at least, at most, and what to call them in an error. */
  args?: [min: number, max: number, name: string];
  /** 2 to 4 of them: the command, and what it does. */
  examples: [string, string][];
  options: OptionDef[];
  notes?: string[];
  exitCodes?: [number, string][];
  seeAlso?: string[];
  /** A page in docs/ with the details. */
  docs?: string;
  /** Old names that still work for one release, with a note on stderr: "forget-worker". */
  aliases?: string[];
  /** Other names that always work, with no note: `workers` for `worker list`. */
  shortForms?: string[];
  /** The command checks its own arguments and prints its own help (setup, and the programs' commands). */
  ownArgs?: boolean;
  /** A command of one of Maison's programs: the CLI passes it on to that program, which prints this help too. */
  program?: Program;
}

export type Program = "coordinator" | "worker" | "helper";

const JSON_OPT: OptionDef = { flag: "--json", desc: "print JSON instead of text. Its fields are stable." };
const WAIT = (def: string): OptionDef => ({ flag: "--wait SEC", desc: `wait up to SEC seconds for it to finish. ${def}` });
const OUT = (def: string): OptionDef => ({ flag: "-o, --out DIR", desc: `the folder the files go into. ${def}` });
/** Check again instead of using what was found in the last day. */
const FRESH: OptionDef = { flag: "--fresh", desc: "check again instead of using what was found in the last day, and keep the new results" };
const FORCE: OptionDef = { flag: "-f, --force", desc: "overwrite files that are already in the folder" };
const YES: OptionDef = { flag: "-y, --yes", desc: "don't ask first. Without a terminal, nothing asks." };
const DRY_RUN: OptionDef = { flag: "--dry-run", desc: "say what would happen, and change nothing" };

/** Every command takes these, but setup and the programs' commands, which have their own. */
export const GLOBAL_OPTIONS: OptionDef[] = [
  { flag: "-v, --verbose", desc: "show each request to the coordinator, its status and time, and the detail behind an error" },
  { flag: "-q, --quiet", desc: "print the result and errors only, no progress lines" },
  { flag: "--no-color", desc: "no colour, as when NO_COLOR is set. Colour is only ever used at a terminal." },
  { flag: "--no-input", desc: "never ask a question. A command that would ask stops and names the option to pass." },
];
const WORKER: OptionDef = { flag: "--worker W", desc: "run on this worker only" };
const NEEDS: OptionDef = { flag: "--needs FACT", desc: "a fact the worker must have, such as docker, linux or node=24. Give it more than once, or as a list." };

const APP_ON: OptionDef = { flag: "--on W", desc: "only on this machine. Give it more than once, or as a list." };
const APP_OPTS: OptionDef[] = [OUT("The new pictures go there, and each full one beside it."), WAIT(`The default is ${DEFAULT_WAIT_SEC}.`), JSON_OPT];
const APP_NOTE = "An app opens only where that machine's owner allows it in setup, nobody has used the mouse or keyboard for 5 minutes, and the pool asks for keys. It closes when someone comes back, when no step came for 10 minutes, and after an hour.";

const RUN_CODES: [number, string][] = [
  [0, "passed"],
  [1, "failed: the build or the tests"],
  [2, "an error: no worker can run it, the push was refused, it was cancelled, or it passed but not all of its files came into --out"],
  [3, "still running: the output ends with the command to keep waiting"],
];
/**
 * A command whose exit codes are only the usual ones: 0 it worked, 2 it couldn't (EXIT_CODES). Its help lists none,
 * and docs/cli.md and help --all say what they mean once.
 */
const BASIC_CODES: [number, string][] = [];

/** What every exit code means, for every command. A command lists its own only when they say more. */
export const EXIT_CODES: [number, string][] = [
  [0, "it worked: the job passed, or the command did what it says"],
  [1, "the work ran and failed: a build or tests failed, or you answered no"],
  [2, "it couldn't be done: a wrong argument, the coordinator unreachable or refusing, or no such job or worker. The message on stderr says which."],
  [3, "still running: the output ends with the command to keep waiting"],
];

const AGENT_BUDGET: OptionDef[] = [
  { flag: "--turns N", desc: "stop the agent after N turns", advanced: true },
  { flag: "--minutes N", desc: "stop the agent after N minutes", advanced: true },
  { flag: "--tokens N", desc: "stop the agent after N tokens", advanced: true },
  { flag: "--cost USD", desc: "stop Claude Code once it has spent USD dollars", advanced: true },
  { flag: "--credits N", desc: "stop Copilot once it has used N credits", advanced: true },
  { flag: "--max-turns N", desc: "the old name of --turns", hidden: true },
];

export const COMMANDS: CommandDef[] = [
  // ---------------- Start here ----------------
  {
    name: "login",
    group: "Start here",
    summary: "connect this machine to your coordinator and save a key",
    usage: ["maison login [--url URL] [--name NAME] [--fingerprint F]"],
    examples: [
      ["maison login", "finds the coordinator on this network and shows a code"],
      ["maison login --url https://mac-mini:7878", "a coordinator at a fixed address"],
    ],
    options: [
      { flag: "--url URL", desc: "the coordinator's address. Without it, login looks on this network." },
      { flag: "--name NAME", desc: "what the key is called on the Access page. The default is this computer's name." },
      { flag: "--fingerprint F", desc: "the pool's key fingerprint, from its Access page. Needed when the pool was set up anew." },
    ],
    notes: ["Login shows a code. The owner approves it on the dashboard's Access page and picks what the key may do. Nobody copies a key by hand."],
    exitCodes: BASIC_CODES,
    seeAlso: ["maison whoami", "maison config"],
  },
  {
    name: "run",
    group: "Start here",
    summary: "build or test this folder on the pool, and wait for the verdict",
    usage: ["maison run [PATH] [options]"],
    args: [0, 1, "PATH"],
    examples: [
      ["maison run", "test the repository here: its type and action are worked out"],
      ["maison run --all-os", "once on every OS, with one combined result"],
      ["maison run --shards 4", "split the test suite across 4 workers"],
      ["maison run --over n=1..200 --command \"python sim.py --seed {n}\"", "a sweep, one piece per value"],
    ],
    options: [
      { flag: "--type T", desc: "the kind of project, such as node, dotnet or shell. Usually worked out from the files." },
      { flag: "--action A", desc: "build, test or run. The default is test." },
      { flag: "--command CMD", desc: "the command to run, for --type shell or a sweep" },
      { flag: "--os OS", desc: "run on this OS", values: ["macos", "linux", "windows"] },
      WORKER,
      NEEDS,
      { flag: "--all-os", desc: "run once on each OS, on the best worker of each" },
      { flag: "--same GLOB", desc: "with --all-os: files that every system must write the same, such as 'out/*.txt'" },
      { flag: "--shards N", desc: "split the test suite, or a sweep, into N pieces" },
      { flag: "--over NAME=VALUES", desc: "a sweep: NAME=1..200 or NAME=a,b,c. {NAME} in --command is the value." },
      WAIT(`At a terminal it waits until the job ends, and Ctrl-C stops waiting. Elsewhere the default is ${DEFAULT_WAIT_SEC}, and the most is ${MAX_WAIT_SEC}.`),
      JSON_OPT,
      { flag: "--arg A", desc: "an argument for the build or test tool, as typed. Give it more than once.", advanced: true },
      { flag: "--artifacts GLOB", desc: "files to keep after the job, such as '*.trx'. Download them with maison artifacts.", advanced: true },
      { flag: "--clean", desc: "start from a clean workspace. Workers keep one per repository.", advanced: true },
      { flag: "--keep-on-failure", desc: "a fresh checkout, kept for a day on the worker if the job fails", advanced: true },
      { flag: "--sandbox", desc: "run sandboxed: no keys, and network only to package registries", advanced: true },
      { flag: "--secret NAME", desc: "give the job a named secret as an environment variable", advanced: true },
      { flag: "--label L", desc: "run on a worker with this label", advanced: true },
      { flag: "--version V", desc: "the tool version the worker must have, such as 8.0 for dotnet", advanced: true },
      { flag: "--cwd DIR", desc: "the folder in the repository to run in", advanced: true },
      { flag: "--repo NAME", desc: "the repository's name on the coordinator. The default is the folder's name.", advanced: true },
      { flag: "--timeout SEC", desc: "cancel the job after SEC seconds", advanced: true },
      { flag: "--shard-size K", desc: "a sweep's values per piece, instead of --shards", advanced: true },
      { flag: "--fail-fast", desc: "stop starting a sweep's pieces after one fails", advanced: true },
      OUT("For a sweep: each piece's log goes into DIR/logs, and a file that several pieces made into a folder for each, such as DIR/piece-1."),
      { ...FORCE, advanced: true },
      { flag: "--full", desc: "upload the whole snapshot, even what the coordinator already has", advanced: true },
    ],
    notes: ["PATH is a folder in a git repository, and the default is the current folder. The snapshot holds the latest commit and your uncommitted changes. Your branch and index stay as they are. The first line printed is the verdict."],
    exitCodes: RUN_CODES,
    seeAlso: ["maison job", "maison logs", "maison artifacts"],
  },
  {
    name: "worker list",
    group: "The pool",
    summary: "list the workers, with each one's state, OS and jobs running",
    usage: ["maison worker list [--all] [--hardware] [--json]", "maison workers [--all] [--hardware] [--json]"],
    examples: [
      ["maison workers", "the online workers"],
      ["maison workers --hardware", "CPU, disks, memory and GPUs of each"],
      ["maison workers --json", "every fact, for scripts"],
    ],
    options: [
      { flag: "--all", desc: "include offline workers" },
      { flag: "--hardware", desc: "each worker's CPU, virtualization, disks, memory and GPUs" },
      JSON_OPT,
    ],
    exitCodes: BASIC_CODES,
    shortForms: ["workers"],
    seeAlso: ["maison worker", "maison models"],
  },
  {
    name: "setup",
    group: "Start here",
    summary: "set up this machine, or point a coding agent at Maison",
    usage: ["maison setup [STEP] [options]", "maison setup claude|codex|copilot|grok|antigravity|qwen|kimi|opencode"],
    examples: [
      ["maison setup", "asks a few questions, in the browser or the terminal"],
      ["maison setup join --url https://mac-mini:7878 --code 4KQ7-PX2M", "join a coordinator as a worker"],
      ["maison setup claude", "add Maison's MCP server to Claude Code"],
    ],
    options: [],
    ownArgs: true,
    seeAlso: ["maison setup --help", "docs/releases.md"],
    docs: "docs/releases.md",
  },

  // ---------------- Jobs ----------------
  {
    name: "job",
    group: "Jobs",
    summary: "a job's or a group's result, verdict first",
    usage: ["maison job ID [--wait SEC] [--json]"],
    args: [1, 1, "a job or group ID"],
    examples: [
      ["maison job j-3f2a9c41d0", "the result now"],
      ["maison job g-81c0d2aa17 --wait 50", "wait up to 50 seconds for a group"],
    ],
    options: [WAIT("The default is not to wait."), JSON_OPT],
    exitCodes: RUN_CODES,
    seeAlso: ["maison logs", "maison cancel"],
  },
  {
    name: "bisect",
    group: "Jobs",
    summary: "find the commit that broke a test, a command or a build",
    usage: ["maison bisect ID [--good REF] [--test NAME]", "maison bisect --good REF (--test NAME | --command CMD) [--os OS]"],
    args: [0, 1, "a job or group ID"],
    examples: [
      ["maison bisect j-3f2a9c41d0", "from a failed job, back to where the pool last saw it pass"],
      ["maison bisect j-3f2a9c41d0 --good v1.2", "back to a commit you know worked"],
      ["maison bisect --good v1.2 --command \"python check.py\" --os linux", "this folder and a command: anything but 0 means broken"],
    ],
    options: [
      { flag: "--good REF", desc: "a commit, tag or branch where it worked. The default is the newest one where the pool saw it pass." },
      { flag: "--test NAME", desc: "the test, when several failed or no job is given" },
      { flag: "--command CMD", desc: "a command that fails when it's broken. It ends with 125 when a commit can't be tested." },
      { flag: "--os OS", desc: "the system to test on, when it failed on several", values: ["macos", "linux", "windows"] },
      { flag: "--runs N", desc: "run each commit N times, for a test that fails only now and then" },
      WAIT(`At a terminal it waits until the end, and Ctrl-C stops waiting. Elsewhere the default is ${DEFAULT_WAIT_SEC}, and the most is ${MAX_WAIT_SEC}.`),
      JSON_OPT,
      { flag: "--type T", desc: "the kind of project, such as node or dotnet. Without an ID it's worked out from the files.", advanced: true },
      { flag: "--action A", desc: "build, test or run. The default is test.", advanced: true },
      { flag: "--arg A", desc: "an argument for the build or test tool, as typed. Give it more than once.", advanced: true },
      { flag: "--cwd DIR", desc: "the folder in the repository to run in", advanced: true },
      { flag: "--repo NAME", desc: "the repository's name on the coordinator. The default is the folder's name.", advanced: true },
      { flag: "--timeout SEC", desc: "cancel a run after SEC seconds", advanced: true },
    ],
    notes: [
      "Maison tests several commits at once, one on each machine of that system, and goes on when this computer is off. At the end it runs the commit it found and the one before it three more times each. Only the main line of history is searched: when a merge broke it, the output has the command that looks inside.",
    ],
    exitCodes: [
      [0, "the commit is found"],
      [1, "it fails, but no single commit is to blame: the output lists the commits left, or says that the result is unsteady"],
      [2, "it couldn't be done: it passes now, the good commit doesn't pass, no machine can run it, or it was cancelled"],
      [3, "still running: the output ends with the command to keep waiting"],
    ],
    seeAlso: ["maison run", "maison job", "maison cancel"],
    docs: "docs/how-to/find-the-commit.md",
  },
  {
    name: "logs",
    group: "Jobs",
    summary: "a job's output: its start and end, with the omitted lines counted",
    usage: ["maison logs ID [--budget CHARS] [--offset N] [--limit N] [--follow] [--raw]"],
    args: [1, 1, "a job ID"],
    examples: [
      ["maison logs j-3f2a9c41d0", "the start and the end, within 20000 characters"],
      ["maison logs j-3f2a9c41d0 --offset 120 --limit 80 --budget 0", "lines 120 to 199"],
      ["maison logs j-3f2a9c41d0 --follow", "new lines as they come"],
    ],
    options: [
      { flag: "--budget CHARS", desc: "print at most CHARS characters. 0 prints everything." },
      { flag: "--offset N", desc: "start at line N" },
      { flag: "--limit N", desc: "print N lines" },
      { flag: "--follow", desc: "keep printing new lines until the job ends, or for --wait seconds" },
      WAIT(`The default is ${DEFAULT_WAIT_SEC}.`),
      JSON_OPT,
      { flag: "--raw", desc: "keep terminal control sequences, for saving to a file", advanced: true },
    ],
    exitCodes: [[0, "printed"], [2, "no such job"], [3, "--follow stopped while the job was still running"]],
    seeAlso: ["maison job"],
  },
  {
    name: "artifacts",
    group: "Jobs",
    summary: "download a job's kept files",
    usage: ["maison artifacts ID [-o DIR] [--wait SEC] [--force]", "maison artifacts list ID", "maison artifacts forget ID"],
    args: [1, 1, "a job or group ID"],
    examples: [
      ["maison artifacts j-3f2a9c41d0", "into artifacts-j-3f2a9c41d0"],
      ["maison artifacts g-81c0d2aa17 -o out", "an all-OS group: one folder per OS"],
      ["maison artifacts list j-3f2a9c41d0", "names and sizes only"],
    ],
    options: [
      OUT("The default is artifacts-ID."),
      WAIT(`The default is ${DEFAULT_WAIT_SEC}, while they upload.`),
      FORCE,
      { flag: "--list", desc: "the old spelling of maison artifacts list", hidden: true },
    ],
    notes: ["Files keep their relative paths. Nothing is written into .git, .github, .vscode or similar folders. Stored files go after 7 days."],
    exitCodes: [[0, "downloaded"], [2, "the job kept no files"], [3, "still uploading"]],
    seeAlso: ["maison artifacts forget", "maison run --artifacts"],
  },
  {
    name: "artifacts list",
    group: "Jobs",
    summary: "the names and sizes of a job's kept files",
    usage: ["maison artifacts list ID [--wait SEC] [--json]"],
    args: [1, 1, "a job or group ID"],
    examples: [["maison artifacts list j-3f2a9c41d0", "one line per file"]],
    options: [WAIT("The default is not to wait."), JSON_OPT],
    exitCodes: [[0, "listed"], [2, "the job kept no files"], [3, "still uploading"]],
    seeAlso: ["maison artifacts"],
  },
  {
    name: "artifacts forget",
    group: "Jobs",
    summary: "delete a job's kept files now, before the 7 days are up",
    usage: ["maison artifacts forget ID [--yes]"],
    args: [1, 1, "a job or group ID"],
    examples: [["maison artifacts forget j-3f2a9c41d0", "frees the coordinator's disk"], ["maison artifacts forget g-81c0d2aa17 --yes", "every job of a group, without asking"]],
    options: [YES],
    notes: ["For a group, it asks first at a terminal."],
    aliases: ["forget-artifacts"],
    exitCodes: BASIC_CODES,
    seeAlso: ["maison artifacts"],
  },
  {
    name: "cancel",
    group: "Jobs",
    summary: "stop a job, or every job of a group",
    usage: ["maison cancel ID [--json]"],
    args: [1, 1, "a job or group ID"],
    examples: [
      ["maison cancel j-3f2a9c41d0", "one job"],
      ["maison cancel g-81c0d2aa17", "every piece of a group"],
    ],
    options: [JSON_OPT],
    exitCodes: BASIC_CODES,
    seeAlso: ["maison job"],
  },

  // ---------------- Bigger work ----------------
  {
    name: "plugin",
    group: "Bigger work",
    summary: "renders, encodes and other work that splits across the pool",
    usage: ["maison plugin list", "maison plugin run NAME [options]", "maison plugin new NAME", "maison plugin check [DIR]"],
    examples: [
      ["maison plugin list", "the plugins, and where each can run"],
      ["maison plugin run blender --files scene.blend --frames 1-240", "render 240 frames"],
    ],
    options: [],
    docs: "docs/plugins.md",
    seeAlso: ["maison plugin list", "maison plugin run", "maison plugin new", "maison plugin check"],
  },
  {
    name: "plugin list",
    group: "Bigger work",
    summary: "the coordinator's plugins, their parameters and where they run",
    usage: ["maison plugin list [--json]"],
    examples: [["maison plugin list", "each plugin, how it splits, and why a worker can't run it"]],
    options: [JSON_OPT],
    exitCodes: BASIC_CODES,
    docs: "docs/plugins.md",
  },
  {
    name: "plugin run",
    group: "Bigger work",
    summary: "run a plugin, split into pieces that go to free workers",
    usage: ["maison plugin run NAME [--param NAME=VALUE]... [--frames A-B | --items A,B | --files F...] [options]"],
    args: [1, 50, "NAME"],
    examples: [
      ["maison plugin run blender --files scene.blend --frames 1-240", "render 240 frames"],
      ["maison plugin run ffmpeg-encode --files talk.mov --param crf=23", "an encode, split by time"],
      ["maison plugin run sweep --items a,b,c --wait 50", "one piece per item, without waiting more than 50 s"],
    ],
    options: [
      { flag: "--param NAME=VALUE", desc: "a plugin parameter. Give it once per parameter." },
      { flag: "--frames A-B", desc: "a frame range, cut into pieces" },
      { flag: "--items A,B", desc: "a list of items, one piece each" },
      { flag: "--files F", desc: "files to send and work on. Unchanged files aren't sent again." },
      OUT("The default is NAME-out."),
      WAIT("The default is to wait until it's done."),
      JSON_OPT,
      { flag: "--inputs DIR", desc: "send this folder with the files", advanced: true },
      { flag: "--from ID", desc: "use the files that this job or group kept, and send none", advanced: true },
      { flag: "--chunk N", desc: "frames or items per piece", advanced: true },
      { ...WORKER, advanced: true },
      { ...NEEDS, advanced: true },
      { flag: "--timeout SEC", desc: "cancel a piece after SEC seconds", advanced: true },
      { flag: "--no-download", desc: "leave the outputs on the coordinator", advanced: true },
      { ...FORCE, advanced: true },
    ],
    exitCodes: [[0, "passed"], [1, "a piece failed, named in the output"], [2, "an error, or it passed but not all of its files were downloaded"], [3, "still running, or its files are still coming"]],
    docs: "docs/plugins.md",
    seeAlso: ["maison plugin list"],
  },
  {
    name: "plugin new",
    group: "Bigger work",
    summary: "start a plugin of your own, with a script that already works",
    usage: ["maison plugin new NAME"],
    args: [1, 1, "NAME"],
    examples: [["maison plugin new contact-sheet", "creates the folder contact-sheet with plugin.jsonc and run.py"]],
    options: [],
    exitCodes: BASIC_CODES,
    docs: "docs/plugins.md",
    seeAlso: ["maison plugin check"],
  },
  {
    name: "plugin check",
    group: "Bigger work",
    summary: "say what a plugin does, or what to fix",
    usage: ["maison plugin check [DIR]"],
    args: [0, 1, "DIR"],
    examples: [["maison plugin check contact-sheet", "reads the folder; nothing is sent or run"]],
    options: [],
    exitCodes: [[0, "ready"], [1, "something to fix, named in the output"]],
    docs: "docs/plugins.md",
    seeAlso: ["maison plugin new", "maison plugin run"],
  },
  {
    name: "app",
    group: "Bigger work",
    summary: "open an app on several systems and look at it",
    usage: ["maison app open PROGRAM (--inputs DIR | --from ID) [options]", "maison app do ID [STEP...] [options]", "maison app close ID [-o DIR]"],
    examples: [
      ["maison app open Game --inputs out", "open Game from the folder out, and get a picture from each machine"],
      ["maison app do g-81c0d2aa17 \"wait 2000\" look", "another picture, two seconds later"],
      ["maison app close g-81c0d2aa17 -o shots", "close it, and put all pictures in shots"],
    ],
    options: [],
    notes: [APP_NOTE],
    docs: "docs/helper.md",
    seeAlso: ["maison app open", "maison app do", "maison app close"],
  },
  {
    name: "app open",
    group: "Bigger work",
    summary: "open an app on each machine that allows it",
    usage: ["maison app open PROGRAM (--inputs DIR | --from ID) [options]"],
    args: [1, 1, "PROGRAM"],
    examples: [
      ["maison app open Game --inputs out", "Game, Game.exe or Game.app in the folder out"],
      ["maison app open Game --from g-81c0d2aa17", "from the files that a run kept, each machine its own system's"],
      ["maison app open D:/games/Game.exe --on office-pc", "a program that is on that machine already"],
    ],
    options: [
      { flag: "--inputs DIR", desc: "the folder with the app. Its files are sent, and unchanged ones aren't sent again." },
      { flag: "--from ID", desc: "a job or group that kept the app's files with --artifacts" },
      { flag: "--os OS", desc: "only on this system. Give it more than once.", values: ["macos", "windows"] },
      APP_ON,
      { flag: "--arg A", desc: "an argument for the app. Give it more than once." },
      ...APP_OPTS,
    ],
    notes: [APP_NOTE],
    exitCodes: [[0, "it's open on every machine that tried"], [1, "it didn't open on one of them"], [2, "it's open nowhere"], [3, "still opening: the output ends with the command to keep waiting"]],
    docs: "docs/helper.md",
    seeAlso: ["maison app do", "maison app close"],
  },
  {
    name: "app do",
    group: "Bigger work",
    summary: "take new pictures of an open app",
    usage: ["maison app do ID [STEP...] [options]"],
    args: [1, 1 + MAX_APP_STEPS, "ID"],
    examples: [
      ["maison app do g-81c0d2aa17 look", "a picture of the front window from each machine"],
      ["maison app do g-81c0d2aa17 \"look \\\"Save as\\\"\" --on office-pc", "the window with that title, on one machine"],
      ["maison app do g-81c0d2aa17", "the last answer again, or wait for it"],
    ],
    options: [APP_ON, ...APP_OPTS],
    notes: ["The steps are look, look \"TITLE\" and wait MS. After the last step there's always a picture."],
    exitCodes: [[0, "each machine did the steps"], [1, "a step failed on a machine, or the app ended there"], [2, "the app isn't open, or the steps were refused"], [3, "still at work: the output ends with the command to keep waiting"]],
    docs: "docs/helper.md",
    seeAlso: ["maison app close"],
  },
  {
    name: "app close",
    group: "Bigger work",
    summary: "close an open app on every machine",
    usage: ["maison app close ID [-o DIR]"],
    args: [1, 1, "ID"],
    examples: [["maison app close g-81c0d2aa17 -o shots", "all pictures of all steps go into shots"]],
    options: [OUT("Without it, the pictures stay on the coordinator."), JSON_OPT],
    exitCodes: BASIC_CODES,
    docs: "docs/helper.md",
  },
  {
    name: "agent",
    group: "Bigger work",
    summary: "AI coding agents on the pool: ask, review, patch, compete",
    usage: ["maison agent list", "maison agent ask|review|patch TASK [options]", "maison agent compete|pipeline TASK --test CMD [options]", "maison agent init-docs [PATH]"],
    examples: [
      ["maison agent list", "which agents the pool has, and where"],
      ["maison agent review \"check the error handling\"", "your uncommitted changes, reviewed"],
      ["maison agent patch \"fix the failing test\" --test \"npm test\"", "a patch, tested, never applied"],
    ],
    options: [],
    docs: "docs/sandbox.md",
    seeAlso: ["maison agent list", "maison agent patch"],
  },
  {
    name: "agent list",
    group: "Bigger work",
    summary: "which coding agents the pool offers, and where",
    usage: ["maison agent list [--json]"],
    examples: [["maison agent list", "each agent, its workers, and why one installed somewhere isn't offered"]],
    options: [JSON_OPT],
    exitCodes: BASIC_CODES,
  },
  ...(["ask", "review", "patch"] as const).map((mode): CommandDef => ({
    name: `agent ${mode}`,
    group: "Bigger work",
    summary: {
      ask: "ask a coding agent a question about this repository",
      review: "have a coding agent review a change",
      patch: "have a coding agent make a change, returned as a diff",
    }[mode],
    usage: [`maison agent ${mode} TASK [--agent A] [--path DIR] [options]`],
    args: [1, 3, "TASK"],
    examples: {
      ask: [["maison agent ask \"where are retries handled?\"", "the answer comes back as text"], ["maison agent ask \"what does this module do?\" --agent codex --path src/net", "Codex, on one folder"]],
      review: [["maison agent review \"check the error handling\"", "your uncommitted changes"], ["maison agent review \"look for races\" --diff change.diff", "a diff from a file"]],
      patch: [["maison agent patch \"fix the failing test\" --test \"npm test\"", "the diff, tested on its own copy"], ["maison agent patch \"rename Foo to Bar\" --agent claude --turns 30", "Claude Code, at most 30 turns"]],
    }[mode] as [string, string][],
    options: [
      { flag: "--agent A", desc: "which agent. auto picks by your preferences, cost and quota.", values: AGENT_CHOICES },
      { flag: "--path DIR", desc: "the folder in the repository. The default is the current folder." },
      ...(mode === "review" ? [{ flag: "--diff FILE", desc: "the change to review. The default is your uncommitted changes. - reads standard input." }] : []),
      ...(mode === "patch" ? [{ flag: "--test CMD", desc: "run CMD on the patched copy" }, OUT("The default is maison-patch-ID."), { flag: "--no-download", desc: "leave the diff on the coordinator" }] : []),
      { flag: "--model M", desc: "the agent's model", advanced: true },
      ...AGENT_BUDGET,
      { ...WORKER, advanced: true },
      { flag: "--repo NAME", desc: "the repository's name on the coordinator", advanced: true },
      { ...WAIT(`The default is ${DEFAULT_WAIT_SEC}.`), advanced: true },
    ],
    notes: mode === "patch" ? ["The agent works on a snapshot, in the sandbox. The diff is never applied to your checkout: read it, then git apply it."] : ["The agent works on a snapshot of the repository, in the sandbox, on a worker where it's installed and signed in."],
    exitCodes: RUN_CODES,
    docs: "docs/sandbox.md",
    seeAlso: ["maison agent list", "maison agent compete"],
  })),
  {
    name: "agent compete",
    group: "Bigger work",
    summary: "several agents each make a patch; the passing ones are ranked",
    usage: ["maison agent compete TASK --test CMD [--agents A,B | --count N] [--path DIR] [options]"],
    args: [1, 2, "TASK"],
    examples: [
      ["maison agent compete \"fix the flaky test\" --test \"npm test\"", "the best 2 agents the pool has"],
      ["maison agent compete \"fix it\" --test \"make check\" --agents claude,codex", "two named agents"],
    ],
    options: [
      { flag: "--test CMD", desc: "the command that says whether a patch works" },
      { flag: "--agents A,B", desc: "which agents compete" },
      { flag: "--count N", desc: "how many agents, picked for you. The default is 2." },
      { flag: "--path DIR", desc: "the folder in the repository. The default is the current folder." },
      ...AGENT_BUDGET,
      { flag: "--repo NAME", desc: "the repository's name on the coordinator", advanced: true },
      { ...WAIT(`The default is ${DEFAULT_WAIT_SEC}.`), advanced: true },
    ],
    notes: ["Each patch is tested on its own copy. Smaller patches rank first, and one that edits tests ranks as risky. Nothing is applied to your checkout."],
    exitCodes: RUN_CODES,
    docs: "docs/sandbox.md",
  },
  {
    name: "agent pipeline",
    group: "Bigger work",
    summary: "one agent implements, the tests run, another reviews, repeat",
    usage: ["maison agent pipeline TASK --test CMD [--agent A] [--reviewer B] [--rounds N] [--path DIR] [options]"],
    args: [1, 2, "TASK"],
    examples: [
      ["maison agent pipeline \"add retries to the client\" --test \"npm test\"", "two rounds at most"],
      ["maison agent pipeline \"port to v2\" --test \"go test ./...\" --reviewer claude --rounds 3", "three rounds"],
    ],
    options: [
      { flag: "--test CMD", desc: "the command that says whether a change works" },
      { flag: "--agent A", desc: "the agent that writes the change", values: AGENT_CHOICES },
      { flag: "--reviewer B", desc: "the agent that reviews it", values: AGENT_CHOICES },
      { flag: "--rounds N", desc: "at most N rounds. The default is 2." },
      { flag: "--path DIR", desc: "the folder in the repository. The default is the current folder." },
      ...AGENT_BUDGET,
      { flag: "--repo NAME", desc: "the repository's name on the coordinator", advanced: true },
      { ...WAIT(`The default is ${DEFAULT_WAIT_SEC}.`), advanced: true },
    ],
    exitCodes: RUN_CODES,
    docs: "docs/sandbox.md",
  },
  {
    name: "agent init-docs",
    group: "Bigger work",
    summary: "tell coding agents in this repository how to build with Maison",
    usage: ["maison agent init-docs [PATH] [--dry-run]"],
    args: [0, 1, "PATH"],
    examples: [["maison agent init-docs", "adds a block to AGENTS.md, CLAUDE.md and .github/copilot-instructions.md"], ["maison agent init-docs --dry-run", "which files it would change"]],
    options: [DRY_RUN],
    notes: ["PATH defaults to the top of the git repository here. Running it again updates the block in place."],
    aliases: ["init-agent-docs"],
    exitCodes: BASIC_CODES,
    docs: "docs/agent-instructions.md",
  },
  {
    name: "schedule",
    group: "Bigger work",
    summary: "nightly and triggered runs",
    usage: ["maison schedule list|show|runs|run|add|rm|digest"],
    examples: [
      ["maison schedule add nightly --cron @nightly --repo app --command \"npm test\"", "every night"],
      ["maison schedule list", "each schedule, its next run and its last result"],
    ],
    options: [],
    docs: "docs/schedules.md",
    seeAlso: ["maison schedule add"],
  },
  { name: "schedule list", group: "Bigger work", summary: "each schedule, its next run and its last result", usage: ["maison schedule list [--json]"], examples: [["maison schedule list", "one schedule per line"]], options: [JSON_OPT], exitCodes: BASIC_CODES, docs: "docs/schedules.md" },
  { name: "schedule show", group: "Bigger work", summary: "one schedule in full, with its recent runs", usage: ["maison schedule show NAME [--json]"], args: [1, 1, "NAME"], examples: [["maison schedule show nightly", "its triggers, rules and runs"]], options: [JSON_OPT], exitCodes: BASIC_CODES, docs: "docs/schedules.md" },
  { name: "schedule runs", group: "Bigger work", summary: "a schedule's past runs and their outcomes", usage: ["maison schedule runs NAME [--json]"], args: [1, 1, "NAME"], examples: [["maison schedule runs nightly", "one run per line"]], options: [JSON_OPT], exitCodes: BASIC_CODES, docs: "docs/schedules.md" },
  { name: "schedule run", group: "Bigger work", summary: "run a schedule now", usage: ["maison schedule run NAME [--json]"], args: [1, 1, "NAME"], examples: [["maison schedule run nightly", "now, or it says what it waits for"]], options: [JSON_OPT], exitCodes: BASIC_CODES, docs: "docs/schedules.md" },
  { name: "schedule rm", group: "Bigger work", summary: "remove a schedule", usage: ["maison schedule rm NAME [--yes]"], args: [1, 1, "NAME"], examples: [["maison schedule rm nightly", "its past runs go too"]], options: [YES], notes: ["At a terminal it asks first."], exitCodes: BASIC_CODES, docs: "docs/schedules.md" },
  { name: "schedule digest", group: "Bigger work", summary: "what the schedules did in the last day", usage: ["maison schedule digest [--hours N] [--json]"], examples: [["maison schedule digest", "the last 24 hours"], ["maison schedule digest --hours 72", "the last 3 days"]], options: [{ flag: "--hours N", desc: "how far back. The default is 24." }, JSON_OPT], exitCodes: BASIC_CODES, docs: "docs/schedules.md" },
  {
    name: "schedule add",
    group: "Bigger work",
    summary: "add or change a schedule (needs a settings key)",
    usage: [
      "maison schedule add NAME (--cron EXPR | --poll MIN | --webhook)",
      "    (--repo R | --url GIT_URL) (--command CMD | --plugin P) [options]",
      "maison schedule add NAME --file SCHEDULE.jsonc",
    ],
    args: [1, 1, "NAME"],
    examples: [
      ["maison schedule add nightly --cron @nightly --repo app --command \"npm test\"", "the latest push of app, every night"],
      ["maison schedule add main --poll 10 --url https://github.com/you/app.git --command \"make check\"", "each new commit on main"],
      ["maison schedule add package --webhook --repo app --command \"npm run package\"", "whenever its hook is called"],
    ],
    options: [
      { flag: "--cron EXPR", desc: "a cron time in the coordinator's local time, or @nightly" },
      { flag: "--poll MIN", desc: "check the branch every MIN minutes and run on a new commit" },
      { flag: "--webhook", desc: "run when POST /api/schedules/NAME/hook is called" },
      { flag: "--repo R", desc: "the latest snapshot pushed for R" },
      { flag: "--url GIT_URL", desc: "a branch the coordinator fetches. The repository must be trusted." },
      { flag: "--command CMD", desc: "the command to run" },
      { flag: "--plugin P", desc: "a plugin to run instead of a command" },
      { flag: "--file FILE", desc: "the whole schedule from a file" },
      { flag: "--branch B", desc: "the branch for --url. The default is main.", advanced: true },
      { flag: "--token-secret S", desc: "the secret holding a token for --url", advanced: true },
      { flag: "--all-os", desc: "run the command once on each OS", advanced: true },
      { flag: "--same GLOB", desc: "with --all-os: files that every system must write the same", advanced: true },
      { flag: "--os OS", desc: "run on this OS", values: ["macos", "linux", "windows"], advanced: true },
      { ...NEEDS, advanced: true },
      { ...WORKER, advanced: true },
      { flag: "--quiet HH:MM-HH:MM", desc: "don't start a run in these hours", advanced: true },
      { flag: "--idle MIN", desc: "wait until nobody has used the workers for MIN minutes", advanced: true },
      { flag: "--defer-max MIN", desc: "give up on a run that has waited MIN minutes", advanced: true },
      { flag: "--description TEXT", desc: "a line saying what the schedule is for", advanced: true },
      { flag: "--timeout SEC", desc: "cancel a run after SEC seconds", advanced: true },
      { flag: "--disabled", desc: "add it switched off", advanced: true },
      { ...JSON_OPT, advanced: true },
    ],
    notes: ["A run waits while the workers it needs are busy with other programs."],
    exitCodes: BASIC_CODES,
    docs: "docs/schedules.md",
  },

  // ---------------- The pool ----------------
  {
    name: "worker",
    group: "The pool",
    summary: "list, forget and measure workers, and make join codes",
    usage: ["maison worker list|forget|rebench|rescan|join-code|move-data", "maison worker run|init|detect|hardware"],
    examples: [
      ["maison worker list", "one line per worker"],
      ["maison worker join-code", "a code a new worker joins with"],
      ["maison worker forget old-laptop", "remove a worker that's gone"],
    ],
    options: [],
    seeAlso: ["maison workers"],
  },
  {
    name: "worker forget",
    group: "The pool",
    summary: "remove an offline worker from the pool",
    usage: ["maison worker forget ID [--yes] [--dry-run] [--json]"],
    args: [1, 1, "a worker ID"],
    examples: [["maison worker forget old-laptop", "it can join again later"], ["maison worker forget old-laptop --dry-run", "whether it would be removed"]],
    options: [YES, DRY_RUN, JSON_OPT],
    notes: ["At a terminal it asks first. A worker that's online can't be forgotten."],
    aliases: ["forget-worker"],
    exitCodes: BASIC_CODES,
  },
  {
    name: "worker rebench",
    group: "The pool",
    summary: "measure a worker's CPU again, while it's idle",
    usage: ["maison worker rebench ID|all [--json]"],
    args: [1, 1, "a worker ID, or all"],
    examples: [
      ["maison worker rebench pc-1", "one worker"],
      ["maison worker rebench all", "every online worker"],
    ],
    options: [JSON_OPT],
    aliases: ["rebench"],
    exitCodes: BASIC_CODES,
  },
  {
    name: "worker rescan",
    group: "The pool",
    summary: "make a worker check its tools again, without the benchmark",
    usage: ["maison worker rescan ID|all [--json]"],
    args: [1, 1, "a worker ID, or all"],
    examples: [
      ["maison worker rescan pc-1", "after installing or updating a tool there"],
      ["maison worker rescan all", "every online worker"],
    ],
    options: [JSON_OPT],
    notes: [
      "A worker keeps what it found for a day and checks again when a tool's program changes on disk. Rescan makes it check now, ignoring what it kept. It waits for the worker to register again and lists the tools it found.",
      "A worker that's running jobs checks once they finish. maison worker rebench also measures the CPU.",
    ],
    seeAlso: ["maison worker rebench"],
    exitCodes: [[0, "every worker checked again, or will once its jobs finish"], [2, "a worker isn't online, can't rescan, or didn't register again"]],
  },
  {
    name: "worker join-code",
    group: "The pool",
    summary: "a code a new worker joins the pool with (needs an owner key)",
    usage: ["maison worker join-code [--uses N] [--expires MIN] [--json]"],
    examples: [
      ["maison worker join-code", "one use, valid for 60 minutes"],
      ["maison worker join-code --uses 5 --expires 1440", "five machines, within a day"],
    ],
    options: [
      { flag: "--uses N", desc: "how many workers can join with it. The default is 1." },
      { flag: "--expires MIN", desc: "minutes until it stops working. The default is 60." },
      JSON_OPT,
    ],
    notes: ["The code alone goes to standard output. On the new machine: maison setup join --url URL --code CODE."],
    aliases: ["join-code"],
    exitCodes: BASIC_CODES,
    seeAlso: ["maison setup join"],
  },
  {
    name: "worker move-data",
    group: "The pool",
    summary: "move this worker's bulky folders to another disk",
    usage: ["maison worker move-data --to DIR [--dry-run] [--yes] [--wait-min N] [--no-measure]"],
    args: [0, 1, "DIR"],
    examples: [
      ["maison worker move-data --to /mnt/big/maison --dry-run", "what would move, and both disks' speed"],
      ["maison worker move-data --to D:\\maison", "move them"],
    ],
    options: [
      { flag: "--to DIR", desc: "the folder on the other disk" },
      { flag: "--dry-run", desc: "show what would move, and move nothing" },
      YES,
      { flag: "--wait-min N", desc: "wait up to N minutes for running jobs to end", advanced: true },
      { flag: "--no-measure", desc: "don't time the disks", advanced: true },
      { flag: "--no-service", desc: "don't stop and start the worker service", advanced: true },
    ],
    notes: ["Run it on the worker's machine. Workspaces, clones, job folders and caches move, and warm workspaces stay warm. It refuses when DIR is too small. At a terminal it asks first."],
    aliases: ["move-data"],
    exitCodes: BASIC_CODES,
  },
  {
    name: "models",
    group: "The pool",
    summary: "the pool's local model servers, and which can answer now",
    usage: ["maison models [--json]"],
    examples: [["maison models", "each server, its models, and what's loaded"]],
    options: [JSON_OPT],
    notes: ["Nothing loads a model to answer this."],
    exitCodes: BASIC_CODES,
    seeAlso: ["maison proxy"],
  },
  {
    name: "discover",
    group: "The pool",
    summary: "look for coordinators on this network",
    usage: ["maison discover [--times N] [--timeout SEC] [--json]"],
    examples: [
      ["maison discover", "one try, 5 seconds"],
      ["maison discover --times 10", "ten tries, to see whether mDNS is reliable here"],
    ],
    options: [
      { flag: "--times N", desc: "try N times. The default is 1." },
      { flag: "--timeout SEC", desc: "wait SEC seconds each try. The default is 5." },
      JSON_OPT,
    ],
    notes: ["It uses mDNS and ignores the saved address."],
    exitCodes: [[0, "every try found one"], [1, "a try found none"]],
    docs: "docs/networks.md",
  },

  // ---------------- Setup and admin ----------------
  {
    name: "gpus",
    group: "Setup and admin",
    summary: "this machine's GPUs and what each one offers",
    usage: ["maison gpus [--json | --raw] [--fresh]"],
    examples: [
      ["maison gpus", "each GPU, its memory, and its render and encode support"],
      ["maison gpus --fresh", "read them again, after a driver update"],
      ["maison gpus --raw", "what was read, to attach to an issue"],
    ],
    options: [JSON_OPT, { flag: "--raw", desc: "the raw output of each tool it asked, read now" }, FRESH],
    notes: ["It reads this machine only, and sends nothing anywhere. A reading from the last day is used while the GPU tools are unchanged, and the output says so."],
    exitCodes: BASIC_CODES,
    docs: "docs/gpus.md",
  },
  {
    name: "config",
    group: "Setup and admin",
    summary: "show or save the coordinator's address, and a key from a file",
    usage: ["maison config [--url URL] [--token-file FILE | --token-stdin] [--json]"],
    examples: [
      ["maison config --url https://mac-mini:7878", "pins the coordinator's certificate"],
      ["maison config --url https://mac-mini:7878 --token-file key.txt", "with a key made elsewhere"],
      ["maison config", "what's saved now"],
    ],
    options: [
      { flag: "--url URL", desc: "the coordinator's address" },
      { flag: "--token-file FILE", desc: "read the key from FILE. - is standard input." },
      { flag: "--token-stdin", desc: "read the key from standard input", hidden: true },
      { ...JSON_OPT, desc: "with no other option, print the saved address and key's name as JSON" },
    ],
    notes: ["Over HTTPS the key the coordinator's certificate presents is pinned now. Compare it with the dashboard's Access page. maison login does all this for you."],
    exitCodes: BASIC_CODES,
    seeAlso: ["maison login"],
  },
  {
    name: "keys",
    group: "Setup and admin",
    summary: "list, create and revoke keys (needs an owner key)",
    usage: ["maison keys list", "maison keys create NAME --scopes SCOPE[,SCOPE]", "maison keys revoke ID|NAME"],
    examples: [
      ["maison keys list", "each key, its scopes and when it was last used"],
      ["maison keys create ci --scopes submit,read", "a key for a CI job"],
    ],
    options: [],
    notes: ["Scopes: owner is everything; settings, submit and read are what they say; models is the /v1 gateway only; worker is for a worker."],
    seeAlso: ["maison login"],
  },
  { name: "keys list", group: "Setup and admin", summary: "each key, its scopes and when it was last used", usage: ["maison keys list [--json]"], examples: [["maison keys list", "revoked keys too"]], options: [JSON_OPT], exitCodes: BASIC_CODES },
  {
    name: "keys create",
    group: "Setup and admin",
    summary: "make a key; it's printed once, alone on standard output",
    usage: ["maison keys create NAME --scopes SCOPE[,SCOPE] [--profile P]"],
    args: [1, 1, "NAME"],
    examples: [
      ["maison keys create ci --scopes submit,read", "for a CI job"],
      ["maison keys create gateway --scopes models > key.txt", "for an app that uses the /v1 gateway"],
    ],
    options: [
      { flag: "--scopes LIST", desc: "what the key may do", values: ["owner", "settings", "submit", "read", "models", "worker"], list: true },
      { flag: "--profile P", desc: "a settings profile for the key", advanced: true },
    ],
    notes: ["Keys are stored hashed, so a lost key can't be shown again. Revoke it and make another."],
    exitCodes: BASIC_CODES,
  },
  { name: "keys revoke", group: "Setup and admin", summary: "revoke a key; it stops working within seconds", usage: ["maison keys revoke ID|NAME [--yes]"], args: [1, 1, "a key ID or name"], examples: [["maison keys revoke ci", "by name"], ["maison keys revoke mk-4f1a --yes", "by ID, without asking"]], options: [YES], notes: ["At a terminal it asks first."], exitCodes: BASIC_CODES },
  {
    name: "secrets",
    group: "Setup and admin",
    summary: "named secrets that jobs get as environment variables",
    usage: ["maison secrets list", "maison secrets set NAME [--repos A,B] [--plugins P] [--workers W] [--keys K] < FILE", "maison secrets rm NAME"],
    examples: [
      ["maison secrets set NPM_TOKEN --repos app < token.txt", "app's jobs can ask for it"],
      ["maison secrets list", "names and bindings, never the values"],
    ],
    options: [],
    notes: ["A job gets a secret with --secret NAME when the secret is bound to its repository or plugin, and it was sent with the owner's key or one that the secret names. Logs and files show [secret] in its place."],
  },
  { name: "secrets list", group: "Setup and admin", summary: "the secrets' names and bindings, never their values", usage: ["maison secrets list [--json]"], examples: [["maison secrets list", "one per line"]], options: [JSON_OPT], exitCodes: BASIC_CODES },
  {
    name: "secrets set",
    group: "Setup and admin",
    summary: "add or change a secret, its value from a file or standard input",
    usage: ["maison secrets set NAME [FILE|-] [--repos A,B] [--plugins P] [--workers W] [--keys K]"],
    args: [1, 2, "NAME"],
    examples: [
      ["maison secrets set NPM_TOKEN token.txt --repos app", "bound to one repository"],
      ["maison secrets set NPM_TOKEN - --repos app < token.txt", "the value from standard input"],
      ["maison secrets set NPM_TOKEN --workers pc-1", "change where it may go, keeping the value"],
      ["maison secrets set NPM_TOKEN --keys ci,ana-laptop", "let these keys' jobs use it too"],
    ],
    options: [
      { flag: "--repos A,B", desc: "the repositories whose jobs may have it" },
      { flag: "--plugins P", desc: "the plugins whose jobs may have it. A repository's own plugin is REPO/PLUGIN." },
      { flag: "--workers W", desc: "the workers it may go to. The default is any." },
      { flag: "--keys K", desc: "the keys whose jobs may have it, beside the owner's (names from maison keys list)" },
    ],
    exitCodes: BASIC_CODES,
  },
  { name: "secrets rm", group: "Setup and admin", summary: "delete a secret", usage: ["maison secrets rm NAME [--yes]"], args: [1, 1, "NAME"], examples: [["maison secrets rm NPM_TOKEN", "jobs that ask for it then fail"]], options: [YES], notes: ["At a terminal it asks first."], exitCodes: BASIC_CODES },
  {
    name: "dashboard",
    group: "Setup and admin",
    summary: "a one-time sign-in link for the dashboard",
    usage: ["maison dashboard link"],
    examples: [["maison dashboard link", "a link that signs a browser in as this key"]],
    options: [],
  },
  {
    name: "dashboard link",
    group: "Setup and admin",
    summary: "a one-time link that signs a browser in as this CLI's key",
    usage: ["maison dashboard link [--json]"],
    examples: [["maison dashboard link", "valid for 5 minutes, once"]],
    options: [JSON_OPT],
    aliases: ["dashboard-link"],
    exitCodes: BASIC_CODES,
  },
  {
    name: "indicator",
    group: "Setup and admin",
    summary: "show the pool in the top bar, the menu bar or on the taskbar",
    usage: ["maison indicator on", "maison indicator off", "maison indicator show", "maison indicator setup"],
    args: [1, 1, "on, off, show or setup"],
    examples: [
      ["maison indicator on", "turn it on for this user, now and at each sign-in"],
      ["maison indicator off", "turn it off and delete its settings"],
      ["maison indicator show", "the pool and machine it is connected to"],
      ["maison indicator setup", "only write its settings, for an indicator you start yourself"],
    ],
    options: [],
    notes: ["Its settings hold this user's key. They go in the indicator's own folder, readable by this user only.", "It takes GNOME 45 or newer, or Maison from the Mac or Windows installer. An update changes it to the new version."],
    exitCodes: BASIC_CODES,
    docs: "docs/indicators.md",
  },
  {
    name: "proxy",
    group: "Setup and admin",
    summary: "a local /v1 server for OpenAI-compatible apps",
    usage: ["maison proxy [--port N]"],
    examples: [["maison proxy", "point the app at http://127.0.0.1:11435/v1, with any API key"]],
    options: [{ flag: "--port N", desc: "the port on 127.0.0.1. The default is 11435." }],
    notes: ["It forwards to the coordinator over the pinned connection, with this machine's key. It runs until you stop it."],
    exitCodes: BASIC_CODES,
    seeAlso: ["maison models"],
  },
  {
    name: "completion",
    group: "Setup and admin",
    summary: "tab completion for bash, zsh, fish or PowerShell",
    usage: ["maison completion SHELL"],
    args: [1, 1, "a shell: bash, zsh, fish or powershell"],
    examples: [
      ['eval "$(maison completion bash)"', "in ~/.bashrc"],
      ['eval "$(maison completion zsh)"', "in ~/.zshrc"],
      ["maison completion fish > ~/.config/fish/completions/maison.fish", "for fish"],
      ["maison completion powershell | Out-String | Invoke-Expression", "in $PROFILE"],
    ],
    options: [],
    notes: ["It prints a script for the shell to load. The commands and options in it come from the same definitions as this help."],
    exitCodes: BASIC_CODES,
  },
  {
    name: "doctor",
    group: "Setup and admin",
    summary: "check this machine and the pool, and say what to fix",
    usage: ["maison doctor [--machine] [--data DIR] [--json]"],
    examples: [
      ["maison doctor", "this machine, then the pool its coordinator sees"],
      ["maison doctor --machine", "this machine only"],
    ],
    options: [
      { flag: "--machine", desc: "check this machine only, not the pool" },
      { flag: "--data DIR", desc: "the data folder of this machine's services. The default is the usual one.", advanced: true },
      JSON_OPT,
    ],
    notes: [
      "On this machine it checks Node, the installed files, the config files, free space, the services and the logs, and whether the coordinator sees its worker. In the pool it checks the coordinator's storage and clock, each worker, workers whose recent jobs mostly ended in error (online isn't the same as working), and jobs that have waited a long time.",
      "It only reads: it changes no file, service or setting. Problems come first, each with what to do.",
    ],
    exitCodes: [[1, "it found a problem to fix (a check to look at alone exits 0)"]],
    seeAlso: ["maison setup status", "maison report-bundle"],
  },
  {
    name: "report-bundle",
    group: "Plumbing",
    summary: "one file for a bug report, with secrets and names taken out",
    usage: ["maison report-bundle [--out FILE] [--lines N] [--machine] [--data DIR]"],
    examples: [
      ["maison report-bundle", "writes maison-report-<date>.tar.gz here"],
      ["maison report-bundle -o /tmp/report.tar.gz --lines 500", "somewhere else, with less of each log"],
    ],
    options: [
      { flag: "-o, --out FILE", desc: "where to write it. The default is maison-report-<date>.tar.gz in this folder." },
      { flag: "--lines N", desc: "how many of the last lines of each log to include. The default is 2000." },
      { flag: "--machine", desc: "this machine only: don't ask the coordinator about the pool" },
      { flag: "--data DIR", desc: "the data folder of this machine's services. The default is the usual one.", advanced: true },
    ],
    notes: [
      "It has the versions, maison doctor's checks, the config files and the end of each log. Secrets and keys, this machine's name, the user, worker names, the coordinator's address, private paths and IP and email addresses are replaced first.",
      "That is done as well as it can be: read the files before you send them. It only reads, and writes nothing but the bundle.",
    ],
    exitCodes: [[2, "it couldn't write the bundle"]],
    seeAlso: ["maison doctor"],
  },
  {
    name: "update",
    group: "Setup and admin",
    summary: "move this machine to another release, or back",
    usage: ["maison update [RELEASE] [--check] [--timeout SEC] [--data DIR] [--json]", "maison update --rollback", "maison update list|upload|rm"],
    args: [0, 1, "RELEASE"],
    examples: [
      ["maison update", "to the release the coordinator runs"],
      ["maison update v0.3.0", "to a release by its tag, version, id or commit"],
      ["maison update --check", "say what it would do, and change nothing"],
      ["maison update --rollback", "back to the version before"],
    ],
    options: [
      { flag: "--check", desc: "say which release it would install and which services it would restart, and change nothing" },
      { flag: "--rollback", desc: "go back to the version that ran before the last update" },
      { flag: "--timeout SEC", desc: "how long each service has to come up on the new release before it goes back. The default is 300." },
      { flag: "--data DIR", desc: "the data folder of this machine's services. The default is the usual one.", advanced: true },
      { flag: "--archive FILE", desc: "the release's archive, already on this machine", hidden: true },
      { flag: "--service", desc: "started by one of this machine's services", hidden: true },
      { flag: "--restore-database", desc: "put back the database from before the last update", hidden: true },
      JSON_OPT,
    ],
    notes: [
      "It downloads the release from the coordinator, checks it against its manifest and unpacks it beside the version in use, or in a folder of this user's when an installer put Maison here. Then it restarts this machine's Maison services, and waits until they run the new commit. If one doesn't, it goes back.",
      "Run it as the user the services run as. It needs no sudo or administrator. A git checkout is updated with git instead: see docs/checkout.md.",
    ],
    exitCodes: [
      [1, "the update ran and a service didn't come up on the new release, so it went back to the one before"],
      [2, "it couldn't be done, and nothing changed: a git checkout, no such release, a release that doesn't match its manifest, or the coordinator unreachable"],
    ],
    seeAlso: ["maison update list", "maison setup status"],
    docs: "docs/updating.md",
  },
  {
    name: "update list",
    group: "Setup and admin",
    summary: "the releases the coordinator keeps for machines to update to",
    usage: ["maison update list [--json]"],
    examples: [["maison update list", "newest first, and which one the coordinator runs"]],
    options: [JSON_OPT],
    notes: ["A release is named by its version and commit, such as 0.2.0-3650cd5. Every machine runs what is here, so adding or removing one needs an owner's key."],
    exitCodes: BASIC_CODES,
    docs: "docs/updating.md",
  },
  {
    name: "update upload",
    group: "Setup and admin",
    summary: "add a release you built to the coordinator (needs an owner key)",
    usage: ["maison update upload [DIR] [--json]"],
    args: [0, 1, "DIR"],
    examples: [["maison update upload release", "after scripts/release/build.mjs and index.mjs wrote ./release"]],
    options: [JSON_OPT],
    notes: ["DIR has the release.json that scripts/release/index.mjs writes, and the archives it names. The coordinator checks each archive's SHA-256 against it. The default DIR is ./release."],
    exitCodes: BASIC_CODES,
  },
  { name: "update rm", group: "Setup and admin", summary: "remove a release from the coordinator (needs an owner key)", usage: ["maison update rm RELEASE [--yes]"], args: [1, 1, "RELEASE"], examples: [["maison update rm 0.2.0-3650cd5", "machines can't update to it after this"]], options: [YES], notes: ["At a terminal it asks first. Machines that run it keep running it."], exitCodes: BASIC_CODES },
  {
    name: "version",
    group: "Setup and admin",
    summary: "this CLI's version and commit, or the coordinator's",
    usage: ["maison version [--changes | --coordinator] [--json]", "maison --version"],
    examples: [
      ["maison version", "this CLI"],
      ["maison version --changes", "what is new since the version it replaced"],
      ["maison version --coordinator", "the coordinator it talks to"],
    ],
    options: [{ flag: "--changes", desc: "the version it replaced, and what changed since" }, { flag: "--coordinator", desc: "the coordinator's version instead" }, JSON_OPT],
    exitCodes: BASIC_CODES,
  },

  // ---------------- Plumbing ----------------
  {
    name: "push",
    group: "Plumbing",
    summary: "upload a snapshot of this repository and print its bundle ID",
    usage: ["maison push [--repo NAME] [--full] [--json]"],
    examples: [["maison push --json", "for a script that submits jobs itself"]],
    options: [
      { flag: "--repo NAME", desc: "the repository's name on the coordinator" },
      { flag: "--full", desc: "upload the whole snapshot, even what the coordinator already has" },
      JSON_OPT,
    ],
    exitCodes: BASIC_CODES,
    seeAlso: ["maison submit", "maison run"],
  },
  {
    name: "submit",
    group: "Plumbing",
    summary: "submit a job for a pushed snapshot",
    usage: ["maison submit --bundle ID --type T --action A [options]"],
    examples: [["maison submit --bundle b-1c2d3e --type node --action test --wait 50", "and wait for it"]],
    options: [
      { flag: "--bundle ID", desc: "the bundle ID that maison push printed" },
      { flag: "--type T", desc: "the kind of project, such as node or dotnet" },
      { flag: "--action A", desc: "build, test or run" },
      { flag: "--wait SEC", desc: "wait up to SEC seconds for it to finish", optionalValue: true },
      JSON_OPT,
      ...["--ref REF", "--repo NAME", "--command CMD", "--arg A", "--cwd DIR", "--timeout SEC", "--os OS", "--worker W", "--version V", "--label L", "--artifacts GLOB", "--secret NAME"].map((flag) => ({ flag, desc: "as for maison run", advanced: true })),
      ...["--clean", "--keep-on-failure", "--sandbox"].map((flag) => ({ flag, desc: "as for maison run", advanced: true })),
    ],
    exitCodes: RUN_CODES,
    seeAlso: ["maison push", "maison run"],
  },
  {
    name: "mcp",
    group: "Plumbing",
    summary: "Maison's MCP server over standard input and output, for coding agents",
    usage: ["maison mcp [--profile P]"],
    examples: [["claude mcp add maison -- maison mcp", "add it to Claude Code by hand"]],
    options: [{ flag: "--profile P", desc: "a settings profile", advanced: true }],
    notes: ["maison setup AGENT adds it to an AI app for you, such as claude, codex, grok or antigravity. It uses the key maison login saved."],
    docs: "docs/mcp.md",
    seeAlso: ["maison setup"],
  },
  {
    name: "token",
    group: "Plumbing",
    summary: "print the saved key",
    usage: ["maison token"],
    examples: [["maison token > key.txt", "the key in a file, for a script or another tool"]],
    options: [],
    exitCodes: BASIC_CODES,
  },
  {
    name: "whoami",
    group: "Plumbing",
    summary: "which key this CLI uses, and what it may do",
    usage: ["maison whoami [--json]"],
    examples: [["maison whoami", "the key's name and scopes"]],
    options: [JSON_OPT],
    exitCodes: BASIC_CODES,
  },
  {
    name: "coordinator",
    group: "Plumbing",
    summary: "this machine's coordinator program: run, init, backup and more",
    usage: ["maison coordinator COMMAND"],
    examples: [
      ["maison coordinator backup pool.mbak", "a backup of the coordinator's data"],
      ["maison coordinator reset-owner", "a new one-time setup link for the dashboard"],
    ],
    options: [],
    aliases: ["maison-coordinator"],
  },
  {
    name: "helper",
    group: "Plumbing",
    summary: "this machine's helper program, for agent sessions",
    usage: ["maison helper COMMAND"],
    examples: [["maison helper status", "whether the helper runs, and its coordinator"]],
    options: [],
    aliases: ["maison-helper"],
    docs: "docs/helper.md",
  },

  // ---------------- The programs' own commands ----------------
  // The CLI passes these on to the program (a release's launcher sends them straight to it), and each program prints
  // this help for --help. Services start the programs with `run`.
  { name: "coordinator run", group: "Plumbing", program: "coordinator", ownArgs: true, summary: "start the coordinator, as its service does", usage: ["maison coordinator run"], examples: [["maison coordinator run", "in the foreground, its log on the terminal"]], options: [], notes: ["Its data folder is MAISON_HOME. It refuses to start in a data folder that belongs to a worker."], exitCodes: BASIC_CODES },
  {
    name: "coordinator init", group: "Plumbing", program: "coordinator", ownArgs: true,
    summary: "make this machine a coordinator by writing its config",
    usage: ["maison coordinator init [--port N]"],
    examples: [["maison coordinator init", "on port 7878"], ["maison coordinator init --port 8443", "on another port"]],
    options: [{ flag: "--port N", desc: "the port it listens on. The default is 7878." }],
    notes: ["maison setup coordinator does this and installs the service too. Use init alone for a coordinator you start yourself."],
    exitCodes: BASIC_CODES,
  },
  { name: "coordinator reset-owner", group: "Plumbing", program: "coordinator", ownArgs: true, summary: "end the owner's sessions and write a new one-time setup link", usage: ["maison coordinator reset-owner"], examples: [["maison coordinator reset-owner", "when the owner can't sign in any more"]], options: [], notes: ["Run it on the coordinator's machine. The link is in the data folder's config folder."], exitCodes: BASIC_CODES },
  {
    name: "coordinator switch-over", group: "Plumbing", program: "coordinator", ownArgs: true,
    summary: "turn keys on for a pool that runs without them",
    usage: ["maison coordinator switch-over start [--hours N]", "maison coordinator switch-over finish|abort"],
    examples: [["maison coordinator switch-over start", "machines without a key work for 24 more hours"], ["maison coordinator switch-over finish", "from now on, every request needs a key"]],
    options: [{ flag: "--hours N", desc: "how long machines without a key keep working. The default is 24." }],
    exitCodes: BASIC_CODES,
  },
  { name: "coordinator print-token", group: "Plumbing", program: "coordinator", ownArgs: true, summary: "print the enrollment or client token from the config", usage: ["maison coordinator print-token enrollment|client"], examples: [["maison coordinator print-token client > key.txt", "into a file, not onto the screen"]], options: [], notes: ["These are the tokens of a pool from before keys. A new pool uses maison login and join codes."], exitCodes: BASIC_CODES },
  {
    name: "coordinator backup", group: "Plumbing", program: "coordinator", ownArgs: true,
    summary: "back up the coordinator's database and config to a file",
    usage: ["maison coordinator backup FILE [--with-assets] [--with-artifacts] [--passphrase-file F]"],
    examples: [["maison coordinator backup pool.mbak", "the database and config"], ["maison coordinator backup all.mbak --with-assets --with-artifacts", "everything it keeps"]],
    options: [
      { flag: "--with-assets", desc: "add the asset store: models, tools and plugin files" },
      { flag: "--with-artifacts", desc: "add the files that jobs kept" },
      { flag: "--passphrase-file F", desc: "encrypt the backup with the passphrase in F" },
    ],
    exitCodes: BASIC_CODES,
  },
  {
    name: "coordinator restore", group: "Plumbing", program: "coordinator", ownArgs: true,
    summary: "restore a backup into a new, empty install",
    usage: ["maison coordinator restore FILE [--public-url URL] [--passphrase-file F]"],
    examples: [["maison coordinator restore pool.mbak", "into an empty data folder"]],
    options: [
      { flag: "--public-url URL", desc: "the address machines reach it at, when that changed" },
      { flag: "--passphrase-file F", desc: "the passphrase the backup was made with" },
    ],
    notes: ["It refuses a data folder that already has a coordinator in it."],
    exitCodes: BASIC_CODES,
  },
  { name: "worker run", group: "The pool", program: "worker", ownArgs: true, aliases: ["maison-worker run"], summary: "start this machine's worker, as its service does", usage: ["maison worker run"], examples: [["maison worker run", "in the foreground, its log on the terminal"]], options: [], notes: ["Its data folder is MAISON_HOME, and its coordinator is the one in the folder's worker.json."], exitCodes: BASIC_CODES },
  {
    name: "worker init", group: "The pool", program: "worker", ownArgs: true, aliases: ["maison-worker init"],
    summary: "write this machine's worker config and join a coordinator",
    usage: ["maison worker init --url URL --join CODE [--id ID] [--labels A,B] [--max-jobs N]"],
    examples: [["maison worker init --url https://mac-mini:7878 --join 4F2K-9QXA", "join with a code from maison worker join-code"]],
    options: [
      { flag: "--url URL", desc: "the coordinator's address" },
      { flag: "--join CODE", desc: "a join code from the owner" },
      { flag: "--fingerprint F", desc: "the pool's key fingerprint, from its Access page. Needed when the pool was set up anew.", advanced: true },
      { flag: "--id ID", desc: "the worker's name. The default is the machine's name." },
      { flag: "--labels A,B", desc: "labels that jobs can ask for" },
      { flag: "--max-jobs N", desc: "how many jobs it runs at once. The default is a quarter of the cores." },
      { flag: "--token-file FILE", desc: "a worker key in a file, instead of a join code", advanced: true },
      { flag: "--token-stdin", desc: "a worker key from standard input", hidden: true },
      { flag: "--from-local-coordinator", desc: "gone: it says how to pair instead", hidden: true },
    ],
    notes: ["maison setup join does this and installs the service too."],
    exitCodes: BASIC_CODES,
  },
  { name: "worker detect", group: "The pool", program: "worker", ownArgs: true, aliases: ["maison-worker detect"], summary: "what this worker would report: its OS, tools and benchmark", usage: ["maison worker detect [--fresh]"], examples: [["maison worker detect", "as JSON, without joining anything"], ["maison worker detect --fresh", "check every toolchain and run the benchmark again"]], options: [FRESH], notes: ["Answers from the last day are used while PATH and the programs are unchanged. It says so on standard error."], exitCodes: BASIC_CODES },
  {
    name: "worker hardware", group: "The pool", program: "worker", ownArgs: true, aliases: ["maison-worker hardware"],
    summary: "this machine's hardware, as its worker reports it",
    usage: ["maison worker hardware [--measure] [--json]"],
    examples: [["maison worker hardware", "CPU, memory, disks and GPUs"], ["maison worker hardware --measure", "with each disk's speed"]],
    options: [{ flag: "--measure", desc: "time each disk too, a few seconds each" }, JSON_OPT],
    exitCodes: BASIC_CODES,
  },
  {
    name: "helper init", group: "Plumbing", program: "helper", ownArgs: true,
    summary: "write this machine's helper config and pair it with a coordinator",
    usage: ["maison helper init [--url URL] [--join CODE] [--machine WORKER]"],
    examples: [["maison helper init --url https://mac-mini:7878 --join 4F2K-9QXA", "pair with a join code"]],
    options: [
      { flag: "--url URL", desc: "the coordinator's address" },
      { flag: "--join CODE", desc: "a join code from the owner" },
      { flag: "--fingerprint F", desc: "the pool's key fingerprint, from its Access page. Needed when the pool was set up anew.", advanced: true },
      { flag: "--machine WORKER", desc: "the worker on this machine that it belongs with" },
      { flag: "--id ID", desc: "the helper's name. The default is your user name on this machine.", advanced: true },
    ],
    notes: ["Every feature starts turned off. Turn them on in the helper's config file, which docs/helper.md describes."],
    exitCodes: BASIC_CODES,
    docs: "docs/helper.md",
  },
  { name: "helper run", group: "Plumbing", program: "helper", ownArgs: true, summary: "run the helper, and restart it when it stops or Maison updates", usage: ["maison helper run [--console]"], examples: [["maison helper run --console", "its log on the terminal too"]], options: [{ flag: "--console", desc: "write the log to the terminal as well as the log file" }, { flag: "--home DIR", desc: "the helper's folder, when it isn't the usual one", advanced: true }, { flag: "--url URL", desc: "the coordinator's address, instead of the config's", advanced: true }], exitCodes: BASIC_CODES, docs: "docs/helper.md" },
  { name: "helper serve", group: "Plumbing", program: "helper", ownArgs: true, summary: "the helper itself, with nothing to restart it", usage: ["maison helper serve"], examples: [["maison helper serve", "for testing; helper run is what keeps it going"]], options: [], exitCodes: BASIC_CODES, docs: "docs/helper.md" },
  { name: "helper install", group: "Plumbing", program: "helper", ownArgs: true, summary: "start the helper when you log in", usage: ["maison helper install [--name N] [--dry-run]"], examples: [["maison helper install", "a login item for this user"], ["maison helper install --dry-run", "what it would add"]], options: [{ flag: "--name N", desc: "the login item's name, for a second helper" }, DRY_RUN], exitCodes: BASIC_CODES, docs: "docs/helper.md" },
  { name: "helper uninstall", group: "Plumbing", program: "helper", ownArgs: true, summary: "stop starting the helper when you log in", usage: ["maison helper uninstall [--name N]"], examples: [["maison helper uninstall", "removes the login item"]], options: [{ flag: "--name N", desc: "the login item's name, for a second helper" }], exitCodes: BASIC_CODES, docs: "docs/helper.md" },
  { name: "helper status", group: "Plumbing", program: "helper", ownArgs: true, summary: "whether the helper runs, and its coordinator and features", usage: ["maison helper status [--json]"], examples: [["maison helper status", "one line each"]], options: [{ flag: "--json", desc: "print whether it is installed and running, as JSON" }], exitCodes: BASIC_CODES, docs: "docs/helper.md" },
  { name: "helper hooks", group: "Plumbing", program: "helper", ownArgs: true, summary: "add or remove the hooks that report agent sessions", usage: ["maison helper hooks install|remove [--settings FILE]"], examples: [["maison helper hooks install", "in ~/.claude/settings.json"]], options: [{ flag: "--settings FILE", desc: "the agent's settings file, when it isn't the usual one" }], exitCodes: BASIC_CODES, docs: "docs/helper.md" },
  { name: "helper hook", group: "Plumbing", program: "helper", ownArgs: true, summary: "what an agent's hook runs; not for typing", usage: ["maison helper hook"], examples: [["maison helper hook", "reads the hook's event from standard input"]], options: [{ flag: "--maison-hook", desc: "marks the hooks Maison added, so it finds them again", hidden: true }], exitCodes: BASIC_CODES, docs: "docs/helper.md" },
  { name: "helper version", group: "Plumbing", program: "helper", ownArgs: true, summary: "the helper's version and commit", usage: ["maison helper version"], examples: [["maison helper version", "such as 0.2.0+c5e1567"]], options: [], exitCodes: BASIC_CODES },
];

// `maison coordinator key ...` is `maison keys ...` on the coordinator's own machine, without a key (its data folder
// is the proof). It is made from the same definitions, so the two can't drift apart.
const LOCAL_KEYS = "On the coordinator's machine, without a key. From another machine, use maison keys with an owner's key.";
const asLocal = (s: string) => s.replace(/^maison keys/, "maison coordinator key");
for (const k of COMMANDS.filter((c) => c.name === "keys" || c.name.startsWith("keys ")).slice()) {
  COMMANDS.push({
    ...k,
    name: k.name.replace(/^keys/, "coordinator key"),
    group: "Plumbing",
    program: "coordinator",
    ownArgs: true,
    summary: k.name === "keys" ? "keys, on the coordinator's own machine, without a key" : k.summary.replace(" (needs an owner key)", ""),
    usage: k.usage.map(asLocal),
    examples: k.examples.map(([c, w]) => [asLocal(c), w] as [string, string]),
    notes: [LOCAL_KEYS, ...(k.notes ?? [])],
    seeAlso: [`maison ${k.name}`],
  });
}

/** `maison` with no arguments: the groups, and the commands in each. The rest are in `maison help --all`. */
export const OVERVIEW: [Group, string[]][] = [
  ["Start here", ["login", "run", "workers", "setup"]],
  ["Jobs", ["job", "logs", "artifacts", "cancel", "bisect"]],
  ["Bigger work", ["plugin", "app", "agent", "schedule"]],
  ["The pool", ["worker", "models", "discover"]],
  ["Setup and admin", ["doctor", "gpus", "config", "keys", "secrets", "dashboard", "indicator", "proxy", "completion", "update", "version"]],
];

/** The programs that `maison coordinator`, `maison worker` and `maison helper` reach, and each one's own commands. */
export const PROGRAM_COMMANDS: Record<Program, string[]> = { coordinator: [], worker: [], helper: [] };
for (const c of COMMANDS) if (c.program && !PROGRAM_COMMANDS[c.program].includes(c.name.split(" ")[1]!)) PROGRAM_COMMANDS[c.program].push(c.name.split(" ")[1]!);
for (const p of Object.values(PROGRAM_COMMANDS)) p.push("--version");

const byName = new Map(COMMANDS.map((c) => [c.name, c]));
export const commandDef = (name: string): CommandDef | undefined => byName.get(name);

/** The top-level names: `run`, `worker`, `keys`. */
export const TOP_LEVEL = [...new Set(COMMANDS.map((c) => c.name.split(" ")[0]!))];

/** The subcommands of a group: `worker` gives `list`, `forget`, ... */
export const subcommandsOf = (top: string): CommandDef[] => COMMANDS.filter((c) => c.name.startsWith(`${top} `));

/**
 * Which command `words` (argv without "maison") names: the longest match of a name, a short form or an old name.
 * Returns the definition, how many words it used, and the old name when one was used.
 */
export function resolveCommand(words: readonly string[]): { def: CommandDef; used: number; oldName?: string } | undefined {
  let best: { def: CommandDef; used: number; oldName?: string } | undefined;
  for (const def of COMMANDS) {
    const names: [string, string | undefined][] = [[def.name, undefined], ...(def.shortForms ?? []).map((n): [string, undefined] => [n, undefined]), ...(def.aliases ?? []).filter((a) => !a.startsWith("maison-")).map((a): [string, string] => [a, a])];
    for (const [n, old] of names) {
      const w = n.split(" ");
      if (w.every((x, i) => words[i] === x) && (!best || w.length > best.used)) best = { def, used: w.length, ...(old ? { oldName: old } : {}) };
    }
  }
  return best;
}

/** The flags a command takes: those with a value, those without, those with an optional value, and the short forms. */
export function flagsOf(def: CommandDef): { value: string[]; bool: string[]; optional: string[]; short: Map<string, string> } {
  const value: string[] = [];
  const bool: string[] = [];
  const optional: string[] = [];
  const short = new Map<string, string>();
  for (const o of def.ownArgs ? def.options : [...def.options, ...GLOBAL_OPTIONS]) {
    const [names, arg] = splitFlag(o.flag);
    const long = names.at(-1)!;
    for (const n of names.slice(0, -1)) short.set(n, long);
    if (o.optionalValue) optional.push(long);
    else (arg ? value : bool).push(long);
  }
  return { value, bool, optional, short };
}

/** "-o, --out DIR" gives [["-o", "--out"], "DIR"]. */
export function splitFlag(flag: string): [string[], string | undefined] {
  const [names, ...arg] = flag.split(" ").filter(Boolean).reduce<[string[], ...string[]]>(
    (acc, w) => (w.startsWith("-") && acc.length === 1 ? [[...acc[0], w.replace(/,$/, "")]] : [...acc, w]) as [string[], ...string[]],
    [[]],
  );
  return [names, arg.length ? arg.join(" ") : undefined];
}
