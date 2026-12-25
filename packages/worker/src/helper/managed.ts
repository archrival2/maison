// Managed agent sessions, in the user-level helper: Claude Code, Codex and Copilot CLI started headless, as
// the signed-in user (their own sign-in), each in a snapshot of a repository (a clone of a folder the user listed in
// agentStart.folders, with its uncommitted changes, or a push from a client), never in the user's own checkout.
// The coordinator relays the dashboard's messages, approvals and stops; every event goes back to it. Each agent
// speaks its own protocol:
// - Claude Code: --print with stream-json in and out; reading tools (Read, Glob, Grep) run without asking, web
//   tools never, and every other tool's permission prompt comes to us (--permission-prompt-tool stdio) as a
//   control request, answered allow or deny.
// - Codex: `codex app-server` (JSON-RPC over stdio): thread/start or thread/fork, turn/start, turn/interrupt;
//   commands and file changes ask for approval (read-only sandbox, approval policy "untrusted").
// - Copilot CLI: --acp (the Agent Client Protocol): session/new or session/load, session/prompt, session/cancel;
//   session/request_permission is answered with the option the user picked.
// An approval nobody answers within agentStart.approvalTimeoutSec is denied. A session over its budget (turns,
// minutes, tokens, dollars, credits) is stopped and says so. A session continued from one the user started works on
// a copy (Claude: --resume --fork-session; Codex: thread/fork; Copilot: a copy of its session folder): the original
// is never written.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { clip, onDisk, stopChild, type MEvent, type MSessionState, type MUsage, type AgentName } from "@maison/shared";
import { insideFolder } from "@maison/shared";
import { git as gitAsync, removeTree } from "../git.js";

type Budget = NonNullable<MSessionState["budget"]>;
export type StartBody = {
  id: string;
  agent: AgentName;
  /** The CLI to run (from the helper's probe). */
  cli: string;
  prompt: string;
  /** A folder on this machine (inside agentStart.folders) or a push on the coordinator. */
  path?: string;
  bundle?: { id: string; headSha: string; repo: string };
  model?: string;
  budget?: Budget;
  /** Continue a session the user started: its id (and for Claude, its file). With `session`, one started here that
   *  has ended: it goes on from that one's snapshot, and `base` is the commit its changes count from. */
  from?: { id: string; session?: string; base?: string; repo?: string };
};

