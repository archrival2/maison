// AI coding agents (the minimal `agent` job type, one verified probe, patch mode). An agent is offered only when
// its CLI really ran here: a version string of the right shape, then its own signed-in check (a command that exists
// and exits 0 is not enough: a VS Code shim printed "not found" and exited 0). Patch mode runs the agent inside the
// sandbox on the job's own checkout, with a config folder of its own seeded only with the sign-in, so it can't add
// hooks or servers to the user's real agent config; the diff comes back as the artifact maison-patch.diff.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { JobSpec } from "@maison/shared";

import { AGENT_NAMES, type AgentName, compareVersions } from "@maison/shared";
import { removeTree, withLock } from "./git.js";
import { homeReadable, wrapCommand, type SandboxKind } from "./sandbox.js";
export { AGENT_NAMES, type AgentName };
export type AgentMode = "patch" | "ask" | "review";
export type AgentCli = { name: AgentName; path: string; version: string };

/** How the runner reads the agent's output: Claude's stream-json, Codex's --json events, or plain text. */
export type AgentStream = "claude" | "codex" | "text";

type RunOpts = { dir: string; prompt: string; mode: AgentMode; maxTurns?: number; model?: string; costUsd?: number; credits?: number; lastMessage: string; usageFile: string; test?: string };

type Def = {
  /** Where the user's real config lives, and the env var that moves it. */
  home: () => string;
  homeVar: string;
  /** The files of the real config that hold the sign-in. */
  signIn: string[];
  /**
   * What a job gets of such a file (parsed): all it needs to work until `until`, without the token that renews it.
   * Undefined, or no such function: the file as it is (an API key, Copilot's one long-lived token).
   */
  lend?: (all: any) => { part: unknown; until?: number } | undefined;
  version: { args: string[]; re: RegExp };
  /** Its own signed-in check: a command, or (no such command) a look at its config for a sign-in a job can use. */
  signedIn: { args: string[]; ok: (out: string, code: number) => boolean } | { check: () => string | undefined };
  stream: AgentStream;
  /** The command line (arguments after the CLI) for a mode: read-only tools for ask and review, edits for patch. */
  args: (o: RunOpts) => string[];
};

/** When a token of this form (a JWT) runs out; undefined for any other. */
function jwtUntil(token: unknown): number | undefined {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString()).exp * 1000 || undefined;
  } catch {
    return undefined;
  }
}

/** Before this version Codex read files in a session without asking (helper/managed.ts relies on its asking). */
const CODEX_ASKS = "0.149.0";

// Test commands an agent may run in patch mode (each CLI spells the allowlist its own way).
const TESTS = ["npm test", "npm run test", "dotnet test", "pytest", "go test", "cargo test"];

