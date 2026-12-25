// The OpenAI Responses API and the Anthropic Messages API, translated to chat completions, so clients that
// speak only one of them (Codex: Responses; Claude Code: Messages) can use any chat-only local engine. Streaming,
// tool calls (function and Codex's free-form "custom" tools), and stored conversations (previous_response_id) are
// covered. Pure functions and small stream state machines: the gateway does the routing, limits and relay.
import crypto from "node:crypto";

const rid = (prefix: string) => `${prefix}_${crypto.randomBytes(12).toString("hex")}`;
const now = () => Math.floor(Date.now() / 1000);
const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));

/** Text of a content value that may be a string or a list of parts (Responses or Messages). */
function partsText(c: unknown): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return str(c);
  return c
    .map((p: any) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : p?.type === "refusal" ? p.refusal ?? "" : ""))
    .filter(Boolean)
    .join("\n");
}

/** A picture part (Responses or Messages) as a chat part, or undefined for anything else. */
function picture(p: any) {
  const url = p?.type === "input_image" ? (p.image_url ?? p.url) : p?.type === "image" ? (p.source?.type === "base64" ? `data:${p.source.media_type};base64,${p.source.data}` : p.source?.url) : undefined;
  return url ? { type: "image_url", image_url: { url } } : undefined;
}

/**
 * The pictures of tool results. A chat tool message holds only text, so they follow in a user message once all of a
 * turn's results are in. Only for a model known to see them: another's server refuses the whole conversation.
 */
class ToolPictures {
  private parts: any[] = [];
  constructor(private vision: boolean) {}
  /** A tool result's text, saying where its pictures are. */
  text(content: unknown): string {
    const pics = Array.isArray(content) ? content.map(picture).filter((p) => !!p) : [];
    if (this.vision) this.parts.push(...pics);
    const note = !pics.length ? "" : this.vision ? `[${pics.length} picture(s): in the next user message]` : `[${pics.length} picture(s) left out: this model isn't known to see pictures]`;
    return [partsText(content), note].filter(Boolean).join("\n");
  }
  flushInto(messages: any[]) {
    if (this.parts.length) messages.push({ role: "user", content: [{ type: "text", text: "The picture(s) of the tool results above:" }, ...this.parts] });
    this.parts = [];
  }
}

/** An OpenAI chat tool call accumulated from a stream. */
type Call = { id: string; name: string; args: string };

// ---------------------------------------------------------------- server-sent events

/** Split an upstream SSE byte stream into its events' data (a JSON value, or "[DONE]"). */
export async function* sseData(body: AsyncIterable<Buffer | Uint8Array | string>): AsyncGenerator<any> {
  let buf = "";
  const dec = new TextDecoder();
  const take = function* (block: string) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) return;
    if (data.trim() === "[DONE]") yield "[DONE]";
    else
      try {
        yield JSON.parse(data);
      } catch {
        /* a comment or a broken line: skip it */
      }
  };
  for await (const chunk of body) {
    buf += typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });
    let m: RegExpMatchArray | null;
    while ((m = buf.match(/\r?\n\r?\n/))) {
      const block = buf.slice(0, m.index);
      buf = buf.slice(m.index! + m[0].length);
      yield* take(block);
    }
  }
  if (buf.trim()) yield* take(buf);
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

// ---------------------------------------------------------------- Responses API

export type ResponsesItem = Record<string, any>;

/** What a stored response keeps, for previous_response_id: the conversation up to it, and what it answered. */
export interface StoredResponse {
  items: ResponsesItem[];
  response: any;
  expiresAt: number;
}

/** Stored responses (store: true, the API's default), in memory: a day, at most 1,000 and 200 MB. */
export class ResponseStore {
  private m = new Map<string, StoredResponse & { size: number }>();
  private total = 0;
  constructor(
    private ttlMs = 24 * 3600_000,
    private max = 1000,
    private maxChars = 200_000_000,
  ) {}
  get(id: string): StoredResponse | undefined {
    const s = this.m.get(id);
    if (s && s.expiresAt < Date.now()) {
      this.delete(id);
      return undefined;
    }
    return s;
  }
  put(id: string, items: ResponsesItem[], response: any) {
    this.delete(id);
    // The whole conversation, once for each answer in it: the count alone is no limit.
    const size = JSON.stringify(items).length + JSON.stringify(response).length;
    this.m.set(id, { items, response, expiresAt: Date.now() + this.ttlMs, size });
    this.total += size;
    while (this.m.size > this.max || this.total > this.maxChars) this.delete(this.m.keys().next().value!);
  }
  delete(id: string) {
    this.total -= this.m.get(id)?.size ?? 0;
    return this.m.delete(id);
  }
}

