// Connecting an AI app to Maison: the app starts the stdio `maison mcp`, which reads the key `maison login` or setup
// saved, so no key goes into another program's config. Setup's page and `maison setup AGENT` both
// come here. The config files belong to other programs, so nothing changes until the person says so; the command
// shows the file and its new lines first (clig.dev: ask before changing another program's config).
//
// An app and its command line share their settings (Codex, Copilot, and the rest), except Claude: Claude Code, also inside
// the desktop app, has ~/.claude.json, and the app's chats have a file of their own.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseJsonc } from "@maison/shared";
import { AGENTS, maisonCommand, withoutTomlTable } from "./access.js";
import { winWord } from "./setup-service.js";
import { execQuietly, type TrustIo } from "./setup-trust.js";

export type AgentName = (typeof AGENTS)[number];

/** One change: a file's new text, or a command that the agent's own program runs. */
export type AgentChange = { file: string; before: string | null; after: string } | { argv: string[]; mayFail?: boolean; /** The file that the commands before it changed, to put Maison's entry back in when it fails. */ config?: string };

export interface AgentPlan {
  agent: AgentName;
  /** The program's name, as its users know it. */
  program: string;
  changes: AgentChange[];
}

const OTHERS = { grok: "Grok Build", antigravity: "Antigravity", qwen: "Qwen Code", kimi: "Kimi Code", opencode: "opencode" };
const NAMES: Record<AgentName, string> = { claude: "Claude Code", codex: "Codex", copilot: "Copilot CLI", ...OTHERS };

export class AgentSetupError extends Error {}

const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);

// ------------------------------------------------------------------------------------------ which apps are here

/** Where this machine's desktop apps are looked for. Only defaultIo has it, so a test never sees this machine's. */
export interface AppIo {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  exec: TrustIo["exec"];
  /** Folders of apps: .app bundles on a Mac, .desktop files on Linux. Windows is asked for its Start menu. */
  folders: string[];
}
export interface FoundApp {
  id: AgentName;
  name: string;
  /** The desktop app's own name, when it is installed. */
  desktop?: string;
  /** Whether its command is on PATH. */
  cli: boolean;
}

export const APP_NAMES: Record<AgentName, string> = { claude: "Claude", codex: "Codex", copilot: "GitHub Copilot", ...OTHERS };
/** The desktop apps by the names their systems show. Microsoft's own Copilot is another program. */
const DESKTOP: Record<string, AgentName> = {
  Claude: "claude",
  Codex: "codex",
  ChatGPT: "codex",
  "GitHub Copilot": "copilot",
  "Grok Build": "grok",
  // Grok Build's name until 2026-11-30; both have the same settings.
  Cursor: "grok",
  Antigravity: "antigravity",
  "Antigravity App": "antigravity",
  "Antigravity IDE": "antigravity",
  "Qwen Code": "qwen",
  "Qwen Code Desktop": "qwen",
  "Kimi Code": "kimi",
  OpenCode: "opencode",
};
/** Commands that aren't called like the app. */
const COMMANDS: Partial<Record<AgentName, string[]>> = { antigravity: ["agy"], grok: ["grok", "cursor-agent"] };

export const appIo = (o: Pick<AppIo, "platform"> & Partial<AppIo>): AppIo => {
  const home = o.home ?? os.homedir();
  const env = o.env ?? process.env;
  const linux = [env.XDG_DATA_HOME || path.join(home, ".local", "share"), ...(env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":"), "/var/lib/snapd/desktop", "/var/lib/flatpak/exports/share"].filter(Boolean).map((d) => path.join(d, "applications"));
  const folders = o.platform === "darwin" ? ["/Applications", path.join(home, "Applications")] : o.platform === "linux" ? [...new Set(linux)] : [];
  return { home, env, exec: execQuietly, folders, ...o };
};

/** ChatGPT's desktop app is Codex's too, but older ones aren't: those have none of Codex's files. */
const isCodex = (io: AppIo) => fs.existsSync(path.join(io.home, ".codex"));

