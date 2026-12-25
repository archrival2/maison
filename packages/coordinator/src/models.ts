// Local model servers in the pool: what workers found, servers registered by URL, which are exposed, and
// which models may take requests now.
//   Found, not exposed: a newly found server is listed but used for nothing until the owner exposes it
//     (coordinator.json models.expose; a worker's pinned llmModel counts too). Endpoints the owner
//     registered by URL are exposed by registering them.
//   Never load: a model takes requests only while its server has it loaded, unless the owner allows loading on that
//     server (models.allowLoading): asking for an unloaded model makes the server load it, for everyone on it.
import type { C2W, EngineCandidate, EngineDef, LlmModelInfo, LlmServer, ProbeResult } from "@maison/shared";
import { engineCandidates, gpuLoaded, probeEngine } from "@maison/shared";
import { directUpstream, type RelayHub, type Upstream } from "./upstream.js";

export interface ModelsConfig {
  expose?: string[];
  allowLoading?: string[];
  endpoints?: { name: string; url: string; engine?: string; model?: string; apiKey?: string }[];
}

/** "<owner>/<server>[/<model>]" with * for any part; a shorter pattern covers everything under it. */
export function matches(patterns: string[] | undefined, owner: string, server: string, model?: string): boolean {
  for (const p of patterns ?? []) {
    if (p === "*") return true;
    const parts = p.split("/");
    // Model ids contain "/" themselves (hf:Org/Repo/file.gguf): everything after the second "/" is the model.
    const want = [parts[0], parts[1], parts.length > 2 ? parts.slice(2).join("/") : undefined];
    const have = [owner, server, model];
    if (want.every((w, i) => w === undefined || w === "*" || w === have[i] || (i === 2 && have[i] === undefined))) return true;
  }
  return false;
}

export interface ServerView {
  key: string;
  owner: string;
  via: "worker" | "url";
  id: string;
  engine: string;
  url: string;
  online: boolean;
  exposed: boolean;
  /** Why it is exposed: the config's expose list, a pinned model, or registered by URL. */
  exposedBy?: "config" | "pin" | "endpoint";
  allowLoading: boolean;
  loaded?: boolean;
  gpuMemMB?: number;
  models: LlmModelInfo[];
  note?: string;
}

/** One model on one server that may take a request now. */
export interface Target {
  key: string;
  /** The worker (or endpoint) it runs on: concurrency and backoff are per machine. */
  workerId: string;
  server: string;
  engine: string;
  model: string;
  loaded: boolean;
  info: LlmModelInfo;
  up: Upstream;
  summaryParams: Record<string, unknown>;
  optionalParams: string[];
}

const DEFAULT_OPTIONAL = ["reasoning_effort", "parallel_tool_calls", "stream_options", "service_tier", "store", "metadata"];

interface WorkerLlm {
  workerId: string;
  online: boolean;
  llm?: LlmServer[];
}

export class ModelRegistry {
  private endpoints = new Map<string, { cand: EngineCandidate; found?: ProbeResult; at?: number }>();
  private timer?: NodeJS.Timeout;
  readonly problems: string[] = [];

  constructor(
    private o: {
      engines: Map<string, EngineDef>;
      config: () => ModelsConfig;
      workers: () => WorkerLlm[];
      relay: RelayHub;
      send: (workerId: string, m: C2W) => boolean;
      probeMs?: number;
      log?: (s: string) => void;
    },
  ) {
    this.loadEndpoints();
  }

  private loaded = "";
  /** The endpoints in the configuration; one whose entry didn't change keeps what its last probe found. */
  private loadEndpoints(): boolean {
    const eps = this.o.config().endpoints ?? [];
    const key = JSON.stringify(eps);
    if (key === this.loaded) return false;
    this.loaded = key;
    const r = engineCandidates(this.o.engines, { detect: false, servers: eps.map((e) => ({ name: e.name, engine: e.engine, url: e.url, model: e.model, apiKey: e.apiKey })) });
    this.problems.splice(0, this.problems.length, ...r.problems);
    const old = this.endpoints;
    this.endpoints = new Map();
    for (const c of r.candidates) {
      const prev = old.get(c.id);
      const same = prev && JSON.stringify({ ...prev.cand, engine: prev.cand.engine.name }) === JSON.stringify({ ...c, engine: c.engine.name });
      this.endpoints.set(c.id, same ? prev : { cand: c });
    }
    return true;
  }

  /** The models setting changed (the dashboard or a hand edit): endpoints added or changed are probed now. */
  reload() {
    if (!this.loadEndpoints()) return;
    if (this.endpoints.size && !this.timer) this.start();
    else void this.probeEndpoints(true);
  }

  /** Probe the registered endpoints now and every minute. */
  start(): this {
    if (!this.endpoints.size) return this;
    void this.probeEndpoints(true);
    this.timer = setInterval(() => void this.probeEndpoints(false), this.o.probeMs ?? 60_000);
    this.timer.unref();
    return this;
  }