/** A request's input as a list of items ("hello" is one user message). */
export function inputItems(input: unknown): ResponsesItem[] {
  if (input === undefined || input === null) return [];
  if (typeof input === "string") return [{ type: "message", role: "user", content: input }];
  return Array.isArray(input) ? input : [];
}

/** Codex's free-form tools ("custom", e.g. apply_patch) become a function with one string field. */
const CUSTOM_FIELD = "input";
const NS = "__";

export interface ResponsesPlan {
  chat: Record<string, any>;
  /** The whole conversation sent (stored with the answer when store is on). */
  items: ResponsesItem[];
  /** Names of the tools that were "custom" (their calls go back as custom_tool_call). */
  custom: Set<string>;
  /** Tools from a namespace (Codex's "namespace" tools), by the flat name the chat model sees: "ns__tool". */
  namespaced: Map<string, { namespace: string; name: string }>;
  request: any;
}

export class TranslateError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: string,
    public param?: string,
  ) {
    super(message);
  }
}

/**
 * One system message, first: the chat templates of some models (Qwen 3.5) refuse a request with any other. Those at the
 * start become one, a later one (a note from the coding tool) a user's message.
 */
function oneSystem(messages: any[]): any[] {
  const n = messages.findIndex((m) => m.role !== "system");
  const head = n < 0 ? messages : messages.slice(0, n);
  const rest = n < 0 ? [] : messages.slice(n).map((m) => (m.role === "system" ? { ...m, role: "user" } : m));
  return head.length ? [{ role: "system", content: head.map((m) => m.content).join("\n\n") }, ...rest] : rest;
}

