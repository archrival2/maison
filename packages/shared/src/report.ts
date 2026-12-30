// Text for people and agents: verdict-first job results, log pages within a character budget, one line per
// worker, and what to run in a repo. Shared by the CLI and the MCP servers.
import fs from "node:fs";
import path from "node:path";
import { TERMINAL_STATUSES } from "./protocol.js";
import type { SameResult } from "./same.js";
import { defRegex, definitionDirs, loadDefinitions, type AdapterDef } from "./definitions.js";

/** No call blocks longer than this (client and MCP timeouts are around 60 s). */
export const MAX_WAIT_SEC = 50;
export const DEFAULT_WAIT_SEC = 25;
/** Failure output of `maison run` / the verdict text. */
export const VERDICT_BUDGET = 1500;
/** Default character budget of one page of logs. */
export const LOG_BUDGET = 4000;


/** Exit code for a job status: 0 passed, 1 failed (build or test), 2 error/infra, 3 not finished yet. */
/**
 * An exit code in words. Windows reports a negative code (FFmpeg's AVERROR, an NTSTATUS crash) as unsigned 32-bit:
 * 2880417800 is shown as "-1414549496 (0xABB9D708)".
 */
export function exitCodeText(code: number | null | undefined): string {
  if (code === null || code === undefined) return "?";
  if (code >= 2 ** 31 && code < 2 ** 32) return `${code - 2 ** 32} (0x${code.toString(16).toUpperCase()})`;
  if (code < 0 && code >= -(2 ** 31)) return `${code} (0x${(code + 2 ** 32).toString(16).toUpperCase()})`;
  return String(code);
}

export function exitCodeFor(status: string): 0 | 1 | 2 | 3 {
  if (status === "passed") return 0;
  if (status === "failed") return 1;
  if (status === "queued" || status === "running") return 3;
  return 2;
}

/** A path inside a job's checkout, relative to it ("…/jobs/j-123/src/Calc/A.cs" -> "Calc/A.cs"). */
export function relativeToCheckout(s: string): string {
  return s.replace(/(?:file:\/\/)?(?:[A-Za-z]:)?[^\s"'()[\]]*?[\\/](?:jobs[\\/]j-[0-9a-f]+[\\/]src|worker[\\/]ws[\\/][^\\/\s"'()[\]]+[\\/]\d+)[\\/]([^\s"'()[\]]*)/g, (_, rest: string) => rest.replace(/\\/g, "/"));
}

/** A compiler error line as "file:line: error CODE: message" (MSBuild "file(l,c): error X: m [proj]" included). */
export function shortError(e: string): string {
  let s = relativeToCheckout(e).replace(/\s+\[[^\]]+\]\s*$/, "");
  s = s.replace(/^(\S.*?)\((\d+),\d+\): /, "$1:$2: ");
  return s;
}

/** At most n characters, the last one "…" when it was cut. */
export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, Math.max(0, n - 1)) + "…" : s);
/** How long ago t was: "12 s ago", "5 min ago", "3 h ago". */
export function ago(t: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
}
const oneLine = (s: string) => s.replace(/\s*\n\s*/g, " | ").trim();
const fmtSec = (s: number) => (s >= 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${s} s`);

type FailureLike = { name: string; message?: string; location?: string; history?: { state: string; text: string; suspects?: number } };
/** How to find the commit that broke a test: a command, or a tool call. `test` only when the job had more than one. */
export type BisectHint = (jobId: string, test?: string) => string;

/**
 * A test's name, or its id, without its arguments: "Sum.Adds(x: 1)" is one case of "Sum.Adds". Only behind a class's
 * method, as .NET and Java write it: a title such as "parse(null) throws" is a name of its own.
 */
export const bareName = (name: string) => name.replace(/^((?:[^\t]*\t)?(?:[^\s.(]+\.)+[^\s(]+)\(.*\)(?:\[\d+\])?$/s, "$1");

/** A test's name for a command line: a name that a shell would take apart goes without its arguments, or in quotes. */
function testArg(name: string): string {
  const plain = /^[\w.:/+-]+$/;
  const bare = bareName(name);
  return plain.test(name) ? name : plain.test(bare) ? bare : `"${name.replace(/["\\$`]/g, "\\$&")}"`;
}
const bisectCommand: BisectHint = (id, test) => `find the commit: maison bisect ${id}${test ? ` --test ${testArg(test)}` : ""}`;

/** What the pool knows of a failed test, and how to find the commit when more than one may have broken it. */
function historyLines(f: FailureLike, v: Pick<JobViewLike, "jobId" | "failures" | "failureCount">, hint: BisectHint = bisectCommand, some = (v.failureCount ?? v.failures?.length ?? 0) > 1): string[] {
  if (!f.history) return [];
  return [f.history.text, ...(f.history.state === "new" && (f.history.suspects ?? 0) > 1 ? [hint(v.jobId, some ? f.name : undefined)] : [])];
}

export type JobViewLike = {
  jobId: string;
  status: string;
  repo?: string;
  task?: string;
  worker?: string | null;
  durationSec?: number;
  runningForSec?: number;
  queuedForSec?: number;
  waitingBecause?: string;
  stage?: string;
  timings?: { queueSec?: number; prepSec?: number; buildSec?: number; testSec?: number };
  tests?: { total: number; passed: number; failed: number; skipped: number };
  failures?: FailureLike[];
  failureCount?: number;
  errors?: string[];
  outputTail?: string[];
  /** More than 1 when it ran again, and why. */
  attempts?: number;
  retriedBecause?: string;
  /** What it took: jobMB is the memory of its own programs. */
  peak?: { jobMB?: number };
  note?: string;
  error?: string;
  exitCode?: number;
  /** Attached after the verdict when a local model summarized the failure. */
  aiSummary?: { text: string; label: string };
  /** Files kept from the job. */
  artifacts?: { status: string; message?: string; leftOut?: string; files?: number; bytes?: number; expiresAt?: string };
  /** A failed job's checkout kept on the worker (keepOnFailure). */
  kept?: { dir: string; until: string; worker?: string | null };
  sandbox?: { kind: string; refused?: string[]; blocked?: string[] };
  patch?: { agent: string; files: number; insertions: number; deletions: number; tested?: boolean };
  /** An agent's run. */
  agent?: {
    name: string;
    version?: string;
    mode: string;
    answer?: string;
    findings?: { file?: string; line?: number; severity?: string; title: string; detail?: string }[];
    usage?: { turns?: number; inputTokens?: number; outputTokens?: number; costUsd?: number; credits?: number; durationMs?: number };
    stopped?: string;
  };
  /** Files a service job made, with their seeds. */
  made?: { file: string; seed?: number }[];
};

/** "seeds 1000-1007" for a run of consecutive seeds, else the seeds listed (at most 12). */
export function seedsText(made: { seed?: number }[]): string {
  const s = made.map((m) => m.seed).filter((x): x is number => x !== undefined);
  if (!s.length) return "";
  if (s.length === 1) return `seed ${s[0]}`;
  if (s.every((x, i) => i === 0 || x === s[i - 1] + 1)) return `seeds ${s[0]}-${s.at(-1)}`;
  return `seeds ${s.slice(0, 12).join(", ")}${s.length > 12 ? `, ... (${s.length})` : ""}`;
}

const fmtWhen = (iso: string) => iso.replace("T", " ").replace(/:\d\d(\.\d+)?Z$/, " UTC");

