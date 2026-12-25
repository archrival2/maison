// Managed agent sessions: started from the dashboard or MCP, run by a machine's user-level helper (see
// packages/worker/src/helper/managed.ts). The coordinator picks the machine (one whose helper can start that agent
// and has room), applies the agents' daily caps, chain depth and a default budget, relays messages, approvals and
// stops, and keeps each session's events (in memory while live, on disk under <data>/msessions/ once it ends) so
// the page can follow it. Diffs come back on request and are never applied by Maison.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { MEvent, MSessionState } from "@maison/shared";
import { dailyUsage } from "./agents.js";
import { ApiError } from "./api.js";
import type { Coordinator } from "./core.js";
import type { Helpers, MSessionAction } from "./helpers.js";
import { log } from "./log.js";
import { AGENT_NAMES, orList, type AgentName } from "@maison/shared";

/** `helper`: the one that runs it (a machine has one for each of its users). `closed`: ended here, without its helper. */
export type MSessionRow = { machine: string; helper?: string; state: MSessionState; events: MEvent[]; at: number; by?: string; closed?: true };
const isLive = (s: MSessionState) => s.status !== "stopped" && s.status !== "failed";

/**
 * Who acts on a session: the key behind the request (a dashboard sign-in counts as its key) and whether it is the
 * owner's. A session is its starter's: only that key or the owner sends to it, stops it or reads its diff, and
 * allowing what an agent asks for is the owner's alone, never the client that started it (an agent's output reaches
 * that client, and could ask it to say yes).
 */
export type Actor = { id: string; owner: boolean; name?: string; settings?: boolean };
/** Whether someone may read what people and their agents wrote: the owner, a settings key, and whoever started it. */
export const seesMessages = (a: Actor | undefined, startedBy?: string) => !a || a.owner || !!a.settings || a.id === startedBy;
export type StartInput = {
  agent: AgentName;
  prompt: string;
  /** A folder on that machine, or a push (bundle id) from a client. */
  path?: string;
  bundleId?: string;
  machine?: string;
  model?: string;
  budget?: MSessionState["budget"];
  chain?: { id: string; depth: number };
  /** Continue a session the user started (from the sessions list): its machine is where it runs. */
  from?: { id: string; session?: string; base?: string; repo?: string };
};

const KEEP = 2000;
/** Sessions kept in memory, as many as are read back at start; a live one is never dropped. */
export const KEEP_SESSIONS = 500;
const DEFAULT_BUDGET = { turns: 50, minutes: 60 };

export class MSessions {
  private rows = new Map<string, MSessionRow>();
  private waiters = new Set<() => void>();
  readonly dir: string;