/** A Responses request (with the stored conversation it continues, if any) as a chat completions request. */
export function responsesToChat(req: any, prior?: StoredResponse, vision = false): ResponsesPlan {
  if (!req || typeof req !== "object") throw new TranslateError(400, "The request body must be a JSON object.", "invalid_request");
  const items = [...(prior ? [...prior.items, ...(prior.response.output ?? [])] : []), ...inputItems(req.input)];
  const messages: any[] = [];
  const instructions = typeof req.instructions === "string" ? req.instructions : Array.isArray(req.instructions) ? partsText(req.instructions) : "";
  if (instructions) messages.push({ role: "system", content: instructions });
  const pictures = new ToolPictures(vision);
  // Consecutive assistant text and tool calls go into one assistant message, as chat completions expects.
  let assistant: any;
  const flush = () => {
    if (assistant) messages.push(assistant);
    assistant = undefined;
  };
  const call = (id: string, name: string, args: string) => {
    pictures.flushInto(messages);
    assistant ??= { role: "assistant", content: null };
    (assistant.tool_calls ??= []).push({ id, type: "function", function: { name, arguments: args } });
  };
  for (const it of items) {
    const type = it?.type ?? (it?.role ? "message" : undefined);
    if (type === "message") {
      pictures.flushInto(messages);
      const role = it.role === "developer" ? "system" : it.role;
      if (role === "assistant") {
        if (assistant?.tool_calls) flush();
        assistant ??= { role: "assistant", content: null };
        const t = partsText(it.content);
        assistant.content = assistant.content ? `${assistant.content}\n${t}` : t;
        continue;
      }
      flush();
      const parts = Array.isArray(it.content) ? it.content : null;
      const images = parts?.filter((p: any) => p?.type === "input_image" && (p.image_url || p.url)) ?? [];
      if (images.length && role === "user")
        messages.push({
          role,
          content: parts!.map((p: any) => (p?.type === "input_image" ? { type: "image_url", image_url: { url: p.image_url ?? p.url } } : { type: "text", text: typeof p === "string" ? p : p?.text ?? "" })),
        });
      else messages.push({ role, content: partsText(it.content) });
    } else if (type === "function_call") call(it.call_id ?? it.id, it.namespace ? `${it.namespace}${NS}${it.name}` : it.name, str(it.arguments) || "{}");
    else if (type === "custom_tool_call") call(it.call_id ?? it.id, it.name, JSON.stringify({ [CUSTOM_FIELD]: str(it.input) }));
    else if (type === "local_shell_call") call(it.call_id ?? it.id, "local_shell", JSON.stringify(it.action ?? {}));
    else if (type === "function_call_output" || type === "custom_tool_call_output" || type === "local_shell_call_output") {
      flush();
      messages.push({ role: "tool", tool_call_id: it.call_id, content: pictures.text(it.output) });
    }
    // reasoning, item_reference, web search results...: a chat model has no use for them.
  }
  flush();
  pictures.flushInto(messages);

  const custom = new Set<string>();
  const namespaced = new Map<string, { namespace: string; name: string }>();
  const tools: any[] = [];
  // A namespace's tools become plain functions named "<namespace>__<tool>" (chat has no namespaces).
  const flat = (Array.isArray(req.tools) ? req.tools : []).flatMap((t: any) =>
    t?.type === "namespace" && Array.isArray(t.tools)
      ? t.tools
          .filter((x: any) => x?.type === "function" && x.name)
          .map((x: any) => {
            const name = `${t.name}${NS}${x.name}`;
            namespaced.set(name, { namespace: t.name, name: x.name });
            return { ...x, name, description: [t.description, x.description].filter(Boolean).join(": ") };
          })
      : [t],
  );
  for (const t of flat) {
    if (t?.type === "function" && t.name) tools.push({ type: "function", function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.parameters ?? { type: "object", properties: {} } } });
    else if (t?.type === "custom" && t.name) {
      custom.add(t.name);
      const fmt = t.format?.type === "grammar" ? `\nThe input must follow this ${t.format.syntax ?? ""} grammar:\n${t.format.definition ?? ""}` : "";
      tools.push({
        type: "function",
        function: {
          name: t.name,
          description: `${t.description ?? ""}${fmt}`.trim(),
          parameters: { type: "object", properties: { [CUSTOM_FIELD]: { type: "string", description: "The tool's raw input, as plain text" } }, required: [CUSTOM_FIELD] },
        },
      });
    }
    // Built-in tools (web_search, file_search, ...) exist only on OpenAI's servers: left out.
  }
  const chat: Record<string, any> = { model: req.model, messages: oneSystem(messages) };
  if (tools.length) {
    chat.tools = tools;
    const tc = req.tool_choice;
    if (tc === "auto" || tc === "none" || tc === "required") chat.tool_choice = tc;
    else if (tc?.type === "function" || tc?.type === "custom") chat.tool_choice = { type: "function", function: { name: tc.name } };
    if (typeof req.parallel_tool_calls === "boolean") chat.parallel_tool_calls = req.parallel_tool_calls;
  }
  if (typeof req.max_output_tokens === "number") chat.max_tokens = req.max_output_tokens;
  for (const k of ["temperature", "top_p", "seed"]) if (typeof req[k] === "number") chat[k] = req[k];
  const f = req.text?.format;
  if (f?.type === "json_schema") chat.response_format = { type: "json_schema", json_schema: { name: f.name ?? "response", schema: f.schema, ...(f.strict !== undefined ? { strict: f.strict } : {}) } };
  else if (f?.type === "json_object") chat.response_format = { type: "json_object" };
  if (req.stream === true) {
    chat.stream = true;
    chat.stream_options = { include_usage: true };
  }
  return { chat, items, custom, namespaced, request: req };
}

/** The Responses object, as created/in progress/completed. */
function responseObject(id: string, plan: ResponsesPlan, model: string, status: string, output: any[], usage?: any, incomplete?: string) {
  const r = plan.request;
  return {
    id,
    object: "response",
    created_at: now(),
    status,
    error: null,
    incomplete_details: incomplete ? { reason: incomplete } : null,
    instructions: r.instructions ?? null,
    max_output_tokens: r.max_output_tokens ?? null,
    model,
    output,
    parallel_tool_calls: r.parallel_tool_calls ?? true,
    previous_response_id: r.previous_response_id ?? null,
    reasoning: r.reasoning ?? null,
    store: r.store !== false,
    temperature: r.temperature ?? null,
    text: r.text ?? { format: { type: "text" } },
    tool_choice: r.tool_choice ?? "auto",
    tools: r.tools ?? [],
    top_p: r.top_p ?? null,
    truncation: r.truncation ?? "disabled",
    usage: usage ?? null,
    metadata: r.metadata ?? {},
  };
}

