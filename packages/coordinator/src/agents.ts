// AI coding agents on the coordinator: which machines offer which agent (and why one installed somewhere
// isn't offered), and the limits every agent task goes through before it is queued: a budget (the owner's default
// when the task names none), loop protection (a chain id carried through every delegation, a depth limit and a
// cap on jobs per chain) and a daily cap per agent. Refusals say which limit and what it is.
import crypto from "node:crypto";
import { factsOf, type AgentBudget, type CoordinatorConfigFile } from "@maison/shared";
import type { Coordinator } from "./core.js";

export type AgentsConfig = NonNullable<CoordinatorConfigFile["agents"]>;
const DEFAULT_BUDGET: AgentBudget = { turns: 30, minutes: 20 };

export type AgentOffer = { agent: string; offered: { worker: string; version: string; online: boolean; onRequest?: boolean }[]; notOffered: { worker: string; why: string }[] };

/** Every agent the pool knows of: where it is offered (version), and where it is installed but not offered (why). */
export function agentOffers(c: Coordinator): AgentOffer[] {
  const out = new Map<string, AgentOffer>();
  const of = (a: string) => out.get(a) ?? (out.set(a, { agent: a, offered: [], notOffered: [] }), out.get(a)!);
  for (const w of c.workers.values()) {
    const f = factsOf(w.info);
    for (const [k, v] of Object.entries(f)) {
      const m = /^agent\.([a-z0-9-]+)$/.exec(k);
      if (m) of(m[1]).offered.push({ worker: w.info.workerId, version: v, online: w.status !== "offline", ...(w.info.placement === "on-request" ? { onRequest: true } : {}) });
      const n = /^agentnote\.([a-z0-9-]+)$/.exec(k);
      if (n) of(n[1]).notOffered.push({ worker: w.info.workerId, why: v });
    }
  }
  return [...out.values()].sort((a, b) => a.agent.localeCompare(b.agent));
}

export class AgentLimitError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

type AgentTask = { name: string; mode: string; budget?: AgentBudget; maxTurns?: number; chain?: { id: string; depth: number } };

/** The task as it will be queued (budget filled in, chain id given), or an AgentLimitError saying which limit. */
export function checkAgentTask<T extends AgentTask>(c: Coordinator, cfg: AgentsConfig | undefined, t: T, now = Date.now()): T {
  const budget: AgentBudget = { ...(cfg?.budget ?? DEFAULT_BUDGET), ...(t.maxTurns ? { turns: t.maxTurns } : {}), ...(t.budget ?? {}) };
  const chain = t.chain ?? { id: "c-" + crypto.randomBytes(5).toString("hex"), depth: 0 };
  const maxDepth = cfg?.maxDepth ?? 3;
  if (chain.depth > maxDepth) throw new AgentLimitError(429, `agent chain ${chain.id} is ${chain.depth} delegations deep; the limit is ${maxDepth} (agents.maxDepth)`);
  if (t.chain) {
    const n = (c.db.prepare("SELECT count(*) AS n FROM jobs WHERE agent_json LIKE ?").get(`%"id":"${chain.id.replace(/[%_"\\]/g, "")}"%`) as { n: number }).n;
    const most = cfg?.chainJobs ?? 20;
    if (n >= most) throw new AgentLimitError(429, `agent chain ${chain.id} has started ${n} agent jobs; the limit is ${most} (agents.chainJobs)`);
  }
  if (t.chain) {
    const over = chainOver(c, cfg, chain.id, now);
    if (over) throw new AgentLimitError(429, `agent chain ${chain.id} ${over} (agents.chainBudget)`);
  }
  const cap = cfg?.daily?.[t.name] ?? cfg?.daily?.["*"];
  if (cap) {
    const used = dailyUsage(c, t.name, now);
    if (cap.runs !== undefined && used.runs >= cap.runs) throw new AgentLimitError(429, `agent ${t.name} has run ${used.runs} time(s) today; its daily cap is ${cap.runs} run(s) (agents.daily)`);
    if (cap.minutes !== undefined && used.minutes >= cap.minutes) throw new AgentLimitError(429, `agent ${t.name} has used ${Math.round(used.minutes)} min today; its daily cap is ${cap.minutes} min (agents.daily)`);
  }
  return { ...t, budget, chain };
}

