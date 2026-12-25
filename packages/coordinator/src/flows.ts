// Multi-agent flows, on the coordinator. Two kinds, each a group (g-...) of agent jobs:
// - compete: several agents each propose a patch for the same task at once; each patch is tested on its own copy
//   (the job's test command) and the passing ones are ranked, smallest and least risky first.
// - pipeline: one agent implements, the test runs, another agent reviews the change, the first fixes what the tests
//   or the review found; at most `rounds` fixes. Each step is an ordinary agent job, so the budgets, daily caps and
//   chain limits apply to every one; when one is reached the pipeline stops and says which.
// The coordinator moves a pipeline on when a step's verdict (and, for a patch, its diff) is in. Every step's job
// carries the flow in its agent spec, so a restarted coordinator picks up where it was (the sweep). Diffs are read
// out of the jobs' artifacts into <data>/flows/<group>/ (they feed the next step and the group's text).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AgentFlowStep } from "@maison/shared";
import { extractOne } from "./artifacts.js";
import { AgentLimitError, checkAgentTask, chainUsage } from "./agents.js";
import { groupView, jobView, type Coordinator, type SubmitParams } from "./core.js";
import type { Job } from "./db.js";
import { log } from "./log.js";
import { ApiError } from "./api.js";

type AgentSpec = NonNullable<Job["agent"]>;
const TERMINAL = ["passed", "failed", "error", "cancelled", "timeout"];
/** Review findings that send the change back for a fix (a finding with no severity counts too). */
const BLOCKING = /^(critical|blocker|high|major|error|medium)$/i;
/** The group's text stays within this (the done-when's 2,000 characters). */
const TEXT_MAX = 2000;
const DIFF_MAX = 2_000_000;

export type Risk = { level: "low" | "medium" | "high"; why: string[] };

/** The files a unified diff touches. */
export function diffFiles(diff: string): string[] {
  const out = new Set<string>();
  for (const m of diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) out.add(m[2]);
  return [...out];
}

