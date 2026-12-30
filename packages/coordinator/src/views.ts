// What the dashboard's pages show: jobs as people think of them (a render split over machines is one entry, not sixty),
// why something waits or failed in one plain sentence, and each machine with what it can do. The names and headings
// are put together on the page (static/words.js); this file only says what happened.
import fs from "node:fs";
import { rowToJob, type Job, type JobRow } from "./db.js";
import { groupState, jobTimings, sameOf, type Coordinator } from "./core.js";
import { bestPieces } from "./stages.js";
import { agentOffers } from "./agents.js";
import { buildInfo, shardLength, shardLabel, sdksOf } from "@maison/shared";

export type EntryState = "waiting" | "running" | "passed" | "failed" | "cancelled";
export type FirstError = { text: string; detail?: string; where?: string; more?: number };
export type Entry = {
  id: string;
  href: string;
  /** One job; one split over machines; the same job on every OS; an agent run of several steps; an app that stays open. */
  kind: "job" | "split" | "systems" | "agents" | "bisect" | "app";
  project: string;
  type: string;
  action: string;
  command?: string;
  plugin?: { name: string; file?: string };
  agent?: { name: string; mode: string };
  /** The small job that a machine gets after its update. */
  update?: true;
  /** A search for the commit that broke this. */
  bisect?: { label: string; os: string };
  machines: string[];
  state: EntryState;
  timedOut?: true;
  at: number;
  startedAt?: number;
  finishedAt?: number;
  tookMs?: number;
  /** How long it usually takes, from the same job's earlier runs that passed. */
  usualMs?: number;
  leftMs?: number;
  done?: number;
  total?: number;
  units?: string;
  why?: string;
  error?: FirstError;
  /** The schedule that started it. */
  schedule?: string;
};

const DAY = 86_400_000;
const MAX_BARS = 100;
const FAILED = new Set(["failed", "error", "timeout"]);
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const plain = (e: string) => e.replace(/^\[err\] /, "").trim();

/**
 * The first thing that went wrong, as a sentence, with the file and line when the output names them. `log`: its last
 * lines, more of them than the summary keeps (a long stack pushes the line that matters out of that).
 */
export function firstError(j: Job, log: () => string[] = () => []): FirstError | undefined {
  if (!FAILED.has(j.status)) return undefined;
  const s = j.summary;
  if (s?.outOfMemory) return { text: s.errors[0], detail: s.errors.slice(1).join("\n").slice(0, 600) };
  const f = s?.failures?.[0];
  if (f) return { text: f.name, ...(f.message ? { detail: f.message.slice(0, 600) } : {}), ...(f.location ? { where: f.location } : {}), ...(s!.failures.length > 1 ? { more: s!.failures.length - 1 } : {}) };
  if (j.status === "timeout") return { text: `Stopped after reaching its ${Math.round(j.timeoutSec / 60)}-minute limit.` };
  // Python (Blender's scripts too): the last line of a traceback says what, the frame above it says where. JavaScript
  // has its frames below.
  const long = log().filter((l) => !l.startsWith("[maison]"));
  const out = (long.length ? long : [...(s?.errors ?? []), ...(s?.tail ?? [])]).map(plain);
  const at = out.findLastIndex((l) => /^[A-Za-z_][\w.]*(Error|Exception|Interrupt|Exit)\b(:|$)/.test(l));
  if (at >= 0) {
    const frame = out.slice(0, at).map((l) => /^File "([^"]+)", line (\d+)(?:, in (.+))?/.exec(l)).findLast(Boolean);
    const js = frame ? undefined : out.slice(at + 1).map((l) => /^at (?:async )?(?:(.+) \()?((?!node:)[^()]+):(\d+):\d+\)?$/.exec(l)).find((x) => x && !x[2].includes("node_modules"));
    if (js) return { text: out[at].slice(0, 300), where: `${js[2].split(/[\\/]/).pop()}, line ${js[3]}${js[1] && !/<anonymous>/.test(js[1]) ? `, in ${js[1]}` : ""}` };
    return { text: out[at].slice(0, 300), ...(frame ? { where: `${frame[1].split(/[\\/]/).pop()}, line ${frame[2]}${frame[3] && frame[3] !== "<module>" ? `, in ${frame[3]}` : ""}` } : {}) };
  }
  if (s?.errors?.length) return { text: plain(s.errors[0]).slice(0, 300), ...(s.errors.length > 1 ? { more: s.errors.length - 1 } : {}) };
  if (j.error) return { text: j.error.slice(0, 600) };
  const last = out.filter(Boolean).slice(-4);
  return { text: j.exitCode == null ? "Ended without an error message." : `The command ended with exit code ${j.exitCode}.`, ...(last.length ? { detail: last.join("\n").slice(0, 600) } : {}) };
}