const memoryText = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
/** The artifacts and kept-folder lines of a finished job's verdict. */
export function extraLines(v: JobViewLike): string[] {
  const out: string[] = [];
  if (v.peak?.jobMB) out.push(`memory: ${memoryText(v.peak.jobMB)} at most`);
  if (v.made?.length) out.push(`made ${v.made.length} file${v.made.length === 1 ? "" : "s"}${seedsText(v.made) ? ` (${seedsText(v.made)}; give seed to make one again)` : ""}: ${v.made.slice(0, 8).map((m) => m.file).join(", ")}${v.made.length > 8 ? ", ..." : ""}`);
  const a = v.artifacts;
  if (a && a.status !== "pending") {
    const get = `maison artifacts ${v.jobId} -o DIR`;
    if (a.status === "stored")
      out.push(`artifacts: ${a.files} file${a.files === 1 ? "" : "s"}, ${((a.bytes ?? 0) / 1048576).toFixed(1)} MB${a.expiresAt ? `, kept until ${fmtWhen(a.expiresAt)}` : ""}; download: ${get}`, ...(a.leftOut ? [`  ${clip(oneLine(a.leftOut), 300)}`] : []));
    else if (a.status === "uploading") out.push(`artifacts: uploading (${get} waits for them)`);
    else if (a.message && /^artifacts? /i.test(a.message)) out.push(clip(oneLine(a.message), 300));
    else out.push(`artifacts: ${a.status}${a.message ? `: ${clip(oneLine(a.message), 300)}` : ""}`);
  }
  // What the sandbox refused (network) and stopped (writes, reads), and an agent's patch.
  if (v.sandbox) {
    const r = v.sandbox.refused ?? [];
    const b = v.sandbox.blocked ?? [];
    out.push(`sandboxed (${v.sandbox.kind})${r.length ? `; network refused: ${r.slice(0, 5).join(", ")}${r.length > 5 ? ` (+${r.length - 5})` : ""}` : ""}${b.length ? `; stopped ${b.length} write(s)/read(s) outside its folders, e.g. ${b[0].slice(0, 160)}` : ""}`);
  }
  if (v.patch) out.push(`patch by ${v.patch.agent}: ${v.patch.files} file(s), +${v.patch.insertions} -${v.patch.deletions}${v.patch.tested === undefined ? "" : v.patch.tested ? ", tests pass on the patched copy" : ", tests fail on the patched copy"} (artifact maison-patch.diff; nothing applied)`);
  if (v.agent) out.push(...agentLines(v.agent));
  if (v.kept) out.push(`kept for inspection${v.kept.worker ? ` on ${v.kept.worker}` : ""} until ${fmtWhen(v.kept.until)} (sooner if over 20 are kept): ${v.kept.dir}`);
  return out;
}

export type AgentOfferLike = { agent: string; offered: { worker: string; version: string; online: boolean; onRequest?: boolean }[]; notOffered: { worker: string; why: string }[] };

/** The pool's agents: where each is offered, and where it is installed but not offered, and why. */
export function agentsListText(list: AgentOfferLike[], live?: LiveOptionsLike): string {
  const offered = list.filter((a) => a.offered.length);
  const out: string[] = [];
  // A machine that takes only jobs pinned to it offers its agents only to a task pinned there.
  const free = offered.filter((a) => a.offered.some((o) => !o.onRequest));
  if (!offered.length) out.push('No coding agent is available: none is installed, signed in and able to run in a sandbox on any machine. `delegate` returns "agent unavailable".');
  else if (!free.length) out.push('The machines below take only tasks pinned to them: name one with --worker, or worker in MCP. Without one, `delegate` returns "agent unavailable".');
  for (const a of offered) {
    const where = a.offered.map((o) => `${o.worker} (${o.version}${o.online ? "" : ", offline"}${o.onRequest ? `, on request only: --worker ${o.worker}` : ""})`).join(", ");
    out.push(`${a.agent}: ${where}; modes ask, review, patch`);
  }
  const not = list.flatMap((a) => a.notOffered.map((n) => `${a.agent} on ${n.worker}: ${n.why}`));
  if (not.length) out.push("", "Installed but not offered:", ...not.map((n) => `- ${n}`));
  if (live) out.push(...withoutAuthLines(live));
  return out.join("\n");
}

type LiveOptionsLike = { agent: string; machines: { machine: string; version: string; running: number; withoutAuth?: boolean }[]; notes: { machine: string; why: string }[] }[];

/** Machines whose user lets live sessions start although the coordinator asks no one for a key. */
export function withoutAuthLines(options: LiveOptionsLike): string[] {
  const m = [...new Set(options.flatMap((o) => o.machines.filter((x) => x.withoutAuth).map((x) => x.machine)))];
  return m.length ? ["", `WARNING: live sessions (start_session) start agents on ${m.join(", ")} although this coordinator runs without keys: anyone who can reach it can start one there (that machine's user set agentStart.allowWithoutAuth in helper.json)`] : [];
}

export type SessionRowLike = { agent: string; id: string; machine: string; project: string; title?: string; started?: number; lastActive: number; state: string; last: { role: string; text: string }[] };

/** Agent sessions across machines, newest first, each with its last message. */
export function sessionsText(rows: SessionRowLike[], now = Date.now()): string {
  if (!rows.length) return "No shared agent sessions (a machine shares them when its helper's agentSessions feature is on for that project folder).";
  const words: Record<string, string> = { active: "active", waiting: "waiting for you", idle: "idle", finished: "finished" };
  return rows
    .slice(0, 50)
    .map((r) => {
      const last = r.last.at(-1);
      return `${r.agent} on ${r.machine}: ${r.project}${r.title ? ` "${clip(r.title, 80)}"` : ""} (${r.id}): ${words[r.state] ?? r.state}, last active ${ago(r.lastActive, now)}${last ? `\n  last ${last.role}: ${clip(oneLine(last.text), 200)}` : ""}`;
    })
    .join("\n");
}

type MSessionLike = { id: string; agent: string; status: string; title: string; machine?: string; repo?: string; usage: { turns: number; inputTokens: number; outputTokens: number; costUsd?: number; credits?: number; durationMs: number }; stopped?: string; from?: { id: string } };
type MEventLike = { seq: number; kind: string; text: string; approval?: { id: string; title: string; detail?: string; timeoutAt: number } };

const MSTATUS: Record<string, string> = { starting: "starting", working: "working", waiting: "waiting for you", approval: "WAITING FOR AN APPROVAL", stopped: "ended", failed: "STOPPED" };

/** What a managed session used, in words. */
export function msessionUsage(u: MSessionLike["usage"]): string {
  return [`${u.turns} turn(s)`, u.inputTokens || u.outputTokens ? `${u.inputTokens} in / ${u.outputTokens} out tokens` : "", u.costUsd !== undefined ? `$${u.costUsd.toFixed(4)}` : "", u.credits !== undefined ? `${u.credits} credit(s)` : "", `${Math.round(u.durationMs / 1000)} s`].filter(Boolean).join(", ");
}

/** A managed session: its state, the events given (clipped), and the approvals still waiting, for MCP and the CLI. */
export function msessionText(s: MSessionLike, events: MEventLike[], pending: NonNullable<MEventLike["approval"]>[] = [], now = Date.now()): string {
  const out = [`session ${s.id}: ${s.agent}${s.machine ? ` on ${s.machine}` : ""}${s.repo ? ` in a snapshot of ${s.repo}` : ""}${s.from ? ` (continued from ${s.from.id})` : ""}: ${MSTATUS[s.status] ?? s.status}${s.stopped ? ` (${s.stopped})` : ""}; used ${msessionUsage(s.usage)}`];
  let budget = 6000;
  const shown: string[] = [];
  for (const e of [...events].reverse()) {
    if (e.kind === "approval") continue;
    const line = `${e.kind === "user" ? "you" : e.kind}: ${clip(e.text, 1500)}`;
    if (budget - line.length < 0) break;
    budget -= line.length;
    shown.unshift(line);
  }
  if (shown.length < events.filter((e) => e.kind !== "approval").length) out.push(`(${events.length - shown.length} earlier event(s) not shown)`);
  out.push(...shown);
  for (const a of pending) out.push(`APPROVAL ${a.id}: ${a.title}${a.detail ? ` (${clip(oneLine(a.detail), 300)})` : ""}; answer with session_control approve or deny within ${Math.max(0, Math.round((a.timeoutAt - now) / 1000))} s, or it is denied`);
  const last = events.at(-1);
  if (last) out.push(`(next read: after ${last.seq})`);
  return out.join("\n");
}