/** How risky a patch looks: one that edits tests is high (a fix should make the tests pass, not change them); large or mostly-deleting ones are medium. */
export function patchRisk(diff: string, st?: { files: number; insertions: number; deletions: number }): Risk {
  const files = diffFiles(diff);
  const ins = st?.insertions ?? (diff.match(/^\+(?!\+\+ )/gm) ?? []).length;
  const del = st?.deletions ?? (diff.match(/^-(?!-- )/gm) ?? []).length;
  const tests = files.filter((f) => /(^|\/)(tests?|specs?|__tests__)\//i.test(f) || /[._-](test|spec)s?\.[a-z0-9]+$/i.test(f) || /_test\.(go|py)$/.test(f));
  if (tests.length) return { level: "high", why: [`edits tests: ${tests.slice(0, 3).join(", ")}${tests.length > 3 ? ", ..." : ""}`] };
  const why: string[] = [];
  if (files.length > 3) why.push(`${files.length} files`);
  if (ins + del > 80) why.push(`${ins + del} lines`);
  if (del > ins * 2 + 10) why.push("mostly deletions");
  return { level: why.length ? "medium" : "low", why };
}

const RISK_ORDER = { low: 0, medium: 1, high: 2 };

type Usage = NonNullable<NonNullable<NonNullable<Job["summary"]>["agent"]>["usage"]>;
/** What an agent used, briefly: "6 turns, 41k tokens, $0.12, 2.3 min". */
export function usageText(u?: Usage): string {
  if (!u) return "";
  const tok = (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
  return [
    u.turns !== undefined ? `${u.turns} turn${u.turns === 1 ? "" : "s"}` : "",
    tok ? (tok >= 1000 ? `${Math.round(tok / 1000)}k tokens` : `${tok} tokens`) : "",
    u.costUsd !== undefined ? `$${u.costUsd.toFixed(2)}` : "",
    u.credits !== undefined ? `${u.credits} credit${u.credits === 1 ? "" : "s"}` : "",
    u.durationMs !== undefined ? `${(u.durationMs / 60_000).toFixed(1)} min` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** A diff cut at a line boundary to at most `max` characters, saying what was left out. */
export function clipDiff(diff: string, max: number, more: string): string {
  if (diff.length <= max) return diff.replace(/\n$/, "");
  const lines = diff.split("\n");
  let out = "";
  let n = 0;
  for (const l of lines) {
    if (out.length + l.length + 1 > max - more.length - 30) break;
    out += (n ? "\n" : "") + l;
    n++;
  }
  return `${out}\n... ${lines.length - n} more lines (${more})`;
}

/** Over for longer than the sweep looks back: nothing more comes of it. */
const longOver = (j: Job) => TERMINAL.includes(j.status) && (j.finishedAt ?? j.createdAt) < Date.now() - 2 * 86400_000;

export class AgentFlows {
  private dir: string;
  private busy = new Set<string>();
  private waiters = new Map<string, Set<() => void>>();

  constructor(private c: Coordinator) {
    this.dir = path.join(path.dirname(c.artifacts.dir), "flows");
    c.changes.on("job", (id: string) => this.changed(id));
    this.timer = setInterval(() => this.sweep(), 30_000);
    this.timer.unref?.();
  }

  private timer: NodeJS.Timeout;

  /** Stop the sweep (the coordinator is closing: its database goes next). */
  stop() {
    clearInterval(this.timer);
  }

  /** Start a flow from the first job's resolved params (its agent spec holds the flow); compete: one job per agent. */
  start(p: SubmitParams, agents: string[]) {
    const flow = p.agent!.flow!;
    const groupId = "g-" + crypto.randomBytes(5).toString("hex");
    // Every candidate's limits are checked before any is queued: a refusal starts nothing.
    const specs: AgentSpec[] = [p.agent!];
    if (flow.kind === "compete") {
      for (const name of agents.slice(1)) {
        try {
          specs.push(checkAgentTask(this.c, this.c.options.agents, { ...p.agent!, name, model: undefined, chain: p.agent!.chain }));
        } catch (e) {
          if (e instanceof AgentLimitError) throw new ApiError(e.status, e.message);
          throw e;
        }
      }
    }
    this.c.submitJobs(specs.map((a) => ({ ...this.paramsFor(p, a), groupId })));
    log.info(`group ${groupId}: ${flow.kind === "compete" ? `competing fixes by ${agents.join(", ")}` : `pipeline: ${flow.implementer} implements, ${flow.reviewer} reviews, at most ${flow.rounds} round(s)`} (chain ${p.agent!.chain?.id})`);
    return groupView(this.c, groupId);
  }

  /** Params for one agent job of a flow: the first job's, with this agent (its machines, artifacts and timeout). */
  private paramsFor(p: SubmitParams, a: AgentSpec): SubmitParams {
    const needs = [...(p.requirements?.needs ?? []).filter((n) => !n.startsWith("agent.")), `agent.${a.name}`];
    const minutes = a.budget?.minutes;
    return {
      ...p,
      agent: a,
      action: a.mode,
      requirements: { ...p.requirements, needs },
      ...(minutes ? { timeoutSec: Math.round(minutes * 60 + 600) } : {}),
      artifacts: [...(a.mode === "patch" ? ["maison-patch.diff"] : []), "maison-agent.json"],
    };
  }

  /** A group is a flow when its jobs carry one. */
  isFlow(groupId: string): boolean {
    return !!this.c.db.prepare("SELECT 1 FROM jobs WHERE group_id=? AND agent_json LIKE '%\"flow\":%' LIMIT 1").get(groupId);
  }

  /** Wait until something in the flow changes (a step's verdict, its diff, the next step, the end) or the timeout. */
  async wait(groupId: string, ms: number): Promise<void> {
    const v = this.view(groupId, this.c.groupJobs(groupId));
    if (v.done || ms <= 0) return;
    await new Promise<void>((resolve) => {
      const set = this.waiters.get(groupId) ?? new Set();
      this.waiters.set(groupId, set);
      const done = () => {
        clearTimeout(t);
        set.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      set.add(done);
    });
  }

  private wake(groupId: string) {
    for (const fn of [...(this.waiters.get(groupId) ?? [])]) fn();
    this.waiters.delete(groupId);
  }

  private changed(jobId: string) {
    const r = this.c.db.prepare("SELECT group_id FROM jobs WHERE id=? AND agent_json LIKE '%\"flow\":%'").get(jobId) as { group_id: string | null } | undefined;
    if (!r?.group_id) return;
    this.wake(r.group_id);
    this.advance(r.group_id).then(() => {
      const jobs = this.c.groupJobs(r.group_id!);
      if (jobs[0]?.agent?.flow?.kind === "compete" && this.state(r.group_id!, jobs) !== "running") this.announce(r.group_id!);
    }).catch((e) => log.warn(`flow ${r.group_id}: ${e.message}`));
  }

  /** Flows of the last two days not ended yet: moved on (after a restart, or a step that ended without a result). */
  private sweep() {
    try {
      const rows = this.c.db.prepare("SELECT DISTINCT group_id FROM jobs WHERE group_id IS NOT NULL AND type='agent' AND created_at > ? AND agent_json LIKE '%\"flow\":%'").all(Date.now() - 2 * 86400_000) as { group_id: string }[];
      for (const r of rows) if (!this.ended(r.group_id)) this.advance(r.group_id).catch((e) => log.warn(`flow ${r.group_id}: ${e.message}`));
    } catch (e: any) {
      log.warn(`flows: sweep failed: ${e.message}`);
    }
  }

  private gdir(groupId: string) {
    if (!/^g-[0-9a-f]+$/.test(groupId)) throw new Error(`bad group id ${groupId}`);
    return path.join(this.dir, groupId);
  }

  /** How a pipeline ended ("done: ...", "unsolved: ...", "stopped: ..."), or undefined while it goes on. */
  ended(groupId: string): string | undefined {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.gdir(groupId), "ended.json"), "utf8")).text;
    } catch {
      return undefined;
    }
  }

  private end(groupId: string, text: string) {
    fs.mkdirSync(this.gdir(groupId), { recursive: true });
    fs.writeFileSync(path.join(this.gdir(groupId), "ended.json"), JSON.stringify({ at: Date.now(), text }));
    log.info(`flow ${groupId}: ${text}`);
    this.announce(groupId);
    this.wake(groupId);
  }

  /** For the tray icons: a flow is over a moment after its last job, whose own message was too early. */
  private announce(groupId: string) {
    const last = this.c.groupJobs(groupId).at(-1);
    if (last && Date.now() - (last.finishedAt ?? 0) < 3600_000) this.c.changes.emit("finished", last.id);
  }

  /** A cancelled pipeline ends here, also between two steps. Whether there was one to end. */
  cancel(groupId: string, jobs: Job[]): boolean {
    if (jobs[0]?.agent?.flow?.kind !== "pipeline" || this.ended(groupId)) return false;
    this.end(groupId, "stopped: it was cancelled");
    return true;
  }

  /** A patch job's diff: the text, "" for none (no change, or no artifact), undefined while it may still come. */
  diff(j: Job): string | undefined {
    if (!j.groupId) return undefined;
    try {
      return fs.readFileSync(path.join(this.gdir(j.groupId), `${j.id}.diff`), "utf8");
    } catch {}
    if (!TERMINAL.includes(j.status)) return undefined;
    const rec = j.artifactRecord;
    if ((rec && rec.status !== "stored") || j.status === "cancelled" || longOver(j)) return "";
    // Never started, or the worker never sent them (half an hour on): there is none.
    if (!rec && (!j.startedAt || (j.finishedAt ?? 0) < Date.now() - 30 * 60_000)) return "";
    return undefined;
  }

  /** How a pipeline ended, if it has. A backup doesn't hold what it wrote down: long over, its last job says it again. */
  outcome(groupId: string, jobs: Job[]): string | undefined {
    const ended = this.ended(groupId);
    const last = jobs[jobs.length - 1];
    if (ended || !longOver(last)) return ended;
    const next = this.next(jobs[0], last, jobs);
    return typeof next === "string" ? next : "error: it stopped before its next step";
  }

  /** How the flow stands: a pipeline by how it ended, competing fixes by whether one of them passes. */
  state(groupId: string, jobs: Job[]): "running" | "passed" | "failed" | "error" | "cancelled" {
    if (jobs[0].agent!.flow!.kind === "compete") {
      if (!jobs.every((j) => TERMINAL.includes(j.status) && this.diff(j) !== undefined)) return "running";
      return jobs.some((j) => j.status === "passed" && (this.diff(j) || j.summary?.patch?.files)) ? "passed" : jobs.every((j) => j.status === "cancelled") ? "cancelled" : "failed";
    }
    const ended = this.outcome(groupId, jobs);
    if (!ended) return "running";
    return ended.startsWith("done:") ? "passed" : ended.startsWith("error:") ? "error" : /^stopped: \S+ was cancelled$/.test(ended) ? "cancelled" : "failed";
  }

  private async saveDiff(j: Job) {
    const a = this.c.artifacts.archive(j.id);
    if (!a) return;
    const parts: Buffer[] = [];
    let n = 0;
    const want = this.c.artifacts.manifest(j.id).find((f) => f.path === "maison-patch.diff" || f.path.endsWith("/maison-patch.diff"))?.path ?? "results/maison-patch.diff";
    await extractOne(a.file, a.encoding, want, (b: Buffer) => {
      if (n < DIFF_MAX) parts.push(b);
      n += b.length;
    });
    fs.mkdirSync(this.gdir(j.groupId!), { recursive: true });
    fs.writeFileSync(path.join(this.gdir(j.groupId!), `${j.id}.diff`), Buffer.concat(parts).subarray(0, DIFF_MAX));
  }

  /** Read the diffs that came in; a pipeline whose last step is done gets its next step, or ends. */
  async advance(groupId: string) {
    if (this.busy.has(groupId)) return;
    this.busy.add(groupId);
    try {
      const jobs = this.c.groupJobs(groupId);
      const first = jobs[0];
      if (!first?.agent?.flow) return;
      for (const j of jobs) {
        if (j.agent?.mode !== "patch" || !TERMINAL.includes(j.status) || j.artifactRecord?.status !== "stored") continue;
        if (!fs.existsSync(path.join(this.gdir(groupId), `${j.id}.diff`))) {
          await this.saveDiff(j);
          this.wake(groupId);
        }
      }
      if (first.agent.flow.kind !== "pipeline" || this.ended(groupId)) return;
      const last = jobs[jobs.length - 1];
      if (!TERMINAL.includes(last.status)) return;
      if (last.agent?.mode === "patch" && this.diff(last) === undefined) return; // its diff is on its way
      const next = this.next(first, last, jobs);
      if (typeof next === "string") return this.end(groupId, next);
      try {
        const spec = checkAgentTask(this.c, this.c.options.agents, next);
        const p: SubmitParams = {
          repoName: first.repoName,
          source: first.source,
          type: "agent",
          action: spec.mode,
          cwd: first.cwd,
          env: first.env,
          requirements: first.requirements,
          timeoutSec: first.timeoutSec,
          groupId,
          ...(first.origin ? { origin: first.origin } : {}),
          by: "pool", // the first step's sender was checked
        };
        const j = this.c.submitJob({ ...this.paramsFor(p, spec), groupId });
        log.info(`flow ${groupId}: ${spec.flow!.step}${spec.flow!.round ? ` ${spec.flow!.round}` : ""} by ${spec.name} (${j.id})`);
        this.wake(groupId);
      } catch (e: any) {
        if (e instanceof AgentLimitError) return this.end(groupId, `stopped: ${e.message}`);
        throw e;
      }
    } finally {
      this.busy.delete(groupId);
    }
  }

  /** The pipeline's next step after `last`, or how it ends. */
  private next(first: Job, last: Job, jobs: Job[]): AgentSpec | string {
    const f = first.agent!.flow!;
    const lf = last.agent!.flow!;
    const rounds = f.rounds ?? 2;
    const task = first.agent!.task;
    const base = { budget: first.agent!.budget, chain: first.agent!.chain };
    const step = (s: AgentFlowStep["step"], round: number): AgentFlowStep => ({ kind: "pipeline", step: s, round, implementer: f.implementer, reviewer: f.reviewer, rounds });
    if (last.status === "cancelled") return `stopped: ${last.id} was cancelled`;
    if (lf.step === "review") {
      const patch = [...jobs].reverse().find((j) => j.agent?.mode === "patch")!;
      const a = last.summary?.agent;
      if (last.status !== "passed") return `error: not reviewed: the review by ${last.agent!.name} ${a?.stopped ? `was stopped (${a.stopped})` : last.status}${last.summary?.note ? ` (${last.summary.note.slice(0, 160)})` : ""}; the change of ${patch.id} is kept`;
      if (!a?.findings) {
        // A reply without its list of findings says nothing about the change: asked for once more.
        if (jobs.filter((j) => j.agent?.mode === "review" && j.agent.flow!.round === lf.round).length < 2) return { ...last.agent!, ...base, flow: lf };
        return `error: not reviewed: the replies of ${last.agent!.name} had no list of findings that can be read (${last.id}); the change of ${patch.id} is kept`;
      }
      const blocking = a.findings.filter((x) => !x.severity || BLOCKING.test(x.severity));
      if (!blocking.length) return `done: ${patch.status === "passed" ? "the tests pass and " : ""}the review found nothing blocking${a.findings.length ? ` (${a.findings.length} minor)` : ""}`;
      if (lf.round >= rounds) return `unsolved: the review found ${blocking.length} issue(s) and no fix rounds are left (rounds ${rounds})`;
      const list = blocking.slice(0, 20).map((x) => `- [${x.severity ?? "issue"}] ${x.file ? `${x.file}${x.line ? `:${x.line}` : ""}: ` : ""}${x.title}${x.detail ? ` (${x.detail})` : ""}`);
      return {
        name: f.implementer!,
        mode: "patch",
        task: `${task}\n\nA change for this is already applied to the files (git diff HEAD shows it). A reviewer found these problems in it; fix them, keeping the change as small as it can be:\n${list.join("\n")}`,
        test: first.agent!.test,
        diff: this.diff(patch) ?? "",
        ...base,
        flow: step("fix", lf.round + 1),
      };
    }
    // An implement or fix step.
    const d = this.diff(last) ?? "";
    if (!d.trim()) return `stopped: ${last.agent!.name} made no change in ${last.id} (${last.status}${last.summary?.agent?.stopped ? `: ${last.summary.agent.stopped}` : last.summary?.note ? `: ${last.summary.note.slice(0, 160)}` : ""})`;
    if (last.status === "passed") {
      return { name: f.reviewer!, mode: "review", task: `Review this change, which is meant to do the following, and whose tests pass:\n${task}\n\nCheck that it does that; look for bugs, missing cases and risky edits.`, diff: d, ...base, flow: step("review", lf.round) };
    }
    if (lf.round >= rounds) return `unsolved: the tests still fail after ${lf.round} fix(es) (rounds ${rounds}); the last change is ${last.id}'s`;
    const s = last.summary;
    const fails = [...(s?.failures ?? []).slice(0, 10).map((x) => `- ${x.name}${x.location ? ` (${x.location})` : ""}${x.message ? `: ${x.message.slice(0, 300)}` : ""}`), ...(s?.failures?.length ? [] : (s?.errors ?? []).slice(0, 5).map((e) => `- ${e.slice(0, 300)}`))];
    return {
      name: f.implementer!,
      mode: "patch",
      task: `${task}\n\nA change for this is already applied to the files (git diff HEAD shows it), but \`${first.agent!.test}\` ${last.status === "failed" ? "fails" : `ended with ${last.status}`}${fails.length ? ":\n" + fails.join("\n") : "."}\nFix the change so the tests pass, keeping it as small as it can be; don't change the tests to make them pass.`,
      test: first.agent!.test,
      diff: d,
      ...base,
      flow: step("fix", lf.round + 1),
    };
  }

  /** The group's view: each job, and the flow's verdict and text (at most 2,000 characters). */
  view(groupId: string, jobs: Job[]) {
    const first = jobs[0];
    const f = first.agent!.flow!;
    const views = jobs.map((j) => jobView(this.c, j) as any);
    const chain = first.agent?.chain?.id;
    const used = chain ? chainUsage(this.c, chain) : undefined;
    if (f.kind === "compete") return this.competeView(groupId, jobs, views, used);
    return this.pipelineView(groupId, jobs, views, used);
  }

  private competeView(groupId: string, jobs: Job[], views: any[], used?: ReturnType<typeof chainUsage>) {
    // Done once every candidate has its verdict and its diff (or surely none).
    const done = jobs.every((j) => TERMINAL.includes(j.status) && this.diff(j) !== undefined);
    const cands = jobs.map((j) => {
      const d = this.diff(j);
      const st = j.summary?.patch;
      return { job: j, diff: d, risk: d ? patchRisk(d, st) : undefined, lines: st ? st.insertions + st.deletions : Infinity, cost: j.summary?.agent?.usage?.costUsd ?? 0 };
    });
    const passing = cands.filter((x) => x.job.status === "passed" && x.diff !== "");
    passing.sort((a, b) => RISK_ORDER[a.risk?.level ?? "medium"] - RISK_ORDER[b.risk?.level ?? "medium"] || a.lines - b.lines || a.cost - b.cost || a.job.id.localeCompare(b.job.id));
    const others = cands.filter((x) => !passing.includes(x));
    const test = jobs[0].agent!.test;
    const head = `Competing fixes ${groupId}: ${done ? `${passing.length} of ${jobs.length} candidates pass \`${test}\`` : `${jobs.filter((j) => TERMINAL.includes(j.status)).length} of ${jobs.length} candidates done`}`;
    const line = (x: (typeof cands)[0], rank: string) => {
      const j = x.job;
      const st = j.summary?.patch;
      const why = j.status === "passed" ? "passed" : j.summary?.agent?.stopped ? `stopped (${j.summary.agent.stopped})` : j.status === "failed" && j.summary?.tests ? `failed (${j.summary.tests.failed} test${j.summary.tests.failed === 1 ? "" : "s"} failed)` : j.status;
      return [rank, j.agent!.name, why, st ? `+${st.insertions} -${st.deletions} in ${st.files} file${st.files === 1 ? "" : "s"}` : "", x.risk ? `risk ${x.risk.level}${x.risk.why.length ? ` (${x.risk.why.join(", ")})` : ""}` : "", usageText(j.summary?.agent?.usage), j.id].filter(Boolean).join("  ");
    };
    const lines = [head, ...passing.map((x, i) => line(x, `${i + 1}.`)), ...others.map((x) => line(x, TERMINAL.includes(x.job.status) ? "x" : "…"))];
    if (used) lines.push(`used in all: ${usageText({ durationMs: used.minutes * 60_000, inputTokens: used.tokens, ...(used.costUsd ? { costUsd: used.costUsd } : {}), ...(used.credits ? { credits: used.credits } : {}) })}`);
    const tail = passing.length ? `apply one: maison artifacts JOB -o DIR, then git apply DIR/maison-patch.diff` : "";
    let text = lines.join("\n");
    for (const x of passing) {
      const room = TEXT_MAX - text.length - tail.length - 40;
      if (room < 120) break;
      if (x.diff === undefined) {
        text += `\n${x.job.agent!.name}'s diff: still coming`;
        continue;
      }
      text += `\n--- ${x.job.agent!.name} (${x.job.id}):\n${clipDiff(x.diff, room, `maison artifacts ${x.job.id}`)}`;
    }
    if (tail) text += `\n${tail}`;
    return { groupId, kind: "agents" as const, flow: "compete" as const, jobs: views, done, ranked: passing.map((x) => x.job.id), text: text.slice(0, TEXT_MAX) };
  }

  private pipelineView(groupId: string, jobs: Job[], views: any[], used?: ReturnType<typeof chainUsage>) {
    const f = jobs[0].agent!.flow!;
    const ended = this.outcome(groupId, jobs);
    const done = !!ended;
    const patches = jobs.filter((j) => j.agent?.mode === "patch" && this.diff(j));
    const final = [...patches].reverse().find((j) => j.status === "passed") ?? patches.at(-1);
    const name = (j: Job) => {
      const s = j.agent!.flow!;
      return s.step === "implement" ? "implement" : s.step === "review" ? (s.round ? `review of fix ${s.round}` : "review") : `fix ${s.round}`;
    };
    const lines = [`Pipeline ${groupId} (${f.implementer} implements, ${f.reviewer} reviews, at most ${f.rounds} fix round${f.rounds === 1 ? "" : "s"}): ${ended ?? "running"}`];
    jobs.forEach((j, i) => {
      const st = j.summary?.patch;
      const a = j.summary?.agent;
      const what =
        j.agent?.mode === "review"
          ? j.status === "passed"
            ? `${a?.findings?.length ?? "no readable"} finding(s)${a?.findings?.length ? `: ${a.findings.slice(0, 2).map((x) => `[${x.severity ?? "issue"}] ${x.file ? `${x.file}${x.line ? `:${x.line}` : ""} ` : ""}${x.title}`.slice(0, 90)).join("; ")}` : ""}`
            : ""
          : st
            ? `+${st.insertions} -${st.deletions} in ${st.files} file${st.files === 1 ? "" : "s"}`
            : "";
      const why = j.status === "failed" && j.summary?.tests ? `failed (${j.summary.tests.failed} test${j.summary.tests.failed === 1 ? "" : "s"} failed)` : a?.stopped ? `stopped (${a.stopped})` : j.status;
      lines.push([`${i + 1}. ${name(j)}`, j.agent!.name, why, what, usageText(a?.usage), j.id].filter(Boolean).join("  "));
    });
    if (used) lines.push(`used in all: ${usageText({ durationMs: used.minutes * 60_000, inputTokens: used.tokens, ...(used.costUsd ? { costUsd: used.costUsd } : {}), ...(used.credits ? { credits: used.credits } : {}) })}`);
    let text = lines.join("\n");
    if (final) {
      const d = this.diff(final)!;
      const room = TEXT_MAX - text.length - 80;
      if (room > 120) text += `\n--- the change (${final.id}, ${final.status === "passed" ? "tests pass" : `tests ${final.status}`}; the whole change so far):\n${clipDiff(d, room, `maison artifacts ${final.id}`)}`;
    }
    return { groupId, kind: "agents" as const, flow: "pipeline" as const, jobs: views, done, ...(final ? { final: final.id } : {}), ...(ended ? { ended } : {}), text: text.slice(0, TEXT_MAX) };
  }
}
