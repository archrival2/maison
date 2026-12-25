// An OpenAI-compatible gateway at /v1 in front of the workers' local model servers.
// Routes by model name to a server pinned to that model (primary first, the next one when a server fails before
// the first byte), streams SSE through unbuffered, limits concurrent requests per server (summaries included), and
// never asks a server for a model it doesn't have loaded: that would make it reload (18-220 s for everyone).
import crypto from "node:crypto";
import type http from "node:http";
import { once } from "node:events";
import type { ServerView, Target } from "./models.js";
import { modelName } from "./summary.js";
import type { UpResponse } from "./upstream.js";
import { ResponseStore, ResponsesStream, MessagesStream, chatToMessage, chatToResponse, messagesToChat, responsesToChat, sseData, anthropicError, TranslateError } from "./translate.js";

export const RELOAD_WARNING = "Loading a different model makes that server reload, which takes 18-220 s and interrupts everyone using it, so Maison never asks for one that isn't loaded.";

/** An OpenAI-style error body. */
export const oaiError = (message: string, type: string, code: string) => ({ error: { message, type, code, param: null } });

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
    readonly retryAfterSec?: number,
  ) {
    super(message);
  }
  body() {
    return oaiError(this.message, this.status === 503 ? "service_unavailable" : this.status >= 500 ? "upstream_error" : "invalid_request_error", this.code);
  }
}

/** An answer that broke off, although its connection ended well. */
class AnswerError extends Error {}

/** Whether every one of these servers says that its model sees pictures. */
const seesPictures = (targets: Target[]) => targets.every((t) => t.info.vision === true);

/** At most `max` requests at a time; others wait up to their own deadline, in order. */
export class Limiter {
  active = 0;
  private waiting: { resolve: () => void; timer: NodeJS.Timeout }[] = [];

  constructor(public max: number) {}

  /** Resolves with a release function; rejects with "busy" after waitMs. */
  acquire(waitMs: number): Promise<() => void> {
    const release = () => {
      this.active--;
      const next = this.waiting.shift();
      if (next) {
        clearTimeout(next.timer);
        this.active++;
        next.resolve();
      }
    };
    const once = () => {
      let done = false;
      return () => {
        if (!done) {
          done = true;
          release();
        }
      };
    };
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve(once());
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve: () => resolve(once()),
        timer: setTimeout(() => {
          this.waiting = this.waiting.filter((e) => e !== entry);
          reject(new Error("busy"));
        }, waitMs),
      };
      this.waiting.push(entry);
    });
  }

  get queued() {
    return this.waiting.length;
  }
}

export interface GatewayHost {
  /** Models that may take a request now (exposed; loaded, or loading allowed), loaded first. */
  llmTargets(kind?: "chat" | "embeddings"): Target[];
  /** Every server in the pool, exposed or not (to say why a model can't be used). */
  llmServers(): ServerView[];
  /** Skip a machine whose server failed recently (shared with summaries). */
  llmBackedOff(workerId: string): { why: string } | undefined;
  llmFailed(workerId: string, why: string): void;
  llmOk(workerId: string): void;
  /** Optional request fields a server refused before (dropped from then on). */
  refusedParams(serverKey: string): Set<string>;
  refuseParam(serverKey: string, param: string): void;
}

/** A finished answer as an UpResponse (after the body was read to look at a refusal). */
const fromText = (status: number, contentType: string | undefined, text: string): UpResponse => ({
  status,
  contentType,
  body: (async function* () {
    yield Buffer.from(text);
  })(),
  text: async () => text,
});

/**
 * Send a request to one server with its portable parameters: fields it refused before are left out; a 400 that names
 * one of the optional fields gets that field dropped, the request retried once, and the refusal remembered.
 */