/** Start an agent CLI; npm's Windows shims (.cmd) need a shell, so their arguments are fixed words or checked ids. */
function spawnAgent(cli: string, args: string[], cwd: string): ChildProcess {
  let p: ChildProcess;
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(cli)) {
    const q = (x: string) => (x === "" ? '""' : /^[\w.:\\/=-]+$/.test(x) ? x : `"${x.replace(/"/g, '""')}"`);
    p = spawn(`"${cli}" ${args.map(q).join(" ")}`, { cwd, shell: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } else p = spawn(cli, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  // As text: a letter of several bytes can come in two parts, and what an agent asks to write is sent back to it.
  p.stdout?.setEncoding("utf8");
  p.stderr?.setEncoding("utf8");
  // A message written as the agent exits fails with EPIPE, which would be thrown from the stream and stop the
  // helper. The agent's exit is reported on its own.
  p.stdin?.on("error", () => {});
  return p;
}

const MAX_EVENTS = 2000;

/** JSON lines over a child's stdio, with JSON-RPC requests both ways (Codex's app-server, ACP). */
class Rpc {
  private next = 1;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  constructor(
    private p: ChildProcess,
    private onNotify: (method: string, params: any) => void,
    private onRequest: (method: string, params: any) => Promise<any>,
    private log: (l: string) => void,
  ) {
    let buf = "";
    p.stdout!.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.line(line);
      }
    });
  }
  private line(line: string) {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return this.log(`not JSON from the agent: ${line.slice(0, 200)}`);
    }
    if (m.id !== undefined && m.method === undefined) {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      return m.error ? w.reject(new Error(m.error.message ?? JSON.stringify(m.error))) : w.resolve(m.result);
    }
    if (m.id !== undefined && m.method) {
      this.onRequest(m.method, m.params).then(
        (result) => this.send({ jsonrpc: "2.0", id: m.id, result }),
        (e: any) => this.send({ jsonrpc: "2.0", id: m.id, error: { code: e.code ?? -32601, message: e.message } }),
      );
      return;
    }
    if (m.method) this.onNotify(m.method, m.params);
  }
  send(o: unknown) {
    if (this.p.stdin?.writable) this.p.stdin.write(JSON.stringify(o) + "\n");
  }
  request(method: string, params: unknown): Promise<any> {
    const id = this.next++;
    this.send({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }
  notify(method: string, params?: unknown) {
    this.send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }
  failAll(why: string) {
    for (const w of this.waiting.values()) w.reject(new Error(why));
    this.waiting.clear();
  }
}

type Hooks = {
  event: (kind: MEvent["kind"], text: string, extra?: Partial<MEvent>) => void;
  /** Ask the user; resolves true to allow. */
  approve: (title: string, detail?: string) => Promise<boolean>;
  turnStarted: () => void;
  turnEnded: () => void;
  usage: (u: Partial<MUsage>, mode: "add" | "set") => void;
  agentSessionId: (id: string) => void;
  log: (l: string) => void;
};

interface Driver {
  start(): Promise<void>;
  prompt(text: string): Promise<void>;
  interrupt(): void;
  readonly proc: ChildProcess;
}

const errText = (p: ChildProcess) => {
  let err = "";
  p.stderr?.on("data", (d) => (err = (err + d).slice(-4000)));
  return () => err;
};

/** What Claude reads without asking: its folder. Without the path, a rule allows every file its user can read. */
export const READS = "Read(./**),Glob(./**),Grep(./**)";

/** Claude Code: stream-json both ways; permission prompts as control requests on stdio. */
class ClaudeDriver implements Driver {
  readonly proc: ChildProcess;
  private seen = new Set<string>();
  private ctl = 0;
  constructor(
    private o: { cli: string; cwd: string; model?: string; resume?: string },
    private h: Hooks,
  ) {
    const args = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio", "--permission-mode", "default", "--allowedTools", READS, "--disallowedTools", "WebFetch,WebSearch", "--setting-sources", "", "--strict-mcp-config"];
    if (o.model) args.push("--model", o.model);
    if (o.resume) args.push("--resume", o.resume, "--fork-session");
    this.proc = spawnAgent(o.cli, args, o.cwd);
    let buf = "";
    this.proc.stdout!.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.line(line);
      }
    });
  }
  async start() {}
  private write(o: unknown) {
    if (this.proc.stdin?.writable) this.proc.stdin.write(JSON.stringify(o) + "\n");
  }
  private line(line: string) {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.session_id) this.h.agentSessionId(m.session_id);
    if (m.type === "assistant") {
      const id = m.message?.id;
      if (id && !this.seen.has(id)) {
        this.seen.add(id);
        this.h.usage({ turns: 1 }, "add");
      }
      for (const c of m.message?.content ?? []) {
        if (c.type === "text" && c.text?.trim()) this.h.event("assistant", c.text);
        if (c.type === "tool_use") this.h.event("tool", `${c.name}: ${clip(JSON.stringify(c.input ?? {}), 600)}`);
      }
    } else if (m.type === "user") {
      for (const c of Array.isArray(m.message?.content) ? m.message.content : []) {
        if (c.type === "tool_result") this.h.event("tool", `result: ${clip(typeof c.content === "string" ? c.content : JSON.stringify(c.content ?? ""), 600)}`);
      }
    } else if (m.type === "result") {
      const u = m.usage ?? {};
      this.h.usage({ inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 }, "add");
      if (typeof m.total_cost_usd === "number") this.h.usage({ costUsd: m.total_cost_usd }, "set");
      if (m.is_error && m.result) this.h.event("error", String(m.result));
      this.h.turnEnded();
    } else if (m.type === "control_request" && m.request?.subtype === "can_use_tool") {
      const r = m.request;
      void this.h.approve(`${r.tool_name}`, clip(JSON.stringify(r.input ?? {}), 3000)).then((allow) =>
        this.write({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: allow ? { behavior: "allow", updatedInput: r.input ?? {} } : { behavior: "deny", message: "denied on the Maison dashboard" } } }),
      );
    } else if (m.type === "control_request") {
      this.write({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: `not supported by Maison: ${m.request?.subtype}` } });
    }
  }
  async prompt(text: string) {
    this.h.turnStarted();
    this.write({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: "" });
  }
  interrupt() {
    this.write({ type: "control_request", request_id: `maison-${++this.ctl}`, request: { subtype: "interrupt" } });
  }
}