/** Why a waiting job hasn't started, for a person: which machines it could use, and what they are doing. */
export function plainWait(c: Coordinator, j: Job): string {
  const all = [...c.workers.values()];
  const pin = j.requirements?.workerId;
  const pinned = pin ? c.workers.get(pin) : undefined;
  if (pin && pinned?.status !== "online") return `${pin} is offline, and this job can run only there.`;
  const able = all.filter((w) => c.eligible(j, w) && !(j.plugin && "why" in c.resolveFor(j, w)));
  const ends = ` The job ends if that lasts ${c.waitLimit(j.id)}.`;
  if (!able.length) {
    const asked = all.filter((w) => w.info.placement === "on-request").map((w) => w.info.workerId);
    return `No machine can run this job${asked.length ? `. ${list(asked)} run${asked.length > 1 ? "" : "s"} only jobs sent by name` : ""}.${ends}`;
  }
  const on = able.filter((w) => w.status === "online" && w.ws);
  if (!on.length) return `The machines that can run it are offline: ${able.map((w) => w.info.workerId).join(", ")}.${ends}`;
  const why = on.map((w) => [w.info.workerId, w.healthy ? (c.notNow(j, w) ?? "") : "problem"] as const);
  const names = (xs: (readonly [string, string])[]) => list(xs.map(([id]) => id));
  const every = (re: RegExp) => why.every(([, y]) => re.test(y));
  if (every(/^paused/)) return `${names(why)} ${why.length > 1 ? "are" : "is"} paused.`;
  if (every(/^updating/)) return `${names(why)} ${why.length > 1 ? "are" : "is"} updating.`;
  if (every(/out of memory/)) return `${names(why)} ${why.length > 1 ? "are" : "is"} almost out of memory. The job starts when there is room again.`;
  if (every(/^problem$/)) return `${names(why)} ${why.length > 1 ? "have" : "has"} a problem and can't run jobs.`;
  if (every(/in use|someone|idle/i)) return `${names(why)} ${why.length > 1 ? "are" : "is"} in use. The job starts when ${why.length > 1 ? "one of them is" : "it's"} idle.`;
  if (every(/GPU memory/)) return `Not enough free graphics memory on ${names(why)}. Other programs are using it.`;
  const gpu = !!(j.plugin?.gpu);
  const free = why.filter(([, y]) => !y).map(([id]) => c.workers.get(id)!);
  if (free.some((w) => c.slotFree(j, w))) return "Starting soon.";
  if (gpu) return `Waiting for a free graphics card.`;
  return on.length === all.length && on.length > 1 ? "All machines are busy." : `${names(why)} ${on.length > 1 ? "are" : "is"} busy.`;
}

/** Entries by key (a group's id, or the job's own), each from all of its rows. */
export class Views {
  constructor(
    private c: Coordinator,
    private keepDays: () => number,
  ) {}

  private rowsOf(key: string): JobRow[] {
    return this.c.db.prepare("SELECT * FROM jobs WHERE group_id=? OR (id=? AND group_id IS NULL) ORDER BY created_at").all(key, key) as JobRow[];
  }

  private scheduleOf(key: string): string | undefined {
    return (this.c.db.prepare("SELECT name FROM schedule_runs WHERE job_id=? OR group_id=? LIMIT 1").get(key, key) as { name: string } | undefined)?.name;
  }