export async function sendPortable(host: Pick<GatewayHost, "refusedParams" | "refuseParam">, t: Target, path: string, body: Record<string, unknown>, signal: AbortSignal): Promise<UpResponse> {
  const b: Record<string, unknown> = { ...body, model: t.model };
  for (const p of host.refusedParams(t.key)) delete b[p];
  const r = await t.up.request(path, JSON.stringify(b), signal);
  if (r.status !== 400) return r;
  const text = await r.text();
  const p = t.optionalParams.find((x) => x in b && text.includes(x));
  if (!p) return fromText(r.status, r.contentType, text);
  host.refuseParam(t.key, p);
  delete b[p];
  return t.up.request(path, JSON.stringify(b), signal);
}

const PATIENCE_MS = 600_000;

export interface GatewayOpts {
  /** Concurrent requests per server (default 2; 1 = summaries never compete with interactive use). */
  concurrency?: number;
  /** How long a request may wait for a free slot before 503 + Retry-After (default 10 s). */
  queueMs?: number;
  /** Until the first word of a stream: a long prompt on a small machine takes minutes (default 10 min). */
  firstByteMs?: number;
  /** For a whole answer that isn't streamed: many servers send nothing before it is ready (default 10 min). */
  answerMs?: number;
  /** Silence in the middle of a stream. */
  idleMs?: number;
}

export interface AskState {
  id: string;
  status: "running" | "done" | "failed";
  model?: string;
  workerId?: string;
  text?: string;
  error?: string;
  createdAt: number;
  finishedAt?: number;
  waiters: Set<() => void>;
}

/**
 * How one request goes upstream: the path and body sent to the server, and for a translated API (Responses,
 * Messages) how the answer comes back. Without finish/stream the server's answer is passed through as it is.
 */
export interface Shape {
  path: "/chat/completions" | "/completions" | "/embeddings";
  body: any;
  finish?(status: number, text: string, t: Target): { status: number; contentType: string; body: string };
  stream?(t: Target): { start(): string; chunk(c: any): string; end(error?: string): string };
}

export class Gateway {
  private limiters = new Map<string, Limiter>();
  private asks = new Map<string, AskState>();
  readonly responses = new ResponseStore();

  constructor(
    private host: GatewayHost,
    private opts: GatewayOpts = {},
  ) {}

  limiter(workerId: string): Limiter {
    let l = this.limiters.get(workerId);
    if (!l) this.limiters.set(workerId, (l = new Limiter(this.opts.concurrency ?? 2)));
    return l;
  }

  /** Requests in flight on a worker's model server (for the scheduler and the dashboard). */
  inFlight(workerId: string): number {
    return this.limiters.get(workerId)?.active ?? 0;
  }

  /** The models that may take requests, with the servers each is on (OpenAI /v1/models shape, plus Maison's fields). */
  models() {
    const by = new Map<string, Target[]>();
    for (const t of this.host.llmTargets()) by.set(t.model, [...(by.get(t.model) ?? []), t]);
    return [...by.entries()].map(([id, ts]) => {
      const i = ts[0].info;
      return {
        id,
        object: "model" as const,
        created: 0,
        owned_by: "maison",
        name: modelName(id),
        servers: [...new Set(ts.map((t) => t.workerId))],
        engines: [...new Set(ts.map((t) => t.engine))],
        loaded: ts.some((t) => t.loaded),
        ...(i.contextLength ? { context_length: i.contextLength } : {}),
        capabilities: { tools: !!i.tools, vision: !!i.vision, embeddings: false },
      };
    });
  }

  /** Embedding models that may take requests (listed in /v1/models too). */
  embeddingModels() {
    const by = new Map<string, Target[]>();
    for (const t of this.host.llmTargets("embeddings")) by.set(t.model, [...(by.get(t.model) ?? []), t]);
    return [...by.entries()].map(([id, ts]) => ({ id, object: "model" as const, created: 0, owned_by: "maison", name: modelName(id), servers: [...new Set(ts.map((t) => t.workerId))], engines: [...new Set(ts.map((t) => t.engine))], loaded: ts.some((t) => t.loaded), capabilities: { tools: false, vision: false, embeddings: true } }));
  }