/** The desktop apps installed here, by the names above. */
async function desktopApps(io: AppIo): Promise<Partial<Record<AgentName, string>>> {
  const found: Partial<Record<AgentName, string>> = {};
  const add = (name: string, codex = isCodex(io)) => {
    const id = Object.hasOwn(DESKTOP, name) ? DESKTOP[name] : undefined;
    if (id && !found[id] && (name !== "ChatGPT" || codex)) found[id] = name.replace(/ (App|Desktop)$/, "");
  };
  if (io.platform === "win32") {
    // A web page installed by a browser has an entry as well, which names the browser.
    const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-StartApps | ForEach-Object { $_.Name + [char]9 + $_.AppID }";
    const r = await io.exec("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], 20_000);
    for (const line of r.status === 0 ? r.out.split(/\r?\n/) : []) {
      const [name, id = ""] = line.split("\t");
      if (name && !/_crx_|^(Chrome|MSEdge|Brave)\b/i.test(id)) add(name, /^OpenAI\.Codex/i.test(id) || isCodex(io));
    }
    return found;
  }
  for (const dir of io.folders) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {}
    for (const e of entries) {
      if (io.platform === "darwin") {
        if (e.endsWith(".app")) add(e.slice(0, -4), fs.existsSync(path.join(dir, e, "Contents", "Resources", "codex-cli")) || isCodex(io));
      } else if (e.endsWith(".desktop") && !/^(chrome|msedge|brave)-/.test(e)) {
        try {
          const entry = fs.readFileSync(path.join(dir, e), "utf8").split(/^\[(?!Desktop Entry\])/m)[0]!;
          const name = /^Name=(.*)$/m.exec(entry)?.[1]?.trim();
          if (name && !/^(NoDisplay|Hidden)=true$/m.test(entry) && !/--app(-id)?=/.test(entry)) add(name);
        } catch {}
      }
    }
  }
  return found;
}

/** The AI apps on this machine that Maison can connect: the desktop apps, and the commands on PATH. */
export async function findApps(io: AppIo | undefined, which: (name: string) => string | undefined): Promise<FoundApp[]> {
  const desktop = io ? await desktopApps(io) : {};
  // The Kimi command line before Kimi Code is also called kimi, with settings of its own in another folder.
  const cli = (id: AgentName) => (COMMANDS[id] ?? [id]).some((c) => !!which(c)) && (id !== "kimi" || !io || fs.existsSync(path.dirname(MCP_JSON.kimi(io.home))));
  return AGENTS.map((id) => ({ id, name: APP_NAMES[id], ...(desktop[id] ? { desktop: desktop[id] } : {}), cli: cli(id) })).filter((a) => a.desktop || a.cli);
}

/** In words, which of an app's forms are here. */
export function appForm(a: FoundApp): string {
  const own = !a.desktop || a.desktop.toLowerCase() === a.name.toLowerCase();
  if (!a.desktop) return "Command line";
  if (own) return a.cli ? "Desktop app and command line" : "Desktop app";
  return a.cli ? `In the ${a.desktop} app and on the command line` : `In the ${a.desktop} app`;
}

const newest = (dirs: string[]) => {
  const at = (d: string) => fs.statSync(d).mtimeMs;
  return dirs.sort((a, b) => at(b) - at(a))[0];
};
const folderLike = (parent: string, name: RegExp, ...rest: string[]) => {
  try {
    return newest(fs.readdirSync(parent).filter((n) => name.test(n)).map((n) => path.join(parent, n, ...rest)).filter((d) => fs.existsSync(d)));
  } catch {
    return undefined;
  }
};

/** The settings of the Claude app's chats. On Windows the app from the Store keeps its files apart, in one of two places. */
export function claudeChatConfig(io: Pick<AppIo, "platform" | "home" | "env">): string {
  const name = "claude_desktop_config.json";
  if (io.platform === "darwin") return path.join(io.home, "Library", "Application Support", "Claude", name);
  if (io.platform !== "win32") return path.join(io.env.XDG_CONFIG_HOME || path.join(io.home, ".config"), "Claude", name);
  const local = io.env.LOCALAPPDATA || path.join(io.home, "AppData", "Local");
  const dir = folderLike(path.join(local, "Claude-Data"), /^claude_/i) ?? folderLike(path.join(local, "Packages"), /^Claude_/, "LocalCache", "Roaming", "Claude") ?? path.join(io.env.APPDATA || path.join(io.home, "AppData", "Roaming"), "Claude");
  return path.join(dir, name);
}