export const AGENTS: Record<AgentName, Def> = {
  codex: {
    home: () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    homeVar: "CODEX_HOME",
    signIn: ["auth.json"],
    // An empty one is what Codex itself uses for a sign-in that others renew.
    lend: (all) => (all.tokens ? { part: { ...all, tokens: { ...all.tokens, refresh_token: "" } }, until: jwtUntil(all.tokens.access_token) } : undefined),
    version: { args: ["--version"], re: /^codex-cli (\d+\.\d+\.\d+)/m },
    signedIn: { args: ["login", "status"], ok: (o, c) => c === 0 && /^Logged in\b/m.test(o) && !/Not logged in/i.test(o) },
    stream: "codex",
    // Its own sandbox too, inside ours: read-only for ask and review, workspace-write for patch; never the bypass.
    args: (o) => [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "-C",
      o.dir,
      "-s",
      o.mode === "patch" ? "workspace-write" : "read-only",
      "--color",
      "never",
      "-o",
      o.lastMessage,
      ...(o.model ? ["-m", o.model] : []),
      o.prompt,
    ],
  },
  claude: {
    home: () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    homeVar: "CLAUDE_CONFIG_DIR",
    // Linux and Windows keep the sign-in in this file; macOS in the keychain (an own config folder can't use it).
    signIn: [".credentials.json"],
    // (Nor the sign-ins to the user's MCP servers, which the file holds too.)
    lend: (all) => (all.claudeAiOauth ? { part: { claudeAiOauth: { ...all.claudeAiOauth, refreshToken: null } }, until: Number(all.claudeAiOauth.expiresAt) || undefined } : undefined),
    version: { args: ["--version"], re: /^(\d+\.\d+\.\d+) \(Claude Code\)/m },
    signedIn: {
      args: ["auth", "status", "--json"],
      ok: (o, c) => {
        try {
          return c === 0 && JSON.parse(o).loggedIn === true;
        } catch {
          return false;
        }
      },
    },
    stream: "claude",
    // Reading tools only for ask and review; edits and the test commands for patch. No web, no MCP servers, no
    // settings from anywhere.
    args: (o) => [
      "-p",
      o.prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      o.mode === "patch" ? "acceptEdits" : "default",
      "--allowedTools",
      o.mode === "patch" ? ["Read", "Edit", "Write", "Glob", "Grep", ...TESTS.map((t) => `Bash(${t}:*)`)].join(",") : "Read,Glob,Grep",
      "--disallowedTools",
      o.mode === "patch" ? "WebFetch,WebSearch" : "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      ...(o.maxTurns ? ["--max-turns", String(o.maxTurns)] : []),
      ...(o.costUsd ? ["--max-budget-usd", String(o.costUsd)] : []),
      ...(o.model ? ["--model", o.model] : []),
    ],
  },
  copilot: {
    home: () => process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"),
    homeVar: "COPILOT_HOME",
    // Only a sign-in kept in its own config (storeTokenPlaintext) can be seeded; the system credential store can't
    // be reached from the sandbox.
    signIn: ["config.json"],
    version: { args: ["--version"], re: /^GitHub Copilot CLI (\d+\.\d+\.\d+)/m },
    // It has no status command that costs nothing: a token in its own config (names only looked at, never values).
    signedIn: {
      check: () => {
        try {
          const t = fs.readFileSync(path.join(AGENTS.copilot.home(), "config.json"), "utf8").replace(/^\s*\/\/.*$/gm, "");
          const keys = Object.keys(JSON.parse(t));
          if (keys.some((k) => /token|logged_in_users/i.test(k))) return undefined;
        } catch {}
        return "signed in through the system credential store, or not at all; a sandboxed run can't reach the credential store (copilot's storeTokenPlaintext setting keeps it in its own config)";
      },
    },
    stream: "text",
    // Never --allow-all: reading only for ask and review; file edits and the test commands for patch.
    args: (o) => [
      "-p",
      o.prompt,
      "-s",
      "--no-ask-user",
      "--no-custom-instructions",
      "--disable-builtin-mcps",
      "--no-auto-update",
      "--allow-tool",
      "read",
      ...(o.mode === "patch" ? ["--allow-tool", "write", ...TESTS.flatMap((t) => ["--allow-tool", `shell(${t}:*)`])] : ["--deny-tool", "write", "--deny-tool", "shell"]),
      "--usage-output-file",
      o.usageFile,
      ...(o.credits ? ["--max-ai-credits", String(o.credits)] : []),
      ...(o.model ? ["--model", o.model] : []),
    ],
  },
};

// npm's Windows shims (.cmd) only start through a shell; the arguments here are fixed words.
const run = (file: string, args: string[], o: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {}) =>
  new Promise<{ out: string; code: number }>((resolve) => {
    const shim = process.platform === "win32" && /\.(cmd|bat)$/i.test(file);
    try {
      const p = execFile(shim ? `"${file}"` : file, args, { timeout: 30_000, ...o, windowsHide: true, maxBuffer: 1 << 20, shell: shim }, (err, stdout, stderr) =>
        resolve({ out: `${stdout}${stderr}`, code: err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0 }),
      );
      p.stdin?.on("error", () => {});
      p.stdin?.end(); // Codex waits for its end
    } catch (e: any) {
      resolve({ out: e.message, code: 1 });
    }
  });

