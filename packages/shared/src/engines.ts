// Local model servers: which engines to look for, and one quiet, cheap probe of each. Used by workers
// (servers on their own machine, reached on 127.0.0.1) and by the coordinator (servers registered by URL).
// A probe never asks a server for a model: GET /models and the engine's own loaded-model list only, because a
// request naming a model that isn't loaded makes the server load it (seconds to minutes, the whole GPU).
import type { EngineDef } from "./definitions.js";
import type { LlmModelInfo } from "./protocol.js";

/** A server to look for: an engine at a base URL. */
export interface EngineCandidate {
  /** Its name in reports and config ("ollama", or the owner's name for one they added). */
  id: string;
  engine: EngineDef;
  /** The OpenAI API root, e.g. http://127.0.0.1:11434/v1 */
  url: string;
  /** A pinned model (the owner's llmModel / model): the one used when the engine can't say which is loaded. */
  pin?: string;
  /** Sent as Authorization: Bearer (servers registered by URL that need a key). */
  apiKey?: string;
  /** The owner named it (config), rather than it being one of the default ports. */
  configured?: boolean;
}

/** An owner-added server in worker.json (llmServers) or coordinator.json (models.endpoints). */
export interface ServerEntry {
  name?: string;
  engine?: string;
  url?: string;
  port?: number;
  model?: string;
  apiKey?: string;
}

const trimSlash = (u: string) => u.replace(/\/+$/, "");

/**
 * The servers to probe: every engine whose profile says to look for it by default (on 127.0.0.1 at its port,
 * `ports` overriding), then the owner's own entries (an engine by name, a URL, or both). Legacy `llmUrls` are
 * entries with only a URL: an engine's default address is that engine, anything else is generic.
 */
export function engineCandidates(engines: Map<string, EngineDef>, o: { detect: boolean; servers?: ServerEntry[]; ports?: Record<string, number>; pin?: string; host?: string }): { candidates: EngineCandidate[]; problems: string[] } {
  const host = o.host ?? "127.0.0.1";
  const out: EngineCandidate[] = [];
  const problems: string[] = [];
  const at = (e: EngineDef, port = o.ports?.[e.name] ?? e.port) => (port ? `http://${host}:${port}${e.base}` : undefined);
  if (o.detect) for (const e of engines.values()) if (e.probeByDefault && e.port) out.push({ id: e.name, engine: e, url: at(e)!, ...(o.pin ? { pin: o.pin } : {}) });
  for (const s of o.servers ?? []) {
    let e = s.engine ? engines.get(s.engine) : undefined;
    if (s.engine && !e) {
      problems.push(`llm server ${s.name ?? s.url ?? s.engine}: no engine profile named ${s.engine} (known: ${[...engines.keys()].join(", ")})`);
      continue;
    }
    let url = s.url ? trimSlash(s.url) : undefined;
    if (!e && url) e = [...engines.values()].find((x) => x.port && sameServer(url!, at(x)!)) ?? engines.get("generic");
    if (!e) continue;
    if (!url) url = at(e, s.port ?? o.ports?.[e.name] ?? e.port);
    if (!url) {
      problems.push(`llm server ${s.name ?? e.name}: the ${e.name} profile has no port; give a url`);
      continue;
    }
    const id = s.name ?? (out.some((c) => c.id === e!.name) && !out.some((c) => sameServer(c.url, url!)) ? `${e.name}-${portOf(url)}` : e.name);
    // The owner's entry replaces a default-port candidate for the same server (their name, pin or key win).
    const same = out.findIndex((c) => sameServer(c.url, url!));
    const c: EngineCandidate = { id, engine: e, url, configured: true, ...((s.model ?? o.pin) ? { pin: s.model ?? o.pin } : {}), ...(s.apiKey ? { apiKey: s.apiKey } : {}) };
    if (same >= 0) out[same] = c;
    else out.push(c);
  }
  return { candidates: out, problems };
}

function portOf(url: string): number {
  try {
    const u = new URL(url);
    return Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  } catch {
    return 0;
  }
}
const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
/** The same server: same port and API root, and both on this machine (or the same host). */
function sameServer(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    const hostOk = x.hostname === y.hostname || (LOCAL.has(x.hostname) && LOCAL.has(y.hostname));
    return hostOk && portOf(a) === portOf(b) && trimSlash(x.pathname) === trimSlash(y.pathname);
  } catch {
    return false;
  }
}