// ------------------------------------------------------------------------------------------ what connecting changes

/** A JSON config with the Maison entry added or taken out. One with comments is refused: rewriting it would drop them. */
function jsonChange(file: string, key: "mcpServers" | "mcp", entry: Record<string, unknown> | undefined, first: Record<string, unknown> = {}): AgentChange {
  const before = read(file);
  let j: any;
  try {
    j = JSON.parse(before || "{}");
  } catch {
    let comments = false;
    try {
      parseJsonc(before ?? "");
      comments = true;
    } catch {}
    throw new AgentSetupError(
      `${file} ${comments ? "has comments, and rewriting the file would drop them" : "isn't valid JSON"}. ${entry ? `Add this entry to the file yourself:\n${JSON.stringify({ [key]: { maison: entry } }, null, 2)}` : `Take "maison" out of its "${key}" yourself.`}`,
    );
  }
  if (!entry) {
    if (j[key]?.maison === undefined) return { file, before, after: before ?? "" };
    delete j[key].maison;
  } else {
    for (const [k, v] of Object.entries(first)) j[k] ??= v;
    (j[key] ??= {}).maison = entry;
  }
  return { file, before, after: JSON.stringify(j, null, 2) + "\n" };
}

export interface PlanOptions {
  /** The user's home folder (tests pass their own). */
  home?: string;
  /** Take Maison out again. */
  remove?: boolean;
  /** Which forms of the app are here; without it, its command line. */
  app?: Pick<FoundApp, "desktop" | "cli">;
  /** Where the Claude app's chats keep their settings, when that app is here. */
  chatConfig?: string;
  /** The Node that `maison` runs with, for a desktop app, which may not have this terminal's PATH. */
  node?: string;
}

const codexConfig = (home: string) => path.join(home, ".codex", "config.toml");
const claudeConfig = (home: string) => path.join(home, ".claude.json");
/** The apps with a JSON file of MCP servers under "mcpServers". */
const MCP_JSON = {
  copilot: (home: string) => path.join(home, ".copilot", "mcp-config.json"),
  // Grok Build's app kept Cursor's file, and its command line reads that one too.
  grok: (home: string) => path.join(home, ".cursor", "mcp.json"),
  antigravity: (home: string) => path.join(home, ".gemini", "config", "mcp_config.json"),
  qwen: (home: string) => path.join(home, ".qwen", "settings.json"),
  kimi: (home: string) => path.join(home, ".kimi-code", "mcp.json"),
};
const opencodeConfig = (home: string) => path.join(home, ".config", "opencode", "opencode.json");