const responsesUsage = (u: any) =>
  u
    ? {
        input_tokens: u.prompt_tokens ?? 0,
        input_tokens_details: { cached_tokens: u.prompt_tokens_details?.cached_tokens ?? 0 },
        output_tokens: u.completion_tokens ?? 0,
        output_tokens_details: { reasoning_tokens: u.completion_tokens_details?.reasoning_tokens ?? 0 },
        total_tokens: u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
      }
    : undefined;

function callItem(plan: ResponsesPlan, c: Call, status = "completed") {
  if (plan.custom.has(c.name)) {
    let input = c.args;
    try {
      const v = JSON.parse(c.args);
      if (typeof v?.[CUSTOM_FIELD] === "string") input = v[CUSTOM_FIELD];
    } catch {}
    return { id: rid("ctc"), type: "custom_tool_call", status, call_id: c.id, name: c.name, input };
  }
  const ns = plan.namespaced.get(c.name);
  return { id: rid("fc"), type: "function_call", status, call_id: c.id, name: ns?.name ?? c.name, ...(ns ? { namespace: ns.namespace } : {}), arguments: c.args || "{}" };
}

/** Whether a call's arguments came whole. One that was cut off isn't passed on: the coding tool would run it. */
const isWhole = (args: string) => {
  try {
    JSON.parse(args);
    return true;
  } catch {
    return false;
  }
};

