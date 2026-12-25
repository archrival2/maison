// /v1/responses (OpenAI Responses API) and /v1/messages (Anthropic Messages API) translated to chat
// completions for chat-only engines, and /v1/embeddings. The requests are a recorded corpus of what real clients send
// (test/corpus/gateway, from scripts/record-agents.mjs: Codex, Claude Code, the official OpenAI Node client); each is
// replayed through a coordinator to a scripted chat-only engine, and both sides are checked: the chat request the
// engine gets is valid, and the stream the client gets is well-formed in its own API.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, startCoordinator, waitFor } from "../helpers.mjs";
import { chatDouble } from "../llm-double.mjs";

const T = await import(pathToFileURL(path.join(ROOT, "packages/coordinator/dist/translate.js")).href);
const CORPUS = path.join(ROOT, "test/corpus/gateway");
const corpus = fs
  .readdirSync(CORPUS)
  .sort()
  .map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(path.join(CORPUS, f), "utf8")) }));

async function pool(t, o = {}) {
  const engine = await chatDouble({ models: ["qwen3:0.6b"], embed: ["nomic-embed-text"], ...o });
  const co = await startCoordinator({ core: { models: { endpoints: [{ name: "double", url: `http://127.0.0.1:${engine.port}/v1`, engine: "ollama" }] } } });
  t.after(async () => {
    await co.close();
    await engine.close();
  });
  await waitFor(() => co.c.models.servers().some((s) => s.owner === "double" && s.online), { timeoutMs: 10_000, what: "engine probed" });
  return { co, engine };
}

