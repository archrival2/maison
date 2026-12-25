// Agent sessions, read-only: the helper watches each agent's own session store as this user, and reports the
// sessions whose project folder the user opted in (features.agentSessions.folders): agent, project, id, when it
// started and was last active, its state, and its last few messages. Nothing else leaves the machine; a session's
// messages are read on request (following it on the dashboard), never bulk-copied.
//
//   Claude Code  <config>/projects/<project>/<session>.jsonl   records: user, assistant (message.content), cwd
//   Codex        <home>/sessions/YYYY/MM/DD/rollout-*.jsonl   session_meta (cwd, id), response_item, event_msg
//   Copilot CLI  <home>/session-state/<id>/events.jsonl        user.message, assistant.message, turn start/end,
//                                                             session.shutdown; workspace.yaml has its cwd
//
// The formats are the agents' own and change between versions: every line is parsed on its own, and what isn't
// understood is skipped. A file with nothing understood (corrupt, or a format this version doesn't know) is left out
// without affecting the others. State comes from the file (a turn in progress and recent: active; a finished turn:
// waiting for you; quiet for 30 min: idle; shut down: finished), or exactly from Claude Code's hooks when the user
// installed them (maison-helper hooks install).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { clip, insideFolder, type AgentSession, type SessionMessage } from "@maison/shared";

export type AgentKind = AgentSession["agent"];

const HEAD = 64 * 1024;
const TAIL = 256 * 1024;
const STEP = 4 * 1024 * 1024;
const SHORT = 500;
const LONG = 4000;
/** A turn in progress with output this recent: active. A finished turn this recent: waiting for you. */
const ACTIVE_MS = 120_000;
const WAITING_MS = 30 * 60_000;

export function defaultStores(): Record<AgentKind, string> {
  const h = os.homedir();
  return {
    claude: process.env.CLAUDE_CONFIG_DIR || path.join(h, ".claude"),
    codex: process.env.CODEX_HOME || path.join(h, ".codex"),
    copilot: process.env.COPILOT_HOME || path.join(h, ".copilot"),
  };
}

type Ev = { msg?: SessionMessage; turn?: "start" | "end"; finished?: boolean; at?: number; title?: string; id?: string; project?: string; started?: number };

const ts = (v: unknown) => {
  const t = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : undefined;
};
const textOf = (c: unknown): string =>
  typeof c === "string"
    ? c
    : Array.isArray(c)
      ? c
          .map((x: any) => (typeof x === "string" ? x : typeof x?.text === "string" ? x.text : ""))
          .filter(Boolean)
          .join("\n")
      : "";