/**
 * Where to look for an agent's CLI, in the order a user's login shell would: the user's own install folders first
 * (~/.local/bin and npm's, where the agents' installers put them; a login shell puts them before the system's),
 * then PATH, then the system's package folders. A service's PATH rarely has the user's folders.
 */
function searchDirs(): string[] {
  const h = os.homedir();
  const user = process.platform === "win32" ? [path.join(process.env.APPDATA ?? path.join(h, "AppData", "Roaming"), "npm"), path.join(h, ".local", "bin")] : [path.join(h, ".local", "bin"), path.join(h, ".npm-global", "bin"), path.join(h, ".claude", "local")];
  const system = process.platform === "win32" ? [] : ["/usr/local/bin", "/opt/homebrew/bin"];
  return [...new Set([...user, ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean), ...system])];
}

/** Every copy of an agent's CLI found, best first (searchDirs order), each once (by its real path). */
export function findCli(name: string, dirs = searchDirs()): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const d of dirs) {
    for (const ext of process.platform === "win32" ? [".cmd", ".exe", ""] : [""]) {
      const p = path.join(d, name + ext);
      try {
        if (!fs.statSync(p).isFile()) continue;
        const real = fs.realpathSync(p);
        if (seen.has(real)) continue;
        seen.add(real);
        out.push(p);
      } catch {}
    }
  }
  return out;
}

/** What a job in the sandbox must be able to read of an agent's CLI: its folder and, for one from npm, its whole package. */
export function agentFolders(cli: string): string[] {
  const real = fs.realpathSync(cli);
  const pkg = real.match(/^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0];
  return [path.dirname(cli), path.dirname(real), ...(pkg ? [pkg] : [])];
}

/** An agent's own folders in a job: its settings and sign-in, and where it unpacks itself (Copilot). */
const agentEnv = (name: AgentName, home: string) => ({ [AGENTS[name].homeVar]: home, XDG_CACHE_HOME: path.join(home, "cache") });

/** The sandbox agents are tried in: as a job's, with a folder for the try. */
type AgentSandbox = { kind: SandboxKind; dir: string; hidden: string[]; private: string[]; homeExtra?: string[] };

async function versionInSandbox(a: AgentCli, sb: AgentSandbox): Promise<string> {
  const dir = path.join(sb.dir, a.name), home = path.join(dir, "home");
  try {
    const readable = [process.execPath, ...homeReadable(undefined, process.env, sb.homeExtra ?? []), ...agentFolders(a.path)];
    const w = wrapCommand(sb.kind, [a.path, ...AGENTS[a.name].version.args].map(sq).join(" "), { writable: [home], scratch: path.join(dir, "sandbox"), hidden: sb.hidden, private: sb.private, readable });
    return (await run("/bin/sh", ["-c", w.cmd], { cwd: home, env: { ...process.env, ...agentEnv(a.name, home), TMPDIR: home, ...w.env } })).out;
  } finally {
    await removeTree(dir);
  }
}

/**
 * The agents this machine offers: configured paths (agents.<name>; false: never) or on PATH; each must print its
 * version (in the sandbox too, when jobs run it there) and say it is signed in. Notes say why one isn't offered.
 */