/** What connecting `agent` changes, or disconnecting it. Nothing is written. */
export function planAgent(agent: string, o: PlanOptions = {}): AgentPlan {
  if (!(AGENTS as readonly string[]).includes(agent)) throw new AgentSetupError(`there is no agent called "${agent}". The agents are ${AGENTS.join(", ")}.`);
  const a = agent as AgentName;
  const home = o.home ?? os.homedir();
  const cmd = maisonCommand();
  const app = o.app ?? { cli: true };
  const env = app.desktop && o.node ? { MAISON_NODE: o.node } : undefined;
  const run = { command: cmd, args: ["mcp"], ...(env ? { env } : {}) };
  const plan = (changes: AgentChange[]): AgentPlan => ({ agent: a, program: app.desktop ? APP_NAMES[a] : NAMES[a], changes: o.remove ? changes.filter((c) => "argv" in c || c.before !== c.after) : changes });
  const entry = (e: Record<string, unknown>) => (o.remove ? undefined : e);
  switch (a) {
    case "claude": {
      const spec = { type: "stdio", ...run };
      const out: AgentChange = { argv: ["claude", "mcp", "remove", "--scope", "user", "maison"], mayFail: true };
      return plan([
        // The app's own file first: when it can't be changed, nothing is.
        ...(app.desktop && o.chatConfig ? [jsonChange(o.chatConfig, "mcpServers", entry(run))] : []),
        // Claude Code keeps its MCP servers in its own state file, so its own command writes the entry when it's here.
        ...(!app.cli ? [jsonChange(claudeConfig(home), "mcpServers", entry(spec))] : o.remove ? [out] : [out, { argv: ["claude", "mcp", "add-json", "--scope", "user", "maison", JSON.stringify(spec)], config: claudeConfig(home) }]),
      ]);
    }
    case "codex": {
      const file = codexConfig(home);
      const before = read(file);
      const rest = withoutTomlTable(before ?? "", "mcp_servers.maison");
      if (o.remove) return plan([{ file, before, after: tomlHas(before) ? `${rest.trimEnd()}\n` : (before ?? "") }]);
      const vars = env ? `env = { MAISON_NODE = ${JSON.stringify(env.MAISON_NODE)} }\n` : "";
      return plan([{ file, before, after: `${rest.trimEnd()}${rest.trim() ? "\n\n" : ""}[mcp_servers.maison]\ncommand = ${JSON.stringify(cmd)}\nargs = ["mcp"]\n${vars}` }]);
    }
    case "copilot":
      return plan([jsonChange(MCP_JSON.copilot(home), "mcpServers", entry({ type: "local", ...run, tools: ["*"] }))]);
    case "grok":
      return plan([jsonChange(MCP_JSON.grok(home), "mcpServers", entry({ type: "stdio", ...run }))]);
    case "antigravity":
    case "qwen":
    case "kimi":
      return plan([jsonChange(MCP_JSON[a](home), "mcpServers", entry(run))]);
    case "opencode":
      return plan([jsonChange(opencodeConfig(home), "mcp", entry({ type: "local", command: [cmd, "mcp"], enabled: true, ...(env ? { environment: env } : {}) }), { $schema: "https://opencode.ai/config.json" })]);
  }
}

const tomlHas = (text: string | null) => /^\[\s*mcp_servers\.maison\s*\]/m.test(text ?? "");
/** Maison's entry in a JSON config, if it can be read. */
function entryIn(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(read(file) ?? "{}").mcpServers?.maison;
  } catch {
    return undefined;
  }
}
/** The command a JSON config starts for Maison. */
const commandIn = (file: string, key: "mcpServers" | "mcp"): unknown => {
  try {
    const e = (parseJsonc(read(file) ?? "{}") as Record<string, any>)[key]?.maison;
    return Array.isArray(e?.command) ? e.command[0] : e?.command;
  } catch {
    return undefined;
  }
};

/** Whether an app starts this Maison. "partly": Claude Code does, and the Claude app's chats don't yet. */
export function connection(app: FoundApp, o: { home?: string; chatConfig?: string } = {}): "yes" | "partly" | "no" {
  const home = o.home ?? os.homedir();
  const cmd = maisonCommand();
  switch (app.id) {
    case "claude": {
      const code = commandIn(claudeConfig(home), "mcpServers") === cmd;
      const chats = !app.desktop || !o.chatConfig || commandIn(o.chatConfig, "mcpServers") === cmd;
      return code && chats ? "yes" : code ? "partly" : "no";
    }
    case "codex": {
      const table = tomlHas(read(codexConfig(home))) ? read(codexConfig(home))!.split(/^\[\s*mcp_servers\.maison\s*\]/m)[1]!.split(/^\[/m)[0]! : "";
      return table.includes(`command = ${JSON.stringify(cmd)}`) ? "yes" : "no";
    }
    case "copilot":
    case "grok":
    case "antigravity":
    case "qwen":
    case "kimi":
      return commandIn(MCP_JSON[app.id](home), "mcpServers") === cmd ? "yes" : "no";
    case "opencode":
      return commandIn(opencodeConfig(home), "mcp") === cmd ? "yes" : "no";
  }
}

/** Lines removed and added between two texts: "-" and "+" lines, with the unchanged lines left out. */
export function lineChanges(before: string | null, after: string): string[] {
  let a = (before ?? "").split("\n");
  let b = after.split("\n");
  // Only the part that differs is compared: some of these files have thousands of lines.
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  (a = a.slice(same)), (b = b.slice(same));
  while (a.length && b.length && a.at(-1) === b.at(-1)) a.pop(), b.pop();
  // Longest common subsequence, so a line that only moved isn't shown as changed.
  const n = a.length;
  const m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i]![j] = a[i] === b[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      i++;
      j++;
    } else if (j < m && (i >= n || L[i]![j + 1]! >= L[i + 1]![j]!)) out.push(`+ ${b[j++]}`);
    else out.push(`- ${a[i++]}`);
  }
  return out.filter((l) => l.trim() !== "+" && l.trim() !== "-");
}

