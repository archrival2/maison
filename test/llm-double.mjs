// A scripted chat-only engine (Ollama-shaped: /api/ps says what is loaded, OpenAI API at /v1), for the gateway's
// translation tests and scripts/record-agents.mjs. It has no Responses or Messages API of its own. Given tools and
// no tool result yet it calls one (a shell-like tool if there is one, with arguments built from its schema);
// once a tool has answered it replies in text. Streams like a real server: text in pieces, tool arguments in pieces, usage last.
import http from "node:http";

const SHELLS = ["shell", "exec_command", "Bash", "local_shell", "run_command"];

/** Arguments for a tool from its JSON schema: "ls" for strings, ["ls"] for string lists. */
function argsFor(params) {
  const out = {};
  const props = params?.properties ?? {};
  for (const k of params?.required ?? Object.keys(props).slice(0, 1)) {
    const p = props[k] ?? {};
    out[k] = p.type === "array" ? ["ls"] : p.type === "number" || p.type === "integer" ? 1 : p.type === "boolean" ? false : "ls";
  }
  return out;
}

/** What the scripted model says to a chat request. */
export function scriptedReply(body, { reasoning = false } = {}) {
  const msgs = body.messages ?? [];
  const tools = body.tools ?? [];
  // One tool call per conversation: once any tool has answered, it replies in text (clients add their own messages
  // after a tool result).
  if (tools.length && !msgs.some((m) => m.role === "tool") && body.tool_choice !== "none") {
    const t = tools.find((x) => SHELLS.includes(x.function?.name)) ?? tools[0];
    const n = msgs.filter((m) => m.role === "tool").length;
    return { reasoning: reasoning ? "I should look at the files first." : undefined, calls: [{ id: `call_${n + 1}`, name: t.function.name, args: JSON.stringify(argsFor(t.function.parameters)) }] };
  }
  const tool = msgs.filter((m) => m.role === "tool").pop();
  return { reasoning: reasoning ? "The tool answered; I can reply." : undefined, text: tool ? `Done. The tool said: ${String(tool.content).slice(0, 60)}` : `Hello from the scripted model (${msgs.length} messages).` };
}

const piece = (s, n) => {
  const out = [];
  const k = Math.max(1, Math.ceil(s.length / n));
  for (let i = 0; i < s.length; i += k) out.push(s.slice(i, i + k));
  return out;
};

const vector = (text) => Array.from({ length: 8 }, (_, i) => Number((((text.length * 31 + i * 17) % 97) / 97).toFixed(4)));

/**
 * Start the double. models: chat models listed and loaded; embed: embedding models (Ollama reports them with a bert
 * family). Returns its port, the chat requests it got, and close().
 */
export async function chatDouble({ models = ["qwen3:0.6b"], embed = [], reasoning = false, failStatus } = {}) {
  const chats = [];
  const embeds = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const json = (status, v) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    const url = req.url ?? "";
    if (url === "/api/ps")
      return json(200, {
        models: [
          ...models.map((name) => ({ name, model: name, details: { family: "qwen3", families: ["qwen3"] }, context_length: 32768 })),
          ...embed.map((name) => ({ name, model: name, details: { family: "nomic-bert", families: ["nomic-bert"] } })),
        ],
      });
    if (url === "/v1/models") return json(200, { object: "list", data: [...models, ...embed].map((id) => ({ id, object: "model", owned_by: "double" })) });
    if (url === "/v1/embeddings") {
      const b = JSON.parse(raw || "{}");
      embeds.push(b);
      const inputs = Array.isArray(b.input) ? b.input : [b.input];
      return json(200, { object: "list", model: b.model, data: inputs.map((t, index) => ({ object: "embedding", index, embedding: vector(String(t)) })), usage: { prompt_tokens: 3, total_tokens: 3 } });
    }
    if (url !== "/v1/chat/completions") return json(404, { error: { message: `no ${url}` } });
    const b = JSON.parse(raw || "{}");
    chats.push(b);
    if (failStatus) return json(failStatus, { error: { message: "scripted failure", type: "server_error" } });
    const r = scriptedReply(b, { reasoning });
    const usage = { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 };
    const finish = r.calls ? "tool_calls" : "stop";
    if (!b.stream) {
      return json(200, {
        id: "chatcmpl-double",
        object: "chat.completion",
        created: 0,
        model: b.model,
        choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content: r.text ?? null, ...(r.reasoning ? { reasoning_content: r.reasoning } : {}), ...(r.calls ? { tool_calls: r.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args } })) } : {}) } }],
        usage,
      });
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, extra = {}) => res.write(`data: ${JSON.stringify({ id: "chatcmpl-double", object: "chat.completion.chunk", created: 0, model: b.model, choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`);
    send({ role: "assistant", content: "" });
    if (r.reasoning) for (const p of piece(r.reasoning, 2)) send({ reasoning_content: p });
    if (r.text) for (const p of piece(r.text, 3)) send({ content: p });
    for (const [i, c] of (r.calls ?? []).entries()) {
      send({ tool_calls: [{ index: i, id: c.id, type: "function", function: { name: c.name, arguments: "" } }] });
      for (const p of piece(c.args, 2)) send({ tool_calls: [{ index: i, function: { arguments: p } }] });
    }
    res.write(`data: ${JSON.stringify({ id: "chatcmpl-double", object: "chat.completion.chunk", created: 0, model: b.model, choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`);
    if (b.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ id: "chatcmpl-double", object: "chat.completion.chunk", created: 0, model: b.model, choices: [], usage })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: server.address().port,
    chats,
    embeds,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}