  /** Servers for an embeddings request: the named embedding model, or the first loaded one. */
  routeEmbeddings(model: unknown): Target[] {
    const all = this.host.llmTargets("embeddings");
    const want = typeof model === "string" && model.trim() ? model.trim() : undefined;
    const match = all.filter((t) => (want ? t.model === want || modelName(t.model) === want : t.loaded));
    if (match.length) return [...match.filter((t) => !this.host.llmBackedOff(t.workerId)), ...match.filter((t) => this.host.llmBackedOff(t.workerId))];
    const have = all.map((t) => `${t.model} (on ${t.workerId})`).join("; ") || "none";
    if (!all.length) throw new GatewayError(503, "No embedding model is available: no exposed model server in the Maison pool has one loaded now. Maison never makes a server load a model.", "no_local_model", 30);
    throw new GatewayError(404, `Embedding model '${want}' is not loaded on any exposed Maison server. Loaded embedding models: ${have}. ${RELOAD_WARNING}`, "model_not_found");
  }

  /**
   * Servers to try for `model`: its id, its short name ("Qwen4-35B-A3B-...-IQ4_XS"), optionally "@worker" to pick
   * one. Healthy ones first, loaded before loadable. No model given: the first loaded one.
   */
  route(model: unknown): Target[] {
    const all = this.host.llmTargets();
    let want = typeof model === "string" && model.trim() ? model.trim() : undefined;
    let worker: string | undefined;
    const at = want?.lastIndexOf("@") ?? -1;
    if (want && at > 0) {
      worker = want.slice(at + 1);
      want = want.slice(0, at);
    }
    const named = (id: string) => !want || id === want || modelName(id) === want;
    const match = all.filter((t) => named(t.model) && (!worker || t.workerId === worker) && (want || t.loaded));
    if (!match.length) {
      // Say why: listed but not loaded (never load), on a server not exposed, or nowhere.
      const servers = this.host.llmServers().filter((s) => s.online && (!worker || s.owner === worker));
      const listed = want ? servers.filter((s) => s.models.some((m) => named(m.id))) : [];
      const loaded = this.models().map((m) => `${m.id} (on ${m.servers.join(", ")})`).join("; ") || "none";
      if (listed.some((s) => s.exposed))
        throw new GatewayError(404, `Model '${want}' is listed on ${listed.filter((s) => s.exposed).map((s) => s.key).join(", ")} but not loaded there. ${RELOAD_WARNING} (A server may load on request only if the owner allows it: models.allowLoading.) Loaded now: ${loaded}.`, "model_not_loaded");
      if (listed.length)
        throw new GatewayError(404, `Model '${want}' is on ${listed.map((s) => s.key).join(", ")}, which the owner hasn't exposed (models.expose in coordinator.json).`, "model_not_exposed");
      if (!all.length || !want) throw new GatewayError(503, "No local model is available: no exposed model server in the Maison pool has a model loaded now. Maison never makes a server load a model (that can take the whole GPU); load it in the server first.", "no_local_model", 30);
      throw new GatewayError(404, `Model '${want}'${worker ? ` on ${worker}` : ""} is not on any Maison server. Loaded: ${loaded}.`, "model_not_found");
    }
    return [...match.filter((t) => !this.host.llmBackedOff(t.workerId)), ...match.filter((t) => this.host.llmBackedOff(t.workerId))];
  }

  /** POST /v1/chat/completions (or /v1/completions): proxy to the first server that answers. */
  async proxy(path: "/chat/completions" | "/completions", body: any, req: http.IncomingMessage, res: http.ServerResponse) {
    return this.forward({ path, body }, this.route(body?.model), req, res);
  }

