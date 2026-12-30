// GET /events: one WebSocket per desktop indicator (or any live view). The coordinator sends a compact state
// (pool, workers, running and recent jobs, local models) when something changes, coalesced so a busy pool costs one
// message every half second at most, and a "finished" message when a job ends, marked `mine` when it was submitted
// from the indicator's machine. The client only listens; it never polls. A ping every 15 s keeps the link honest:
// a client that hears nothing for 35 s shows "coordinator unreachable" and reconnects.
import type http from "node:http";
import type { WebSocket } from "ws";
import { groupState, groupView, jobTimings, type Coordinator } from "./core.js";
import type { Job } from "./db.js";
import { buildInfo, hardwareShort } from "@maison/shared";

export const EVENTS_PROTOCOL = 1;
const COALESCE_MS = 500;
const PING_MS = 15_000;
const RECENT = 15;
/** Bytes that may wait for one client. */
const MAX_WAITING = 1024 * 1024;

/** A job as an indicator shows it. */
export function jobLine(c: Coordinator, j: Job) {
  const s = j.summary;
  const tests = s?.tests;
  const live = j.status === "running" ? c.liveTimings(j, Date.now()) : undefined;
  const fr = c.framesOf(j);
  const t = live?.timings ?? jobTimings(j);
  const sec = (ms?: number) => (ms === undefined ? undefined : Math.round(ms / 100) / 10);
  const timings = Object.fromEntries(Object.entries({ queue: sec(t.queueMs), prep: sec(t.prepMs), build: sec(t.buildMs), test: sec(t.testMs) }).filter(([, v]) => v !== undefined));
  return {
    id: j.id,
    title: j.plugin ? j.plugin.title : `${j.repoName} ${j.type}/${j.action}`,
    status: j.status,
    worker: j.workerId ?? null,
    ...(j.groupId ? { groupId: j.groupId } : {}),
    ...(j.shard ? { piece: `${j.shard.index + 1}/${j.shard.count}` } : {}),
    createdAt: j.createdAt,
    ...(j.startedAt ? { startedAt: j.startedAt } : {}),
    ...(j.finishedAt ? { finishedAt: j.finishedAt } : {}),
    ...(j.durationMs != null ? { durationSec: Math.round(j.durationMs / 100) / 10 } : {}),
    ...(live?.stage ? { stage: live.stage } : {}),
    ...(Object.keys(timings).length ? { timings } : {}),
    ...(fr ? { progress: { done: fr.done, total: fr.total } } : {}),
    ...(tests ? { tests: { total: tests.total, failed: tests.failed } } : {}),
    ...(j.status !== "passed" && (s?.note || j.error) ? { note: String(s?.note ?? j.error).slice(0, 200) } : {}),
    ...(j.origin ? { origin: j.origin } : {}),
  };
}

/** "maison node/test failed on pc-2: 1 of 181 tests" */
export function headline(j: ReturnType<typeof jobLine>): string {
  const words: Record<string, string> = { passed: "passed", failed: "failed", error: "had an error", timeout: "timed out", cancelled: "was cancelled" };
  const t = j.tests && j.status === "failed" && j.tests.failed ? `: ${j.tests.failed} of ${j.tests.total} tests` : j.tests && j.status === "passed" ? ` (${j.tests.total} tests)` : "";
  return `${j.title} ${words[j.status] ?? j.status}${j.worker ? ` on ${j.worker}` : ""}${t}`;
}

/**
 * A worker's back-off reason without its live numbers, so an indicator's state changes only when the reason does:
 * "CPU 62% busy with other programs (average over 60 s): app (pid 5, 54%)" -> "CPU busy with other programs: app".
 */
export function busyLine(why: string): string {
  return why
    .replace(/ \(average over [^)]*\)/g, "")
    .replace(/ \(pid \d+, [\d.]+%\)/g, "")
    .replace(/ [\d.]+%/g, "")
    .slice(0, 120);
}