/** Managed sessions in a list, and where each agent can start. */
export function msessionsListText(rows: (MSessionLike & { pending?: unknown[] })[], options: LiveOptionsLike): string {
  const out: string[] = [];
  out.push(...rows.slice(0, 30).map((r) => `${r.id}: ${r.agent} on ${r.machine ?? "?"}: ${clip(r.title, 80)}: ${MSTATUS[r.status] ?? r.status}${r.pending?.length ? ` (${r.pending.length} approval(s) waiting)` : ""}${r.stopped ? ` (${r.stopped})` : ""}; ${msessionUsage(r.usage)}`));
  if (!out.length) out.push("No managed sessions.");
  if (!options.some((o) => o.machines.length)) out.push("No machine can start a live session now: none has a helper with a signed-in agent.");
  else out.push("start_session can start:");
  for (const o of options) out.push(`  ${o.agent}: ${o.machines.length ? o.machines.map((m) => `${m.machine} (${m.version}${m.running ? `, ${m.running} running` : ""}${m.withoutAuth ? ", without keys" : ""})`).join(", ") : "nowhere"}${o.notes.length ? `; not on ${o.notes.map((n) => `${n.machine}: ${n.why}`).join("; ")}` : ""}`);
  out.push(...withoutAuthLines(options));
  return out.join("\n");
}

/** An agent's run, small: who, its findings or answer, what it used, why it was stopped. Never its transcript. */
export function agentLines(a: NonNullable<JobViewLike["agent"]>, answerMax = 4000): string[] {
  const out: string[] = [];
  const u = a.usage ?? {};
  const used = [
    u.turns !== undefined ? `${u.turns} turn(s)` : "",
    u.inputTokens !== undefined ? `${u.inputTokens} in / ${u.outputTokens ?? 0} out tokens` : "",
    u.costUsd !== undefined ? `$${u.costUsd.toFixed(4)}` : "",
    u.credits !== undefined ? `${u.credits} credit(s)` : "",
    u.durationMs !== undefined ? `${Math.round(u.durationMs / 1000)} s` : "",
  ].filter(Boolean);
  out.push(`agent ${a.name}${a.version ? ` ${a.version}` : ""} (${a.mode})${used.length ? `; used ${used.join(", ")}` : ""}${a.stopped ? `; STOPPED: ${a.stopped}` : ""}`);
  if (a.findings) {
    out.push(a.findings.length ? `findings (${a.findings.length}):` : "findings: none");
    for (const f of a.findings.slice(0, 20))
      out.push(`- ${f.severity ? `[${f.severity}] ` : ""}${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""}${f.title}${f.detail ? ` (${clip(oneLine(f.detail), 240)})` : ""}`);
    if (a.findings.length > 20) out.push(`... ${a.findings.length - 20} more (artifact maison-agent.json)`);
  } else if (a.answer) out.push("answer:", clip(a.answer.trim(), answerMax));
  return out;
}

const ERRORISH = /\b(error|errors|failed|failure|fatal|exception|panic|cannot|could not|not found|denied|refused|segmentation)\b/i;
const STAGE_WORDS: Record<string, string> = { prep: "getting the code", build: "building", test: "testing" };

/**
 * Verdict first: "passed|failed|error: <repo> <task> on <worker> in <time>", then for a failure the failing tests
 * (name, file:line, message) or the first compiler errors, or error-looking lines, then a short log tail, then
 * where the full log is. Never longer than `budget` characters.
 */
/** A result's test counts, as the verdict line ends: " (3 tests passed, 1 skipped)" or " (1 of 4 tests failed)". */
export function testCounts(t: { total: number; passed: number; failed: number; skipped: number } | undefined): string {
  if (!t || !(t.total > 0)) return "";
  return t.failed ? ` (${t.failed} of ${t.total} tests failed)` : ` (${t.passed} tests passed${t.skipped ? `, ${t.skipped} skipped` : ""})`;
}