export async function probeAgents(cfg: Partial<Record<AgentName, string | false>> = {}, o: { asUser?: boolean; sandbox?: AgentSandbox } = {}): Promise<{ agents: AgentCli[]; notes: string[]; why: Partial<Record<AgentName, string>> }> {
  const agents: AgentCli[] = [];
  const notes: string[] = [];
  const why: Partial<Record<AgentName, string>> = {};
  const no = (name: AgentName, p: string, ver: string, reason: string) => {
    why[name] = reason;
    notes.push(`agent ${name}${ver ? ` ${ver}` : ""} (${p}): not offered: ${reason}`);
  };
  // A Windows service runs as LocalSystem, which no agent is signed into: agents there run under a dedicated
  // account the user signs in once (set up in the owner session), never the service's.
  const user = (() => {
    try {
      return os.userInfo().username;
    } catch {
      return "";
    }
  })();
  const system = process.platform === "win32" && (/^system$/i.test(user) || user.endsWith("$"));
  for (const name of AGENT_NAMES) {
    const want = cfg[name];
    if (want === false) continue;
    const found = want ? [want] : findCli(name);
    const p = found[0];
    if (!p) continue;
    if (found.length > 1) notes.push(`agent ${name}: using ${p} (found first, as a login shell would); also at ${found.slice(1).join(", ")}`);
    if (system && !o.asUser) {
      no(name, p, "", "this worker runs as LocalSystem; agents run under a dedicated Windows account signed into them");
      continue;
    }
    // asUser (the helper's managed sessions): the agent runs as the user with the user's own sign-in, so the
    // keychain and the system credential store are reachable; only the version and the CLI's own check count.
    if (name === "claude" && process.platform === "darwin" && !o.asUser) {
      no(name, p, "", "on macOS its sign-in is in the keychain, and a config folder of its own can't be seeded from there");
      continue;
    }
    const d = AGENTS[name];
    const v = await run(p, d.version.args);
    const m = v.out.match(d.version.re);
    if (!m) {
      // A shim that prints "not found" and exits 0 is not an agent.
      no(name, p, "", `its version check printed ${JSON.stringify(v.out.trim().split("\n")[0]?.slice(0, 120) ?? "")}`);
      continue;
    }
    if (o.asUser && name === "codex" && (compareVersions(m[1], CODEX_ASKS) ?? 0) < 0) {
      no(name, p, m[1], `sessions need Codex ${CODEX_ASKS} or newer, because older ones read files without asking`);
      continue;
    }
    if ("check" in d.signedIn && !o.asUser) {
      const r = d.signedIn.check();
      if (r) {
        no(name, p, m[1], r);
        continue;
      }
    } else if ("args" in d.signedIn) {
      const s = await run(p, d.signedIn.args);
      if (!d.signedIn.ok(s.out, s.code)) {
        no(name, p, m[1], "not signed in");
        continue;
      }
    }
    const a = { name, path: p, version: m[1] };
    const inside = o.sandbox && (await versionInSandbox(a, o.sandbox).catch((e) => `Error: ${e.message}`));
    if (inside !== undefined && !d.version.re.test(inside)) {
      const said = inside.match(/^\S.*Error: .*$|^Error: .*$/m)?.[0] ?? inside.trim().split("\n")[0] ?? "";
      no(name, p, m[1], `it doesn't start in the sandbox: ${JSON.stringify(said.slice(0, 120))}`);
      continue;
    }
    agents.push(a);
  }
  return { agents, notes, why };
}