  stop() {
    clearInterval(this.timer);
  }

  async probeEndpoints(first = false) {
    await Promise.all(
      [...this.endpoints.values()].map(async (e) => {
        const before = !!e.found;
        e.found = await probeEngine(e.cand, 5000);
        e.at = Date.now();
        if (first || before !== !!e.found) this.o.log?.(`model endpoint ${e.cand.id} (${e.cand.url}): ${e.found ? `${e.found.models.length} model(s)` : "not answering"}`);
      }),
    );
  }

  private engine(name: string | undefined): EngineDef | undefined {
    return name ? this.o.engines.get(name) : undefined;
  }

  /** Every server in the pool, exposed or not (dashboard, list_models). */
  servers(): ServerView[] {
    const cfg = this.o.config();
    const out: ServerView[] = [];
    for (const w of this.o.workers())
      for (const s of w.llm ?? []) {
        const id = s.id ?? "(unnamed)";
        const byConfig = !!s.id && matches(cfg.expose, w.workerId, id);
        const byPin = !byConfig && !!s.model;
        const models: LlmModelInfo[] = s.entries ?? s.models.map((m) => ({ id: m, ...(s.model === m && s.loaded !== undefined ? { loaded: s.loaded } : {}) }));
        out.push({
          key: `${w.workerId}/${id}`,
          owner: w.workerId,
          via: "worker",
          id,
          engine: s.engine ?? "unknown",
          url: s.url,
          online: w.online,
          exposed: byConfig || byPin,
          ...(byConfig ? { exposedBy: "config" as const } : byPin ? { exposedBy: "pin" as const } : {}),
          allowLoading: !!s.id && matches(cfg.allowLoading, w.workerId, id),
          ...(s.loaded !== undefined ? { loaded: s.loaded } : {}),
          ...(s.gpuMemMB !== undefined ? { gpuMemMB: s.gpuMemMB } : {}),
          models,
          ...(!s.id ? { note: "this worker's Maison is too old for this (no relay): update it" } : !(byConfig || byPin) ? { note: `found, not exposed: add "${w.workerId}/${id}" to models.expose in coordinator.json to use it` } : {}),
        });
      }
    for (const [name, e] of this.endpoints) {
      const r = e.found;
      const models = r ? (r.loadedBy === "gpu" ? gpuLoaded(r, true) : r.models) : [];
      out.push({
        key: `${name}/${name}`,
        owner: name,
        via: "url",
        id: name,
        engine: e.cand.engine.name,
        url: e.cand.url,
        online: !!r,
        exposed: true,
        exposedBy: "endpoint",
        allowLoading: matches(cfg.allowLoading, name, name),
        loaded: models.some((m) => m.loaded),
        models,
        ...(!r ? { note: "not answering" } : r.loadedBy === "gpu" && !models.some((m) => m.loaded) ? { note: "which model is loaded isn't reported: set model in its endpoint entry" } : {}),
      });
    }
    return out;
  }

  /**
   * The models that may take a request now: on exposed, reachable servers; loaded, or listed on a server allowed to
   * load. A pinned-only exposure (llmModel) covers just that model.
   */
  targets(kind: "chat" | "embeddings" = "chat"): Target[] {
    const cfg = this.o.config();
    const out: Target[] = [];
    for (const v of this.servers()) {
      if (!v.exposed || !v.online || (v.via === "worker" && v.id === "(unnamed)")) continue;
      const w = v.via === "worker" ? this.o.workers().find((x) => x.workerId === v.owner) : undefined;
      const pin = w?.llm?.find((s) => s.id === v.id)?.model;
      const e = v.via === "url" ? this.endpoints.get(v.owner)!.cand.engine : this.engine(v.engine);
      const up = v.via === "url" ? directUpstream(v.url, this.endpoints.get(v.owner)!.cand.apiKey) : this.o.relay.upstream(v.owner, v.id, (m) => this.o.send(v.owner, m));
      for (const m of v.models) {
        if (v.exposedBy === "pin" && m.id !== pin) continue;
        if (v.exposedBy === "config" && !matches(cfg.expose, v.owner, v.id, m.id)) continue;
        if (!m.loaded && !v.allowLoading) continue;
        // Embedding models take only /v1/embeddings; chat models never do.
        if (!!m.embeddings !== (kind === "embeddings")) continue;
        out.push({ key: v.key, workerId: v.owner, server: v.id, engine: v.engine, model: m.id, loaded: !!m.loaded, info: m, up, summaryParams: e?.summaryParams ?? {}, optionalParams: e?.optionalParams ?? DEFAULT_OPTIONAL });
      }
    }
    // Loaded models first: a request that can be served without a load always is.
    return out.sort((a, b) => Number(b.loaded) - Number(a.loaded));
  }
}