export function formatVerdict(v: JobViewLike, opts: { tail?: string[]; budget?: number; bisectHint?: BisectHint; continueHint?: (jobId: string) => string; logHint?: (jobId: string) => string } = {}): string {
  const budget = opts.budget ?? VERDICT_BUDGET;
  const what = [v.repo, v.task].filter(Boolean).join(" ");
  const tests = testCounts(v.tests);
  const baseFoot = opts.logHint ? opts.logHint(v.jobId) : `job ${v.jobId}; full log: maison logs ${v.jobId}`;
  const extras = (TERMINAL_STATUSES as string[]).includes(v.status) ? extraLines(v) : [];
  const foot = [...extras, baseFoot].join("\n");

  if (!(TERMINAL_STATUSES as string[]).includes(v.status)) {
    const t = v.timings;
    const parts = t ? ([["getting the code", t.prepSec], ["build", t.buildSec], ["test", t.testSec]] as const).filter(([, s]) => s) : [];
    const first =
      v.status === "queued"
        ? `queued: ${what}, waiting ${fmtSec(v.queuedForSec ?? 0)}${v.waitingBecause ? ` (${v.waitingBecause})` : ""}`
        : `running: ${what} on ${v.worker ?? "?"}, ${fmtSec(v.runningForSec ?? 0)} so far${v.stage ? `, ${STAGE_WORDS[v.stage] ?? v.stage}` : ""}${parts.length ? ` (${parts.map(([n, s]) => `${n} ${s} s`).join(", ")})` : ""}`;
    const cont = opts.continueHint ? opts.continueHint(v.jobId) : `job ${v.jobId} is not finished; continue with: maison job ${v.jobId} --wait ${DEFAULT_WAIT_SEC}`;
    return clip(`${clip(first, budget - 200)}\n${cont}`, budget);
  }

  const word = v.status === "passed" ? "passed" : v.status === "failed" ? "failed" : "error";
  const how = v.status === "timeout" ? " (timed out)" : v.status === "cancelled" ? " (cancelled)" : "";
  const time = v.durationSec != null ? ` in ${v.durationSec} s` : "";
  // Ran more than once: the attempt before may have done part of the work, so say so.
  const again = v.attempts && v.attempts > 1 ? ` (attempt ${v.attempts}${v.retriedBecause ? `: ${v.retriedBecause}` : ""})` : "";
  const first = `${word}: ${what}${v.worker ? ` on ${v.worker}` : ""}${time}${how}${again}${tests}`;
  // A passed job's own account of its result (a plugin's note, such as a training's loss before and after), on its verdict line.
  if (v.status === "passed") return clip(`${first}${v.note ? `: ${v.note.slice(0, 300)}` : ""}\n${foot}`, budget);

  const out: string[] = [first];
  let left = budget - first.length - foot.length - 2;
  const add = (line: string, reserve = 0) => {
    if (left - reserve <= 8) return false;
    const l = clip(line, Math.min(400, left - reserve - 1));
    out.push(l);
    left -= l.length + 1;
    return true;
  };

  if (v.error) add(`error: ${oneLine(relativeToCheckout(v.error))}`, 200);
  const failures = v.failures ?? [];
  const ends: number[] = [];
  for (const [i, f] of failures.entries()) {
    const head = `✖ ${f.name}${f.location ? `  ${relativeToCheckout(f.location)}` : ""}`;
    if (!add(head, 120)) break;
    if (f.message) add(`  ${clip(oneLine(relativeToCheckout(f.message)), 300)}`, 120);
    ends.push(out.length);
    if (i >= 9) break;
  }
  const total = v.failureCount ?? v.tests?.failed ?? failures.length;
  const listed = out.filter((l) => l.startsWith("✖ ")).length;
  if (total > listed && listed > 0) add(`(${total - listed} more failing tests)`, 100);
  for (const e of (v.errors ?? []).slice(0, 8)) if (!add(shortError(e), 120)) break;
  // Whether each is new, once all of them are shown.
  let added = 0;
  for (const [i, end] of ends.entries()) {
    const lines = historyLines(failures[i]!, v, opts.bisectHint).map((l) => `  ${l}`);
    const size = lines.join("\n").length + 1;
    if (!lines.length || left - size < 100) continue;
    out.splice(end + added, 0, ...lines);
    added += lines.length;
    left -= size;
  }

  // Nothing structured: the first error-looking lines of the output.
  const tail = (opts.tail ?? v.outputTail ?? []).map((l) => relativeToCheckout(l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")).trimEnd()).filter((l) => l.trim() && !l.startsWith("[maison]"));
  if (!failures.length && !(v.errors ?? []).length) {
    for (const l of tail.filter((l) => ERRORISH.test(l)).slice(0, 5)) add(l.trim(), 80);
  }
  if (v.note && !failures.length) add(`note: ${v.note}`, 60);

  // AI summary (arrives after the verdict): after the facts, labelled, kept short.
  if (v.aiSummary && left > 160) {
    add(`AI summary (${v.aiSummary.label}):`, 40);
    for (const l of v.aiSummary.text.split("\n").slice(0, 3)) if (!add(`  ${clip(l.trim(), 300)}`, 40)) break;
  }

  // A short tail of the log.
  // (without lines already shown above, compiler errors included in their original form)
  const shown = new Set(out.map((l) => l.trim()));
  const lastLines = tail.filter((l) => !shown.has(l.trim()) && !shown.has(shortError(l.trim()))).slice(-5);
  if (lastLines.length && left > 80) {
    add("log tail:");
    for (const l of lastLines) if (!add(`  ${clip(l, 160)}`)) break;
  }
  out.push(foot);
  return clip(out.join("\n"), budget);
}

/**
 * A page of log lines within a character budget: the head and the tail, with "… N lines omitted …" between.
 * `firstLine` is the number of the first line (for telling where the omitted lines are). Budget 0 = everything.
 */
export function budgetLog(lines: string[], budget = LOG_BUDGET, firstLine = 0): { text: string; omitted: number; omittedFrom?: number } {
  const all = lines.join("\n");
  if (!budget || all.length <= budget) return { text: all, omitted: 0 };
  const half = Math.floor((budget - 80) / 2);
  const head: string[] = [];
  let used = 0;
  for (const l of lines) {
    const c = clip(l, half);
    if (used + c.length + 1 > half) break;
    head.push(c);
    used += c.length + 1;
  }
  const tail: string[] = [];
  used = 0;
  for (let i = lines.length - 1; i >= head.length; i--) {
    const c = clip(lines[i], half);
    if (used + c.length + 1 > half) break;
    tail.unshift(c);
    used += c.length + 1;
  }
  const omitted = lines.length - head.length - tail.length;
  const from = firstLine + head.length;
  const mid = `… ${omitted} lines omitted (lines ${from}-${from + omitted - 1}) …`;
  return { text: [...head, mid, ...tail].join("\n"), omitted, omittedFrom: from };
}

/** How many lines of the end of a log logOverview may need (each kept line costs at least one character). */
export const OVERVIEW_TAIL_LINES = LOG_BUDGET;

/**
 * The whole log at a glance, within a character budget: its first lines (up to `headMax`, at most a quarter of
 * the budget) and as much of its end as fits, with "… N lines omitted (lines a-b) …" between.
 * `head` is the start of the log; `tail` its last lines, starting at line `tailStart`; `total` its length.
 */
export function logOverview(head: string[], tail: string[], tailStart: number, total: number, budget = LOG_BUDGET, headMax = 30): { text: string; omitted: number; omittedFrom?: number } {
  const marker = 60;
  const h: string[] = [];
  let used = 0;
  for (const l of head.slice(0, headMax)) {
    const c = clip(l, 200);
    if (used + c.length + 1 > budget / 4) break;
    h.push(c);
    used += c.length + 1;
  }
  const t: string[] = [];
  for (let i = tail.length - 1; i >= 0 && tailStart + i >= h.length; i--) {
    const c = clip(tail[i], 300);
    if (used + c.length + 1 > budget - marker) break;
    t.unshift(c);
    used += c.length + 1;
  }
  const omitted = total - h.length - t.length;
  if (omitted <= 0) return { text: [...h, ...t].join("\n"), omitted: 0 };
  const from = h.length;
  return { text: [...h, `… ${omitted} lines omitted (lines ${from}-${from + omitted - 1}) …`, ...t].join("\n"), omitted, omittedFrom: from };
}

type WorkerLike = {
  workerId: string;
  os: string;
  online: boolean;
  connected?: boolean;
  healthy?: boolean;
  problem?: string;
  load?: { running: number; maxConcurrentJobs: number };
  /** The machine's slots when it is shared (sharesHardwareWith): all its workers' jobs count against them. */
  machine?: { id: string; slots: number; running: number; by: { workerId: string; running: number }[] };
  upToDate?: boolean | null;
  /** Built from a later commit than the coordinator's. */
  newer?: boolean;
  version?: string;
  capabilities?: { type: string; versions: string[] }[];
  placement?: string;
  /** The worker whose machine this one runs on (WSL, a container): they share its slots. */
  sharesHardwareWith?: string;
};

/** One short line per worker: name, OS, state, busy/slots, up to date, main toolchains. */
export function workerLine(w: WorkerLike, pad = 0): string {
  const state = !w.online ? "offline" : w.connected === false ? "disconnected" : w.healthy === false ? `unhealthy (${w.problem ?? "?"})` : "online";
  const parts = w.os.split(" ");
  const os = parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1]}` : w.os; // "windows 11 Pro (10.0.26300) x64" -> "windows x64"
  // A shared machine: its slots, and who uses them ("2/2 busy (1 here, 1 in mac-mini-arm)").
  const m = w.machine;
  const slots = m
    ? `${m.running}/${m.slots} busy${m.running ? ` (${m.by.filter((x) => x.running).map((x) => `${x.running} ${x.workerId === w.workerId ? "here" : `${x.workerId === m.id ? "on" : "in"} ${x.workerId}`}`).join(", ")})` : ""}`
    : w.load
      ? `${w.load.running}/${w.load.maxConcurrentJobs} busy`
      : "";
  const ver = w.upToDate === false ? `${w.newer ? "newer than the coordinator" : "out of date"} (${w.version ?? "?"})` : w.upToDate ? "up to date" : (w.version ?? "version unknown");
  const tools = (w.capabilities ?? [])
    .filter((c) => c.type !== "shell")
    // Agents: every one found (their "versions" are their names), not the first.
    .map((c) => (c.type === "agent" ? `agents ${c.versions.join(", ")}` : `${c.type}${c.versions[0] ? " " + c.versions[0].split(".").slice(0, 2).join(".") : ""}`))
    .join(", ");
  const onRequest = w.placement === "on-request" ? "on request only" : w.placement === "paused" ? "paused" : "";
  const inside = w.sharesHardwareWith ? `(in ${w.sharesHardwareWith}: shares its slots)` : "";
  return [w.workerId.padEnd(pad), os, state, onRequest, inside, slots, ver, tools].filter(Boolean).join("  ");
}

/**
 * What `maison run` runs in a folder when no --type is given; undefined when it is not obvious. From the adapters'
 * project markers, lowest priority first.
 */
export function inferTask(dir: string, adapters: Map<string, AdapterDef> = loadDefinitions(definitionDirs()).adapters): { type: string; action: string; why: string } | undefined {
  const find = (re: RegExp, depth: number): string | undefined => {
    const walk = (d: string, n: number): string | undefined => {
      let es: fs.Dirent[];
      try {
        es = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return undefined;
      }
      for (const e of es) if (e.isFile() && re.test(e.name)) return path.relative(dir, path.join(d, e.name)) || e.name;
      if (n <= 0) return undefined;
      for (const e of es) {
        if (!e.isDirectory() || /^(\.|node_modules$|bin$|obj$|dist$|target$|TestResults$)/.test(e.name)) continue;
        const f = walk(path.join(d, e.name), n - 1);
        if (f) return f;
      }
      return undefined;
    };
    return walk(dir, depth);
  };
  const field = (file: string, dotted: string): boolean => {
    try {
      let v: any = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      for (const k of dotted.split(".")) v = v?.[k];
      return v !== undefined && v !== null && v !== "";
    } catch {
      return false;
    }
  };
  const ordered = [...adapters.values()].filter((a) => a.infer).sort((x, y) => x.infer!.priority - y.infer!.priority || x.name.localeCompare(y.name));
  for (const a of ordered) {
    for (const m of a.infer!.markers) {
      let re: RegExp;
      try {
        re = defRegex(m.file);
      } catch {
        continue;
      }
      const f = find(re, m.depth);
      if (!f) continue;
      if (m.has && !field(f, m.has)) {
        if (m.unclear) return undefined;
        continue;
      }
      return { type: a.name, action: a.infer!.action, why: m.has ? `${f} ${m.has}` : f };
    }
  }
  return undefined;
}

// ---------------- all-OS groups ----------------

export const GROUP_BUDGET = 2000;

export type GroupViewLike = {
  groupId: string;
  /** caseSensitive: the worker's work folder, when unusual for its OS (case-sensitive on macOS/Windows, or not on Linux). */
  jobs: (JobViewLike & { os?: string; caseSensitive?: boolean })[];
  /** The jobs asked for artifacts. */
  artifacts?: boolean;
  /** OS families with registered workers that couldn't run it (none online and able). */
  notRun?: string[];
  /** Why, by OS, when it is known. */
  notRunWhy?: Record<string, string>;
  /** --same: whether they wrote the same files; missing while one runs. */
  same?: SameResult;
};

/**
 * A failure as the same text on every OS: paths relative to the checkout with forward slashes, no drive letters,
 * no CRs, no timings. Identical failures on several OSes then collapse into one.
 */
export function normalizeFailure(s: string): string {
  return relativeToCheckout(s)
    .replace(/\r/g, "")
    .replace(/file:\/\/\/?/g, "")
    // Backslashes only in Windows paths (a drive, or a file name with an extension), not in escapes like '\n'.
    .replace(/[^\s'"`()[\]]*\\[^\s'"`()[\]]*/g, (tok) =>
      /^[A-Za-z]:\\/.test(tok) || /\\[\w.-]*\.[A-Za-z]\w{0,5}(?::\d+)*$/.test(tok) ? tok.replace(/\\+/g, "/") : tok,
    )
    .replace(/(?:[A-Za-z]:)?\/[^\s"'()[\]]*?\/(?:ws\/[^/\s]+\/\d+|jobs\/j-[0-9a-f]+\/src)\//g, "")
    .replace(/\b\d+(\.\d+)?\s?(ms|s)\b/g, "#$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** known: what the pool knows of a failed test; next: how to find the commit. */
type Problem = { key: string; text: string; oses: string[]; known: string[]; next: string[] };

function problemsOf(v: JobViewLike, bisectHint?: BisectHint): Omit<Problem, "oses">[] {
  const out: Omit<Problem, "oses">[] = [];
  for (const f of v.failures ?? []) {
    const msg = normalizeFailure(oneLine((f.message ?? "").trim()));
    const loc = f.location ? normalizeFailure(f.location) : "";
    const lines = historyLines(f, v, bisectHint);
    out.push({ key: `${f.name}\u0000${msg}`, text: `${f.name}${loc ? ` (${loc})` : ""}${msg ? `: ${msg}` : ""}`, known: lines.slice(0, 1), next: lines.slice(1) });
  }
  if (!out.length) for (const e of v.errors ?? []) out.push({ key: normalizeFailure(shortError(e)), text: normalizeFailure(shortError(e)), known: [], next: [] });
  if (!out.length && (v.status === "failed" || v.status === "error" || v.status === "timeout")) {
    const why = v.error ?? v.note ?? (v.outputTail ?? []).filter((l) => ERRORISH.test(l)).slice(-2).join(" | ") ?? "";
    const t = normalizeFailure(why || `${v.status} (exit ${exitCodeText(v.exitCode)})`);
    out.push({ key: t, text: t, known: [], next: [] });
  }
  return out;
}

/**
 * One result for an all-OS run: a line per OS (verdict, tests, worker, time, job), then the failures grouped by the
 * OSes they happen on ("fails on linux only: ..."), identical ones collapsed. Never longer than `budget`.
 */
/** A group's first word, as a job's verdict says it: "failed" when a piece failed, "error" when they only had errors. */
const badWord = (js: { status: string }[]) => (js.some((j) => j.status === "failed") ? "failed" : "error");

export function formatGroup(g: GroupViewLike, opts: { budget?: number; continueHint?: (groupId: string) => string; bisectHint?: BisectHint } = {}): string {
  const budget = opts.budget ?? GROUP_BUDGET;
  const jobs = [...g.jobs].sort((a, b) => (a.os ?? "").localeCompare(b.os ?? ""));
  const oses = jobs.map((j) => j.os ?? "?");
  const pending = jobs.filter((j) => j.status === "queued" || j.status === "running");
  const failed = jobs.filter((j) => !pending.includes(j) && j.status !== "passed");
  const passed = jobs.filter((j) => j.status === "passed");
  const what = jobs[0] ? `${jobs[0].repo ?? ""} ${jobs[0].task ?? ""}`.trim() : "";
  const head = pending.length
    ? `running: ${what} on ${oses.join(", ")}; ${pending.map((j) => `${j.os} ${j.status}`).join(", ")}`
    : failed.length
      ? `${badWord(failed)}: ${what} ${badWord(failed) === "failed" ? "fails" : "had an error"} on ${failed.map((j) => j.os).join(", ")}${passed.length ? `; passes on ${passed.map((j) => j.os).join(", ")}` : ""}`
      : g.same?.state === "failed"
        ? `failed: ${what} wrote different files`
        : g.same?.state === "error"
          ? `error: ${what}: ${g.same.head}`
          : `passed: ${what} on ${oses.join(", ")}`;
  const pad = Math.max(...oses.map((o) => o.length), 1);
  const rows = jobs.map((j) => {
    // The same form as a job's verdict line: "passed on mac-mini in 0.1 s (3 tests passed, 1 skipped)".
    const time = j.durationSec != null ? ` in ${fmtSec(j.durationSec)}` : j.runningForSec != null ? ` for ${fmtSec(j.runningForSec)}` : "";
    const fs = j.caseSensitive === true ? ", case-sensitive file system," : j.caseSensitive === false ? ", case-insensitive file system," : "";
    return `  ${(j.os ?? "?").padEnd(pad)}  ${j.status} on ${j.worker ?? "(not started)"}${fs}${time}${testCounts(j.tests)}  ${j.jobId}${failed.length ? "" : passedNote(j, Math.max(60, Math.floor(900 / jobs.length)))}`;
  });
  // Failures by the set of OSes they happen on.
  const byKey = new Map<string, Problem>();
  for (const j of failed) for (const p of problemsOf(j, opts.bisectHint)) {
    const e = byKey.get(p.key) ?? { ...p, oses: [], known: [], next: [] };
    // What each system knows; one way on, for the first of them.
    e.known.push(...p.known.filter((h) => !e.known.includes(h)));
    if (!e.next.length) e.next = p.next;
    if (!e.oses.includes(j.os ?? "?")) e.oses.push(j.os ?? "?");
    byKey.set(p.key, e);
  }
  const sets = new Map<string, Problem[]>();
  for (const p of byKey.values()) {
    const k = p.oses.sort().join(", ");
    sets.set(k, [...(sets.get(k) ?? []), p]);
  }
  const ran = jobs.filter((j) => !pending.includes(j)).length;
  const label = (k: string) => {
    const n = k.split(", ").length;
    return n === ran && ran > 1 ? `fails on every OS (${k})` : n === 1 ? `fails on ${k} only` : `fails on ${k}`;
  };
  const differ = !failed.length && g.same?.state === "failed" ? g.same : undefined;
  if (differ) sets.set(differ.head, differ.lines.map((l) => ({ key: l, text: l, oses: [], known: [], next: [] })));
  const order = [...sets.keys()].sort((a, b) => a.split(",").length - b.split(",").length || a.localeCompare(b));
  const notRunWhy = (os: string) => g.notRunWhy?.[os] ?? "no online worker able to run it";
  const foot = [
    // An error's is in the first line.
    ...(g.same && (failed.length || g.same.state === "passed") ? [g.same.head] : []),
    ...[...new Set((g.notRun ?? []).map(notRunWhy))].map((why) => `not run on ${g.notRun!.filter((os) => notRunWhy(os) === why).join(", ")} (${why})`),
    ...(jobs.some((j) => j.artifacts) ? [`artifacts: ${jobs.map((j) => `${j.os} ${j.artifacts!.status === "stored" ? `${j.artifacts!.files} file${j.artifacts!.files === 1 ? "" : "s"}` : j.artifacts!.status}`).join(", ")}; download: maison artifacts ${g.groupId} -o DIR (a folder per OS)`] : []),
    pending.length
      ? (opts.continueHint?.(g.groupId) ?? `group ${g.groupId}: still running`)
      : `group ${g.groupId}; one OS's full log: maison logs <job id>`,
  ];
  const fixed = [head, ...rows, ...foot].join("\n").length + 1;
  let room = budget - fixed;
  const body: { line: string; history?: string[] }[] = [];
  // Each set of OSes gets an equal share of the room left, so one OS's many failures can't hide another's.
  order.forEach((k, idx) => {
    const ps = sets.get(k)!;
    const title = differ ? k : `${label(k)}:`;
    let share = Math.floor(room / (order.length - idx));
    if (share < title.length + 40) return;
    const lines: typeof body = [{ line: title }];
    share -= title.length + 1;
    let shown = 0;
    for (const p of ps) {
      const left = ps.length - shown - 1;
      const reserve = left ? 16 : 0; // for "(+N more)"
      const full = `  - ${p.text}`;
      const line = clip(full, Math.min(240, share - reserve - 1));
      if ((line !== full && line.length < 30) || share - line.length - 1 - reserve < 0) break;
      lines.push({ line, history: [...p.known, ...p.next] });
      share -= line.length + 1;
      shown++;
    }
    if (shown < ps.length) lines.push({ line: `  (+${ps.length - shown} more)` });
    body.push(...lines);
    room -= lines.map((l) => l.line).join("\n").length + 1;
  });
  // Whether each is new, in the room that the failures leave.
  const said = body.flatMap(({ line, history = [] }) => {
    const more = history.map((h) => `    ${h}`);
    const size = more.join("\n").length + 1;
    if (!more.length || size > room) return [line];
    room -= size;
    return [line, ...more];
  });
  return clip([head, ...rows, ...said, ...foot].join("\n"), budget);
}

// ---------------- sharded groups ----------------

export type ShardViewLike = JobViewLike & {
  shard: { index: number; count: number; label: string; keepGoing?: boolean; valueName?: string; tests?: boolean };
  frames?: { done: number; total: number };
  /** A sweep piece run once per value: which values failed, how many passed. */
  values?: { failed: string[]; passed: number };
  attempts?: number;
  /** A copy of a straggling piece (the id it copies); "won" when it finished first. */
  copyOf?: string;
  /** Other copies of this piece that ran and lost or were dropped. */
  copies?: number;
};

export type ShardGroupLike = {
  groupId: string;
  kind: "shards";
  jobs: ShardViewLike[];
  /** From the group's submission to its last piece finishing (or now). */
  elapsedSec?: number;
  /** What the pieces do, e.g. "render scene.blend on GPU". */
  what?: string;
  /** What an item is called, plural (default "items"). */
  units?: string;
  /** A test split: the pieces' test results are merged into one verdict. */
  tests?: boolean;
  /** Where the pieces ran and why there (the first placement on each worker). */
  where?: { worker: string; items: number; why: string }[];
  /** Workers that took no piece, and why. */
  notUsed?: string[];
  /** The input's size and what the pieces and stages fetched of it over the network (and read on the coordinator's machine). */
  moved?: { inputBytes: number; fetchedBytes: number; localBytes: number };
  /** Stages around the pieces: measuring the input, joining the outputs, checking the result. */
  stages?: (Omit<ShardViewLike, "shard"> & { stage: string })[];
  /** The next stage, when it is due but not started (e.g. "joining once the outputs of 2 piece(s) are stored"). */
  pending?: string;
  /** The job whose outputs are the result (the join). */
  result?: string;
  /** A plugin's counts summed over its pieces, and its score: `reported` of `of` pieces have reported. */
  tally?: { counts: Record<string, number>; reported: number; of: number; score?: { label: string; detected: number; total: number; pct: number | null } };
  /** The one tool version every piece used (split.sameVersion), e.g. "dotnet-aot 10.0.405". */
  built?: string;
  /** Pieces that ran on different installs of the tool (sameBuild false): each install and where; and the tool. */
  builds?: { tool: string; installs: { install: string; workers: string[] }[] };
  /** A plugin's remark per piece: label, then each state with the values that said it (and why). */
  remarks?: { label: string; of: number; states: { state: string; values: { value: string; why?: string }[] }[] };
};

/** "tests: run for 4 of 6 targets (linux-x64, ...); not run for 2: osx-x64 (this machine is osx-arm64), ..." */
export function remarksLine(r: NonNullable<ShardGroupLike["remarks"]>, units = "items"): string {
  const parts = r.states.map((s, i) => {
    const vals = s.values.map((v) => `${v.value}${v.why ? ` (${v.why})` : ""}`).join(", ");
    return `${s.state} for ${s.values.length}${i === 0 ? ` of ${r.of} ${units}` : ""}: ${vals}`;
  });
  return `${r.label}: ${parts.join("; ")}`;
}

/** "mutation score 59.09 % (13 of 22; Killed 13, NoCoverage 3, Survived 6, Ignored 1)", partial while pieces are out. */
export function tallyLine(t: NonNullable<ShardGroupLike["tally"]>): string {
  const counts = Object.entries(t.counts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  const partial = t.reported < t.of ? ` so far (${t.reported} of ${t.of} pieces)` : "";
  if (!t.score) return `counted${partial}: ${counts}`;
  const pct = t.score.pct === null ? "n/a" : `${t.score.pct.toFixed(2)} %`;
  return `${t.score.label}${partial}: ${pct} (${t.score.detected} of ${t.score.total}; ${counts})`;
}

/** Frames done of all pieces, and per worker (pieces that finished or are running there). */
export function shardTotals(g: ShardGroupLike): { done: number; total: number; byWorker: [string, number][] } {
  let done = 0;
  let total = 0;
  const by = new Map<string, number>();
  for (const j of g.jobs) {
    const f = j.frames ?? { done: 0, total: 0 };
    total += f.total;
    done += f.done;
    if (j.worker && f.done) by.set(j.worker, (by.get(j.worker) ?? 0) + f.done);
  }
  return { done, total, byWorker: [...by].sort((a, b) => b[1] - a[1]) };
}

/**
 * One result for a sharded run: the head (verdict, frames, who did how many, wall time), a line per piece, the
 * failure with the piece it happened in, where to fetch the output. Never longer than `budget`.
 */
/** What a passed job says beyond the plain, on a line of its own under its row. */
const passedNote = (j: { status: string; note?: string }, max = 300) => (j.status === "passed" && j.note ? `\n          ${clip(oneLine(j.note), max)}` : "");

/** A test split's pieces as one run: counts summed, failures by name (each once). */
export function mergedTests(jobs: ShardViewLike[]) {
  const sum = { total: 0, passed: 0, failed: 0, skipped: 0 };
  const byName = new Map<string, FailureLike & { of: ShardViewLike }>();
  let more = false;
  for (const j of jobs) {
    if (j.tests) for (const k of ["total", "passed", "failed", "skipped"] as const) sum[k] += j.tests[k];
    for (const f of j.failures ?? []) if (!byName.has(f.name)) byName.set(f.name, { ...f, of: j });
    if (j.failureCount && j.failureCount > (j.failures?.length ?? 0)) more = true;
  }
  return { ...sum, failures: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), more };
}

const gbOrMb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(1)} MB`);

export function formatShards(g: ShardGroupLike, opts: { budget?: number; bisectHint?: BisectHint; continueHint?: (groupId: string) => string } = {}): string {
  const budget = opts.budget ?? GROUP_BUDGET;
  const jobs = [...g.jobs].sort((a, b) => a.shard.index - b.shard.index);
  const stages = g.stages ?? [];
  const pending = jobs.filter((j) => j.status === "queued" || j.status === "running");
  const stageOpen = stages.filter((j) => j.status === "queued" || j.status === "running");
  const stageBad = stages.filter((j) => !stageOpen.includes(j) && j.status !== "passed" && j.status !== "cancelled");
  const bad = jobs.filter((j) => !pending.includes(j) && j.status !== "passed" && j.status !== "cancelled");
  const cancelled = jobs.filter((j) => j.status === "cancelled");
  const t = shardTotals(g);
  const what = g.what ?? (jobs[0] ? `${jobs[0].repo ?? ""} ${jobs[0].task ?? ""}`.trim() : "");
  const units = g.units ?? "items";
  /** "1 target", "2 targets": the names are plain English plurals. */
  const unitsFor = (n: number) => (n === 1 ? units.replace(/s$/, "") : units);
  // "(pc-2 30 seconds, pc-1 20 seconds)": the unit named, so the numbers don't read as pieces.
  const who = t.byWorker.length ? ` (${t.byWorker.map(([w, n]) => `${w} ${n} ${unitsFor(n)}`).join(", ")})` : "";
  const time = g.elapsedSec != null ? ` in ${fmtSec(g.elapsedSec)}` : "";
  // Copies of slow pieces ran too: "9 pieces (+2 copies)", so the rows' "a copy" notes add up.
  const copies = jobs.reduce((a, j) => a + (j.copies ?? 0) + (j.copyOf ? 1 : 0), 0);
  const pieces = `${jobs.length} piece${jobs.length === 1 ? "" : "s"}${copies ? ` (+${copies} cop${copies === 1 ? "y" : "ies"})` : ""}`;
  const STAGE: Record<string, string> = { list: "listing the tests", length: "measuring the input", join: "joining the pieces", check: "checking the joined result" };
  const VERB: Record<string, string> = { list: "list the tests", length: "measure the input", join: "join the pieces", check: "check the joined result" };
  let head: string;
  if (stageBad.length && !bad.length) {
    const b = stageBad[0];
    const p = problemsOf(b as ShardViewLike)[0];
    const on = b.worker ? ` on ${b.worker}` : "";
    head =
      b.status === "failed"
        ? `failed: ${what}: ${STAGE[b.stage] ?? b.stage} failed${on}: ${p?.text ?? b.status}`
        : `error: ${what}: couldn't ${VERB[b.stage] ?? b.stage}${b.status === "timeout" ? " in time" : ""}${on}: ${p?.text ?? b.status}`;
  } else if (!bad.length && (stageOpen.length || (g.pending && !pending.length))) {
    const now = stageOpen[0];
    head = `running: ${what}: ${now ? `${STAGE[now.stage] ?? now.stage}${now.status === "running" && now.worker ? ` on ${now.worker}` : " (queued)"}` : g.pending}${jobs.length ? `; ${t.total} ${units} in ${pieces} done` : ""}${time ? `; ${fmtSec(g.elapsedSec!)} so far` : ""}`;
  } else if (pending.length && (!bad.length || jobs.some((j) => j.shard.keepGoing))) {
    const pct = t.total ? Math.floor((100 * t.done) / t.total) : 0;
    const now = jobs.filter((j) => j.status === "running").map((j) => `${j.worker} ${j.shard.label}${j.frames ? ` (${j.frames.done}/${j.frames.total})` : ""}`);
    // Pieces that don't stop the others (a sweep, a test split): still running, with what failed so far.
    const sofar = bad.length ? `, ${bad.length} failed so far` : "";
    head = `running: ${what}: ${t.done} of ${t.total} ${units} (${pct}%), ${jobs.length - pending.length} of ${pieces} done${sofar}${now.length ? `; now ${now.join(", ")}` : ""}${time ? `; ${fmtSec(g.elapsedSec!)} so far` : ""}`;
  } else if (g.tests && !pending.length && jobs.length) {
    // A test split: one verdict over every piece, as if the suite had run whole.
    const m = mergedTests(jobs);
    const counts = m.total ? (m.failed ? ` (${m.failed} of ${m.total} tests failed)` : ` (${m.passed} tests passed${m.skipped ? `, ${m.skipped} skipped` : ""})`) : "";
    const word = bad.length ? (m.failed ? "failed" : badWord(bad)) : cancelled.length ? "cancelled" : "passed";
    const brokenJobs = bad.filter((j) => !j.failures?.length);
    const broken = brokenJobs.length;
    const how = (["timeout", "error", "failed"] as const)
      .map((st) => [st, brokenJobs.filter((j) => j.status === st).length] as const)
      .filter(([, n]) => n)
      .map(([st, n]) => `${n} piece(s) ${st === "timeout" ? "timed out" : st === "error" ? "had an error" : `failed without a test failure`}`)
      .join(", ");
    const per = new Map<string, number>();
    for (const j of jobs) if (j.worker) per.set(j.worker, (per.get(j.worker) ?? 0) + 1);
    const on = per.size ? ` (${[...per].sort((x, y) => x[0].localeCompare(y[0])).map(([w, n]) => `${w} ${n}`).join(", ")})` : "";
    head = `${word}: ${what}${time}${counts}, in ${pieces}${on}${broken ? `; ${how}` : ""}`;
  } else if (bad.length && !pending.length && jobs.some((j) => j.shard.keepGoing)) {
    // A sweep ran every piece: the answer is which values failed.
    const name = jobs[0].shard.valueName;
    const failed = bad.flatMap((j) => (j.values ? j.values.failed : [j.shard.label.replace(/^\S+ /, "")]));
    const failedCount = bad.reduce((a, j) => a + (j.values ? j.values.failed.length : (j.frames?.total ?? 0)), 0);
    const ran = jobs.filter((j) => j.status !== "cancelled").reduce((a, j) => a + (j.frames?.total ?? 0), 0);
    const list = failed.length > 60 ? `${failed.slice(0, 60).join(",")},... (${failed.length - 60} more)` : failed.join(",");
    head = `${badWord(bad)}: ${what}: failed for ${name ? `${name}=` : ""}${list}; ${ran - failedCount} of ${t.total} ${units} passed${cancelled.length ? ` (${cancelled.length} piece(s) cancelled)` : ""}${time}`;
  } else if (bad.length) {
    const b = bad[0];
    head = `${badWord(bad)}: ${what}: piece ${b.shard.index + 1} of ${b.shard.count} (${b.shard.label}) ${b.status} on ${b.worker ?? "?"}; ${t.done} of ${t.total} ${units} done${pending.length ? `, ${pending.length} piece(s) still running` : ""}`;
  } else if (cancelled.length || stages.some((s) => s.status === "cancelled")) head = `cancelled: ${what}: ${t.done} of ${t.total} ${units} done${who}${time}`;
  else head = `passed: ${what}: ${t.total} ${unitsFor(t.total)} in ${pieces}${who}${stages.some((s) => s.stage === "join") ? `, joined${stages.some((s) => s.stage === "check" && s.status === "passed") ? " and checked" : ""}` : ""}${time}`;
  // A plugin's merged count comes right after the verdict: the one number the run is for.
  if (g.tally) head += `\n${tallyLine(g.tally)}`;
  if (g.built) head += `\nbuilt with ${g.built}`;
  // Different versions of the tool made the pieces (browsers): say so, and how to use one.
  if (g.builds && g.builds.installs.length > 1)
    head += `\nnot one version: ${g.builds.installs.map((b) => `${b.install} on ${b.workers.join(", ")}`).join("; ")} (one only: --needs ${g.builds.tool}=VERSION)`;
  if (g.remarks && !pending.length) head += `\n${remarksLine(g.remarks, units)}`;
  const pad = String(jobs.length).length;
  const rows = jobs.map((j) => {
    const tm = j.durationSec != null ? ` in ${fmtSec(j.durationSec)}` : j.runningForSec != null ? ` for ${fmtSec(j.runningForSec)}` : "";
    const fr = j.status === "running" && j.frames ? ` ${j.frames.done}/${j.frames.total}` : "";
    const tries = j.attempts && j.attempts > 1 ? ` (attempt ${j.attempts})` : "";
    const copy = j.copyOf ? ` (a copy; it finished first)` : j.copies ? ` (a copy elsewhere was dropped)` : "";
    return `  ${String(j.shard.index + 1).padStart(pad)}  ${j.shard.label}  ${j.status}${fr}${j.worker ? ` on ${j.worker}` : ""}${tm}${tries}${copy}  ${j.jobId}${passedNote(j)}`;
  });
  const stageRows = stages.map((j) => {
    const tm = j.durationSec != null ? ` in ${fmtSec(j.durationSec)}` : j.runningForSec != null ? ` for ${fmtSec(j.runningForSec)}` : "";
    return `  ${j.stage.padEnd(6)}  ${j.status}${j.worker ? ` on ${j.worker}` : ""}${tm}  ${j.jobId}${passedNote(j)}`;
  });
  const where = [
    ...(g.where ?? []).map((w) => clip(`  ${w.worker} (${w.items} ${unitsFor(w.items)}): ${w.why}`, 300)),
    ...(g.notUsed ?? []).map((n) => clip(`  not used: ${n}`, 300)),
    ...(g.moved && g.moved.fetchedBytes + g.moved.localBytes
      ? [`  input: ${gbOrMb(g.moved.inputBytes)}; fetched over the network ${gbOrMb(g.moved.fetchedBytes)}${g.moved.inputBytes >= 1048576 ? ` (${(g.moved.fetchedBytes / g.moved.inputBytes).toFixed(2)}x)` : ""}${g.moved.localBytes ? `, read on the coordinator's machine ${gbOrMb(g.moved.localBytes)}` : ""}`]
      : []),
  ];
  const problems: string[] = [];
  if (g.tests && !pending.length) {
    // Every failed test, in name order, as one run would list them; then pieces that broke some other way.
    const m = mergedTests(jobs);
    const some = m.failures.length > 1 || m.more;
    for (const [i, f] of m.failures.slice(0, 20).entries()) {
      problems.push(clip(`  - ${f.name}${f.location ? ` (${f.location})` : ""}${f.message ? `: ${f.message.split("\n")[0]}` : ""}`, 300));
      if (i < 5) problems.push(...historyLines(f, f.of, opts.bisectHint, some).map((l) => `    ${l}`));
    }
    if (m.failures.length > 20 || m.more) problems.push(`  ... ${m.failed - Math.min(20, m.failures.length)} more failed test(s); each piece's log has them all`);
  }
  for (const j of g.tests && !pending.length ? bad.filter((j) => !j.failures?.length) : bad) {
    const p = problemsOf(j)[0];
    problems.push(clip(`  - piece ${j.shard.index + 1} (${j.shard.label}) on ${j.worker ?? "?"}: ${p?.text ?? j.status}`, 300));
  }
  for (const j of stageBad.slice(1)) problems.push(clip(`  - ${j.stage} on ${j.worker ?? "?"}: ${problemsOf(j as ShardViewLike)[0]?.text ?? j.status}`, 300));
  const arts = jobs.filter((j) => j.artifacts);
  const stored = arts.filter((j) => j.artifacts!.status === "stored");
  const joined = g.result ? stages.find((s) => s.jobId === g.result) : undefined;
  const foot = [
    ...(joined && !stageOpen.length
      ? [`output: the joined result${joined.artifacts?.files !== undefined ? ` (${joined.artifacts.files} file${joined.artifacts.files === 1 ? "" : "s"}, ${joined.artifacts.status})` : ""}; download: maison artifacts ${g.groupId} -o DIR`]
      : []),
    ...(!g.result && arts.length && !pending.length
      ? [`output: ${stored.reduce((a, j) => a + (j.artifacts!.files ?? 0), 0)} files from ${stored.length} of ${arts.length} pieces${stored.length < arts.length ? ` (${arts.filter((j) => j.artifacts!.status !== "stored").map((j) => `piece ${j.shard.index + 1} ${j.artifacts!.status}`).join(", ")})` : ""}; download: maison artifacts ${g.groupId} -o DIR (one folder)`]
      : []),
    pending.length || stageOpen.length || g.pending ? (opts.continueHint?.(g.groupId) ?? `group ${g.groupId}: still running; cancel: maison cancel ${g.groupId}`) : `group ${g.groupId}; a piece's full log: maison logs <job id>`,
  ];
  // Rows go first when there is room; with many pieces only the unfinished and failed ones are listed, then those with
  // a note while there is room.
  const fixed = [head, ...stageRows, ...problems, ...where, ...foot].join("\n").length + 1;
  let shown = rows;
  if (fixed + rows.join("\n").length + 1 > budget) {
    const keep = jobs.map((j, i) => (j.status !== "passed" ? i : -1)).filter((i) => i >= 0).slice(0, 30);
    let room = budget - fixed - 60 - keep.reduce((n, i) => n + rows[i].length + 1, 0);
    for (const [i, j] of jobs.entries()) if (j.status === "passed" && j.note && (room -= rows[i].length + 1) >= 0) keep.push(i);
    shown = [...keep.sort((a, b) => a - b).map((i) => rows[i]), `  (${jobs.length - keep.length} more pieces, passed or not listed)`];
  }
  return clip([head, ...shown, ...stageRows, ...(where.length ? ["where:", ...where] : []), ...problems, ...foot].join("\n"), budget);
}

/**
 * A schedule's runs (maison schedule runs) as columns under a header: when it was due or ran, what caused it, the
 * outcome, the job or group, the commit and why. `when` formats a time; empty cells are "-".
 */
export function runsTable(runs: { at: string; cause: string; outcome: string; result?: string; jobId?: string; groupId?: string; sha?: string; reason?: string }[], when: (iso: string) => string): string {
  const rows = [["WHEN", "CAUSE", "OUTCOME", "JOB", "COMMIT", "WHY"]].concat(
    runs.map((r) => [when(r.at), r.cause, `${r.outcome}${r.result ? ` ${r.result}` : ""}`, r.groupId ?? r.jobId ?? "-", r.sha ? r.sha.slice(0, 7) : "-", r.reason ?? ""]),
  );
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(width[i]))).join("  ").trimEnd()).join("\n");
}