/** The plan in words: each file and its changed lines, or each command. */
export function describePlan(p: AgentPlan): string {
  const parts: string[] = [];
  for (const c of p.changes) {
    if ("argv" in c) parts.push(`Run: ${c.argv.map((x) => (/[\s"{}]/.test(x) ? `'${x}'` : x)).join(" ")}`);
    else {
      const lines = lineChanges(c.before, c.after);
      if (!lines.length) parts.push(`${c.file} already has this entry. Nothing changes.`);
      else parts.push(`${c.before === null ? "Create" : "Change"} ${c.file}${c.before === null ? "" : `, and keep the old file as ${path.basename(c.file)}.bak`}:\n${lines.map((l) => `  ${l}`).join("\n")}`);
    }
  }
  return parts.join("\n");
}

/** Replaces a file at once, so that the program it belongs to never reads half of it. */
function writeWhole(file: string, text: string) {
  const at = fs.existsSync(file) ? fs.realpathSync(file) : file;
  const mode = fs.existsSync(at) ? fs.statSync(at).mode & 0o777 : 0o600;
  const next = `${at}.maison-new`;
  fs.mkdirSync(path.dirname(at), { recursive: true });
  try {
    fs.writeFileSync(next, text, { mode });
    fs.renameSync(next, at);
  } catch {
    // Windows doesn't replace a file that another program has open, but lets it be written.
    fs.rmSync(next, { force: true });
    fs.writeFileSync(at, text, { mode });
  }
}

/** Make the changes. Returns one line saying what changed. */
export function applyAgent(p: AgentPlan, o: { run?: typeof spawnSync; remove?: boolean; win?: boolean } = {}): string {
  const run = o.run ?? spawnSync;
  // A shell, for npm's claude.cmd. Node joins the words as they are, so each is quoted here (the JSON has quotes).
  const win = o.win ?? process.platform === "win32";
  const done: string[] = [];
  const config = p.changes.map((c) => ("argv" in c ? c.config : undefined)).find(Boolean);
  const had = config && entryIn(config);
  for (const c of p.changes) {
    if ("argv" in c) {
      const r = run(c.argv[0]!, win ? c.argv.slice(1).map(winWord) : c.argv.slice(1), { encoding: "utf8", shell: win });
      // `claude mcp remove` fails when there is no entry.
      if (c.mayFail || (!r.error && r.status === 0)) continue;
      if (config && had && !entryIn(config)) writeWhole(config, (jsonChange(config, "mcpServers", had) as { after: string }).after);
      throw new AgentSetupError(`${p.program} didn't add the entry: ${String(r.stderr || r.error?.message || "").trim() || `exit code ${r.status}`}. Check that ${p.program} is installed and that the claude command runs.`);
    }
    if (c.before === c.after) continue;
    if (c.before !== null) fs.copyFileSync(c.file, `${c.file}.bak`);
    writeWhole(c.file, c.after);
    done.push(c.file);
  }
  if (o.remove) return `${p.program} no longer uses Maison's MCP server${done.length ? `, taken out of ${done.join(", ")}` : ""}.`;
  return done.length || p.changes.some((c) => "argv" in c) ? `${p.program} now uses Maison's MCP server${done.length ? `, set in ${done.join(", ")}` : ""}.` : `${p.program} already uses Maison's MCP server.`;
}