const like = (v: string) => v.replace(/[%_"\\]/g, "");

/** An agent's runs started and minutes used since midnight (the coordinator's time). */
export function dailyUsage(c: Coordinator, name: string, now = Date.now()): { runs: number; minutes: number } {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const rows = c.db
    .prepare("SELECT started_at, finished_at FROM jobs WHERE type='agent' AND created_at >= ? AND agent_json LIKE ?")
    .all(midnight.getTime(), `%"name":"${like(name)}"%`) as { started_at: number | null; finished_at: number | null }[];
  return { runs: rows.length, minutes: rows.reduce((m, r) => m + (r.started_at ? ((r.finished_at ?? now) - r.started_at) / 60_000 : 0), 0) };
}

/** What a chain's jobs have used so far: minutes, tokens, dollars, credits. */
export function chainUsage(c: Coordinator, id: string, now = Date.now()) {
  const rows = c.db.prepare("SELECT started_at, finished_at, summary_json FROM jobs WHERE type='agent' AND agent_json LIKE ?").all(`%"id":"${like(id)}"%`) as { started_at: number | null; finished_at: number | null; summary_json: string | null }[];
  const u = { jobs: rows.length, minutes: 0, tokens: 0, costUsd: 0, credits: 0 };
  for (const r of rows) {
    if (r.started_at) u.minutes += ((r.finished_at ?? now) - r.started_at) / 60_000;
    const a = r.summary_json ? JSON.parse(r.summary_json).agent?.usage : undefined;
    u.tokens += (a?.inputTokens ?? 0) + (a?.outputTokens ?? 0);
    u.costUsd += a?.costUsd ?? 0;
    u.credits += a?.credits ?? 0;
  }
  return u;
}

/** Why a chain may start no more steps (it used its budget), or undefined. */
export function chainOver(c: Coordinator, cfg: AgentsConfig | undefined, id: string, now = Date.now()): string | undefined {
  const b = cfg?.chainBudget ?? { minutes: 120 };
  const u = chainUsage(c, id, now);
  if (b.minutes !== undefined && u.minutes >= b.minutes) return `has used ${Math.round(u.minutes)} min; its budget is ${b.minutes} min`;
  if (b.tokens !== undefined && u.tokens >= b.tokens) return `has used ${u.tokens} tokens; its budget is ${b.tokens}`;
  if (b.costUsd !== undefined && u.costUsd >= b.costUsd) return `has used $${u.costUsd.toFixed(2)}; its budget is $${b.costUsd}`;
  if (b.credits !== undefined && u.credits >= b.credits) return `has used ${u.credits} credits; its budget is ${b.credits}`;
  return undefined;
}

export type Route = { agent: string; workers: string[]; free: number; cost: number; left?: number; why: string };

/**
 * Routing: the agents to use for a task that says "auto", best first. Only agents offered on an online machine;
 * none whose daily cap is used up. Order: the owner's preference for the mode (agents.prefer), then cost
 * (agents.cost, default 1 each), then the share of today's cap left, then free job slots on the machines offering it.
 */
export function routeAgents(c: Coordinator, cfg: AgentsConfig | undefined, mode: string, o: { exclude?: string[]; worker?: string } = {}, now = Date.now()): { picked: Route[]; skipped: { agent: string; why: string }[] } {
  const skipped: { agent: string; why: string }[] = [];
  const routes: (Route & { pref: number; share: number })[] = [];
  const prefer = cfg?.prefer?.[mode] ?? cfg?.prefer?.["*"] ?? [];
  for (const off of agentOffers(c)) {
    if (o.exclude?.includes(off.agent)) continue;
    // Pinned: that machine only. Else not machines that take only jobs pinned to them.
    const usable = off.offered.filter((w) => (o.worker ? w.worker === o.worker : !w.onRequest));
    const online = usable.filter((w) => w.online);
    if (!online.length) {
      const pinOnly = !o.worker && off.offered.filter((w) => w.onRequest);
      skipped.push({ agent: off.agent, why: pinOnly && pinOnly.length && !usable.length ? `on request only (${pinOnly.map((w) => w.worker).join(", ")} take${pinOnly.length > 1 ? "" : "s"} only jobs pinned to ${pinOnly.length > 1 ? "them" : "it"}: --worker ${pinOnly[0].worker})` : usable.length ? "its machines are offline" : o.worker ? `not offered on ${o.worker}` : off.notOffered.map((n) => `${n.worker}: ${n.why}`).join("; ") || "not offered" });
      continue;
    }
    const cap = cfg?.daily?.[off.agent] ?? cfg?.daily?.["*"];
    const used = cap ? dailyUsage(c, off.agent, now) : undefined;
    const shares: number[] = [];
    if (cap?.runs !== undefined) shares.push(cap.runs ? 1 - used!.runs / cap.runs : 0);
    if (cap?.minutes !== undefined) shares.push(cap.minutes ? 1 - used!.minutes / cap.minutes : 0);
    const share = shares.length ? Math.min(...shares) : 1;
    if (share <= 0) {
      skipped.push({ agent: off.agent, why: "its daily cap is used up (agents.daily)" });
      continue;
    }
    let free = 0;
    for (const w of online) {
      const st = c.workers.get(w.worker);
      if (st) free += Math.max(0, (st.info.maxConcurrentJobs ?? 1) - st.running.size);
    }
    const cost = cfg?.cost?.[off.agent] ?? 1;
    const pi = prefer.indexOf(off.agent);
    const left = cap?.runs !== undefined ? Math.max(0, cap.runs - used!.runs) : undefined;
    const why = [`on ${online.map((w) => w.worker).join(", ")} (${free} free slot${free === 1 ? "" : "s"})`, pi >= 0 ? `preferred for ${mode}` : "", `cost ${cost}`, left !== undefined ? `${left} run(s) left today` : share < 1 ? `${Math.round(share * 100)}% of today's cap left` : ""].filter(Boolean).join(", ");
    routes.push({ agent: off.agent, workers: online.map((w) => w.worker), free, cost, ...(left !== undefined ? { left } : {}), why, pref: pi >= 0 ? pi : prefer.length, share });
  }
  routes.sort((a, b) => a.pref - b.pref || a.cost - b.cost || b.share - a.share || b.free - a.free || a.agent.localeCompare(b.agent));
  return { picked: routes.map(({ pref, share, ...r }) => r), skipped };
}
