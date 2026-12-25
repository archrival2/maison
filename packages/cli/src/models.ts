// `maison models`: the pool's model servers and their models, from the coordinator's status (no new route):
// which can answer now (exposed, online, a model loaded), and for the others why not and what to change.
type Model = { id: string; loaded?: boolean; summaries?: { state: string; named?: number; total?: number } };
type Server = {
  key: string;
  engine?: string;
  workerId?: string;
  online?: boolean;
  exposed?: boolean;
  allowLoading?: boolean;
  models?: Model[];
  note?: string;
  inFlight?: number;
};

export type ModelsStatus = { servers?: Server[]; aiSummaries?: unknown };

/** A server's state in a few words: what it can do now, or why it can't. */
function state(s: Server): string {
  if (!s.online) return "offline";
  if (!s.exposed) return "found, not exposed";
  if (!(s.models ?? []).some((m) => m.loaded)) return s.allowLoading ? "no model loaded (may load one on request)" : "no model loaded";
  return `answering${s.inFlight ? ` (${s.inFlight} running)` : ""}`;
}

export function modelsText(st: ModelsStatus): string {
  const servers = [...(st.servers ?? [])].sort((a, b) => Number(!!b.exposed) - Number(!!a.exposed) || a.key.localeCompare(b.key));
  if (!servers.length)
    return "No model servers found. A worker finds Ollama, LM Studio, llama.cpp and other engines on their usual ports; add one to models.servers in coordinator.json if yours is elsewhere.";
  const out: string[] = [];
  for (const s of servers) {
    out.push(`${s.key}${s.engine && !s.key.endsWith(`/${s.engine}`) ? ` (${s.engine})` : ""}: ${state(s)}`);
    for (const m of s.models ?? []) {
      const sum = m.summaries ? `; summaries ${m.summaries.state}${m.summaries.named !== undefined ? ` (${m.summaries.named}/${m.summaries.total})` : ""}` : "";
      out.push(`  ${m.id}  ${m.loaded ? "loaded" : "not loaded"}${sum}`);
    }
    // The coordinator's advice, without repeating the state just given.
    if (s.note && s.online) out.push(`  ${s.note.replace(/^found, not exposed: /, "")}`);
  }
  const usable = servers.filter((s) => s.online && s.exposed && (s.models ?? []).some((m) => m.loaded)).length;
  out.push("", usable ? `${usable} server(s) can answer now (MCP ask_local_model, the /v1 gateway).` : "No model can answer now: expose a server (models.expose in coordinator.json) with a model loaded.");
  return out.join("\n");
}