  /**
   * POST /v1/embeddings: to a server with an embedding model loaded. Asked for base64 (the OpenAI client's default),
   * the server is asked for plain numbers, which not every engine can turn into base64, and Maison encodes them.
   */
  async embeddings(body: any, req: http.IncomingMessage, res: http.ServerResponse) {
    const b64 = body?.encoding_format === "base64";
    const up = { ...body };
    delete up.encoding_format;
    return this.forward(
      {
        path: "/embeddings",
        body: up,
        finish: (status, text) => {
          if (status !== 200 || !b64) return { status, contentType: "application/json", body: text };
          const j = JSON.parse(text);
          for (const d of j.data ?? []) if (Array.isArray(d.embedding)) d.embedding = Buffer.from(new Float32Array(d.embedding).buffer).toString("base64");
          return { status, contentType: "application/json", body: JSON.stringify(j) };
        },
      },
      this.routeEmbeddings(body?.model),
      req,
      res,
    );
  }

  /**
   * POST /v1/responses, translated to chat completions (every engine, so a stored conversation continues whichever
   * server answers): stored with store (the default), continued with previous_response_id.
   */
  async responsesApi(body: any, req: http.IncomingMessage, res: http.ServerResponse) {
    let prior;
    if (body?.previous_response_id !== undefined && body.previous_response_id !== null) {
      prior = this.responses.get(String(body.previous_response_id));
      if (!prior) throw new GatewayError(404, `Previous response with id '${body.previous_response_id}' not found (Maison keeps stored responses for a day, in memory).`, "previous_response_not_found");
    }
    const targets = this.route(body?.model);
    let plan;
    try {
      plan = responsesToChat(body, prior, seesPictures(targets));
    } catch (e) {
      if (e instanceof TranslateError) throw new GatewayError(e.status, e.message, e.code);
      throw e;
    }
    const keep = body?.store !== false;
    return this.forward(
      {
        path: "/chat/completions",
        body: plan.chat,
        finish: (status, text, t) => {
          if (status !== 200) return { status, contentType: "application/json", body: text };
          const r = chatToResponse(JSON.parse(text), plan, t.model);
          if (keep) this.responses.put(r.id, plan.items, r);
          return { status, contentType: "application/json", body: JSON.stringify(r) };
        },
        stream: (t) => {
          const s = new ResponsesStream(plan, t.model);
          return {
            start: () => s.start(),
            chunk: (c) => s.chunk(c),
            end: (error) => {
              const r = s.end(error);
              if (keep && r.response && !error) this.responses.put(r.response.id, plan.items, r.response);
              return r.text;
            },
          };
        },
      },
      targets,
      req,
      res,
    );
  }

  /** POST /v1/messages (Anthropic), translated to chat completions. */
  async messagesApi(body: any, req: http.IncomingMessage, res: http.ServerResponse) {
    const targets = this.route(body?.model);
    let plan;
    try {
      plan = messagesToChat(body, seesPictures(targets));
    } catch (e) {
      if (e instanceof TranslateError) throw new GatewayError(e.status, e.message, e.code);
      throw e;
    }
    return this.forward(
      {
        path: "/chat/completions",
        body: plan.chat,
        finish: (status, text, t) => {
          if (status !== 200) {
            let msg = text;
            try {
              msg = JSON.parse(text)?.error?.message ?? text;
            } catch {}
            return { status, contentType: "application/json", body: JSON.stringify(anthropicError(status, msg)) };
          }
          return { status, contentType: "application/json", body: JSON.stringify(chatToMessage(JSON.parse(text), t.model)) };
        },
        stream: (t) => new MessagesStream(t.model),
      },
      targets,
      req,
      res,
    );
  }