const post = (co, p, body) => fetch(`${co.url}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Server-sent events as [{event, data}]. */
async function events(res) {
  const text = await res.text();
  return text
    .split(/\n\n/)
    .filter((b) => b.trim())
    .map((b) => {
      const ev = b.match(/^event: (.*)$/m)?.[1];
      const data = b
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice(6))
        .join("\n");
      return { event: ev, data: JSON.parse(data) };
    });
}

/** The chat request an engine got is one any chat completions server accepts. */
function validChat(chat, where) {
  const ids = new Set();
  for (const m of chat.messages) {
    assert.ok(["system", "user", "assistant", "tool"].includes(m.role), `${where}: role ${m.role}`);
    for (const c of m.tool_calls ?? []) {
      ids.add(c.id);
      assert.doesNotThrow(() => JSON.parse(c.function.arguments), `${where}: tool call arguments are JSON`);
    }
    if (m.role === "tool") assert.ok(ids.has(m.tool_call_id), `${where}: a tool result answers an earlier call (${m.tool_call_id})`);
  }
  const names = (chat.tools ?? []).map((t) => t.function.name);
  assert.equal(new Set(names).size, names.length, `${where}: tool names unique`);
  for (const n of names) assert.match(n, /^[A-Za-z0-9_-]{1,64}$/, `${where}: tool name ${n}`);
}

/** A Responses event stream as the API defines it; returns the final response. */
function validResponsesStream(evs, where) {
  assert.equal(evs[0].data.type, "response.created", where);
  const last = evs[evs.length - 1].data;
  assert.ok(["response.completed", "response.incomplete"].includes(last.type), `${where}: ends with ${last.type}`);
  evs.forEach((e, i) => {
    assert.equal(e.event, e.data.type, `${where}: event name`);
    assert.equal(e.data.sequence_number, i, `${where}: sequence numbers`);
  });
  const added = evs.filter((e) => e.data.type === "response.output_item.added").map((e) => e.data.output_index);
  const done = evs.filter((e) => e.data.type === "response.output_item.done");
  assert.deepEqual(done.map((e) => e.data.output_index).sort(), added.sort(), `${where}: every item added is done`);
  for (const d of done) {
    const it = d.data.item;
    if (it.type === "function_call") assert.doesNotThrow(() => JSON.parse(it.arguments), `${where}: arguments`);
    if (it.type === "message") {
      const deltas = evs.filter((e) => e.data.type === "response.output_text.delta" && e.data.item_id === it.id).map((e) => e.data.delta).join("");
      assert.equal(deltas, it.content[0].text, `${where}: text deltas add up`);
    }
  }
  assert.deepEqual(last.response.output.map((o) => o.id), done.sort((a, b) => a.data.output_index - b.data.output_index).map((d) => d.data.item.id), `${where}: final output`);
  return last.response;
}

/** An Anthropic Messages event stream; returns the content blocks it built. */
function validMessagesStream(evs, where) {
  assert.equal(evs[0].event, "message_start", where);
  assert.equal(evs[evs.length - 1].event, "message_stop", where);
  assert.equal(evs[evs.length - 2].event, "message_delta", where);
  const blocks = [];
  let open = -1;
  for (const e of evs.slice(1, -2)) {
    assert.equal(e.event, e.data.type, `${where}: event name`);
    if (e.event === "content_block_start") {
      assert.equal(open, -1, `${where}: one block at a time`);
      open = e.data.index;
      assert.equal(open, blocks.length, `${where}: indexes in order`);
      blocks.push({ ...e.data.content_block, json: "" });
    } else if (e.event === "content_block_delta") {
      assert.equal(e.data.index, open, `${where}: delta for the open block`);
      if (e.data.delta.type === "text_delta") blocks[open].text += e.data.delta.text;
      else blocks[open].json += e.data.delta.partial_json;
    } else if (e.event === "content_block_stop") {
      assert.equal(e.data.index, open);
      open = -1;
    }
  }
  assert.equal(open, -1, `${where}: last block closed`);
  for (const b of blocks.filter((b) => b.type === "tool_use")) b.input = JSON.parse(b.json);
  return { blocks, stop: evs[evs.length - 2].data.delta.stop_reason };
}

test("the recorded corpus (Codex, Claude Code, OpenAI Node) replays through the translation: valid chat upstream, well-formed streams back", async (t) => {
  const { co, engine } = await pool(t);
  const ids = new Map(); // recorded response id -> the one this run gave
  assert.ok(corpus.length >= 12, "the corpus is there");
  for (const c of corpus) {
    const where = c.file;
    const body = structuredClone(c.body);
    if (body.previous_response_id) body.previous_response_id = ids.get("last") ?? body.previous_response_id;
    const n = engine.chats.length;
    const res = await post(co, c.path, body);
    assert.equal(res.status, 200, `${where}: ${res.status} ${res.status !== 200 ? await res.text() : ""}`);
    if (c.path === "/v1/embeddings") {
      const j = await res.json();
      assert.equal(j.data.length, body.input.length, where);
      // The OpenAI client asks for base64: four bytes a float.
      if (body.encoding_format === "base64") assert.equal(new Float32Array(new Uint8Array(Buffer.from(j.data[0].embedding, "base64")).buffer).length, 8, where);
      continue;
    }
    assert.equal(engine.chats.length, n + 1, `${where}: one chat request upstream`);
    const chat = engine.chats[n];
    validChat(chat, where);
    if (c.path === "/v1/responses") {
      const resp = body.stream ? validResponsesStream(await events(res), where) : await res.json();
      assert.equal(resp.object, "response", where);
      ids.set("last", resp.id);
      if (c.client === "codex") {
        // Codex's tools arrive as functions, its namespaced ones flattened; built-in web search left out.
        const names = chat.tools.map((x) => x.function.name);
        assert.ok(names.includes("exec_command"), where);
        assert.ok(names.some((x) => x.startsWith("goals__")), `${where}: namespaced tools flattened`);
        assert.ok(!names.includes("web_search"), where);
        assert.equal(chat.messages.filter((m) => m.role === "system").length >= 1, true, `${where}: developer messages become system`);
        assert.equal(chat.stream, true);
      }
      const call = resp.output.find((o) => o.type === "function_call");
      if (chat.tools?.length && !chat.messages.some((m) => m.role === "tool")) assert.ok(call, `${where}: the tool call comes back as a function_call item`);
    } else {
      const { blocks, stop } = body.stream ? validMessagesStream(await events(res), where) : await res.json().then((m) => ({ blocks: m.content, stop: m.stop_reason }));
      assert.ok(chat.messages.some((m) => m.role === "system"), `${where}: the system prompt`);
      if (chat.messages.some((m) => m.role === "tool")) {
        assert.equal(stop, "end_turn", where);
        assert.match(blocks[0].text, /Done\. The tool said/, where);
      } else {
        assert.equal(stop, "tool_use", where);
        const use = blocks.find((b) => b.type === "tool_use");
        assert.equal(use.name, "Bash", `${where}: Claude Code's shell tool`);
        assert.equal(typeof use.input.command, "string", where);
      }
    }
  }
});