/** A field by dotted path. */
export function field(o: unknown, p: string): unknown {
  let v: any = o;
  for (const k of p.split(".")) {
    if (v === null || typeof v !== "object") return undefined;
    v = v[k];
  }
  return v;
}
const ruleHolds = (o: unknown, r: { field: string; equals?: string; includes?: string }) => {
  const v = field(o, r.field);
  if (r.includes !== undefined) return Array.isArray(v) && v.includes(r.includes);
  if (r.equals !== undefined) return v === r.equals;
  return v === true;
};

/** What a profile can read about one model from an entry (of /models or of the loaded list). */
export function modelInfo(e: EngineDef, entry: unknown): Omit<LlmModelInfo, "id" | "loaded"> {
  const out: Omit<LlmModelInfo, "id" | "loaded"> = {};
  for (const p of e.info.contextLength) {
    const v = field(entry, p);
    if (typeof v === "number" && v > 0) {
      out.contextLength = v;
      break;
    }
  }
  for (const cap of ["tools", "vision", "embeddings"] as const) if (e.info[cap].some((r) => ruleHolds(entry, r))) out[cap] = true;
  return out;
}

/** What one probe found. `loadedBy: "gpu"`: the engine doesn't say; the worker decides from GPU memory. */
export interface ProbeResult {
  id: string;
  engine: string;
  url: string;
  models: LlmModelInfo[];
  /** The pinned model, when the server lists it. */
  model?: string;
  loadedBy: "list" | "all" | "gpu";
  relay: string[];
}

const MAX_MODELS = 50;

async function getJson(url: string, timeoutMs: number, apiKey?: string): Promise<any> {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** One probe: undefined when nothing OpenAI-compatible answers there. */
export async function probeEngine(c: EngineCandidate, timeoutMs = 2000): Promise<ProbeResult | undefined> {
  let listed: { id: string; entry: unknown }[];
  try {
    const j = await getJson(`${c.url}/models`, timeoutMs, c.apiKey);
    if (!Array.isArray(j?.data)) return undefined;
    listed = j.data.filter((m: any) => typeof m?.id === "string").map((m: any) => ({ id: m.id as string, entry: m }));
  } catch {
    return undefined;
  }
  const e = c.engine;
  const pinned = c.pin ? listed.find((m) => m.id === c.pin || (m.entry as any)?.name === c.pin)?.id : undefined;
  let loadedIds: Set<string> | undefined;
  const loadedEntries = new Map<string, unknown>();
  if (e.loaded.how === "all") loadedIds = new Set(listed.map((m) => m.id));
  else if (e.loaded.how === "list") {
    const spec = e.loaded;
    try {
      const origin = new URL(c.url).origin;
      const j = await getJson(`${origin}${spec.path}`, timeoutMs, c.apiKey);
      const items = field(j, spec.items);
      loadedIds = new Set();
      if (Array.isArray(items))
        for (const it of items) {
          const id = field(it, spec.id);
          if (typeof id !== "string") continue;
          loadedEntries.set(id, it);
          if (!spec.when || field(it, spec.when.field) === spec.when.equals) loadedIds.add(id);
        }
    } catch {
      // The engine's own list didn't answer: nothing is known to be loaded, so nothing is used (never guess).
      loadedIds = new Set();
    }
  }
  const models: LlmModelInfo[] = listed.slice(0, MAX_MODELS).map((m) => ({
    id: m.id,
    ...(loadedIds ? { loaded: loadedIds.has(m.id) } : {}),
    ...modelInfo(e, e.info.from === "loaded" ? (loadedEntries.get(m.id) ?? m.entry) : m.entry),
  }));
  // A pinned model counts first, so keep it in the list even past the cap.
  if (pinned && !models.some((m) => m.id === pinned)) {
    const m = listed.find((x) => x.id === pinned)!;
    models.push({ id: m.id, ...(loadedIds ? { loaded: loadedIds.has(m.id) } : {}), ...modelInfo(e, m.entry) });
  }
  return { id: c.id, engine: e.name, url: c.url, models, ...(pinned ? { model: pinned } : {}), loadedBy: e.loaded.how, relay: e.relay };
}

/**
 * Which models are loaded on a "gpu" engine, given whether its processes hold GPU memory: the pinned model, or the
 * only one listed. Several listed and none pinned: one is loaded but which isn't known, so none is used.
 */
export function gpuLoaded(r: ProbeResult, serverLoaded: boolean | undefined): LlmModelInfo[] {
  const which = r.model ?? (r.models.length === 1 ? r.models[0].id : undefined);
  return r.models.map((m) => ({ ...m, loaded: !!serverLoaded && m.id === which }));
}