const sq = (s: string) => (process.platform === "win32" ? `"${s.replace(/"/g, '""')}"` : `'${s.replace(/'/g, `'\\''`)}'`);

/** Token-like values in a sign-in: what the job's output must not show. */
function tokensIn(v: unknown, inTokens = false): string[] {
  if (typeof v === "string") return inTokens && v.length >= 20 ? [v] : [];
  if (!v || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, x]) => tokensIn(x, inTokens || /token|key|secret/i.test(k)));
}

/** An agent's sign-in as a job gets it (Def.lend), its file by file, and when the first of it runs out. */
function lent(name: AgentName): { files: Record<string, string>; until?: number; tokens: string[] } {
  const d = AGENTS[name];
  const files: Record<string, string> = {};
  const tokens: string[] = [];
  let until: number | undefined;
  for (const f of d.signIn) {
    const from = path.join(d.home(), f);
    if (!fs.existsSync(from)) continue;
    const text = fs.readFileSync(from, "utf8");
    const all = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
    const l = d.lend?.(all);
    files[f] = l ? JSON.stringify(l.part) : text;
    tokens.push(...tokensIn(l ? l.part : all));
    if (l?.until) until = Math.min(until ?? Infinity, l.until);
  }
  return { files, until, tokens };
}

/** An agent renews its own sign-in when it has this long left; a job starts with more. */
const RENEW_MS = 5 * 60_000;

/**
 * The agent's own config folder for one job, seeded with only the sign-in, without the part that renews it. So what a
 * job prints or keeps of it soon stops working, and nothing a job did to it goes back to the user's. When it is about
 * to run out, the agent itself renews it first, as the user and outside the job: one short question to it.
 */
export async function seedAgentHome(a: AgentCli, dir: string, log: (l: string) => void): Promise<{ env: Record<string, string>; files: string[]; tokens: string[]; until?: number }> {
  const d = AGENTS[a.name];
  const soon = (u?: number) => !!u && u - Date.now() < RENEW_MS;
  let l = lent(a.name);
  // One at a time: a job that waited finds it renewed.
  if (soon(l.until)) await withLock(`sign-in of ${a.name}`, async () => {
    const before = (l = lent(a.name)).until;
    if (!soon(before)) return;
    let ok = false;
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "maison-renew-"));
    try {
      const r = await run(a.path, d.args({ dir: cwd, prompt: "Reply with the word ok.", mode: "ask", maxTurns: 1, lastMessage: path.join(cwd, "last"), usageFile: path.join(cwd, "usage") }), { cwd, timeout: 120_000 });
      l = lent(a.name);
      ok = r.code === 0;
      log(`agent ${a.name}: its sign-in had run out; ${l.until !== before ? "it renewed it" : ok ? "it answered without renewing it" : `renewing it failed (exit ${r.code})`}`);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
    // One that answered all the same signs in another way, such as with an API key.
    if (!ok && l.until && l.until < Date.now()) throw new Error(`${a.name}'s sign-in on this machine has run out: use ${a.name} there once, or sign in to it again`);
  });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [f, text] of Object.entries(l.files)) fs.writeFileSync(path.join(dir, f), text, { mode: 0o600 });
  return { env: agentEnv(a.name, dir), files: Object.keys(l.files), tokens: l.tokens, ...(l.until ? { until: l.until } : {}) };
}