test("previous_response_id continues a stored conversation (instructions don't carry over); store: false keeps nothing; unknown ids are 404", async (t) => {
  const { co, engine } = await pool(t);
  const a = await (await post(co, "/v1/responses", { model: "qwen3:0.6b", instructions: "Be brief.", input: "Hello" })).json();
  assert.equal(a.status, "completed");
  assert.equal(a.output[0].content[0].text, "Hello from the scripted model (2 messages).");
  const b = await (await post(co, "/v1/responses", { model: "qwen3:0.6b", input: "Again", previous_response_id: a.id })).json();
  assert.deepEqual(
    engine.chats.at(-1).messages.map((m) => [m.role, m.content]),
    [
      ["user", "Hello"],
      ["assistant", "Hello from the scripted model (2 messages)."],
      ["user", "Again"],
    ],
  );
  assert.equal(b.previous_response_id, a.id);
  // A stored response can be read back; one with store: false can't.
  assert.equal((await (await fetch(`${co.url}/v1/responses/${a.id}`)).json()).id, a.id);
  const c = await (await post(co, "/v1/responses", { model: "qwen3:0.6b", input: "x", store: false })).json();
  assert.equal((await fetch(`${co.url}/v1/responses/${c.id}`)).status, 404);
  const gone = await post(co, "/v1/responses", { model: "qwen3:0.6b", input: "x", previous_response_id: "resp_nope" });
  assert.equal(gone.status, 404);
  assert.equal((await gone.json()).error.code, "previous_response_not_found");
});

test("tool calls: a streamed function call round-trips; Codex's custom (apply_patch) and namespaced tools come back in their own shapes", async (t) => {
  // Pure translation, both directions.
  const plan = T.responsesToChat({
    model: "m",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "fix it" }] },
      { type: "custom_tool_call", call_id: "c1", name: "apply_patch", input: "*** Begin Patch\n*** End Patch" },
      { type: "custom_tool_call_output", call_id: "c1", output: "ok" },
      { type: "function_call", call_id: "c2", name: "create_goal", namespace: "goals", arguments: '{"objective":"x"}' },
      { type: "function_call_output", call_id: "c2", output: [{ type: "input_text", text: "made" }] },
      { type: "reasoning", summary: [] },
    ],
    tools: [
      { type: "custom", name: "apply_patch", description: "Patch files", format: { type: "grammar", syntax: "lark", definition: "start: patch" } },
      { type: "namespace", name: "goals", description: "Goals", tools: [{ type: "function", name: "create_goal", parameters: { type: "object", properties: { objective: { type: "string" } } } }] },
      { type: "web_search" },
    ],
  });
  validChat(plan.chat, "plan");
  assert.deepEqual(plan.chat.tools.map((x) => x.function.name), ["apply_patch", "goals__create_goal"]);
  assert.match(plan.chat.tools[0].function.description, /lark grammar:\nstart: patch/);
  assert.deepEqual(JSON.parse(plan.chat.messages[1].tool_calls[0].function.arguments), { input: "*** Begin Patch\n*** End Patch" });
  assert.equal(plan.chat.messages[3].tool_calls[0].function.name, "goals__create_goal");
  assert.equal(plan.chat.messages[4].content, "made");
  const r = T.chatToResponse(
    {
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: null,
            tool_calls: [
              { id: "k1", type: "function", function: { name: "apply_patch", arguments: JSON.stringify({ input: "*** Begin Patch\n*** End Patch" }) } },
              { id: "k2", type: "function", function: { name: "goals__create_goal", arguments: '{"objective":"y"}' } },
            ],
          },
        },
      ],
    },
    plan,
    "m",
  );
  assert.deepEqual(
    r.output.map((o) => [o.type, o.name, o.namespace, o.input ?? o.arguments]),
    [
      ["custom_tool_call", "apply_patch", undefined, "*** Begin Patch\n*** End Patch"],
      ["function_call", "create_goal", "goals", '{"objective":"y"}'],
    ],
  );

  // Through the gateway, streamed, with the reasoning a server sends.
  const { co } = await pool(t, { reasoning: true });
  const tool = { type: "function", name: "shell", parameters: { type: "object", properties: { command: { type: "array", items: { type: "string" } } }, required: ["command"] } };
  const first = validResponsesStream(await events(await post(co, "/v1/responses", { model: "qwen3:0.6b", input: "ls please", tools: [tool], stream: true })), "stream 1");
  assert.deepEqual(first.output.map((o) => o.type), ["reasoning", "function_call"]);
  const call = first.output[1];
  assert.deepEqual(JSON.parse(call.arguments), { command: ["ls"] });
  const second = validResponsesStream(
    await events(await post(co, "/v1/responses", { model: "qwen3:0.6b", input: [{ role: "user", content: "ls please" }, call, { type: "function_call_output", call_id: call.call_id, output: "a.txt" }], tools: [tool], stream: true })),
    "stream 2",
  );
  assert.equal(second.output.at(-1).content[0].text, "Done. The tool said: a.txt");
  assert.equal(second.usage.input_tokens, 42);
});