/** One line of a session file, as events; [] for what isn't understood. */
export function parseLine(agent: AgentKind, line: string): Ev[] | undefined {
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!o || typeof o !== "object") return undefined;
  const at = ts(o.timestamp);
  const out: Ev[] = [];
  if (agent === "claude") {
    const base: Ev = { at, ...(typeof o.cwd === "string" ? { project: o.cwd } : {}), ...(typeof o.sessionId === "string" ? { id: o.sessionId } : {}) };
    if (o.type === "custom-title" && typeof o.customTitle === "string") return [{ title: o.customTitle }];
    if (o.type === "summary" && typeof o.summary === "string") return [{ title: o.summary }];
    if (o.isSidechain) return [base];
    const c = o.message?.content;
    if (o.type === "user") {
      // A tool's result: the turn goes on (its prompt may be far back in a long run).
      if (Array.isArray(c) && c.some((x: any) => x?.type === "tool_result")) return [{ ...base, turn: "start", msg: { role: "tool", text: "(tool result)", at } }];
      const t = textOf(c).trim();
      if (!t) return [base];
      return [{ ...base, turn: "start", msg: { role: "user", text: t, at } }];
    }
    if (o.type === "assistant") {
      for (const x of Array.isArray(c) ? c : []) {
        if (x?.type === "text" && typeof x.text === "string" && x.text.trim()) out.push({ ...base, msg: { role: "assistant", text: x.text.trim(), at } });
        else if (x?.type === "tool_use") out.push({ ...base, msg: { role: "tool", text: `${x.name ?? "tool"} ${clip(JSON.stringify(x.input ?? {}), 200)}`, at } });
      }
      if (o.message?.stop_reason === "end_turn") out.push({ ...base, turn: "end" });
      else if (o.message?.stop_reason === "tool_use") out.push({ ...base, turn: "start" });
      return out.length ? out : [base];
    }
    return [base];
  }
  if (agent === "codex") {
    const p = o.payload ?? {};
    if (o.type === "session_meta") return [{ at, project: typeof p.cwd === "string" ? p.cwd : undefined, id: typeof p.id === "string" ? p.id : undefined, started: ts(p.timestamp) ?? at }];
    if (o.type === "turn_context" && typeof p.cwd === "string") return [{ at, project: p.cwd }];
    if (o.type === "event_msg") {
      if (p.type === "task_started") return [{ at, turn: "start" }];
      if (p.type === "task_complete") return [{ at, turn: "end" }];
      return [{ at }];
    }
    if (o.type === "response_item") {
      if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
        const t = textOf(p.content).trim();
        // What Codex adds to the user's turn itself (its environment, instructions files): not the user's words.
        if (!t || (p.role === "user" && /^<(environment_context|user_instructions|permissions|turn_aborted)|^# AGENTS\.md/.test(t))) return [{ at }];
        return [{ at, msg: { role: p.role, text: t, at } }];
      }
      if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call")
        return [{ at, turn: "start", msg: { role: "tool", text: `${p.name ?? p.type} ${clip(String(p.arguments ?? p.input ?? ""), 200)}`, at } }];
      return [{ at }];
    }
    return [{ at }];
  }
  // copilot
  const d = o.data ?? {};
  switch (o.type) {
    case "session.start":
      return [{ at, started: ts(d.startTime) ?? at, id: typeof d.sessionId === "string" ? d.sessionId : undefined }];
    case "session.context_changed":
      return [{ at, project: typeof d.cwd === "string" ? d.cwd : undefined }];
    case "user.message": {
      const t = textOf(d.content).trim();
      return t ? [{ at, turn: "start", msg: { role: "user", text: t, at } }] : [{ at }];
    }
    case "assistant.message": {
      const t = textOf(d.content).trim();
      const ev: Ev[] = t ? [{ at, msg: { role: "assistant", text: t, at } }] : [];
      for (const r of Array.isArray(d.toolRequests) ? d.toolRequests : []) ev.push({ at, turn: "start", msg: { role: "tool", text: `${r?.name ?? "tool"} ${clip(JSON.stringify(r?.arguments ?? {}), 200)}`, at } });
      return ev.length ? ev : [{ at }];
    }
    case "assistant.turn_start":
      return [{ at, turn: "start" }];
    case "assistant.turn_end":
      return [{ at, turn: "end" }];
    case "session.shutdown":
      return [{ at, finished: true }];
    default:
      return [{ at }];
  }
}

type FileState = {
  agent: AgentKind;
  file: string;
  size: number;
  mtimeMs: number;
  offset: number;
  carry: string;
  id: string;
  project?: string;
  title?: string;
  started?: number;
  lastAt?: number;
  inTurn: boolean;
  finished: boolean;
  last: SessionMessage[];
  good: number;
  bad: number;
};

type HookState = { event: string; at: number };

export class SessionWatcher {
  private files = new Map<string, FileState>();
  private hooks = new Map<string, HookState>();

  constructor(
    private o: {
      stores: () => Partial<Record<AgentKind, string>>;
      folders: () => string[];
      days?: () => number | undefined;
      log?: (l: string) => void;
    },
  ) {}

  private stores(): Record<AgentKind, string> {
    return { ...defaultStores(), ...this.o.stores() };
  }

