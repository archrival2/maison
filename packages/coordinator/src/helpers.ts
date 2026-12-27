import crypto from "node:crypto";
import type { WebSocket } from "ws";
import { ago, buildInfo, type AppResult, C2H, H2C, HELPER_PROTOCOL, helperName, type ToolInstall, type AgentSession, type HelperFeatureView, type HelperServiceState, type MEvent, type MSessionState, type SessionMessage } from "@maison/shared";
import { log } from "./log.js";
import { seesMessages, type Actor } from "./msessions.js";

/**
 * The per-user helpers: one socket each, with its own key (scope `helper`). The coordinator never trusts a
 * helper for anything but what it reports about itself, and asks it only to start, stop or report the services its
 * user allowed in helper.json. Features that need a helper ask `whyUnavailable` for the words to show when there is
 * none: not installed, stopped, its key revoked, or the feature turned off.
 */
export interface LiveHelper {
  helperId: string;
  machine: string;
  hostname: string;
  user: string;
  os: string;
  version: string;
  commit: string;
  /** It can be asked to restart. */
  restarts: boolean;
  address: string;
  keyName: string;
  connectedAt: number;
  lastSeen: number;
  features: HelperFeatureView[];
  services: HelperServiceState[];
  /** Agent sessions its user shares. */
  sessions: AgentSession[];
  sessionsAt?: number;
  /** The agents its user lets Maison start here, and why the others can't be. */
  startable?: { agents: { agent: string; version: string }[]; notes: { agent: string; why: string }[]; withoutAuth?: boolean; projects?: string[] };
  ws: WebSocket;
}

type Pending = { resolve: (r: HelperResult) => void; timer: NodeJS.Timeout; ws: WebSocket };
export type HelperResult = { ok: boolean; error?: string; service?: HelperServiceState; messages?: SessionMessage[]; next?: number; session?: AgentSession; msession?: MSessionState; text?: string; app?: AppResult; notNow?: boolean };
export type MSessionAction = "msession.start" | "msession.send" | "msession.approve" | "msession.stop" | "msession.interrupt" | "msession.diff" | "msession.check";
export type SessionRow = AgentSession & { machine: string; helperId: string; user: string };

/** How long a helper that went away is remembered, to say why its features are unavailable. */
const GONE_MS = 7 * 24 * 3600_000;

export class Helpers {
  private live = new Map<string, LiveHelper>();
  private gone = new Map<string, { helperId: string; machine: string; at: number; why: string }>();
  private pending = new Map<string, Pending>();
  /** Called when a helper connects, changes its services, or goes (used to re-check image servers). */
  onChange?: (machine: string) => void;
  /** Whether the coordinator asks every caller for a key; told to each helper. */
  requireAuth = true;
  /** A managed session's news from its helper. */
  onMsession?: (machine: string, s: MSessionState, events: MEvent[], helperId?: string) => void;
  /** An open app that isn't any more; a helper that went away. */
  onApp?: (machine: string, helperId: string, m: H2C & { type: "app" }) => void;
  onGone?: (machine: string, helperId: string, why: string) => void;
  /** A helper connected: the managed sessions it has. */
  onMsessions?: (machine: string, helperId: string, ids: string[]) => void;