test("/v1/messages: Claude Code's shapes (system among messages, tool_result, tool_use) and Anthropic-style errors", async (t) => {
  const { co, engine } = await pool(t);
  const tools = [{ name: "Bash", description: "Run a command", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }];
  const m1 = await (await post(co, "/v1/messages", { model: "qwen3:0.6b", max_tokens: 100, system: [{ type: "text", text: "You are terse." }], messages: [{ role: "user", content: "list files" }], tools })).json();
  assert.equal(m1.type, "message");
  assert.equal(m1.stop_reason, "tool_use");
  const use = m1.content.find((b) => b.type === "tool_use");
  assert.deepEqual(use.input, { command: "ls" });
  const m2 = await (
    await post(co, "/v1/messages", {
      model: "qwen3:0.6b",
      max_tokens: 100,
      messages: [
        { role: "user", content: "list files" },
        { role: "system", content: "A note from the harness." },
        { role: "assistant", content: [{ type: "text", text: "Looking." }, use] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: [{ type: "text", text: "README.md" }] }] },
      ],
      tools,
    })
  ).json();
  validChat(engine.chats.at(-1), "m2");
  assert.deepEqual(engine.chats.at(-1).messages.map((m) => m.role), ["user", "user", "assistant", "tool"], "a system message is the first or none");
  assert.equal(m2.stop_reason, "end_turn");
  assert.equal(m2.usage.output_tokens, 7);
  const count = await (await post(co, "/v1/messages/count_tokens", { model: "qwen3:0.6b", messages: [{ role: "user", content: "hello there" }] })).json();
  assert.ok(count.input_tokens > 0);
  // Errors in Anthropic's shape, so Claude Code shows them.
  const bad = await post(co, "/v1/messages", { model: "claude-sonnet-9", max_tokens: 10, messages: [{ role: "user", content: "hi" }] });
  assert.equal(bad.status, 404);
  const e = await bad.json();
  assert.equal(e.type, "error");
  assert.equal(e.error.type, "not_found_error");
  assert.match(e.error.message, /not on any Maison server/);
});

test("/v1/embeddings goes to an embedding model (never a chat model); chat requests never go to an embedding model", async (t) => {
  const { co, engine } = await pool(t);
  const list = (await (await fetch(`${co.url}/v1/models`)).json()).data;
  assert.deepEqual(list.map((m) => [m.id, m.capabilities.embeddings]), [
    ["qwen3:0.6b", false],
    ["nomic-embed-text", true],
  ]);
  const r = await (await post(co, "/v1/embeddings", { input: "hello" })).json();
  assert.equal(r.data[0].embedding.length, 8);
  assert.equal(engine.embeds[0].model, "nomic-embed-text", "no model named: the loaded embedding model");
  assert.equal(engine.embeds[0].encoding_format, undefined);
  const chatToEmbed = await post(co, "/v1/chat/completions", { model: "nomic-embed-text", messages: [{ role: "user", content: "hi" }] });
  assert.equal(chatToEmbed.status, 404);
  const embedToChat = await post(co, "/v1/embeddings", { model: "qwen3:0.6b", input: "x" });
  assert.equal(embedToChat.status, 404);
});