  entry(key: string, rows = this.rowsOf(key)): Entry | undefined {
    if (!rows.length) return undefined;
    const c = this.c;
    const now = Date.now();
    const all = rows.map(rowToJob);
    const group = all[0].groupId;
    const flow = all.some((j) => j.agent?.flow);
    const search = all[0].bisect && group ? c.bisects.about(group) : undefined;
    const pieces = all.filter((j) => !j.plugin?.stage && !j.shard?.list);
    const split = !flow && all.some((j) => j.shard || j.plugin?.stage);
    // A piece that ran twice (a slow one is copied) counts once, by the copy that did best.
    const best = split ? bestPieces(pieces) : all;
    const counted = split ? [...best, ...all.filter((j) => j.plugin?.stage || j.shard?.list)] : all;
    const first = pieces[0] ?? all[0];
    const st = counted.map((j) => j.status);
    const started = all.map((j) => j.startedAt).filter((x): x is number => !!x);
    const at = group ? groupState(c, all) : st[0] === "queued" ? "running" : FAILED.has(st[0]) ? "failed" : (st[0] as EntryState);
    const state: EntryState = at === "error" ? "failed" : at === "running" && !started.length && st.includes("queued") ? "waiting" : at;
    const over = !["running", "waiting"].includes(state);
    const startedAt = started.length ? Math.min(...started) : undefined;
    const ends = all.map((j) => j.finishedAt).filter((x): x is number => !!x);
    const finishedAt = over && ends.length ? Math.max(...ends) : undefined;
    const r = first.plugin;
    const e: Entry = {
      id: key,
      href: `/${group ? "groups" : "jobs"}/${key}`,
      kind: first.app ? "app" : search ? "bisect" : flow ? "agents" : split ? "split" : group ? "systems" : "job",
      project: first.repoName,
      type: first.type,
      action: first.action,
      ...(first.command ? { command: [first.shard?.valueName ? first.command.split("{value}").join(`{${first.shard.valueName}}`) : first.command, ...first.args].join(" ").slice(0, 2000) } : {}),
      ...(r ? { plugin: { name: r.name, ...(r.title.startsWith(`${r.name} `) ? { file: r.title.slice(r.name.length + 1) } : {}) } } : {}),
      ...(search ? { bisect: { label: search.label, os: search.os } } : {}),
      ...(first.agent ? { agent: { name: first.agent.name, mode: first.agent.mode } } : {}),
      ...((rows[0] as { origin?: string }).origin === "update" ? { update: true as const } : {}),
      machines: [...new Set(all.filter((j) => j.workerId).map((j) => j.workerId!))],
      state,
      at: Math.min(...all.map((j) => j.createdAt)),
      ...(startedAt ? { startedAt } : {}),
      ...(finishedAt ? { finishedAt } : {}),
      ...(startedAt ? { tookMs: Math.max(0, (finishedAt ?? now) - startedAt) } : {}),
    };
    if (split) {
      const part = pieces.length ? best.map((j) => c.framesOf(j) ?? { done: j.status === "passed" ? 1 : 0, total: 1 }) : [];
      e.done = part.reduce((a, f) => a + f.done, 0);
      e.total = part.reduce((a, f) => a + f.total, 0);
      e.units = r?.units ?? (first.shard?.tests || all.some((j) => j.shard?.list) ? "tests" : "pieces");
      if (state === "running" && e.tookMs && e.total && e.done >= e.total * 0.05) e.leftMs = Math.round((e.tookMs * (e.total - e.done)) / e.done);
    } else if (!group) {
      const f = c.framesOf(first);
      if (f && f.total > 1) (e.done = f.done), (e.total = f.total), (e.units = r?.units ?? "steps");
    }
    if (state === "failed") {
      const bad = counted.find((j) => FAILED.has(j.status));
      if (bad && counted.every((j) => j.status === "passed" || j.status === "timeout" || j.status === "cancelled")) e.timedOut = true;
      const ended = flow && all[0].agent?.flow?.kind === "pipeline" ? c.flows.outcome(key, all) : undefined; // a pipeline says itself why it hasn't passed
      const err = search?.says ? { text: search.says } : ended ? { text: ended.slice(0, 600) } : bad && firstError(bad, () => (this.c.db.prepare("SELECT line FROM (SELECT seq, line FROM logs WHERE job_id=? ORDER BY seq DESC LIMIT 80) ORDER BY seq").all(bad.id) as { line: string }[]).map((x) => x.line));
      const same = !bad && !flow ? sameOf(all) : undefined;
      if (err) e.error = err;
      else if (same) e.error = { text: same.head, ...(same.lines.length ? { detail: [...same.lines.slice(0, 10), ...(same.lines.length > 10 ? [`(+${same.lines.length - 10} more)`] : [])].join("\n") } : {}) };
    }
    if (state === "waiting") e.why = plainWait(c, all.find((j) => j.status === "queued")!);
    if (["running", "waiting"].includes(state) && !group) {
      const u = c.usualMs(rows[0]);
      if (u) e.usualMs = u;
    }
    const s = this.scheduleOf(key);
    if (s) e.schedule = s;
    return e;
  }