/** Codex: its app-server (JSON-RPC). */
class CodexDriver implements Driver {
  readonly proc: ChildProcess;
  private rpc: Rpc;
  private thread?: string;
  private turn?: string;
  /** File changes it has announced, by item: what an approval for one is about. */
  private edits = new Map<string, string>();
  constructor(
    private o: { cli: string; cwd: string; model?: string; fork?: string },
    private h: Hooks,
  ) {
    this.proc = spawnAgent(o.cli, ["app-server"], o.cwd);
    this.rpc = new Rpc(this.proc, (m, p) => this.notified(m, p), (m, p) => this.requested(m, p), h.log);
    this.proc.on("exit", () => this.rpc.failAll("codex app-server exited"));
  }
  async start() {
    await this.rpc.request("initialize", { clientInfo: { name: "maison", title: "Maison", version: "1" } });
    this.rpc.notify("initialized");
    const common = { cwd: this.o.cwd, approvalPolicy: "untrusted", sandbox: "read-only", ...(this.o.model ? { model: this.o.model } : {}) };
    const r = this.o.fork ? await this.rpc.request("thread/fork", { threadId: this.o.fork, ...common }) : await this.rpc.request("thread/start", common);
    this.thread = r?.thread?.id;
    if (this.thread) this.h.agentSessionId(this.thread);
  }
  private notified(method: string, p: any) {
    if (method === "turn/started") this.turn = p?.turn?.id ?? this.turn;
    else if (method === "turn/completed") {
      this.h.usage({ turns: 1 }, "add");
      if (p?.turn?.error) this.h.event("error", clip(JSON.stringify(p.turn.error), 1000));
      this.turn = undefined;
      this.h.turnEnded();
    } else if (method === "item/started") {
      const it = p?.item ?? {};
      if (it.type === "fileChange" && it.id) this.edits.set(it.id, (it.changes ?? []).map((c: any) => `${c.path ?? "a file"}\n${typeof c.diff === "string" ? c.diff : ""}`.trim()).join("\n\n"));
    } else if (method === "item/completed") {
      const it = p?.item ?? {};
      this.edits.delete(it.id);
      if (it.type === "agentMessage" && it.text) this.h.event("assistant", it.text);
      else if (it.type === "commandExecution") this.h.event("tool", `$ ${it.command ?? "?"}${it.exitCode !== undefined && it.exitCode !== null ? ` (exit ${it.exitCode})` : ""}${it.aggregatedOutput ? `\n${clip(String(it.aggregatedOutput), 600)}` : ""}`);
      else if (it.type === "fileChange") this.h.event("tool", `edited ${(it.changes ?? []).map((c: any) => c.path).filter(Boolean).join(", ") || "files"} (${it.status ?? ""})`);
    } else if (method === "thread/tokenUsage/updated") {
      const t = p?.tokenUsage?.total;
      if (t) this.h.usage({ inputTokens: t.inputTokens ?? 0, outputTokens: t.outputTokens ?? 0 }, "set");
    } else if (method === "error") this.h.event("error", clip(JSON.stringify(p ?? {}), 1000));
  }
  private async requested(method: string, p: any) {
    if (method === "item/commandExecution/requestApproval") {
      const ok = await this.h.approve(`run: ${p?.command ?? "a command"}`, [p?.reason, p?.cwd ? `in ${p.cwd}` : ""].filter(Boolean).join("; ") || undefined);
      return { decision: ok ? "accept" : "decline" };
    }
    if (method === "item/fileChange/requestApproval") {
      const ok = await this.h.approve("edit files", [[p?.reason, p?.grantRoot ? `write access to ${p.grantRoot}` : ""].filter(Boolean).join("; "), this.edits.get(p?.itemId)].filter(Boolean).join("\n\n") || undefined);
      return { decision: ok ? "accept" : "decline" };
    }
    if (method === "execCommandApproval" || method === "applyPatchApproval") {
      const ok = await this.h.approve(method === "execCommandApproval" ? `run: ${[].concat(p?.command ?? []).join(" ")}` : "apply a patch", p?.reason ?? undefined);
      return { decision: ok ? "approved" : "denied" };
    }
    throw Object.assign(new Error(`not supported by Maison: ${method}`), { code: -32601 });
  }
  async prompt(text: string) {
    if (!this.thread) throw new Error("codex has no thread");
    this.h.turnStarted();
    const r = await this.rpc.request("turn/start", { threadId: this.thread, input: [{ type: "text", text }] });
    this.turn = r?.turn?.id ?? this.turn;
  }
  interrupt() {
    if (this.thread && this.turn) void this.rpc.request("turn/interrupt", { threadId: this.thread, turnId: this.turn }).catch(() => {});
  }
}

/** Copilot CLI: the Agent Client Protocol. */
class AcpDriver implements Driver {
  readonly proc: ChildProcess;
  private rpc: Rpc;
  private session?: string;
  private text = "";
  constructor(
    private o: { cli: string; cwd: string; load?: string },
    private h: Hooks,
  ) {
    this.proc = spawnAgent(o.cli, ["--acp"], o.cwd);
    this.rpc = new Rpc(this.proc, (m, p) => this.notified(m, p), (m, p) => this.requested(m, p), h.log);
    this.proc.on("exit", () => this.rpc.failAll("copilot exited"));
  }
  async start() {
    await this.rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "maison", version: "1" } });
    if (this.o.load) {
      await this.rpc.request("session/load", { sessionId: this.o.load, cwd: this.o.cwd, mcpServers: [] });
      this.session = this.o.load;
    } else this.session = (await this.rpc.request("session/new", { cwd: this.o.cwd, mcpServers: [] }))?.sessionId;
    if (this.session) this.h.agentSessionId(this.session);
  }
  private flush() {
    if (this.text.trim()) this.h.event("assistant", this.text);
    this.text = "";
  }
  private notified(method: string, p: any) {
    if (method !== "session/update") return;
    const u = p?.update ?? {};
    if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") this.text += u.content.text ?? "";
    else if (u.sessionUpdate === "tool_call") {
      this.flush();
      this.h.event("tool", `${u.title ?? u.kind ?? "tool"}${u.status ? ` (${u.status})` : ""}`);
    }
  }
  private async requested(method: string, p: any) {
    if (method === "session/request_permission") {
      this.flush();
      const opts: { optionId: string; kind: string }[] = p?.options ?? [];
      const tc = p?.toolCall ?? {};
      const ok = await this.h.approve(tc.title ?? tc.kind ?? "a tool", tc.rawInput ? clip(JSON.stringify(tc.rawInput), 3000) : undefined);
      const pick = (kinds: string[]) => kinds.map((k) => opts.find((x) => x.kind === k)).find(Boolean);
      const o = ok ? pick(["allow_once", "allow_always"]) : pick(["reject_once", "reject_always"]);
      return o ? { outcome: { outcome: "selected", optionId: o.optionId } } : { outcome: { outcome: "cancelled" } };
    }
    throw Object.assign(new Error(`not supported by Maison: ${method}`), { code: -32601 });
  }
  async prompt(text: string) {
    if (!this.session) throw new Error("copilot has no session");
    this.h.turnStarted();
    const r = await this.rpc.request("session/prompt", { sessionId: this.session, prompt: [{ type: "text", text }] });
    this.flush();
    this.h.usage({ turns: 1 }, "add");
    if (r?.stopReason && r.stopReason !== "end_turn") this.h.event("status", `turn ended: ${r.stopReason}`);
    this.h.turnEnded();
  }
  interrupt() {
    if (this.session) this.rpc.notify("session/cancel", { sessionId: this.session });
  }
}