export function poolState(c: Coordinator) {
  const workers = [...c.workers.values()]
    .map((w) => ({
      id: w.info.workerId,
      online: w.status === "online" && !!w.ws,
      healthy: w.healthy !== false,
      os: w.info.os.family,
      slots: { used: w.running.size, max: w.info.maxConcurrentJobs },
      mode: w.info.placement === "on-request" ? "on-request" : w.info.placement === "paused" ? "paused" : "normal",
      ...(c.helpers?.whyUnavailable(w.info.workerId, "workerMode") ? { modeLocked: true } : {}),
      ...(w.busy?.gpu || w.busy?.cpu ? { busy: busyLine((w.busy.gpu ?? w.busy.cpu)!) } : {}),
      ...(w.problem && w.healthy === false ? { problem: w.problem.slice(0, 160) } : {}),
      // "Intel Core i9-10900K · NVMe 1586 MB/s · Hyper-V"
      ...(w.info.hardware ? { hw: hardwareShort(w.info.hardware) } : {}),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const active = c.db.prepare("SELECT id FROM jobs WHERE status IN ('running','queued') ORDER BY status='running' DESC, created_at DESC LIMIT 40").all() as { id: string }[];
  const recent = c.db.prepare("SELECT id FROM jobs WHERE status NOT IN ('running','queued') AND finished_at > ? ORDER BY finished_at DESC LIMIT ?").all(Date.now() - 24 * 3600_000, RECENT) as { id: string }[];
  const jobs = [...active, ...recent].map((r) => c.getJob(r.id)).filter((j): j is Job => !!j).map((j) => jobLine(c, j));
  const count = (status: string) => (c.db.prepare("SELECT COUNT(*) n FROM jobs WHERE status=?").get(status) as { n: number }).n;
  const m = c.modelsStatus();
  const loaded = m.servers.filter((s) => s.online && s.exposed && s.models.some((x) => x.loaded));
  const on = workers.filter((w) => w.online);
  const newest = jobs.find((j) => j.finishedAt && Date.now() - j.finishedAt < 3600_000 && !j.piece);
  const group = newest && c.getJob(newest.id)?.groupId;
  return {
    pool: {
      workersOnline: on.length,
      workers: workers.length,
      slots: { used: on.reduce((a, w) => a + w.slots.used, 0), max: on.reduce((a, w) => a + w.slots.max, 0) },
      running: count("running"),
      queued: count("queued"),
      // The icon: running, else whether the last finished job (or its group) of the past hour failed, else idle.
      lastFailed: (group ? groupState(c, c.groupJobs(group)) : newest?.status) === "failed",
    },
    workers,
    jobs,
    models: loaded.length ? `${loaded.map((s) => `${s.models.find((x) => x.loaded)!.id} on ${s.owner}`).join(", ")}` : "no local model loaded",
  };
}

/** Whether a job's origin ("host@address") is the client's machine. */
export function sameMachine(origin: string | undefined, client: { host: string; addr: string }): boolean {
  if (!origin) return false;
  const at = origin.lastIndexOf("@");
  const host = origin.slice(0, at);
  const addr = origin.slice(at + 1);
  if (host && client.host) return host === client.host;
  return !!addr && addr === client.addr;
}

export class EventHub {
  private clients = new Set<{ ws: WebSocket; host: string; addr: string; unanswered: number }>();
  private timer?: NodeJS.Timeout;
  private ping: NodeJS.Timeout;

  constructor(private c: Coordinator, pingMs = PING_MS) {
    const later = () => {
      if (!this.clients.size || this.timer) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        c.guarded("telling the icons", () => this.broadcast());
      }, COALESCE_MS);
      this.timer.unref();
    };
    c.changes.on("job", later);
    c.changes.on("workers", later);
    c.changes.on("finished", (id: string) => this.finished(id));
    this.ping = setInterval(() => {
      // A ping for clients that watch pongs, and a tiny frame for those that can't see them (GJS): either way, a
      // client that hears nothing for 35 s knows the link is gone.
      for (const k of this.clients) {
        // One that stopped reading would be sent to for ever, all of it kept in memory: it can connect again.
        if (++k.unanswered > 3 || k.ws.bufferedAmount > MAX_WAITING) {
          k.ws.terminate();
          continue;
        }
        try {
          k.ws.ping();
          if (k.ws.readyState === 1) k.ws.send('{"type":"tick"}');
        } catch {}
      }
    }, pingMs);
    this.ping.unref();
  }

  get size() {
    return this.clients.size;
  }

  /** A new client: hello (who it is to the coordinator), then the state at once. */
  add(ws: WebSocket, req: http.IncomingMessage, who: { name: string; scopes: readonly string[] } | undefined) {
    const url = new URL(req.url ?? "/", "http://x");
    const h = (url.searchParams.get("host") ?? "").toLowerCase().replace(/\.local$/, "");
    const k = { ws, host: /^[a-z0-9][a-z0-9.-]{0,62}$/.test(h) ? h : "", addr: (req.socket.remoteAddress ?? "").replace(/^::ffff:/, ""), unanswered: 0 };
    this.clients.add(k);
    ws.on("close", () => this.clients.delete(k));
    ws.on("error", () => this.clients.delete(k));
    // Clients send nothing but pings of their own; anything else is ignored.
    ws.on("message", () => {});
    ws.on("pong", () => (k.unanswered = 0));
    const b = buildInfo();
    this.send(k, { type: "hello", protocol: EVENTS_PROTOCOL, coordinator: { version: b.version, commit: b.commit }, you: { host: k.host, addr: k.addr, name: who?.name ?? null, scopes: who?.scopes ?? [] } });
    try {
      this.send(k, { type: "state", at: Date.now(), ...poolState(this.c) });
    } catch (e) {
      ws.terminate(); // (the database can't be read: it connects again)
      throw e;
    }
    // This client may have seen a newer state than the last one pushed to all: the next push goes out even if it equals that.
    this.lastState = "";
  }

  private send(k: { ws: WebSocket }, m: unknown) {
    try {
      if (k.ws.readyState === 1) k.ws.send(JSON.stringify(m));
    } catch {}
  }

  /** The last state pushed to everyone: a heartbeat that changed nothing shown sends nothing (quiet when idle). */
  private lastState = "";

  private broadcast() {
    if (!this.clients.size) return;
    const body = JSON.stringify(poolState(this.c));
    if (body === this.lastState) return;
    this.lastState = body;
    const m = `{"type":"state","at":${Date.now()},${body.slice(1)}`;
    for (const k of this.clients) {
      try {
        if (k.ws.readyState === 1) k.ws.send(m);
      } catch {}
    }
  }

  /** Groups already announced (one "finished" per group, when its last job ends). */
  private groupsSent = new Set<string>();

  private finished(id: string) {
    if (!this.clients.size) return;
    const j = this.c.getJob(id);
    if (!j) return;
    const line = jobLine(this.c, j);
    if (j.groupId) {
      // An all-OS run, pieces or a pipeline: one message for the whole group once nothing of it is left to run,
      // with the group's verdict ("maison node/test fails on windows; passes on linux, macos").
      if (this.groupsSent.has(j.groupId)) return;
      // Asked first: the view of a group of thousands of pieces is far too slow to make for each piece that ends.
      if (this.c.db.prepare("SELECT 1 FROM jobs WHERE group_id=? AND status IN ('queued','running') LIMIT 1").get(j.groupId)) return;
      const state = groupState(this.c, this.c.groupJobs(j.groupId));
      if (state === "running") return;
      const g = groupView(this.c, j.groupId) as { text?: string; headline?: string } | undefined;
      if (!g) return;
      this.groupsSent.add(j.groupId);
      if (this.groupsSent.size > 500) this.groupsSent.delete(this.groupsSent.values().next().value!);
      const status = state === "error" ? "failed" : state;
      const head = g.headline ?? (String(g.text ?? "").split("\n")[0].replace(/^[a-z]+:\s*/, "") || headline(line));
      const msg = { type: "finished", job: { ...line, status }, group: j.groupId, path: `/groups/${encodeURIComponent(j.groupId)}`, headline: head };
      for (const k of this.clients) this.send(k, { ...msg, mine: sameMachine(j.origin, k) });
      return;
    }
    for (const k of this.clients) this.send(k, { type: "finished", job: line, path: `/jobs/${encodeURIComponent(j.id)}`, headline: headline(line), mine: sameMachine(j.origin, k) && !j.plugin?.stage });
  }

  close() {
    clearInterval(this.ping);
    if (this.timer) clearTimeout(this.timer);
    for (const k of this.clients) k.ws.close(1001, "coordinator stopping");
  }
}