  /** Newest first, a page at a time: `before` is the last entry's `at` from the page before. */
  entries(o: { limit: number; before?: number; since?: number; project?: string; machine?: string; state?: string }, made?: Map<string, Entry>): { entries: Entry[]; more: boolean } {
    const out: Entry[] = [];
    // Only what can be in the state asked for is worked out. An agent's run and one with --same say themselves how they ended, and one of several
    // steps (a plugin's too) can be between two of them, with no job of it open.
    const can = {
      failed: "status IN ('failed','error','timeout') OR agent_json IS NOT NULL OR same_json IS NOT NULL OR bisect_json IS NOT NULL",
      cancelled: "status='cancelled' OR agent_json IS NOT NULL OR bisect_json IS NOT NULL",
      waiting: "status='queued'",
      running: "status IN ('queued','running') OR (group_id IS NOT NULL AND (agent_json IS NOT NULL OR plugin_json IS NOT NULL OR bisect_json IS NOT NULL))",
    }[o.state ?? ""];
    const size = o.state ? 500 : o.limit + 1;
    let before = o.before ?? Number.MAX_SAFE_INTEGER;
    const keys = this.c.db.prepare(
      `SELECT COALESCE(group_id, id) k, MIN(created_at) at FROM jobs WHERE created_at >= ? ${o.project ? "AND repo_name = ?" : ""}
         GROUP BY k HAVING at < ? ${o.machine ? "AND SUM(worker_id = ?) > 0" : ""} ${can ? `AND SUM(${can}) > 0` : ""} ORDER BY at DESC, k LIMIT ?`,
    );
    for (;;) {
      const batch = keys.all(...[o.since ?? 0, ...(o.project ? [o.project] : []), before, ...(o.machine ? [o.machine] : []), size]) as { k: string; at: number }[];
      for (const { k, at } of batch) {
        const e = made?.get(k) ?? this.known(k);
        before = at;
        if (!e || (o.state && e.state !== o.state)) continue;
        if (out.length === o.limit) return { entries: out, more: true };
        out.push(e);
      }
      if (batch.length < size) return { entries: out, more: false };
    }
  }

  /**
   * An entry for a list. The lists are asked for every 2 seconds by every open page, and nothing about a job changes
   * once it is over: those are remembered (after a minute, so a split job's last steps are in).
   */
  private known(key: string): Entry | undefined {
    const had = this.over.get(key);
    if (had) return had;
    const e = this.entry(key);
    if (e?.finishedAt && ["passed", "failed", "cancelled"].includes(e.state) && Date.now() - e.finishedAt > 60_000) {
      if (this.over.size >= 2000) this.over.delete(this.over.keys().next().value!);
      this.over.set(key, e);
    }
    return e;
  }
  private over = new Map<string, Entry>();

  /** The job list: a page of entries, what its filters can be, and how long the pool keeps jobs. */
  jobs(q: URLSearchParams) {
    const n = Number(q.get("before"));
    const page = this.entries({
      limit: Math.max(1, Math.min(200, Number(q.get("limit")) || 30)),
      ...(n > 0 ? { before: n } : {}),
      ...(q.get("project") ? { project: q.get("project")! } : {}),
      ...(q.get("machine") ? { machine: q.get("machine")! } : {}),
      ...(q.get("state") ? { state: q.get("state")! } : {}),
    });
    const col = (name: string) => (this.c.db.prepare(`SELECT DISTINCT ${name} v FROM jobs WHERE ${name} IS NOT NULL ORDER BY v`).all() as { v: string }[]).map((r) => r.v);
    return { ...page, projects: col("repo_name"), machines: [...new Set([...this.c.workers.keys(), ...col("worker_id")])].sort(), keepDays: this.keepDays() };
  }