  /** Send to the first of `targets` that answers; pass the answer through, or translate it with the shape's own. */
  async forward(shape: Shape, targets: Target[], req: http.IncomingMessage, res: http.ServerResponse) {
    const { path, body } = shape;
    const stream = body?.stream === true;
    const firstMs = this.opts.firstByteMs ?? PATIENCE_MS;
    const client = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) client.abort();
    });
    const errors: string[] = [];
    let busy = 0;
    for (const t of targets) {
      if (client.signal.aborted) return;
      let release: () => void;
      try {
        release = await this.limiter(t.workerId).acquire(this.opts.queueMs ?? 10_000);
      } catch {
        busy++;
        errors.push(`${t.workerId} busy`);
        continue;
      }
      // Gone while it waited: its answer would keep the model busy for nobody.
      if (client.signal.aborted) return release();
      const ac = new AbortController();
      const abort = () => ac.abort();
      // A client that gave up on a server that said nothing for long: slow or hung, the next request tries another first.
      const asked = Date.now();
      let silent = stream;
      const left = () => silent && Date.now() - asked > (this.opts.idleMs ?? 90_000) && this.host.llmFailed(t.workerId, "did not answer before the client gave up");
      client.signal.addEventListener("abort", abort);
      const first = setTimeout(() => ac.abort(new Error("no response")), stream ? firstMs : (this.opts.answerMs ?? PATIENCE_MS));
      try {
        const up = await sendPortable(this.host, t, path, body, ac.signal);
        if (up.status >= 500) {
          const why = `HTTP ${up.status}`;
          errors.push(`${t.workerId} ${why}`);
          this.host.llmFailed(t.workerId, why);
          await up.text().catch(() => {});
          continue;
        }
        if (!stream || up.status !== 200) {
          // Not streamed: read it all first, so a failure here can still go to the next server.
          const text = await up.text();
          clearTimeout(first);
          let out = { status: up.status, contentType: up.contentType ?? "application/json", body: text };
          if (shape.finish)
            try {
              out = shape.finish(up.status, text, t);
            } catch {
              // A 200 that isn't a chat completion: say so in the client's API, not as a crash.
              out = shape.finish(502, JSON.stringify(oaiError(`The model server on ${t.workerId} sent an answer that isn't a chat completion.`, "upstream_error", "bad_upstream_answer")), t);
            }
          res.writeHead(out.status, { "content-type": out.contentType, "x-maison-server": t.workerId });
          res.end(out.body);
          if (up.status === 200) this.host.llmOk(t.workerId);
          return;
        }
        // Streamed: from the first byte on, the client has it; pass every chunk through as it comes, no faster than
        // the client reads (so a slow client slows the server's stream instead of filling memory).
        clearTimeout(first);
        req.socket.setNoDelay(true);
        res.writeHead(200, { "content-type": up.contentType ?? "text/event-stream", "cache-control": "no-cache", "x-maison-server": t.workerId });
        res.flushHeaders();
        let idle: NodeJS.Timeout | undefined;
        const arm = (ms = this.opts.idleMs ?? 90_000) => {
          clearTimeout(idle);
          idle = setTimeout(() => ac.abort(new Error("stream stalled")), ms);
        };
        let unread = false;
        const write = async (s: string | Uint8Array) => {
          if (!s.length || res.write(s)) return;
          unread = true;
          await once(res, "drain", { signal: AbortSignal.any([client.signal, ac.signal]) });
          unread = false;
        };
        const tr = shape.stream?.(t);
        arm(firstMs); // some servers answer at once and then read the prompt
        try {
          if (tr) {
            await write(tr.start());
            const watched = (async function* () {
              for await (const v of up.body) {
                silent = false;
                arm();
                yield v;
              }
            })();
            let ended = false;
            for await (const c of sseData(watched)) {
              if (c?.error) throw new AnswerError(`reported an error (${String(c.error.message ?? JSON.stringify(c.error)).slice(0, 300)})`);
              ended ||= c === "[DONE]" || !!c?.choices?.[0]?.finish_reason;
              await write(tr.chunk(c));
            }
            if (!ended) throw new AnswerError("stopped sending");
            await write(tr.end());
          } else
            for await (const value of up.body) {
              silent = false;
              arm();
              await write(value);
            }
          this.host.llmOk(t.workerId);
        } catch (e: any) {
          if (client.signal.aborted) return void left();
          // The client stopped reading: cut off, so that others can use the server, which did nothing wrong.
          if (unread) return void res.destroy();
          // Mid-stream: tell the client in the stream (OpenAI clients raise on an "error" event) and end it.
          const why = e instanceof AnswerError ? e.message : e?.message === "stream stalled" || ac.signal.reason?.message === "stream stalled" ? "stopped sending" : "dropped the connection";
          this.host.llmFailed(t.workerId, why);
          const msg = `The model server on ${t.workerId} ${why} in the middle of the answer.`;
          res.write(tr ? tr.end(msg) : `data: ${JSON.stringify(oaiError(msg, "upstream_error", "upstream_disconnected"))}\n\n`);
        } finally {
          clearTimeout(idle);
        }
        res.end();
        return;
      } catch (e: any) {
        if (client.signal.aborted) return void left();
        const why = ac.signal.reason?.message === "no response" ? "did not respond" : `unreachable (${e?.cause?.code ?? e?.cause?.errors?.[0]?.code ?? e?.code ?? e?.message})`;
        errors.push(`${t.workerId} ${why}`);
        this.host.llmFailed(t.workerId, why);
      } finally {
        clearTimeout(first);
        client.signal.removeEventListener("abort", abort);
        release();
      }
    }
    if (busy === targets.length) throw new GatewayError(503, `All servers for this model are busy (${errors.join("; ")}). Try again shortly.`, "backend_busy", 5);
    throw new GatewayError(502, `No model server answered: ${errors.join("; ")}.`, "upstream_unavailable");
  }

  /** One non-streamed completion through the same routing and limits (for ask_local_model). */
  async complete(prompt: string, model?: string, maxTokens = 1024): Promise<{ text: string; model: string; workerId: string }> {
    const errors: string[] = [];
    for (const t of this.route(model)) {
      let release: () => void;
      try {
        release = await this.limiter(t.workerId).acquire(60_000);
      } catch {
        errors.push(`${t.workerId} busy`);
        continue;
      }
      const signal = AbortSignal.timeout(PATIENCE_MS);
      try {
        const r = await sendPortable(this.host, t, "/chat/completions", { messages: [{ role: "user", content: prompt }], max_tokens: maxTokens, stream: false }, signal);
        const body = await r.text();
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        const j = JSON.parse(body) as { choices?: { message?: { content?: unknown } }[] };
        const text = j.choices?.[0]?.message?.content;
        if (typeof text !== "string") throw new Error("empty reply");
        this.host.llmOk(t.workerId);
        return { text: text.replace(/<think>[\s\S]*?<\/think>/g, "").trim(), model: t.model, workerId: t.workerId };
      } catch (e: any) {
        const why = signal.aborted ? "timed out" : `failed (${e?.cause?.code ?? e?.message})`;
        errors.push(`${t.workerId} ${why}`);
        this.host.llmFailed(t.workerId, why);
      } finally {
        release();
      }
    }
    throw new Error(`no model server answered: ${errors.join("; ")}`);
  }

  /** ask_local_model: start a request, return its id at once. */
  ask(prompt: string, model?: string, maxTokens?: number): AskState {
    this.route(model); // no model at all / not loaded: throws now, before an id is handed out
    const a: AskState = { id: "q-" + crypto.randomBytes(5).toString("hex"), status: "running", createdAt: Date.now(), waiters: new Set() };
    this.asks.set(a.id, a);
    for (const [id, old] of this.asks) if (old.finishedAt && Date.now() - old.finishedAt > 3600_000) this.asks.delete(id);
    void this.complete(prompt, model, maxTokens).then(
      (r) => Object.assign(a, { status: "done", text: r.text, model: r.model, workerId: r.workerId }),
      (e) => Object.assign(a, { status: "failed", error: String(e?.message ?? e) }),
    ).finally(() => {
      a.finishedAt = Date.now();
      for (const w of a.waiters) w();
    });
    return a;
  }

  /** The request, after waiting up to waitSec for it to finish. */
  async answer(id: string, waitSec = 0): Promise<AskState | undefined> {
    const a = this.asks.get(id);
    if (!a || a.status !== "running" || waitSec <= 0) return a;
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, waitSec * 1000);
      function done() {
        clearTimeout(t);
        a!.waiters.delete(done);
        resolve();
      }
      a.waiters.add(done);
    });
    return a;
  }
}