/** The prompt for a mode: ask is the question itself; review wraps the task around the diff. */
export function agentPrompt(mode: AgentMode, task: string, diffFile?: string): string {
  if (mode !== "review") return task;
  return [
    `Review the change in ${diffFile} (a unified diff; it has been applied to the files in this folder, so read them for context).`,
    "Look for bugs: wrong results, crashes, missed cases, security problems, broken tests. Don't edit anything.",
    task.trim() ? `What to look at in particular: ${task.trim()}` : "",
    'End your reply with one fenced ```json block: {"findings":[{"file":"path","line":12,"severity":"high|medium|low","title":"one line","detail":"why, and how to fix it"}]} (an empty list if you find nothing).',
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** What the runner (agent-run.js) needs: the agent's command line, how to read it, the budget. */
export type RunnerSpec = {
  agent: AgentName;
  mode: AgentMode;
  cli: string;
  args: string[];
  stream: AgentStream;
  out: string;
  lastMessage: string;
  usageFile: string;
  budget: { turns?: number; tokens?: number; minutes?: number };
};

/** git's variables for the agent's own step and the diff after it. */
export const AGENT_GIT = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG_PARAMETERS"];

/**
 * The steps of an agent job: for review, the diff applied first; then the agent through the runner (which keeps it to
 * its budget and writes results/maison-agent.json); for patch, the diff of what it changed and the optional test.
 */
export function agentSteps(a: AgentCli, job: JobSpec, o: { dir: string; resultsDir: string; work: string; runner: string; node: string }): { name: string; cmd: string }[] {
  const spec = job.agent!;
  const mode = spec.mode as AgentMode;
  fs.mkdirSync(o.resultsDir, { recursive: true });
  fs.mkdirSync(o.work, { recursive: true });
  const steps: { name: string; cmd: string }[] = [];
  let diffFile: string | undefined;
  // review: the diff was written and applied before the sandbox (isolate.ts); the agent reads it there.
  if (mode === "review") diffFile = path.join(o.work, "review.diff");
  const r: RunnerSpec = {
    agent: a.name,
    mode,
    cli: a.path,
    args: AGENTS[a.name].args({
      dir: o.dir,
      prompt: agentPrompt(mode, spec.task, diffFile),
      mode,
      maxTurns: spec.budget?.turns ?? spec.maxTurns,
      model: spec.model,
      costUsd: spec.budget?.costUsd,
      credits: spec.budget?.credits,
      lastMessage: path.join(o.work, "last-message.txt"),
      usageFile: path.join(o.work, "usage.json"),
    }),
    stream: AGENTS[a.name].stream,
    out: o.resultsDir,
    lastMessage: path.join(o.work, "last-message.txt"),
    usageFile: path.join(o.work, "usage.json"),
    budget: { turns: spec.budget?.turns ?? spec.maxTurns, tokens: spec.budget?.tokens, minutes: spec.budget?.minutes },
  };
  const specFile = path.join(o.work, "runner.json");
  fs.writeFileSync(specFile, JSON.stringify(r));
  steps.push({ name: `agent ${a.name} (${mode})`, cmd: `${sq(o.node)} ${sq(o.runner)} ${sq(specFile)}` });
  if (mode === "patch") {
    const diff = path.join(o.resultsDir, "maison-patch.diff");
    // Untracked files count: intent-to-add, then one diff of everything against the job's commit.
    steps.push({ name: "diff", cmd: `git add -A -N :/ && git diff --binary HEAD > ${sq(diff)} && git diff --shortstat HEAD` });
    // Without the agent's git settings (isolate.ts): a test's own repositories would be taken for this one.
    if (spec.test) steps.push({ name: "test", cmd: `unset ${AGENT_GIT.join(" ")}; ${spec.test}` });
  }
  return steps;
}

export type Finding = { file?: string; line?: number; severity?: string; title: string; detail?: string };

/** The findings in a review's reply: its last ```json block, read defensively (one without a title is still a finding). */
export function parseFindings(text: string): Finding[] | undefined {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  for (const b of blocks.reverse()) {
    try {
      const j = JSON.parse(b[1]);
      const list = Array.isArray(j) ? j : Array.isArray(j?.findings) ? j.findings : undefined;
      if (!list) continue;
      return list
        .filter(Boolean)
        .slice(0, 50)
        .map((f: any) => ({
          title: String(f.title ?? f.summary ?? f.description ?? f.detail ?? JSON.stringify(f)).slice(0, 300),
          ...(typeof f.file === "string" ? { file: f.file.slice(0, 300) } : {}),
          ...(Number.isInteger(f.line) ? { line: f.line } : {}),
          ...(typeof f.severity === "string" ? { severity: f.severity.slice(0, 20) } : {}),
          ...(typeof f.detail === "string" ? { detail: f.detail.slice(0, 1000) } : {}),
        }));
    } catch {}
  }
  return undefined;
}

/** The size of a diff: files, insertions, deletions. */
export function diffStat(diff: string): { files: number; insertions: number; deletions: number } {
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) files++;
    else if (l.startsWith("+") && !l.startsWith("+++")) insertions++;
    else if (l.startsWith("-") && !l.startsWith("---")) deletions++;
  }
  return { files, insertions, deletions };
}