test("pictures in tool results reach a model that sees pictures, after all the results; another model is told they were left out", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
  const body = {
    model: "m",
    messages: [
      { role: "user", content: "look" },
      { role: "assistant", content: ["t1", "t2"].map((id) => ({ type: "tool_use", id, name: "Shot", input: {} })) },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [image] }, { type: "tool_result", tool_use_id: "t2", content: "ok" }] },
    ],
  };
  const url = "data:image/png;base64,AAAA";
  const pictures = (chat) => chat.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === "image_url").map((p) => p.image_url.url);
  const sees = T.messagesToChat(body, true);
  validChat(sees.chat ?? sees, "messages");
  assert.deepEqual((sees.chat ?? sees).messages.map((m) => m.role), ["user", "assistant", "tool", "tool", "user"]);
  assert.deepEqual(pictures(sees.chat ?? sees), [url]);
  const blind = T.messagesToChat(body, false);
  assert.deepEqual(pictures(blind.chat ?? blind), []);
  assert.match(JSON.stringify(blind.chat ?? blind), /picture\(s\) left out/);
  const input = [
    { role: "user", content: "look" },
    { type: "function_call", call_id: "c1", name: "shot", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: [{ type: "input_image", image_url: url }] },
  ];
  const r = T.responsesToChat({ model: "m", input }, undefined, true);
  assert.deepEqual(pictures(r.chat ?? r), [url]);
});

test("one system message, at the start: some models' templates refuse any other", async () => {
  const { messagesToChat, responsesToChat } = await import("../../packages/coordinator/dist/translate.js");
  const say = (role, text) => ({ type: "message", role, content: [{ type: "input_text", text }] });
  const codex = responsesToChat({ model: "m", instructions: "A", input: [say("developer", "B"), say("user", "hi"), say("developer", "C"), say("user", "go")] }).chat.messages;
  assert.deepEqual(codex, [{ role: "system", content: "A\n\nB" }, { role: "user", content: "hi" }, { role: "user", content: "C" }, { role: "user", content: "go" }]);
  const claude = messagesToChat({ model: "m", system: "A", messages: [{ role: "user", content: "hi" }, { role: "system", content: "B" }, { role: "user", content: "go" }] }).chat.messages;
  assert.deepEqual(claude.map((m) => m.role), ["system", "user", "user", "user"]);
});

test("a tool call that was cut off is told as cut off, streamed or whole", async () => {
  const { chatToMessage, MessagesStream, chatToResponse, ResponsesStream, responsesToChat } = await import("../../packages/coordinator/dist/translate.js");
  const call = (args, i = 0) => ({ index: i, id: `c${i}`, function: { name: "write_file", arguments: args } });
  const whole = (finish_reason, ...tool_calls) => chatToMessage({ choices: [{ finish_reason, message: { content: "Writing.", tool_calls } }] }, "m");
  const cut = whole("length", call('{"path":"a"}'), call('{"path":"b', 1));
  assert.equal(cut.stop_reason, "max_tokens");
  assert.deepEqual(cut.content.map((c) => c.input ?? c.text), ["Writing.", { path: "a" }]);
  assert.equal(whole("tool_calls", call('{"path":"a"}')).stop_reason, "tool_use");
  assert.equal(whole("stop", call('{"path":"a"}')).stop_reason, "tool_use", "some servers say stop");
  const s = new MessagesStream("m");
  s.chunk({ choices: [{ delta: { tool_calls: [call('{"path":"a')] } }] });
  s.chunk({ choices: [{ delta: {}, finish_reason: "length" }] });
  assert.match(s.end(), /"stop_reason":"max_tokens"/);
  // Codex runs a call as soon as it is told that it is done.
  const plan = responsesToChat({ model: "m", input: "hi" });
  const calls = [call('{"path":"a"}'), call('{"path":"b', 1), call("", 2)];
  assert.deepEqual(chatToResponse({ choices: [{ finish_reason: "length", message: { tool_calls: calls } }] }, plan, "m").output.map((o) => o.arguments), ['{"path":"a"}']);
  const r = new ResponsesStream(plan, "m");
  r.chunk({ choices: [{ delta: { tool_calls: calls }, finish_reason: "length" }] });
  const end = r.end();
  assert.equal(end.text.match(/^event: response\.output_item\.done$/gm).length, 1);
  assert.equal(end.response.status, "incomplete");
});