  /** A new helper socket, already authenticated. */
  attach(ws: WebSocket, address: string, keyName: string, claim?: (helperId: string, machine: string) => string | undefined) {
    let id: string | undefined;
    let alive = true;
    ws.on("pong", () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 20_000).unref();
    ws.on("message", (raw) => {
      // What one message sets off (a note in the database, a file) ends neither the connection nor the coordinator.
      alive = true; // (its answer to a ping can wait behind long news)
      try {
        onMessage(raw);
      } catch (e: any) {
        log.warn(`a message from helper ${id ?? address} failed: ${e.message}`);
      }
    });
    const onMessage = (raw: WebSocket.RawData) => {
      let msg: H2C;
      try {
        msg = H2C.parse(JSON.parse(raw.toString()));
      } catch (e: any) {
        return log.warn(`bad message from helper ${id ?? address}: ${String(e.message).slice(0, 200)}`);
      }
      if (msg.type === "hello") {
        if (msg.protocol !== HELPER_PROTOCOL) {
          log.warn(`helper ${msg.helperId} speaks protocol ${msg.protocol}; this coordinator speaks ${HELPER_PROTOCOL}`);
          return ws.close(4001, "protocol mismatch");
        }
        if (!helperName(msg.helperId) || !helperName(msg.machine)) return ws.close(4002, "bad helper id or machine name");
        // A helper's key serves one helper on one machine: another's would get its agents and screenshots.
        const why = claim?.(msg.helperId, msg.machine);
        if (why) {
          log.warn(`helper ${msg.helperId} on ${msg.machine} from ${address} refused: ${why}`);
          return ws.close(4005, "not this key's helper");
        }
        // By its machine too: a helper that picks the same name on another machine leaves this one connected.
        const key = `${msg.helperId}@${msg.machine}`;
        if (id && id !== key) this.live.delete(id);
        id = key;
        const prev = this.live.get(id);
        if (prev && prev.ws !== ws) prev.ws.close(4004, "replaced by a newer connection");
        // A hello again on the same connection (the helper reloaded helper.json) keeps what it already told us: until
        // its new agent check arrives, agents stay startable rather than "still checking".
        const same = prev && prev.ws === ws && prev.machine === msg.machine ? prev : undefined;
        const now = Date.now();
        this.live.set(id, {
          helperId: msg.helperId,
          machine: msg.machine,
          hostname: msg.hostname.slice(0, 64),
          user: msg.user.slice(0, 64),
          os: msg.os.slice(0, 64),
          version: msg.version.slice(0, 32),
          commit: msg.commit.slice(0, 40),
          restarts: !!msg.restarts,
          address,
          keyName,
          connectedAt: same?.connectedAt ?? now,
          lastSeen: now,
          features: msg.features.slice(0, 16),
          services: msg.services.slice(0, 64),
          sessions: same?.sessions ?? [],
          ...(same?.sessionsAt !== undefined ? { sessionsAt: same.sessionsAt } : {}),
          ...(same?.startable ? { startable: same.startable } : {}),
          ws,
        });
        this.gone.delete(msg.machine);
        if (same) log.info(`helper ${id} sent its settings again`);
        else log.info(`helper ${id} (${msg.user}, ${msg.commit}) connected from ${address}`);
        ws.send(JSON.stringify({ type: "welcome", coordinatorVersion: `${buildInfo().version}+${buildInfo().commit}`, requireAuth: this.requireAuth } satisfies C2H));
        this.onChange?.(msg.machine);
        if (msg.msessions) this.onMsessions?.(msg.machine, msg.helperId, msg.msessions);
        return;
      }
      const h = id ? this.live.get(id) : undefined;
      if (!h || h.ws !== ws) return ws.close(4002, "hello first");
      h.lastSeen = Date.now();
      if (msg.type === "sessions") {
        h.sessions = msg.sessions;
        h.sessionsAt = Date.now();
      } else if (msg.type === "msession") {
        this.onMsession?.(h.machine, msg.session, msg.events, h.helperId);
      } else if (msg.type === "startable") {
        h.startable = msg.startable;
      } else if (msg.type === "app") {
        this.onApp?.(h.machine, h.helperId, msg);
      } else if (msg.type === "services") {
        h.services = msg.services.slice(0, 64);
        this.onChange?.(h.machine);
      } else if (msg.type === "features") {
        h.features = msg.features.slice(0, 32);
        this.onChange?.(h.machine);
      } else if (msg.type === "result") {
        const p = this.pending.get(msg.id);
        if (!p || p.ws !== ws) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.service) h.services = [...h.services.filter((s) => s.name !== msg.service!.name), msg.service];
        p.resolve({ ok: msg.ok, error: msg.error, service: msg.service, messages: msg.messages, next: msg.next, session: msg.session, msession: msg.msession, text: msg.text, app: msg.app, notNow: msg.notNow });
      }
    };
    ws.on("close", (code, reason) => {
      clearInterval(ping);
      const why = code === 4003 ? "its key was revoked" : code === 4004 ? "replaced" : `disconnected${reason.length ? ` (${reason.toString().slice(0, 80)})` : ""}`;
      for (const [rid, p] of this.pending)
        if (p.ws === ws) {
          this.pending.delete(rid);
          clearTimeout(p.timer);
          p.resolve({ ok: false, error: `the helper ${id} went away (${why})` });
        }
      const h = id ? this.live.get(id) : undefined;
      if (!h || h.ws !== ws) return;
      this.live.delete(id!);
      this.gone.set(h.machine, { helperId: h.helperId, machine: h.machine, at: Date.now(), why });
      log.info(`helper ${h.helperId} on ${h.machine}: ${why}`);
      this.onGone?.(h.machine, h.helperId, why);
      this.onChange?.(h.machine);
    });
    ws.on("error", (e) => log.warn(`helper socket ${id ?? address}: ${e.message}`));
  }

  /** The helper serving `machine` (a worker id). Never by a helper's id: its user picks that, another machine's name included. */
  find(machine: string, helperId?: string): LiveHelper | undefined {
    return [...this.live.values()].find((h) => h.machine === machine && (!helperId || h.helperId === helperId));
  }

  /**
   * Why `feature` (and, for services, the service `item`) can't be used on `machine` right now, in words; undefined
   * when it can.
   */
  whyUnavailable(machine: string, feature: string, item?: string, helperId?: string): string | undefined {
    const h = this.find(machine, helperId);
    if (!h) {
      const g = this.gone.get(machine);
      if (g && Date.now() - g.at < GONE_MS) return `the helper on ${machine} is not connected: ${g.why} ${ago(g.at)}`;
      return `no helper is running on ${machine} (not installed, or stopped). To turn it on, open Maison there and choose Extras`;
    }
    const f = h.features.find((x) => x.name === feature);
    if (!f || !f.built) return `the helper on ${machine} (${h.commit}) can't do ${feature} yet`;
    if (!f.enabled) return `${feature} is turned off in the helper's settings on ${machine} (features.${feature}.enabled in helper.json). To turn it on, open Maison there and choose Extras`;
    if (item && !(f.items ?? []).includes(item)) return `the helper on ${machine} doesn't allow the ${feature} entry "${item}" (features.${feature}.allow in helper.json)`;
    return undefined;
  }

  /** Every shared agent session, newest first, filtered by agent, machine and state. */
  sessions(f: { agent?: string; machine?: string; state?: string } = {}, actor?: Actor): SessionRow[] {
    const out: SessionRow[] = [];
    for (const h of this.live.values())
      for (const s of h.sessions) {
        if (f.agent && s.agent !== f.agent) continue;
        if (f.machine && h.machine !== f.machine) continue;
        if (f.state && s.state !== f.state) continue;
        out.push({ ...s, ...(seesMessages(actor) ? {} : { title: undefined, last: [] }), machine: h.machine, helperId: h.helperId, user: h.user });
      }
    return out.sort((a, b) => b.lastActive - a.lastActive);
  }

  /** One session's messages from `after` on, read by its helper (following it). */
  readSession(machine: string, agent: string, id: string, after = 0): Promise<HelperResult> {
    const why = this.whyUnavailable(machine, "agentSessions");
    if (why) return Promise.resolve({ ok: false, error: why });
    return this.send(machine, { action: "session.read", name: `${agent}/${id}`, after }, 15_000);
  }

  /** Ask a helper to start, stop or report one of its allowed services. Resolves with its answer or the reason it can't. */
  request(machine: string, action: "service.start" | "service.stop" | "service.status", name: string, timeoutMs = 130_000): Promise<HelperResult> {
    const why = this.whyUnavailable(machine, "services", name);
    if (why) return Promise.resolve({ ok: false, error: why });
    return this.send(machine, { action, name }, timeoutMs);
  }

  /**
   * A tool the helper on `machine` provides (tool definitions with `helper`), as an install: while the helper is
   * connected, has the feature on and its self-test passed. Otherwise why not.
   */
  toolFor(machine: string, tool: string, feature: "screenshots" | "apps", o: { sent?: boolean } = {}): ToolInstall | { why: string } {
    // No helper at all: said the same way for every machine, so a refusal names them together.
    if (!this.find(machine) && !this.gone.has(machine)) return { why: "no helper is running there (not installed, or stopped)" };
    const why = this.whyUnavailable(machine, feature);
    if (why) return { why };
    const h = this.find(machine)!;
    const f = h.features.find((x) => x.name === feature)!;
    if (!f.probe) return { why: `the helper on ${machine} hasn't tested ${feature} yet` };
    if (!f.probe.ok) return { why: `the helper on ${machine} can't ${feature === "apps" ? "open" : "take"} ${feature}: ${f.probe.detail}` };
    if (o.sent && !f.sent) return { why: `the helper on ${machine} runs only programs inside its folders (${(f.folders ?? []).join(", ") || "none listed"}), not ones sent with a job (features.${feature}.sent in its helper.json${feature === "apps" ? "" : "; while this coordinator asks no one for a key, also allowWithoutAuth"})` };
    return { tool, name: `${tool}@${h.helperId}`, path: `helper:${feature}`, version: h.version, fingerprint: `${h.version}+${f.probe.how ?? h.os}`, caps: { [feature]: { ok: true, detail: f.probe.detail.slice(0, 300) } } };
  }

  /** Ask the helper on `machine` to start a program, take a picture of its window and stop it. */
  screenshot(machine: string, body: { program: string; args: string[]; manifest?: string; settleMs: number }, timeoutMs = 180_000): Promise<HelperResult> {
    const why = this.whyUnavailable(machine, "screenshots");
    if (why) return Promise.resolve({ ok: false, error: why });
    const f = this.find(machine)!.features.find((x) => x.name === "screenshots");
    if (body.manifest && !f?.sent) return Promise.resolve({ ok: false, error: `the helper on ${machine} runs only programs inside its folders (${(f?.folders ?? []).join(", ") || "none listed"}); programs sent with a job need features.screenshots.sent in its helper.json` });
    return this.send(machine, { action: "screenshot.take", name: body.program, body }, timeoutMs);
  }

  /** Ask the helper that has an app open, or is to open one. */
  app(machine: string, action: "app.open" | "app.steps" | "app.close", jobId: string, body: Record<string, unknown>, timeoutMs: number, helperId?: string): Promise<HelperResult> {
    return this.send(machine, { action, name: jobId, body }, timeoutMs, helperId);
  }

  /** Ask a helper to end, for its supervisor to start the version that is there now. */
  restart(machine: string): Promise<HelperResult> {
    return this.send(machine, { action: "restart", name: "helper" }, 10_000);
  }

  /** Ask a helper about one of its managed sessions (`helperId`: a machine has a helper for each of its users). */
  msession(machine: string, action: MSessionAction, id: string, body?: Record<string, unknown>, timeoutMs = 60_000, helperId?: string): Promise<HelperResult> {
    const why = this.whyUnavailable(machine, "agentStart", undefined, helperId);
    if (why) return Promise.resolve({ ok: false, error: why });
    return this.send(machine, { action, name: id, ...(body ? { body } : {}) }, timeoutMs, helperId);
  }

  /** Every connected helper with managed sessions on: its machine and what it can start. */
  starters() {
    return [...this.live.values()].map((h) => ({ machine: h.machine, user: h.user, why: this.whyUnavailable(h.machine, "agentStart"), folders: h.features.find((f) => f.name === "agentStart")?.folders ?? [], startable: h.startable }));
  }

  private send(machine: string, req: { action: "restart" | "service.start" | "service.stop" | "service.status" | "session.read" | "screenshot.take" | "app.open" | "app.steps" | "app.close" | MSessionAction; name: string; after?: number; body?: Record<string, unknown> }, timeoutMs: number, helperId?: string): Promise<HelperResult> {
    const h = this.find(machine, helperId)!;
    const id = "hr-" + crypto.randomBytes(5).toString("hex");
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: `the helper on ${machine} did not answer within ${Math.round(timeoutMs / 1000)} s` });
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, timer, ws: h.ws });
      h.ws.send(JSON.stringify({ type: "request", id, ...req } satisfies C2H));
    });
  }

  view() {
    const commit = buildInfo().commit;
    const now = Date.now();
    return {
      helpers: [...this.live.values()].map((h) => ({
        helperId: h.helperId,
        machine: h.machine,
        hostname: h.hostname,
        user: h.user,
        os: h.os,
        version: h.version,
        commit: h.commit,
        outOfDate: !!commit && commit !== "unknown" && h.commit !== commit,
        address: h.address,
        key: h.keyName,
        connectedAt: h.connectedAt,
        lastSeen: h.lastSeen,
        features: h.features,
        services: h.services,
      })),
      gone: [...this.gone.values()].filter((g) => now - g.at < GONE_MS && !this.find(g.machine)),
    };
  }

  close() {
    for (const h of this.live.values()) h.ws.terminate();
  }
}