  /** The main page in one answer: what runs and waits, what needs a person, the machines and their last hour. */
  home() {
    const c = this.c;
    const now = Date.now();
    const open = (c.db.prepare("SELECT DISTINCT COALESCE(group_id, id) k FROM jobs WHERE status IN ('queued','running')").all() as { k: string }[]).map((r) => this.entry(r.k)!).filter(Boolean);
    const live = new Set(open.map((e) => e.id));
    const hour = now - 3_600_000;
    const recent = c.db.prepare("SELECT * FROM jobs WHERE worker_id IS NOT NULL AND started_at IS NOT NULL AND (status='running' OR finished_at >= ?)").all(hour) as JobRow[];
    // One bar per machine and entry, from its first piece's start to its last piece's end.
    const bars = new Map<string, { id: string; machine: string; from: number; to: number }>();
    for (const r of recent) {
      const id = r.group_id ?? r.id, k = `${id} ${r.worker_id}`, b = bars.get(k), to = r.finished_at ?? now;
      bars.set(k, { id, machine: r.worker_id!, from: Math.min(b?.from ?? Infinity, r.started_at!), to: Math.max(b?.to ?? 0, to) });
    }
    // The newest of each machine's: more than that don't fit side by side.
    const count = new Map<string, number>();
    const shown = [...bars.values()].sort((a, b) => b.to - a.to).filter((b) => (count.set(b.machine, (count.get(b.machine) ?? 0) + 1), count.get(b.machine)! <= MAX_BARS));
    const seen = new Map(open.map((e) => [e.id, e]));
    for (const b of shown) if (!seen.has(b.id)) seen.set(b.id, this.known(b.id)!);
    const day = this.entries({ limit: 200, since: now - DAY }, seen).entries;
    // A failure stops needing a look once the same job has passed.
    const same = (e: Entry) => JSON.stringify([e.project, e.type, e.action, e.command ?? "", e.plugin ?? "", e.bisect ? e.id : ""]);
    const passed = new Map<string, number>();
    for (const e of day) if (e.state === "passed") passed.set(same(e), Math.max(passed.get(same(e)) ?? 0, e.at));
    const failed = day.filter((e) => e.state === "failed" && !e.schedule && !((passed.get(same(e)) ?? 0) > e.at));
    let freeBytes: number | undefined;
    try {
      const st = fs.statfsSync(c.options.storeDir);
      freeBytes = st.bavail * st.bsize;
    } catch {}
    return {
      now,
      open: open.sort((a, b) => a.at - b.at),
      failed: failed.slice(0, 20),
      refused: c.refusals.list(now),
      // Each schedule's last job, by the schedule's name.
      scheduled: Object.fromEntries((c.db.prepare("SELECT s.name, (SELECT COALESCE(r.group_id, r.job_id) FROM schedule_runs r WHERE r.name = s.name ORDER BY r.id DESC LIMIT 1) k FROM schedules s").all() as { name: string; k: string | null }[]).map((r) => [r.name, r.k ? (seen.get(r.k) ?? this.known(r.k)) : undefined] as const).filter(([, e]) => e)),
      latest: this.entries({ limit: 5 + live.size }, seen).entries.filter((e) => !live.has(e.id)).slice(0, 5),
      machines: [...c.workers.values()].map((w) => this.brief(w.info.workerId)!).sort((a, b) => Number(b.online) - Number(a.online) || b.bench - a.bench),
      bars: shown.map((b) => ({ ...b, entry: seen.get(b.id)! })).filter((b) => b.entry),
      ...(freeBytes !== undefined ? { freeBytes } : {}),
    };
  }

  /** The job a machine works on now. */
  doing(id: string, made?: Map<string, Entry>): Entry | undefined {
    const k = this.c.db.prepare("SELECT COALESCE(group_id, id) k FROM jobs WHERE status='running' AND worker_id=? ORDER BY started_at LIMIT 1").get(id) as { k: string } | undefined;
    if (!k || made?.has(k.k)) return k && made!.get(k.k);
    const e = this.entry(k.k);
    if (e) made?.set(k.k, e);
    return e;
  }

  private brief(id: string) {
    const w = this.c.workers.get(id);
    if (!w) return undefined;
    const i = w.info, bi = buildInfo();
    return {
      id,
      online: w.status === "online",
      paused: i.placement === "paused",
      ...(w.problem && !w.healthy ? { problem: w.problem } : {}),
      lastSeen: w.lastSeen,
      bench: i.benchScore,
      version: i.agentVersion.split("+")[0],
      current: !!i.commit && i.commit === bi.commit,
      ...(w.presence ? { idleSec: Math.max(0, w.presence.idleSec + Math.floor((Date.now() - w.presence.at) / 1000)) } : {}),
    };
  }