const execFileP = promisify(execFile);
const git = async (cwd: string, args: string[]) => (await execFileP("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], { windowsHide: true, encoding: "utf8", maxBuffer: 256 << 20 })).stdout;

/** A diff that git can apply, whatever the user's own git settings say. */
const DIFF = ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/"];
/** The commit a session's change counts from, as a ref in its snapshot. */
const BASE = "refs/maison/base";
/** How long the snapshot of a session that ended stays; until then the session can be continued. */
const KEEP_SNAPSHOT_MS = 14 * 86_400_000;

/**
 * A snapshot of a folder: a clone at its HEAD, with its uncommitted changes and untracked files, committed. It shares
 * the objects of a folder of the user's; one of another snapshot (`own`) has them itself, as that one goes first.
 * `left`: what isn't in it, and why.
 */
export async function snapshotFolder(src: string, dir: string, own = false): Promise<{ base: string; repo: string; left: string[] }> {
  const top = (await git(src, ["rev-parse", "--show-toplevel"])).trim();
  const head = (await git(top, ["rev-parse", "HEAD"])).trim();
  await git(top, ["clone", "--quiet", ...(own ? [] : ["--shared"]), "--no-checkout", top, path.resolve(dir)]);
  await git(dir, ["checkout", "--quiet", "--detach", head]);
  // (Through a file: the files may hold bytes that aren't UTF-8.)
  const patch = path.join(path.resolve(dir), ".git", "maison.patch");
  await git(top, [...DIFF, `--output=${patch}`, head]);
  if (fs.statSync(patch).size) await git(dir, ["apply", "--whitespace=nowarn", patch]);
  fs.rmSync(patch);
  const inside = (await git(top, ["ls-files", "--stage", "-z"])).split("\0").filter((l) => l.startsWith("160000 ")).map((l) => `${l.slice(l.indexOf("\t") + 1)}/`);
  const left = inside.map((f) => `${f} (a git repository of its own)`);
  for (const f of (await git(top, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean)) {
    const from = path.join(top, f), to = path.join(dir, f);
    if (f.endsWith("/")) {
      left.push(`${f} (a git repository of its own)`);
      continue;
    }
    await fsp.mkdir(path.dirname(to), { recursive: true });
    const what = await fsp.stat(from).catch(() => undefined);
    // An agent's own links go along as they are. One of the user's would let the agent change what it leads to.
    const link = own ? await fsp.readlink(from).catch(() => undefined) : undefined;
    if (link !== undefined) await fsp.symlink(link, to, what?.isDirectory() ? "dir" : "file").catch((e) => left.push(`${f} (a link: ${e.code})`));
    else if (what?.isFile()) await fsp.copyFile(from, to);
    else left.push(`${f} (${what ? "a link to a folder" : "a link that leads nowhere"})`);
  }
  return { base: await commitAll(dir, "maison: snapshot"), repo: path.basename(top), left };
}

async function tryGit(cwd: string, args: string[]): Promise<string | undefined> {
  return (await git(cwd, args).catch(() => undefined))?.trim();
}

function tryRead(file: string): string {
  try {
    return fs.readFileSync(file, "utf8").replace(/\\/g, "/");
  } catch {
    return "";
  }
}

async function commitAll(dir: string, msg: string): Promise<string> {
  await git(dir, ["add", "-A"]);
  await git(dir, ["-c", "user.name=maison", "-c", "user.email=maison@localhost", "-c", "commit.gpgSign=false", "commit", "--quiet", "--allow-empty", "--no-verify", "-m", msg]);
  return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

/** The session's change so far: everything in the snapshot since it started, as a diff (new files included). */
export async function snapshotDiff(dir: string, base: string): Promise<string> {
  await git(dir, ["add", "-A", "-N", "."]);
  return sendable(await git(dir, [...DIFF, base]), dir);
}

/** Refuse a change that a message to the coordinator can't hold. */
function sendable(diff: string, where: string): string {
  if (diff.length > 8_000_000 || Buffer.byteLength(JSON.stringify(diff)) > 15 << 20) throw new Error(`The change is ${Math.round(diff.length / 1e6)} MB, too big to show here. It is in ${where} on this machine.`);
  return diff;
}

/** The same into a file, byte for byte, without holding up the helper. Refused when a diff can't hold all of the change. */
async function saveDiff(dir: string, base: string, file: string) {
  const run = async (args: string[], input?: string) => {
    const r = await gitAsync(["-c", "core.safecrlf=false", ...args], { cwd: dir, input });
    if (r.code) throw new Error(r.out);
    return r.out;
  };
  fs.rmSync(path.join(dir, ".git", "index.lock"), { force: true }); // (of a git that was stopped with the session)
  await run(["add", "-A", "-N", "."]);
  // Any commit there ever was that isn't in the last state: on a branch the agent left, stashed, amended. (Tags are the project's own.)
  if (await run(["rev-list", "--max-count=1", "--exclude=refs/tags/*", "--all", "--reflog", "--not", "HEAD", base, "--remotes"])) throw new Error("it has commits that its last state doesn't have, or stashed changes");
  // (Agents make these in folders that git ignores, .claude/worktrees say.)
  await run(["worktree", "prune"]);
  if ((await run(["worktree", "list", "--porcelain"])).match(/^worktree /gm)!.length > 1) throw new Error("it has another git worktree");
  // One entry and one name after another: ":<mode> <new mode> <hash> <new hash> <what happened>".
  const raw = (await run(["diff", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=none", "-z", base])).split("\0");
  if (raw.some((x) => /:\d+ 160000 [0-9a-f]+ /.test(x))) throw new Error("it has a repository of its own inside");
  // A filter (Git LFS) keeps a file's content outside of what git compares.
  const names = raw.filter((x, i) => i % 2 && !raw[i - 1]!.endsWith(" D"));
  const attrs = names.length ? (await run(["check-attr", "-z", "--stdin", "filter"], names.join("\0") + "\0")).split("\0") : [];
  if (attrs.some((v, i) => i % 3 === 2 && v !== "unspecified" && v !== "unset")) throw new Error("it changed files that git keeps elsewhere (Git LFS)");
  await run([...DIFF, `--output=${file}.tmp`, base]);
  await onDisk(`${file}.tmp`);
  fs.renameSync(`${file}.tmp`, file);
}

/** Claude Code keeps a project's sessions in projects/<the cwd, with every other character a dash>/<id>.jsonl. */
export const claudeProjectDir = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

export class ManagedSession {
  state: MSessionState;
  events: MEvent[] = [];
  private seq = 0;
  private driver?: Driver;
  private pending = new Map<string, { resolve: (ok: boolean) => void; timer: NodeJS.Timeout }>();
  private startedAt = Date.now();
  private minuteTimer?: NodeJS.Timeout;
  private stopping?: string;
  private queue: string[] = [];
  private busy = true; // until the first prompt's turn is over: what is sent while it starts waits

  constructor(
    readonly body: StartBody,
    private o: { dir: string; approvalTimeoutSec: number; changed: () => void; log: (l: string) => void },
  ) {
    this.state = { id: body.id, agent: body.agent, status: "starting", title: clip(body.prompt.split("\n")[0], 200), started: Date.now(), cwd: path.join(o.dir, "work"), usage: { turns: 0, inputTokens: 0, outputTokens: 0, durationMs: 0 }, ...(body.budget ? { budget: body.budget } : {}), ...(body.from ? { from: { agent: body.agent, id: body.from.id } } : {}) };
  }

  private ev(kind: MEvent["kind"], text: string, extra: Partial<MEvent> = {}) {
    this.events.push({ seq: this.seq++, at: Date.now(), kind, text: clip(text, 8000), ...extra });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.o.changed();
  }

  private set(status: MSessionState["status"]) {
    if (this.state.status === status || this.state.status === "stopped" || this.state.status === "failed") return;
    this.state.status = status;
    this.o.changed();
  }

  /** Make the snapshot, start the agent, send the first prompt. */
  async start(fetchBundle?: (b: NonNullable<StartBody["bundle"]>, file: string) => Promise<void>) {
    const b = this.body;
    const cwd = this.state.cwd;
    fs.mkdirSync(this.o.dir, { recursive: true });
    fs.writeFileSync(path.join(this.o.dir, "copying"), ""); // no agent was here yet: tidy() may delete it
    this.minuteTimer = setInterval(() => {
      this.state.usage.durationMs = Date.now() - this.startedAt;
      this.checkBudget();
    }, 5000);
    this.minuteTimer.unref?.();
    this.ev("user", b.prompt);
    try {
      let left: string[] = [];
      if (b.path) {
        const snap = await snapshotFolder(b.path, cwd, !!b.from?.session);
        left = snap.left;
        // A session that goes on from another counts its changes from where the first one started.
        this.state.base = b.from?.session && b.from.base ? (await git(cwd, ["rev-parse", "--verify", `${b.from.base}^{commit}`])).trim() : snap.base;
        this.state.repo = b.from?.repo ?? snap.repo;
      } else if (b.bundle && fetchBundle) {
        const file = path.join(this.o.dir, "push.bundle");
        await fetchBundle(b.bundle, file);
        await git(this.o.dir, ["init", "--quiet", cwd]);
        await git(cwd, ["fetch", "--quiet", "--no-tags", file, `+${b.bundle.headSha}:${BASE}`]);
        await git(cwd, ["checkout", "--quiet", "--detach", b.bundle.headSha]);
        fs.rmSync(file, { force: true });
        this.state.base = b.bundle.headSha;
        this.state.repo = b.bundle.repo;
      } else throw new Error("no repository to start from (a folder or a push)");
      await git(cwd, ["update-ref", BASE, this.state.base!]);
      if (this.stopping) throw new Error(this.stopping); // while the snapshot was made
      this.ev("status", `snapshot of ${this.state.repo} at ${this.state.base!.slice(0, 12)} in ${cwd}`);
      if (left.length) this.ev("status", `Not copied: ${left.slice(0, 10).join(", ")}${left.length > 10 ? `, and ${left.length - 10} more` : ""}.`);
      const hooks: Hooks = {
        event: (k, t, x) => this.ev(k, t, x),
        approve: (title, detail) => this.ask(title, detail),
        turnStarted: () => this.set("working"),
        turnEnded: () => this.turnEnded(),
        usage: (u, mode) => {
          const s = this.state.usage;
          for (const [k, v] of Object.entries(u) as [keyof MUsage, number][]) s[k] = mode === "add" ? ((s[k] as number | undefined) ?? 0) + v : v;
          this.checkBudget();
          this.o.changed();
        },
        agentSessionId: (id) => {
          if (this.state.agentSessionId !== id) {
            this.state.agentSessionId = id;
            this.o.changed();
          }
        },
        log: this.o.log,
      };
      fs.rmSync(path.join(this.o.dir, "copying"), { force: true });
      this.driver = this.makeDriver(hooks);
      const err = errText(this.driver.proc);
      this.driver.proc.on("exit", (code, sig) => this.exited(code, sig, err()));
      this.driver.proc.on("error", (e) => this.end("failed", `the agent couldn't start: ${e.message}`));
      await this.driver.start();
      if (this.stopping) throw new Error(this.stopping);
      void this.run(b.prompt);
    } catch (e: any) {
      this.end("failed", clip(`couldn't start: ${e.message}`, 300));
      this.stopAgent(); // it may run on although it refused the session
      // No agent was here: nothing in it is worth keeping.
      if (!this.driver) await removeTree(this.o.dir).catch((err) => this.o.log(`managed session ${b.id}: ${err.message}`));
    }
  }

  private makeDriver(h: Hooks): Driver {
    const b = this.body;
    const cwd = this.state.cwd;
    if (b.agent === "claude") {
      // A continued session: its file copied into the snapshot's project folder, then resumed as a fork (a new id).
      if (b.from) copyClaudeSession(b.from.id, cwd);
      return new ClaudeDriver({ cli: b.cli, cwd, model: b.model, resume: b.from?.id }, h);
    }
    if (b.agent === "codex") return new CodexDriver({ cli: b.cli, cwd, model: b.model, fork: b.from?.id }, h);
    return new AcpDriver({ cli: b.cli, cwd, load: b.from ? copyCopilotSession(b.from.id) : undefined }, h);
  }

  /** A message from the user: sent now, or after the turn in progress. */
  async send(text: string) {
    if (this.state.status === "stopped" || this.state.status === "failed") throw new Error(`the session has ${this.state.status}`);
    this.ev("user", text);
    if (this.busy) {
      this.queue.push(text);
      return;
    }
    // Not awaited: an ACP prompt answers only when its turn ends; the message is accepted now.
    void this.run(text);
  }

  private async run(text: string) {
    this.busy = true;
    try {
      await this.driver!.prompt(text);
    } catch (e: any) {
      this.ev("error", `couldn't send it: ${e.message}`);
      this.turnEnded();
    }
  }

  private turnEnded() {
    this.busy = false;
    this.checkBudget();
    if (this.state.status === "stopped" || this.state.status === "failed") return;
    if (this.queue.length) void this.run(this.queue.shift()!);
    else this.set("waiting");
  }

  private ask(title: string, detail?: string): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false);
    const id = "ap-" + crypto.randomBytes(4).toString("hex");
    const timeoutAt = Date.now() + this.o.approvalTimeoutSec * 1000;
    this.set("approval");
    this.ev("approval", `${this.body.agent} asks: ${title}`, { approval: { id, title: clip(title, 300), ...(detail ? { detail: clip(detail, 4000) } : {}), timeoutAt } });
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.decide(id, false, "timeout"), this.o.approvalTimeoutSec * 1000);
      timer.unref?.();
      this.pending.set(id, { resolve, timer });
    });
  }

  /** The user's answer to an approval (or the timeout's, or the stop's: denied). */
  decide(id: string, allow: boolean, by: "user" | "timeout" | "stop" = "user"): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    clearTimeout(p.timer);
    this.ev("decision", `${allow ? "allowed" : "denied"}${by === "timeout" ? " (no answer in time)" : by === "stop" ? " (the session stopped)" : ""}`, { decision: { id, allow, by } });
    if (!this.pending.size && this.state.status === "approval") this.set("working");
    p.resolve(allow);
    return true;
  }

  interrupt() {
    this.driver?.interrupt();
    this.ev("status", "interrupted");
  }

  private checkBudget() {
    const b = this.state.budget;
    const u = this.state.usage;
    if (!b || this.stopping) return;
    const over =
      b.turns !== undefined && u.turns > b.turns
        ? `over its turn budget (${b.turns})`
        : b.minutes !== undefined && (Date.now() - this.startedAt) / 60_000 > b.minutes
          ? `over its time budget (${b.minutes} min)`
          : b.tokens !== undefined && u.inputTokens + u.outputTokens > b.tokens
            ? `over its token budget (${b.tokens})`
            : b.costUsd !== undefined && (u.costUsd ?? 0) > b.costUsd
              ? `over its cost budget ($${b.costUsd})`
              : b.credits !== undefined && (u.credits ?? 0) > b.credits
                ? `over its credit budget (${b.credits})`
                : undefined;
    if (over) this.stop(over, "failed");
  }

  /** Stop the agent (pending approvals denied); the snapshot stays for its diff. */
  stop(why = "stopped from the dashboard", status: "stopped" | "failed" = "stopped") {
    if (this.stopping) return;
    this.stopping = why;
    for (const id of [...this.pending.keys()]) this.decide(id, false, "stop");
    this.stopAgent();
    this.end(status, why);
  }

  private stopAgent() {
    const p = this.driver?.proc;
    if (p && stopChild(p)) {
      const t = setTimeout(() => stopChild(p, "SIGKILL"), 5000);
      t.unref?.();
    }
  }

  private exited(code: number | null, sig: NodeJS.Signals | null, err: string) {
    if (this.stopping) return;
    this.end(code === 0 ? "stopped" : "failed", code === 0 ? "the agent ended the session" : `the agent exited (${code ?? sig})${err.trim() ? `: ${clip(err.trim().split("\n").slice(-3).join(" "), 240)}` : ""}`);
  }

  private end(status: "stopped" | "failed", why: string) {
    if (this.state.status === "stopped" || this.state.status === "failed") return;
    clearInterval(this.minuteTimer);
    this.state.usage.durationMs = Date.now() - this.startedAt;
    this.state.status = status;
    this.state.ended = Date.now();
    this.state.stopped = clip(why, 300);
    this.stopping ??= why;
    try {
      fs.writeFileSync(path.join(this.o.dir, "ended"), "");
    } catch {} // (tidy() notes it)
    this.ev("status", `${status === "failed" ? "stopped" : "ended"}: ${why}`);
  }

  async diff(): Promise<string> {
    if (!this.state.base || !this.driver) return "";
    return snapshotDiff(this.state.cwd, this.state.base);
  }
}

/** Claude Code: copy a session's file into the snapshot's project folder (to resume it there as a fork). */
function copyClaudeSession(id: string, cwd: string) {
  if (!/^[0-9a-f-]{8,64}$/i.test(id)) throw new Error(`not a Claude Code session id: ${id}`);
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
  const from = fs
    .readdirSync(root)
    .map((d) => path.join(root, d, `${id}.jsonl`))
    .find((f) => fs.existsSync(f));
  if (!from) throw new Error(`no Claude Code session ${id} under ${root}`);
  const to = path.join(root, claudeProjectDir(cwd), `${id}.jsonl`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (path.resolve(from) !== path.resolve(to)) fs.copyFileSync(from, to);
}

/** Copilot CLI: copy a session's folder to a new id (the copy is what the managed session loads and writes). */
function copyCopilotSession(id: string): string {
  if (!/^[0-9A-Za-z-]{8,64}$/.test(id)) throw new Error(`not a Copilot session id: ${id}`);
  const root = path.join(process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"), "session-state");
  const from = path.join(root, id);
  if (!fs.existsSync(from)) throw new Error(`no Copilot session ${id} under ${root}`);
  const nu = crypto.randomUUID();
  fs.cpSync(from, path.join(root, nu), { recursive: true });
  // Its own id inside the copy, where the agent keeps one.
  const ws = path.join(root, nu, "workspace.yaml");
  if (fs.existsSync(ws)) fs.writeFileSync(ws, fs.readFileSync(ws, "utf8").split(id).join(nu));
  return nu;
}

/** The helper's managed sessions: start, message, approve, interrupt, stop, diff. */
export class ManagedSessions {
  readonly all = new Map<string, ManagedSession>();
  constructor(
    private o: {
      home: string;
      folders: () => string[];
      approvalTimeoutSec: () => number;
      maxSessions: () => number;
      changed: (s: ManagedSession) => void;
      log: (l: string) => void;
      fetchBundle: (b: NonNullable<StartBody["bundle"]>, file: string) => Promise<void>;
    },
  ) {}

  running() {
    return [...this.all.values()].filter((s) => !["stopped", "failed"].includes(s.state.status));
  }

  start(body: StartBody): ManagedSession {
    if (!/^ms-[0-9a-f]{10}$/.test(body.id)) throw new Error("bad session id");
    if (body.model && !/^[\w.:\/-]{1,80}$/.test(body.model)) throw new Error("bad model name");
    if (this.all.has(body.id)) throw new Error(`session ${body.id} exists`);
    if (this.running().length >= this.o.maxSessions()) throw new Error(`this machine already runs ${this.running().length} managed session(s); its limit is ${this.o.maxSessions()} (agentStart.maxSessions)`);
    const before = body.from?.session;
    if (before) {
      if (!/^ms-[0-9a-f]{10}$/.test(before) || !/^[0-9a-f]{40,64}$/.test(body.from?.base ?? "")) throw new Error("bad session to continue");
      if (this.running().some((s) => s.state.id === before)) throw new Error(`session ${before} is still running`);
      body = { ...body, path: path.join(this.o.home, "msessions", before, "work") };
      if (!fs.existsSync(body.path!)) throw new Error(`the copy session ${before} worked in is gone from this machine, so it can't go on`);
    } else if (body.path) {
      const folders = this.o.folders();
      if (!folders.some((f) => insideFolder(body.path!, f))) throw new Error(`${body.path} is not inside the folders sessions may start from here (agentStart.folders: ${folders.join(", ") || "none"})`);
      if (!fs.existsSync(body.path)) throw new Error(`no folder ${body.path} on this machine`);
    }
    const s = new ManagedSession(body, { dir: path.join(this.o.home, "msessions", body.id), approvalTimeoutSec: this.o.approvalTimeoutSec(), changed: () => this.o.changed(s), log: this.o.log });
    this.all.set(body.id, s);
    this.o.log(`managed session ${body.id}: ${body.agent}${body.from ? ` continuing ${body.from.id}` : ""}`);
    void s.start(this.o.fetchBundle);
    return s;
  }

  get(id: string): ManagedSession {
    const s = this.all.get(id);
    if (!s) throw new Error(`no managed session ${id} on this machine`);
    return s;
  }

  private diffs = new Map<string, Promise<unknown>>();

  /** What a session changed, also one of an earlier run of this helper. One at a time: git locks the copy's index. */
  diff(id: string): Promise<string> {
    const p = (this.diffs.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const s = this.all.get(id);
      if (s) return s.diff();
      const at = (n: string) => path.join(this.o.home, "msessions", id, n);
      if (/^ms-[0-9a-f]{10}$/.test(id) && fs.existsSync(at("changes.diff"))) return sendable(await fsp.readFile(at("changes.diff"), "utf8"), at("changes.diff"));
      if (!/^ms-[0-9a-f]{10}$/.test(id) || !fs.existsSync(at("work"))) throw new Error(`no managed session ${id} on this machine`);
      return snapshotDiff(at("work"), BASE);
    });
    this.diffs.set(id, p);
    void p.catch(() => {}).then(() => this.diffs.get(id) === p && this.diffs.delete(id));
    return p;
  }

  /**
   * Delete the snapshots of sessions that ended over KEEP_SNAPSHOT_MS ago. What the agent changed stays beside it
   * (changes.diff): the coordinator asked for it once, when the session ended, and may not have got it. A copy whose
   * change a diff can't hold stays.
   */
  async tidy(now = Date.now()) {
    const root = path.join(this.o.home, "msessions");
    for (const id of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (!/^ms-[0-9a-f]{10}$/.test(id) || this.running().some((s) => s.state.id === id)) continue;
      const at = (n: string) => path.join(root, id, n);
      try {
        if (fs.existsSync(at("copying"))) {
          await removeTree(at("."));
          continue;
        }
        const rest = fs.readdirSync(at(".")).filter((n) => n !== "ended" && n !== "changes.diff");
        if (!rest.length) continue;
        if (rest.some((n) => !["work", "push.bundle", "changes.diff.tmp"].includes(n))) throw new Error("other files were left beside it");
        const ended = fs.statSync(at("ended"), { throwIfNoEntry: false });
        // This helper was stopped under it, or it is from before this was noted: it counts from now.
        if (!ended) fs.writeFileSync(at("ended"), "");
        if (!ended || now - ended.mtimeMs < KEEP_SNAPSHOT_MS) continue;
        // Older versions let a continued session borrow the git objects of the one it came from: that one goes after it.
        const borrower = fs.readdirSync(root).find((o) => o !== id && tryRead(path.join(root, o, "work", ".git", "objects", "info", "alternates")).includes(`/${id}/work/`));
        if (borrower) throw new Error(`session ${borrower} still needs it`);
        // (With its changes saved, an earlier try stopped halfway: the rest goes.)
        const saved = fs.existsSync(at("changes.diff"));
        const ref = (r: string) => tryGit(at("work"), ["rev-parse", "--verify", "--quiet", r]);
        const base = !saved && ((await ref(BASE)) || (await ref("HEAD^{/^maison: snapshot}")));
        if (!saved && !base && rest.includes("work")) throw new Error("git doesn't say where its changes start");
        if (base) await saveDiff(at("work"), base, at("changes.diff"));
        for (const n of rest) await removeTree(at(n));
        this.all.delete(id);
        this.o.log(`managed session ${id}: ended over ${KEEP_SNAPSHOT_MS / 86_400_000} days ago, so its copy of the project was deleted${saved || base ? `; its changes are in ${at("changes.diff")}` : ""}`);
      } catch (e: any) {
        this.o.log(`managed session ${id}: its copy of the project stays for now: ${String(e.message).split("\n")[0]}`);
      }
    }
  }

  stopAll(why: string) {
    for (const s of this.running()) s.stop(why);
  }
}