  /** Every session file in the stores changed within the window. */
  private list(now: number): { agent: AgentKind; file: string; id: string; st: fs.Stats }[] {
    const since = now - (this.o.days?.() ?? 7) * 86_400_000;
    const out: { agent: AgentKind; file: string; id: string; st: fs.Stats }[] = [];
    const stat = (f: string) => {
      try {
        return fs.statSync(f);
      } catch {
        return undefined;
      }
    };
    const dir = (d: string) => {
      try {
        return fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return [];
      }
    };
    const s = this.stores();
    for (const p of dir(path.join(s.claude, "projects")))
      if (p.isDirectory())
        for (const f of dir(path.join(s.claude, "projects", p.name)))
          if (f.isFile() && f.name.endsWith(".jsonl")) {
            const file = path.join(s.claude, "projects", p.name, f.name);
            const st = stat(file);
            if (st && st.mtimeMs >= since) out.push({ agent: "claude", file, id: f.name.slice(0, -6), st });
          }
    const walk = (d: string, depth: number) => {
      for (const e of dir(d)) {
        const f = path.join(d, e.name);
        if (e.isDirectory() && depth < 4) {
          const st = stat(f);
          if (st && st.mtimeMs >= since) walk(f, depth + 1);
        } else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) {
          const st = stat(f);
          const m = /([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$/.exec(e.name);
          if (st && st.mtimeMs >= since) out.push({ agent: "codex", file: f, id: m?.[1] ?? e.name, st });
        }
      }
    };
    walk(path.join(s.codex, "sessions"), 0);
    for (const e of dir(path.join(s.copilot, "session-state")))
      if (e.isDirectory()) {
        const file = path.join(s.copilot, "session-state", e.name, "events.jsonl");
        const st = stat(file);
        if (st && st.mtimeMs >= since) out.push({ agent: "copilot", file, id: e.name, st });
      }
    return out;
  }

  private apply(s: FileState, evs: Ev[], final: boolean) {
    for (const e of evs) {
      if (e.project && !s.project) s.project = e.project;
      if (e.started && !s.started) s.started = e.started;
      if (e.title) s.title = clip(e.title, 200);
      if (e.at) {
        s.started ??= e.at;
        if (!s.lastAt || e.at > s.lastAt) s.lastAt = e.at;
      }
      if (e.turn === "start") s.inTurn = true;
      if (e.turn === "end") s.inTurn = false;
      if (e.finished) s.finished = true;
      if (e.msg && final) {
        s.last.push({ ...e.msg, text: clip(e.msg.text, SHORT) });
        if (s.last.length > 5) s.last.shift();
      }
    }
  }

  private readRange(s: FileState, from: number, to: number, skipFirst: boolean) {
    if (to <= from) return;
    const fd = fs.openSync(s.file, "r");
    try {
      const buf = Buffer.alloc(to - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      let text = s.carry + buf.toString("utf8");
      const lines = text.split("\n");
      s.carry = lines.pop() ?? "";
      if (skipFirst) lines.shift();
      for (const l of lines) {
        if (!l.trim()) continue;
        const evs = parseLine(s.agent, l);
        if (!evs) {
          s.bad++;
          continue;
        }
        s.good++;
        this.apply(s, evs, true);
      }
      text = "";
    } finally {
      fs.closeSync(fd);
    }
  }

  private open(agent: AgentKind, file: string, id: string, st: fs.Stats): FileState {
    const s: FileState = { agent, file, id, size: 0, mtimeMs: 0, offset: 0, carry: "", inTurn: false, finished: false, last: [], good: 0, bad: 0 };
    // The head: where and when it started (its project, its own id).
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(Math.min(HEAD, st.size));
      fs.readSync(fd, buf, 0, buf.length, 0);
      const lines = buf.toString("utf8").split("\n");
      if (st.size > HEAD) lines.pop();
      for (const l of lines) {
        if (!l.trim()) continue;
        const evs = parseLine(agent, l);
        if (!evs) continue;
        for (const e of evs) {
          if (e.project && !s.project) s.project = e.project;
          if (e.started && !s.started) s.started = e.started;
          if (e.at && !s.started) s.started = e.at;
        }
        if (s.project && s.started) break;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (agent === "copilot") {
      // Its workspace file says where it runs (a plain "cwd: ..." line).
      try {
        const y = fs.readFileSync(path.join(path.dirname(file), "workspace.yaml"), "utf8");
        const m = /^cwd:\s*["']?(.+?)["']?\s*$/m.exec(y);
        if (m) s.project = m[1];
        const n = /^name:\s*["']?(.+?)["']?\s*$/m.exec(y);
        if (n) s.title = clip(n[1], 200);
      } catch {}
    }
    // The tail: the last messages and whether a turn is in progress (the whole file only when small).
    s.offset = Math.max(0, st.size - TAIL);
    return s;
  }

  /** Read what's new in every session file; the sessions to report (opted-in projects only). */
  scan(now = Date.now()): AgentSession[] {
    const seen = new Set<string>();
    for (const { agent, file, id, st } of this.list(now)) {
      seen.add(file);
      let s = this.files.get(file);
      try {
        if (s && st.size < s.size) s = undefined; // rewritten: start over
        if (!s) {
          s = this.open(agent, file, id, st);
          this.files.set(file, s);
          const start = s.offset;
          const end = Math.min(st.size, start + Math.max(TAIL, STEP));
          this.readRange(s, start, end, start > 0);
          s.offset = end;
        } else if (st.size > s.offset) {
          const end = Math.min(st.size, s.offset + STEP);
          this.readRange(s, s.offset, end, false);
          s.offset = end;
        }
        s.size = st.size;
        s.mtimeMs = st.mtimeMs;
      } catch (e: any) {
        this.o.log?.(`sessions: ${file}: ${e.message}`);
      }
    }
    for (const f of this.files.keys()) if (!seen.has(f)) this.files.delete(f);
    const folders = this.o.folders();
    const out: AgentSession[] = [];
    for (const s of this.files.values()) {
      // Nothing understood in it (corrupt, or a format this version doesn't know): left out.
      if (!s.good || !s.project) continue;
      if (!folders.some((f) => insideFolder(s.project!, f))) continue;
      const lastActive = Math.max(s.mtimeMs, s.lastAt ?? 0);
      const h = this.hooks.get(`${s.agent}/${s.id}`);
      let state: AgentSession["state"];
      let from: "hooks" | "file" = "file";
      if (h && h.at >= lastActive - 5000 && now - h.at < 24 * 3600_000) {
        from = "hooks";
        state = h.event === "SessionEnd" ? "finished" : h.event === "Notification" || h.event === "Stop" ? "waiting" : "active";
      } else if (s.finished) state = "finished";
      else if (s.inTurn && now - lastActive < ACTIVE_MS) state = "active";
      else if (!s.inTurn && now - lastActive < WAITING_MS) state = "waiting";
      else state = "idle";
      out.push({
        agent: s.agent,
        id: s.id.slice(0, 100),
        project: s.project.slice(0, 1000),
        ...(s.title ? { title: s.title } : {}),
        ...(s.started ? { started: s.started } : {}),
        lastActive,
        state,
        stateFrom: from,
        last: s.last.slice(-5),
      });
    }
    return out.sort((a, b) => b.lastActive - a.lastActive).slice(0, 500);
  }

  /** A hook from Claude Code (exact live state). */
  hook(ev: { session_id?: unknown; hook_event_name?: unknown }, now = Date.now()) {
    if (typeof ev.session_id !== "string" || typeof ev.hook_event_name !== "string") return false;
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(ev.session_id) || !/^[A-Za-z]{1,40}$/.test(ev.hook_event_name)) return false;
    this.hooks.set(`claude/${ev.session_id}`, { event: ev.hook_event_name, at: now });
    if (this.hooks.size > 2000) this.hooks.delete(this.hooks.keys().next().value!);
    return true;
  }

  /** One session's messages from `after` on (following it), only if it is one of the reported (opted-in) ones. */
  async read(agent: string, id: string, after = 0, max = 200): Promise<{ ok: boolean; error?: string; messages?: SessionMessage[]; next?: number; session?: AgentSession }> {
    const session = this.scan().find((x) => x.agent === agent && x.id === id);
    if (!session) return { ok: false, error: `no shared session ${agent}/${id} on this machine (not found, or its project folder isn't shared)` };
    const s = [...this.files.values()].find((f) => f.agent === agent && f.id === id)!;
    const messages: SessionMessage[] = [];
    let n = 0;
    const rl = readline.createInterface({ input: fs.createReadStream(s.file, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const l of rl) {
      if (!l.trim()) continue;
      for (const e of parseLine(s.agent, l) ?? []) {
        if (!e.msg) continue;
        if (n >= after && messages.length < max) messages.push({ ...e.msg, text: clip(e.msg.text, LONG) });
        n++;
      }
    }
    return { ok: true, messages, next: after + messages.length, session };
  }
}