  /** One machine: its load, everything it reported about itself, the AI agents it offers, and its latest jobs. */
  machine(id: string) {
    const c = this.c;
    const w = c.workers.get(id);
    const b = this.brief(id);
    if (!w || !b) return undefined;
    const speeds = [...c.workers.values()].map((x) => x.info.benchScore).sort((x, y) => y - x);
    const offers = agentOffers(c);
    const running = (c.db.prepare("SELECT DISTINCT COALESCE(group_id, id) k FROM jobs WHERE status='running' AND worker_id=?").all(id) as { k: string }[]).map((r) => this.entry(r.k)!);
    const cpu = w.cpu !== undefined ? w.cpu * 100 : w.info.os.family === "windows" ? undefined : Math.min(100, (w.load1 / Math.max(1, w.info.cpuCores)) * 100);
    return {
      ...b,
      os: `${w.info.os.family} ${w.info.os.version} ${w.info.os.arch}`,
      ...(cpu !== undefined ? { cpu: Math.round(cpu) } : {}),
      memTotalMB: w.info.memTotalMB,
      memFreeMB: w.memFreeMB,
      diskFreeMB: w.diskFreeMB,
      gpus: (w.gpu ?? []).map((g) => ({ name: g.name, busy: Math.round(g.utilPct), usedMB: g.memUsedMB, totalMB: g.memTotalMB, integrated: !!(g as { integrated?: boolean }).integrated })),
      ...(w.info.hardware ? { hardware: w.info.hardware } : {}),
      tools: (w.info.tools ?? []).map((t) => ({ tool: t.tool, version: t.version, caps: Object.entries(t.caps ?? {}).filter(([, x]) => x.ok).map(([k]) => k) })),
      capabilities: w.info.capabilities.map((x) => ({ type: x.type, versions: sdksOf(x) })),
      rank: { place: speeds.indexOf(w.info.benchScore) + 1, of: speeds.length },
      agents: offers.filter((o) => o.offered.some((x) => x.worker === id)).map((o) => o.agent),
      agentsOff: offers.flatMap((o) => o.notOffered.filter((x) => x.worker === id).map((x) => ({ agent: o.agent, why: x.why }))),
      ...this.extras(id),
      rescan: w.features.has("rescan"),
      running,
      latest: this.entries({ limit: 5, machine: id }).entries,
    };
  }

  /** What the person at a machine turned on in its Extras (its helper), or since when that isn't answering. */
  private extras(machine: string) {
    const v = this.c.helpers?.view();
    const h = v?.helpers.find((x) => x.machine === machine), gone = v?.gone.find((x) => x.machine === machine);
    return {
      extras: h?.features.filter((f) => f.enabled).map((f) => f.name) ?? [],
      services: (h?.services ?? []).map((s) => ({ name: s.name, state: s.state, ...(s.error ? { error: s.error } : {}) })),
      ...(gone && !h ? { extrasGone: { at: gone.at, why: gone.why } } : {}),
    };
  }

  /** What the page of one job adds to the job itself. */
  job(id: string) {
    const j = this.c.getJob(id);
    if (!j) return undefined;
    const row = this.c.jobRow(id)!;
    const one = this.entry(id, [{ ...row, group_id: null }])!;
    if (j.groupId) one.schedule = this.scheduleOf(j.groupId);
    const t = j.status === "running" ? this.c.liveTimings(j, Date.now()).timings : jobTimings(j);
    return { ...one, command: j.command ? [j.command, ...j.args].join(" ") : undefined, timings: t, again: !(j.groupId || j.shard || j.plugin || j.agent || j.dupOf), ...(j.shard ? { piece: shardLabel(j.shard, j.plugin?.units ?? "items"), items: shardLength(j.shard) } : {}) };
  }

  /** What the page of a split job adds: the entry, each machine's card, and whether it can be started again whole. */
  group(id: string) {
    const e = this.entry(id);
    if (!e) return undefined;
    const card = (w: string) => {
      const i = this.c.workers.get(w)?.info;
      const g = i?.hardware?.gpus ?? [];
      return (g.find((x) => !x.integrated) ?? g[0])?.name;
    };
    return { ...e, again: !!e.finishedAt && !!this.c.splitOf(id), cards: Object.fromEntries(e.machines.map((m) => [m, card(m)]).filter(([, v]) => v)) };
  }
}