const messageItem = (id: string, text: string, status = "completed") => ({ id, type: "message", status, role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
const reasoningItem = (text: string) => ({ id: rid("rs"), type: "reasoning", summary: [{ type: "summary_text", text }] });

/** A finished chat completion as a Responses object. */
export function chatToResponse(chat: any, plan: ResponsesPlan, model: string): any {
  if (!chat?.choices?.[0]) throw new Error("not a chat completion");
  const m = chat?.choices?.[0]?.message ?? {};
  const output: any[] = [];
  const reasoning = m.reasoning_content ?? m.reasoning;
  if (typeof reasoning === "string" && reasoning) output.push(reasoningItem(reasoning));
  if (typeof m.content === "string" && m.content) output.push(messageItem(rid("msg"), m.content));
  const finish = chat?.choices?.[0]?.finish_reason;
  for (const tc of m.tool_calls ?? []) {
    const args = tc.function?.arguments ?? "";
    if (finish !== "length" || isWhole(args)) output.push(callItem(plan, { id: tc.id ?? rid("call"), name: tc.function?.name ?? "", args }));
  }
  return responseObject(rid("resp"), plan, model, finish === "length" ? "incomplete" : "completed", output, responsesUsage(chat?.usage), finish === "length" ? "max_output_tokens" : undefined);
}

/** Turns a chat completions stream into Responses API events, one upstream chunk at a time. */
export class ResponsesStream {
  readonly id = rid("resp");
  private seq = 0;
  private output: any[] = [];
  private text?: { id: string; index: number; text: string };
  private reasoning?: { index: number; text: string; id: string };
  private calls = new Map<number, { index: number; call: Call; item: any }>();
  private usage: any;
  private finish?: string;
  private closed = false;

  constructor(
    private plan: ResponsesPlan,
    private model: string,
  ) {}

  private ev(type: string, data: Record<string, unknown>) {
    return sse(type, { type, sequence_number: this.seq++, ...data });
  }

  start(): string {
    const r = responseObject(this.id, this.plan, this.model, "in_progress", []);
    return this.ev("response.created", { response: r }) + this.ev("response.in_progress", { response: r });
  }

  private closeReasoning(): string {
    const r = this.reasoning;
    if (!r) return "";
    this.reasoning = undefined;
    const item = { id: r.id, type: "reasoning", summary: [{ type: "summary_text", text: r.text }] };
    this.output[r.index] = item;
    return this.ev("response.reasoning_summary_text.done", { item_id: r.id, output_index: r.index, summary_index: 0, text: r.text }) + this.ev("response.output_item.done", { output_index: r.index, item });
  }

  private closeText(): string {
    const t = this.text;
    if (!t) return "";
    this.text = undefined;
    const part = { type: "output_text", text: t.text, annotations: [] };
    const item = messageItem(t.id, t.text);
    this.output[t.index] = item;
    return (
      this.ev("response.output_text.done", { item_id: t.id, output_index: t.index, content_index: 0, text: t.text }) +
      this.ev("response.content_part.done", { item_id: t.id, output_index: t.index, content_index: 0, part }) +
      this.ev("response.output_item.done", { output_index: t.index, item })
    );
  }

  private closeCalls(cut = false): string {
    let out = "";
    for (const c of [...this.calls.values()].sort((a, b) => a.index - b.index)) {
      if (cut && !isWhole(c.call.args)) continue;
      const item: any = { ...callItem(this.plan, c.call), id: c.item.id };
      this.output[c.index] = item;
      if (item.type === "function_call") out += this.ev("response.function_call_arguments.done", { item_id: item.id, output_index: c.index, arguments: item.arguments });
      else out += this.ev("response.custom_tool_call_input.done", { item_id: item.id, output_index: c.index, input: item.input });
      out += this.ev("response.output_item.done", { output_index: c.index, item });
    }
    this.calls.clear();
    return out;
  }

  /** One upstream chunk (parsed JSON) → the events it makes. */
  chunk(c: any): string {
    if (c === "[DONE]" || this.closed) return "";
    let out = "";
    if (c?.usage) this.usage = c.usage;
    const ch = c?.choices?.[0];
    if (!ch) return out;
    const d = ch.delta ?? {};
    const rtext = d.reasoning_content ?? d.reasoning;
    if (typeof rtext === "string" && rtext) {
      if (!this.reasoning) {
        this.reasoning = { index: this.output.length, text: "", id: rid("rs") };
        this.output.push(null);
        out += this.ev("response.output_item.added", { output_index: this.reasoning.index, item: { id: this.reasoning.id, type: "reasoning", summary: [] } });
        out += this.ev("response.reasoning_summary_part.added", { item_id: this.reasoning.id, output_index: this.reasoning.index, summary_index: 0, part: { type: "summary_text", text: "" } });
      }
      this.reasoning.text += rtext;
      out += this.ev("response.reasoning_summary_text.delta", { item_id: this.reasoning.id, output_index: this.reasoning.index, summary_index: 0, delta: rtext });
    }
    if (typeof d.content === "string" && d.content) {
      out += this.closeReasoning();
      if (this.calls.size) out += this.closeCalls();
      if (!this.text) {
        this.text = { id: rid("msg"), index: this.output.length, text: "" };
        this.output.push(null);
        out += this.ev("response.output_item.added", { output_index: this.text.index, item: { id: this.text.id, type: "message", status: "in_progress", role: "assistant", content: [] } });
        out += this.ev("response.content_part.added", { item_id: this.text.id, output_index: this.text.index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      }
      this.text.text += d.content;
      out += this.ev("response.output_text.delta", { item_id: this.text.id, output_index: this.text.index, content_index: 0, delta: d.content });
    }
    for (const tc of d.tool_calls ?? []) {
      out += this.closeReasoning();
      out += this.closeText();
      const k = typeof tc.index === "number" ? tc.index : this.calls.size;
      let c = this.calls.get(k);
      if (!c) {
        const call: Call = { id: tc.id ?? rid("call"), name: tc.function?.name ?? "", args: "" };
        const custom = this.plan.custom.has(call.name);
        const item = custom
          ? { id: rid("ctc"), type: "custom_tool_call", status: "in_progress", call_id: call.id, name: call.name, input: "" }
          : { id: rid("fc"), type: "function_call", status: "in_progress", call_id: call.id, ...((ns) => (ns ? { name: ns.name, namespace: ns.namespace } : { name: call.name }))(this.plan.namespaced.get(call.name)), arguments: "" };
        c = { index: this.output.length, call, item };
        this.output.push(null);
        this.calls.set(k, c);
        out += this.ev("response.output_item.added", { output_index: c.index, item });
      } else if (tc.function?.name) c.call.name += tc.function.name;
      const a = tc.function?.arguments;
      if (typeof a === "string" && a) {
        c.call.args += a;
        // A custom tool's input is the JSON field's value: sent whole when the call is done.
        if (c.item.type === "function_call") out += this.ev("response.function_call_arguments.delta", { item_id: c.item.id, output_index: c.index, delta: a });
      }
    }
    if (ch.finish_reason) this.finish = ch.finish_reason;
    return out;
  }

  /** The end of the upstream stream (or a failure in it): close what is open, then completed / failed. */
  end(error?: string): { text: string; response: any } {
    if (this.closed) return { text: "", response: undefined };
    this.closed = true;
    let out = this.closeReasoning() + this.closeText() + this.closeCalls(!!error || this.finish === "length");
    const output = this.output.filter(Boolean);
    if (error) {
      const r = { ...responseObject(this.id, this.plan, this.model, "failed", output, responsesUsage(this.usage)), error: { code: "server_error", message: error } };
      return { text: out + this.ev("response.failed", { response: r }), response: r };
    }
    const incomplete = this.finish === "length";
    const r = responseObject(this.id, this.plan, this.model, incomplete ? "incomplete" : "completed", output, responsesUsage(this.usage), incomplete ? "max_output_tokens" : undefined);
    out += this.ev(incomplete ? "response.incomplete" : "response.completed", { response: r });
    return { text: out, response: r };
  }
}

// ---------------------------------------------------------------- Anthropic Messages API

export interface MessagesPlan {
  chat: Record<string, any>;
  request: any;
}

/** An Anthropic Messages request as a chat completions request. */
export function messagesToChat(req: any, vision = false): MessagesPlan {
  if (!req || typeof req !== "object") throw new TranslateError(400, "The request body must be a JSON object.", "invalid_request");
  if (!Array.isArray(req.messages)) throw new TranslateError(400, "messages: Field required", "invalid_request", "messages");
  const messages: any[] = [];
  const system = typeof req.system === "string" ? req.system : Array.isArray(req.system) ? partsText(req.system) : "";
  if (system) messages.push({ role: "system", content: system });
  for (const m of req.messages) {
    const blocks: any[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
    // Claude Code also puts system notes among the messages.
    if (m.role === "system") {
      messages.push({ role: "system", content: partsText(blocks) });
      continue;
    }
    if (m.role === "assistant") {
      const text = blocks.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
      const calls = blocks.filter((b) => b?.type === "tool_use").map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      messages.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // A user turn: tool results first (they answer the previous assistant turn), then what the user says.
    const pictures = new ToolPictures(vision);
    for (const b of blocks.filter((b) => b?.type === "tool_result")) {
      const content = pictures.text(b.content);
      messages.push({ role: "tool", tool_call_id: b.tool_use_id, content: b.is_error ? `Error: ${content}` : content });
    }
    pictures.flushInto(messages);
    const rest = blocks.filter((b) => b?.type === "text" || b?.type === "image");
    if (!rest.length) continue;
    if (rest.some((b) => b.type === "image"))
      messages.push({
        role: "user",
        content: rest.map((b) => picture(b) ?? { type: "text", text: b.text ?? "" }),
      });
    else messages.push({ role: "user", content: rest.map((b) => b.text).join("\n") });
  }
  const chat: Record<string, any> = { model: req.model, messages: oneSystem(messages) };
  const tools = (Array.isArray(req.tools) ? req.tools : []).filter((t: any) => t?.name && t.input_schema);
  if (tools.length) {
    chat.tools = tools.map((t: any) => ({ type: "function", function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.input_schema } }));
    const tc = req.tool_choice;
    if (tc?.type === "auto") chat.tool_choice = "auto";
    else if (tc?.type === "any") chat.tool_choice = "required";
    else if (tc?.type === "none") chat.tool_choice = "none";
    else if (tc?.type === "tool") chat.tool_choice = { type: "function", function: { name: tc.name } };
    if (tc?.disable_parallel_tool_use === true) chat.parallel_tool_calls = false;
  }
  if (typeof req.max_tokens === "number") chat.max_tokens = req.max_tokens;
  for (const k of ["temperature", "top_p"]) if (typeof req[k] === "number") chat[k] = req[k];
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) chat.stop = req.stop_sequences.slice(0, 4);
  if (req.stream === true) {
    chat.stream = true;
    chat.stream_options = { include_usage: true };
  }
  return { chat, request: req };
}

const stopReason = (finish: string | undefined, hadCalls: boolean) => (finish === "length" ? "max_tokens" : hadCalls || finish === "tool_calls" ? "tool_use" : finish === "stop" || !finish ? "end_turn" : "end_turn");

function parseArgs(s: string): any {
  try {
    const v = JSON.parse(s || "{}");
    return v && typeof v === "object" ? v : { value: v };
  } catch {
    return { _raw: s };
  }
}

/** A finished chat completion as an Anthropic message. */
export function chatToMessage(chat: any, model: string): any {
  if (!chat?.choices?.[0]) throw new Error("not a chat completion");
  const m = chat?.choices?.[0]?.message ?? {};
  const content: any[] = [];
  if (typeof m.content === "string" && m.content) content.push({ type: "text", text: m.content });
  const cut = chat.choices[0].finish_reason === "length";
  for (const tc of m.tool_calls ?? []) {
    const args = tc.function?.arguments ?? "";
    if (!cut || isWhole(args)) content.push({ type: "tool_use", id: tc.id ?? rid("toolu"), name: tc.function?.name ?? "", input: parseArgs(args) });
  }
  return {
    id: rid("msg"),
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReason(chat?.choices?.[0]?.finish_reason, (m.tool_calls ?? []).length > 0),
    stop_sequence: null,
    usage: { input_tokens: chat?.usage?.prompt_tokens ?? 0, output_tokens: chat?.usage?.completion_tokens ?? 0 },
  };
}

/** Turns a chat completions stream into Anthropic Messages events. */
export class MessagesStream {
  private index = -1;
  private open?: "text" | "tool";
  private calls = new Map<number, number>();
  private usage: any;
  private finish?: string;
  private hadCalls = false;
  private closed = false;
  readonly id = rid("msg");

  constructor(private model: string) {}

  start(): string {
    return sse("message_start", { type: "message_start", message: { id: this.id, type: "message", role: "assistant", model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  }

  private close(): string {
    if (!this.open) return "";
    this.open = undefined;
    return sse("content_block_stop", { type: "content_block_stop", index: this.index });
  }

  chunk(c: any): string {
    if (c === "[DONE]" || this.closed) return "";
    let out = "";
    if (c?.usage) this.usage = c.usage;
    const ch = c?.choices?.[0];
    if (!ch) return out;
    const d = ch.delta ?? {};
    if (typeof d.content === "string" && d.content) {
      if (this.open !== "text") {
        out += this.close();
        this.open = "text";
        out += sse("content_block_start", { type: "content_block_start", index: ++this.index, content_block: { type: "text", text: "" } });
      }
      out += sse("content_block_delta", { type: "content_block_delta", index: this.index, delta: { type: "text_delta", text: d.content } });
    }
    for (const tc of d.tool_calls ?? []) {
      const k = typeof tc.index === "number" ? tc.index : this.calls.size;
      if (!this.calls.has(k)) {
        out += this.close();
        this.open = "tool";
        this.hadCalls = true;
        this.calls.set(k, ++this.index);
        out += sse("content_block_start", { type: "content_block_start", index: this.index, content_block: { type: "tool_use", id: tc.id ?? rid("toolu"), name: tc.function?.name ?? "", input: {} } });
      }
      const a = tc.function?.arguments;
      if (typeof a === "string" && a) out += sse("content_block_delta", { type: "content_block_delta", index: this.calls.get(k)!, delta: { type: "input_json_delta", partial_json: a } });
    }
    if (ch.finish_reason) this.finish = ch.finish_reason;
    return out;
  }

  end(error?: string): string {
    if (this.closed) return "";
    this.closed = true;
    let out = this.close();
    if (error) return out + sse("error", { type: "error", error: { type: "api_error", message: error } });
    out += sse("message_delta", { type: "message_delta", delta: { stop_reason: stopReason(this.finish, this.hadCalls), stop_sequence: null }, usage: { input_tokens: this.usage?.prompt_tokens ?? 0, output_tokens: this.usage?.completion_tokens ?? 0 } });
    return out + sse("message_stop", { type: "message_stop" });
  }
}

/** Anthropic's error shape, from an HTTP status. */
export function anthropicError(status: number, message: string) {
  const type = status === 400 ? "invalid_request_error" : status === 401 ? "authentication_error" : status === 403 ? "permission_error" : status === 404 ? "not_found_error" : status === 429 ? "rate_limit_error" : status === 503 || status === 529 ? "overloaded_error" : "api_error";
  return { type: "error", error: { type, message } };
}

/** A rough token count for /v1/messages/count_tokens (4 characters a token): enough for a client's budget checks. */
export function countTokens(req: any): number {
  return Math.ceil(JSON.stringify([req?.system ?? "", req?.messages ?? [], req?.tools ?? []]).length / 4);
}