  constructor(
    private c: Coordinator,
    private helpers: Helpers,
  ) {
    this.dir = path.join(path.dirname(c.artifacts.dir), "msessions");
    fs.mkdirSync(this.dir, { recursive: true });
    const at = (f: string) => fs.statSync(path.join(this.dir, f)).mtimeMs;
    const files = fs.readdirSync(this.dir).filter((f) => /^ms-[0-9a-f]{10}\.json$/.test(f)).map((f) => ({ f, at: at(f) }));
    for (const { f } of files.sort((a, b) => a.at - b.at).slice(-KEEP_SESSIONS)) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(this.dir, f), "utf8")) as MSessionRow;
        // One that was live when the coordinator stopped: its helper says whether it still runs.
        this.rows.set(r.state.id, r);
      } catch {}
    }
    helpers.onMsession = (machine, s, events, helper) => this.news(machine, s, events, helper);
    helpers.onMsessions = (machine, helper, ids) => {
      for (const r of this.running(machine)) if ((r.helper ?? helper) === helper && !ids.includes(r.state.id)) this.close(r, "failed", "the helper on this machine was restarted");
    };
  }

  /** End a session whose helper can't: it is gone, or has forgotten it. */
  private close(r: MSessionRow, status: "stopped" | "failed", why: string) {
    // (Ended when it was last heard of: a machine that was off for a night doesn't use up a limit.)
    r.state = { ...r.state, status, ended: r.at, stopped: why };
    r.closed = true;
    this.closing(r);
    log.info(`managed session ${r.state.id} on ${r.machine}: ${why}`);
    this.keep(r);
    this.keepDiff(r);
    for (const w of this.waiters) w();
  }

  /** The line a session closed here ends with: always its last one. */
  private closing(r: MSessionRow) {
    r.events.push({ seq: (r.events.at(-1)?.seq ?? -1) + 1, at: Date.now(), kind: "status", text: `${r.state.status === "failed" ? "stopped" : "ended"}: ${r.state.stopped}` });
  }

  private news(machine: string, s: MSessionState, events: MEvent[], helper?: string) {
    const r = this.rows.get(s.id);
    if (r && r.machine !== machine) return log.warn(`managed session ${s.id}: news from ${machine}, but it runs on ${r.machine}; ignored`);
    const row = r ?? { machine, state: s, events: [], at: Date.now(), ...this.starter(s.id) };
    row.helper = helper;
    const known = r ? r.state.agentSessionId : null;
    if (row.closed) row.events.pop();
    const last = row.events.length ? row.events[row.events.length - 1].seq : -1;
    row.events.push(...events.filter((e) => e.seq > last));
    if (row.events.length > KEEP) row.events.splice(0, row.events.length - KEEP);
    if (row.closed && isLive(s)) {
      // Stopped here while its machine was away, and it runs on there: now it can be told.
      this.closing(row);
      return void this.helpers.msession(machine, "msession.stop", s.id, undefined, undefined, helper);
    }
    delete row.closed;
    row.state = s;
    row.at = Date.now();
    this.rows.set(s.id, row);
    this.trim();
    if (!isLive(s) || known !== s.agentSessionId) this.keep(row);
    if (!isLive(s)) this.keepDiff(row);
    for (const w of this.waiters) w();
  }

  /** The change of a session that ended, kept with it (the helper's snapshot may go away); never applied. */
  private keepDiff(r: MSessionRow) {
    const id = r.state.id, f = path.join(this.dir, `${id}.diff`);
    if (fs.existsSync(f)) return;
    void this.helpers.msession(r.machine, "msession.diff", id, undefined, undefined, r.helper).then((a) => {
      if (a.ok && a.text !== undefined) fs.writeFileSync(f, a.text);
      else log.warn(`managed session ${id}: its change isn't kept here: ${a.error}`);
    }).catch((e) => log.warn(`managed session ${id}: its change couldn't be kept: ${e.message}`));
  }

  /** The coordinator stops: what was said in the sessions that run is in memory only. */
  saveRunning() {
    for (const r of this.running()) this.keep(r);
  }

  /** Who started a session, noted before it starts: also known after the coordinator restarts under it. */
  private starter(id: string): { by?: string } {
    try {
      return { by: fs.readFileSync(path.join(this.dir, `${id}.by`), "utf8") };
    } catch {
      return {};
    }
  }

  /** Write a session down: when it starts, when its agent has (Continue needs its id), and when it ends. */
  private keep(r: MSessionRow) {
    const f = path.join(this.dir, `${r.state.id}.json`);
    try {
      fs.writeFileSync(f + ".tmp", JSON.stringify(r));
      fs.renameSync(f + ".tmp", f);
    } catch (e: any) {
      log.warn(`managed session ${r.state.id}: couldn't be kept: ${e.message}`);
    }
  }

  /** Where each agent can be started now, and why not elsewhere (for the start form and list_sessions). */
  options() {
    const out: { agent: string; machines: { machine: string; version: string; running: number; withoutAuth?: boolean }[]; notes: { machine: string; why: string }[] }[] = [];
    const starters = this.helpers.starters();
    for (const agent of AGENT_NAMES) {
      const o = { agent, machines: [] as { machine: string; version: string; running: number; withoutAuth?: boolean }[], notes: [] as { machine: string; why: string }[] };
      for (const h of starters) {
        if (h.why) {
          o.notes.push({ machine: h.machine, why: h.why });
          continue;
        }
        if (!h.startable) {
          o.notes.push({ machine: h.machine, why: "its helper is still checking which agents it can start" });
          continue;
        }
        const a = h.startable.agents.find((x) => x.agent === agent);
        if (a) o.machines.push({ machine: h.machine, version: a.version, running: this.running(h.machine).length, ...(h.startable.withoutAuth ? { withoutAuth: true } : {}) });
        else o.notes.push({ machine: h.machine, why: h.startable.notes.find((n) => n.agent === agent)?.why ?? "not installed (or not found)" });
      }
      if (!starters.length) o.notes.push({ machine: "-", why: "no helper is connected. To start sessions on a machine, open Maison there and choose Extras" });
      out.push(o);
    }
    return { options: out, folders: starters.filter((h) => !h.why).map((h) => ({ machine: h.machine, folders: h.folders, projects: h.startable?.projects ?? [] })), budget: this.c.options.agents?.budget ?? DEFAULT_BUDGET };
  }

  /** At most KEEP_SESSIONS: the ones that ended longest ago go (each is still in its file). */
  private trim() {
    if (this.rows.size <= KEEP_SESSIONS) return;
    const ended = [...this.rows.values()].filter((r) => !isLive(r.state)).sort((a, b) => a.state.started - b.state.started);
    for (const r of ended.slice(0, this.rows.size - KEEP_SESSIONS)) this.rows.delete(r.state.id);
  }

  running(machine?: string) {
    return [...this.rows.values()].filter((r) => (!machine || r.machine === machine) && isLive(r.state));
  }

  /** Sessions started today for an agent, and their minutes (they count toward agents.daily with its jobs). */
  private today(agent: string, now = Date.now()) {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const rows = [...this.rows.values()].filter((r) => r.state.agent === agent && r.state.started >= midnight.getTime());
    return { runs: rows.length, minutes: rows.reduce((m, r) => m + ((r.state.ended ?? now) - r.state.started) / 60_000, 0) };
  }

  async start(input: StartInput, actor?: Actor): Promise<MSessionRow> {
    const agent = input.agent;
    if (!(AGENT_NAMES as readonly string[]).includes(agent)) throw new ApiError(400, `agent must be ${orList(AGENT_NAMES)}`);
    if (!input.prompt?.trim() && !input.from) throw new ApiError(400, "a prompt is needed");
    if (!input.path && !input.bundleId && !input.from) throw new ApiError(400, "say where: a folder on the machine (path) or a push (bundleId)");
    const cfg = this.c.options.agents;
    if (input.chain && input.chain.depth > (cfg?.maxDepth ?? 3)) throw new ApiError(429, `agent chain ${input.chain.id} is ${input.chain.depth} deep; the limit is ${cfg?.maxDepth ?? 3} (agents.maxDepth)`);
    const cap = cfg?.daily?.[agent] ?? cfg?.daily?.["*"];
    if (cap) {
      const j = dailyUsage(this.c, agent);
      const s = this.today(agent);
      if (cap.runs !== undefined && j.runs + s.runs >= cap.runs) throw new ApiError(429, `agent ${agent} has run ${j.runs + s.runs} time(s) today; its daily cap is ${cap.runs} (agents.daily)`);
      if (cap.minutes !== undefined && j.minutes + s.minutes >= cap.minutes) throw new ApiError(429, `agent ${agent} has used ${Math.round(j.minutes + s.minutes)} min today; its daily cap is ${cap.minutes} min (agents.daily)`);
    }
    // The machine: the one named (it must be able to), else one that can with the fewest running.
    const opt = this.options().options.find((o) => o.agent === agent)!;
    let machine = input.machine;
    if (machine) {
      if (!opt.machines.some((m) => m.machine === machine)) throw new ApiError(409, `${agent} can't be started on ${machine}: ${opt.notes.find((n) => n.machine === machine)?.why ?? "no helper is connected there"}`);
    } else {
      const m = [...opt.machines].sort((a, b) => a.running - b.running)[0];
      if (!m) throw new ApiError(409, `no machine can start ${agent} now: ${opt.notes.map((n) => `${n.machine}: ${n.why}`).join("; ") || "no helper is connected"}`);
      machine = m.machine;
    }
    let bundle: { id: string; headSha: string; repo: string } | undefined;
    if (input.bundleId) {
      const b = this.c.getBundle(input.bundleId);
      if (!b) throw new ApiError(404, `no push ${input.bundleId}`);
      bundle = { id: b.id, headSha: b.head_sha, repo: b.repo_name };
    }
    const id = "ms-" + crypto.randomBytes(5).toString("hex");
    const budget = { ...(cfg?.budget ?? DEFAULT_BUDGET), ...(input.budget ?? {}) };
    const body = { agent, prompt: input.prompt ?? "", ...(input.path ? { path: input.path } : {}), ...(bundle ? { bundle } : {}), ...(input.model ? { model: input.model } : {}), budget, ...(input.from ? { from: input.from } : {}) };
    if (actor) fs.writeFileSync(path.join(this.dir, `${id}.by`), actor.id);
    // One that goes on from another needs that one's copy, which its user's helper has.
    const helper = input.from?.session ? this.rows.get(input.from.session)?.helper : undefined;
    const r = await this.helpers.msession(machine, "msession.start", id, body, undefined, helper);
    if (!r.ok || !r.msession) {
      fs.rmSync(path.join(this.dir, `${id}.by`), { force: true });
      throw new ApiError(409, `${machine}: ${r.error ?? "the helper didn't start it"}`);
    }
    log.info(`managed session ${id}: ${agent} on ${machine}${input.from ? ` continuing ${input.from.id}` : ""}`);
    if (!this.rows.has(id)) {
      this.rows.set(id, { machine, helper: this.helpers.find(machine, helper)?.helperId, state: r.msession, events: [], at: Date.now(), ...this.starter(id) });
      this.keep(this.rows.get(id)!);
    }
    this.trim();
    return this.rows.get(id)!;
  }

  /** Continue an idle session the user started (from the sessions list): refused while it is active or waiting for them. */
  async continue(machine: string, agent: AgentName, id: string, prompt: string, o: { budget?: StartInput["budget"]; path?: string } = {}, actor?: Actor) {
    const s = this.helpers.sessions({ machine, agent }).find((x) => x.id === id);
    if (!s) throw new ApiError(404, `no shared ${agent} session ${id} on ${machine}`);
    if (s.state === "active" || s.state === "waiting") throw new ApiError(409, `that session is ${s.state} in another program: Maison never writes into a session that is open; continue it once it is idle${agent === "claude" ? ", or use Claude Code's Remote Control (/remote-control in that session) to reach it from here" : ""}`);
    return this.start({ agent, prompt, machine, path: o.path ?? s.project, budget: o.budget, from: { id } }, actor);
  }

  /** Go on with a session started here that has ended: a new one, on that one's snapshot, knowing what was said. */
  async resume(id: string, prompt: string, budget: StartInput["budget"], actor?: Actor) {
    const r = this.get(id);
    if (actor && !actor.owner && r.by !== actor.id) throw new ApiError(403, `session ${id} was started by another key: only that key or the owner can continue it`);
    if (isLive(r.state)) throw new ApiError(409, `session ${id} is still running: send it a message instead`);
    if (!r.state.agentSessionId) throw new ApiError(409, "that session ended before its agent started, so there is nothing to continue; start a new one");
    const { agent, agentSessionId, base, repo } = r.state;
    return this.start({ agent, prompt, machine: r.machine, budget, from: { id: agentSessionId, session: id, base, repo } }, actor);
  }

  /** Have the machines look again for agents that can start (one signed in meanwhile) and for projects. */
  async check() {
    await Promise.all(this.helpers.starters().filter((h) => !h.why).map((h) => this.helpers.msession(h.machine, "msession.check", "check", undefined, 30_000)));
    return this.options();
  }

  get(id: string): MSessionRow {
    const r = this.rows.get(id);
    if (!r) throw new ApiError(404, `no managed session ${id}`);
    return r;
  }

  /** Events after `after` (seq); waits up to `waitMs` for news when there are none. */
  async events(id: string, after: number, waitMs = 0, actor?: Actor): Promise<{ session: MSessionState; machine: string; events: MEvent[] }> {
    const pick = () => {
      const r = this.get(id);
      return { session: r.state, machine: r.machine, events: r.events.filter((e) => e.seq > after) };
    };
    if (!seesMessages(actor, this.get(id).by)) throw new ApiError(403, `session ${id} was started by another key: only that key, the owner or a key with the settings scope can read it`);
    let v = pick();
    if (v.events.length || waitMs <= 0) return v;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.waiters.delete(done);
        resolve();
      };
      const t = setTimeout(done, waitMs);
      this.waiters.add(done);
    });
    return pick();
  }

  async act(id: string, action: Exclude<MSessionAction, "msession.start" | "msession.check">, body?: Record<string, unknown>, actor?: Actor) {
    const r = this.get(id);
    if (actor && !actor.owner) {
      if (action === "msession.approve" && body?.allow) throw new ApiError(403, `allowing what session ${id}'s agent asks for needs the owner's key: a person decides, on the dashboard's Sessions page or with maison signed in as the owner. This key may deny it`);
      if (r.by !== actor.id) throw new ApiError(403, `session ${id} was started by another key: only that key or the owner can act on it`);
    }
    const kept = path.join(this.dir, `${id}.diff`);
    if (action === "msession.diff" && !isLive(r.state) && fs.existsSync(kept)) return { session: r.state, diff: fs.readFileSync(kept, "utf8") };
    if (action !== "msession.diff" && !isLive(r.state)) throw new ApiError(409, `session ${id} has ${r.state.status === "failed" ? "stopped" : "ended"}${r.state.stopped ? `: ${r.state.stopped}` : ""}`);
    const res = await this.helpers.msession(r.machine, action, id, body, undefined, r.helper);
    if (!res.ok && action === "msession.stop" && isLive(r.state) && (!this.helpers.find(r.machine, r.helper) || /no managed session/.test(res.error ?? ""))) {
      this.close(r, "stopped", "stopped from the dashboard");
      return { session: r.state };
    }
    if (!res.ok) throw new ApiError(409, res.error ?? "the helper refused");
    // The helper's pushes carry the state in order; an answer may be older than the last push.
    if (res.msession && res.msession.status !== r.state.status && ["stopped", "failed"].includes(res.msession.status)) r.state = res.msession;
    return { session: r.state, ...(res.text !== undefined ? { diff: res.text } : {}) };
  }

  /** The list; its title (the prompt's first line) and what its agent asks are shown only to who may read the session. */
  list(f: { machine?: string; agent?: string; live?: boolean } = {}, actor?: Actor) {
    return [...this.rows.values()]
      .filter((r) => (!f.machine || r.machine === f.machine) && (!f.agent || r.state.agent === f.agent) && (!f.live || isLive(r.state)))
      .sort((a, b) => b.state.started - a.state.started)
      .slice(0, 200)
      .map((r) => ({ ...r.state, machine: r.machine, ...(seesMessages(actor, r.by) ? { pending: isLive(r.state) ? pendingApprovals(r) : [] } : { title: "", stopped: undefined, pending: [] }) }));
  }
}

/** Approvals asked and not yet answered, each with the whole text of what is asked (its title is cut short). */
export function pendingApprovals(r: MSessionRow) {
  const answered = new Set(r.events.filter((e) => e.decision).map((e) => e.decision!.id));
  return r.events.filter((e) => e.approval && !answered.has(e.approval.id)).map((e) => ({ ...e.approval!, text: e.text }));
}
