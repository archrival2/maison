// The OpenAI-compatible gateway at /v1, and list_models / ask_local_model / get_answer on the HTTP MCP endpoint.
// Routing by model name to the server pinned to it (never another model: that would reload the server), streaming
// passed through as it comes, fallback before the first byte, a clean error when a server dies mid-stream,
// a per-server concurrency limit shared with AI summaries, and OpenAI-style errors when there is no model at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { FakeWorker, sleep, startCoordinator, waitFor } from "../helpers.mjs";

const MODEL = "hf:AtomicChat/Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-IQ4_XS-00001-of-00002.gguf";
const SHORT = "Qwen4-35B-A3B-IQ4_XS";
const chunk = (t) => `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: t } }] })}\n\n`;

/**
 * A fake model server. mode: "ok" | "drop" (dies after two chunks) | "hold" (waits for release()) | "error" (reports
 * one after two chunks, as vLLM and llama.cpp do) | "cut" (ends after two chunks as if it had finished).
 */
async function modelServer({ mode = "ok", gapMs = 300 } = {}) {
  const seen = [];
  let releaseAll;
  const held = new Promise((r) => (releaseAll = r));
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: MODEL }] }));
    const b = JSON.parse(body);
    seen.push({ body: b, host: req.headers.host });
    if (mode === "hold") await held;
    if (!b.stream) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: `answer to: ${b.messages[0].content}` } }] }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk("Hel"));
    await sleep(gapMs);
    res.write(chunk("lo"));
    if (mode === "drop") return void setTimeout(() => req.socket.destroy(), 30);
    if (mode === "error") return void res.end(`data: ${JSON.stringify({ error: { message: "out of memory" } })}\n\n`);
    if (mode === "cut") return void res.end();
    await sleep(gapMs);
    res.end(chunk("!") + "data: [DONE]\n\n");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}/v1`, seen, release: () => releaseAll(), close: () => (srv.closeAllConnections(), new Promise((r) => srv.close(r))) };
}

/** A worker reporting a server with MODEL pinned and loaded; the coordinator reaches it through the relay. */
async function worker(co, id, url) {
  const fw = new FakeWorker(co.url, id, { relay: { gpuengine: url } });
  await fw.connect();
  fw.heartbeat(
    url
      ? { llm: [{ id: "gpuengine", engine: "gpuengine", url, models: [MODEL, "other-model"], entries: [{ id: MODEL, loaded: true }, { id: "other-model", loaded: false }], model: MODEL, loaded: true }] }
      : {},
  );
  // The summaries in these tests come from a model that passed the eval.
  if (url) co.c.db.prepare("INSERT OR REPLACE INTO model_evals (model_key, set_hash, named, total, contradictions, passed, ran_at) VALUES (?, ?, 20, 20, 0, 1, 0)").run(`${id}/gpuengine/${MODEL}`, co.c.evals.hash);
  await sleep(50);
  return fw;
}

const post = (co, path, body) => fetch(`${co.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const chat = (co, over = {}) => post(co, "/v1/chat/completions", { model: SHORT, messages: [{ role: "user", content: "hi" }], ...over });

async function mcp(co, name, args = {}) {
  const r = await fetch(`${co.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const j = await r.json();
  return { text: j.result?.content?.[0]?.text ?? JSON.stringify(j), isError: !!j.result?.isError };
}

/** Read an SSE response: the chunks' text, when the first one arrived, and any error event. */
async function readStream(r, t0) {
  const dec = new TextDecoder();
  let buf = "";
  let firstAt;
  for await (const part of r.body) {
    firstAt ??= Date.now() - t0;
    buf += dec.decode(part, { stream: true });
  }
  const events = buf.split("\n\n").filter((e) => e.startsWith("data: ")).map((e) => e.slice(6));
  const json = events.filter((e) => e !== "[DONE]").map((e) => JSON.parse(e));
  return { text: json.map((e) => e.choices?.[0]?.delta?.content ?? "").join(""), error: json.find((e) => e.error)?.error, done: events.includes("[DONE]"), firstAt };
}

test("no model server anywhere: an empty model list, OpenAI-style 503 for completions, plain 'no local model' from the MCP tools", async () => {
  const co = await startCoordinator();
  const fw = await worker(co, "plain");
  try {
    const models = await (await fetch(`${co.url}/v1/models`)).json();
    assert.deepEqual(models, { object: "list", data: [] });
    const r = await chat(co);
    assert.equal(r.status, 503);
    assert.ok(r.headers.get("retry-after"));
    const e = await r.json();
    assert.equal(e.error.code, "no_local_model");
    assert.equal(e.error.type, "service_unavailable");
    assert.match((await mcp(co, "list_models")).text, /^No local models/);
    const ask = await mcp(co, "ask_local_model", { prompt: "hi" });
    assert.equal(ask.isError, false, "not an error that breaks the agent's flow");
    assert.match(ask.text, /No local model is available/);
  } finally {
    await fw.close();
    await co.close();
  }
});

test("a streamed completion is routed by model name to the pinned model and passed through as it comes", async () => {
  const m = await modelServer();
  const co = await startCoordinator();
  const fw = await worker(co, "pc-2", m.url);
  try {
    const list = await (await fetch(`${co.url}/v1/models`)).json();
    assert.deepEqual(list.data.map((x) => [x.id, x.name, x.servers]), [[MODEL, SHORT, ["pc-2"]]]);
    const t0 = Date.now();
    const r = await chat(co, { stream: true });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-maison-server"), "pc-2");
    const s = await readStream(r, t0);
    assert.equal(s.text, "Hello!");
    assert.ok(s.done);
    assert.ok(s.firstAt < 250, `first chunk after ${s.firstAt} ms: the stream was buffered (server waits 300 ms between chunks)`);
    assert.equal(m.seen[0].body.model, MODEL, "the pinned id, whatever name the client used");
    assert.equal(m.seen[0].host, new URL(m.url).host);
  } finally {
    await fw.close();
    await co.close();
    await m.close();
  }
});

test("a model that isn't loaded anywhere is refused with what is loaded and why; nothing reaches a server", async () => {
  const m = await modelServer();
  const co = await startCoordinator();
  const fw = await worker(co, "pc-2", m.url);
  try {
    const r = await chat(co, { model: "other-model" });
    assert.equal(r.status, 404);
    const e = await r.json();
    assert.equal(e.error.code, "model_not_loaded");
    assert.match(e.error.message, new RegExp(`Loaded now: ${MODEL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(on pc-2\\)`));
    assert.match(e.error.message, /18-220 s/);
    assert.equal(m.seen.length, 0);
    const ask = await mcp(co, "ask_local_model", { prompt: "hi", model: "other-model" });
    assert.equal(ask.isError, true);
  } finally {
    await fw.close();
    await co.close();
    await m.close();
  }
});

test("a server that fails before the first byte: the next one answers; one that dies mid-stream: the client gets an error event and the stream ends", async () => {
  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  const deadPort = closed.address().port;
  await new Promise((r) => closed.close(r));
  const good = await modelServer({ gapMs: 20 });
  const co = await startCoordinator({ core: { aiSummaries: { enabled: false, workers: ["pc-2", "pc-1"] } } });
  const a = await worker(co, "pc-2", `http://127.0.0.1:${deadPort}/v1`); // its server refuses connections
  const b = await worker(co, "pc-1", good.url);
  try {
    const r = await chat(co, { stream: true });
    assert.equal(r.headers.get("x-maison-server"), "pc-1");
    assert.equal((await readStream(r, Date.now())).text, "Hello!");
  } finally {
    await a.close();
    await b.close();
    await co.close();
    await good.close();
  }

  const dying = await modelServer({ mode: "drop", gapMs: 20 });
  const co2 = await startCoordinator();
  const w = await worker(co2, "pc-2", dying.url);
  try {
    const r = await chat(co2, { stream: true });
    const s = await Promise.race([readStream(r, Date.now()), sleep(5000).then(() => "hung")]);
    assert.notEqual(s, "hung", "the client must not hang");
    assert.equal(s.text, "Hello", "what arrived before the failure");
    assert.equal(s.error.code, "upstream_disconnected");
    assert.equal(s.done, false);
  } finally {
    await w.close();
    await co2.close();
    await dying.close();
  }
});

test("per-server concurrency: excess requests wait briefly, then 503 with Retry-After; AI summaries count against the same limit", async () => {
  const m = await modelServer({ mode: "hold" });
  const co = await startCoordinator({ core: { gateway: { concurrency: 1, queueMs: 200 } } });
  const fw = await worker(co, "pc-2", m.url);
  try {
    const first = chat(co, { stream: true });
    await sleep(100);
    assert.equal(co.c.gateway.inFlight("pc-2"), 1);
    const t0 = Date.now();
    const r = await chat(co, { stream: true });
    assert.equal(r.status, 503);
    assert.ok(Date.now() - t0 >= 180, "it waited for a slot first");
    assert.equal(r.headers.get("retry-after"), "5");
    assert.equal((await r.json()).error.code, "backend_busy");
    m.release();
    await readStream(await first, Date.now());
    await sleep(50);
    assert.equal(co.c.gateway.inFlight("pc-2"), 0, "the slot is given back");
  } finally {
    await fw.close();
    await co.close();
    await m.close();
  }

  // A summary in progress holds one of the server's slots.
  const slow = await modelServer({ mode: "hold" });
  const co2 = await startCoordinator({ core: { aiSummaries: { enabled: true }, gateway: { concurrency: 1, queueMs: 100 } } });
  const f2 = new FakeWorker(co2.url, "pc-2", {
    relay: { gpuengine: slow.url },
    onJob: (job, w) => {
      w.send({ type: "job_started", jobId: job.jobId });
      w.send({ type: "job_done", jobId: job.jobId, status: "failed", exitCode: 1, durationMs: 5, summary: { failures: [{ name: "T" }], errors: [], steps: [] } });
    },
  });
  try {
    await f2.connect();
    f2.heartbeat({ llm: [{ id: "gpuengine", engine: "gpuengine", url: slow.url, models: [MODEL], entries: [{ id: MODEL, loaded: true }], model: MODEL, loaded: true }] });
    co2.c.db.prepare("INSERT OR REPLACE INTO model_evals (model_key, set_hash, named, total, contradictions, passed, ran_at) VALUES (?, ?, 20, 20, 0, 1, 0)").run(`pc-2/gpuengine/${MODEL}`, co2.c.evals.hash);
    await sleep(50);
    co2.c.submitJob({ repoName: "t", source: { kind: "git", url: "x", ref: "main" }, type: "shell", action: "run", command: "x", requirements: { workerId: "pc-2" } });
    await sleep(200);
    assert.equal(co2.c.gateway.inFlight("pc-2"), 1, "the summary took the slot");
    assert.equal((await chat(co2)).status, 503);
    slow.release();
    await co2.c.aiIdle();
  } finally {
    await f2.close();
    await co2.close();
    await slow.close();
  }
});

test("ask_local_model returns a request id at once; get_answer waits for the answer", async () => {
  const m = await modelServer();
  const co = await startCoordinator();
  const fw = await worker(co, "pc-2", m.url);
  try {
    assert.match((await mcp(co, "list_models")).text, new RegExp(`short name ${SHORT}; on pc-2 \\(0 running\\)`));
    const started = await mcp(co, "ask_local_model", { prompt: "what is 2+2?", maxTokens: 50 });
    const id = started.text.match(/q-[0-9a-f]+/)?.[0];
    assert.ok(id, started.text);
    const a = await mcp(co, "get_answer", { requestId: id, waitSec: 10 });
    assert.match(a.text, /^ANSWER from Qwen4-35B-A3B-IQ4_XS on pc-2 .*\nanswer to: what is 2\+2\?/);
    assert.equal(m.seen.at(-1).body.max_tokens, 50);
    assert.equal(m.seen.at(-1).body.model, MODEL);
    assert.equal((await mcp(co, "get_answer", { requestId: "q-nope" })).isError, true);
  } finally {
    await fw.close();
    await co.close();
    await m.close();
  }
});

test("an answer that isn't streamed may take longer than the wait for a stream's start", async () => {
  const { Gateway } = await import("../../packages/coordinator/dist/gateway.js");
  const { directUpstream } = await import("../../packages/coordinator/dist/upstream.js");
  const srv = await modelServer({ mode: "hold" });
  const failed = [];
  const t = { workerId: "w", model: "m", key: "w/x", up: directUpstream(srv.url), optionalParams: [], loaded: true, info: {}, engine: "x" };
  const host = { llmTargets: () => [t], llmServers: () => [], llmBackedOff: () => undefined, llmFailed: (_w, why) => failed.push(why), llmOk() {}, refusedParams: () => new Set(), refuseParam() {} };
  const g = new Gateway(host, { firstByteMs: 100 });
  const front = http.createServer((q, r) => void g.proxy("/chat/completions", { model: "m", messages: [{ role: "user", content: "hi" }] }, q, r).catch((e) => (r.writeHead(e.status ?? 500), r.end(e.message))));
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  try {
    const answer = fetch(`http://127.0.0.1:${front.address().port}/`);
    await sleep(500);
    srv.release();
    const r = await answer;
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal((await r.json()).choices[0].message.content, "answer to: hi");
    assert.deepEqual(failed, [], "the server isn't set aside");
  } finally {
    front.closeAllConnections();
    front.close();
    await srv.close();
  }
});

test("a model may think long before its first word, also when its server has answered already; silence after that is a stall", async () => {
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: MODEL }] }));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
    await sleep(900);
    res.write(chunk("hello"));
    if (!body.includes("stall")) res.end("data: [DONE]\n\n");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const co = await startCoordinator({ core: { gateway: { firstByteMs: 20_000, idleMs: 300 } } });
  const w = await worker(co, "a", `http://127.0.0.1:${srv.address().port}/v1`);
  const ask = async (content) => (await post(co, "/v1/messages", { model: SHORT, max_tokens: 50, stream: true, messages: [{ role: "user", content }] })).text();
  try {
    const ok = await ask("hi");
    assert.match(ok, /"text":"hello"/);
    assert.match(ok, /message_stop/);
    assert.equal(co.c.aiBackedOff("a"), undefined, "slow isn't failing");
    // A client that gives up soon says nothing about the server; one that waited long for nothing does.
    const leave = (ms) => assert.rejects(fetch(`${co.url}/v1/messages`, { method: "POST", signal: AbortSignal.timeout(ms), headers: { "content-type": "application/json" }, body: JSON.stringify({ model: SHORT, max_tokens: 5, messages: [{ role: "user", content: "hi" }], stream: true }) }).then((r) => r.text()));
    await leave(100);
    await sleep(100);
    assert.equal(co.c.aiBackedOff("a"), undefined);
    await leave(700);
    await waitFor(() => co.c.aiBackedOff("a"), { what: "the server to be tried last" });
    assert.match(await ask("stall"), /stopped sending in the middle of the answer/);
  } finally {
    await w.close();
    await co.close();
    srv.closeAllConnections();
    srv.close();
  }
});

test("translated answers: a server that reports an error, or stops, mid-answer never looks finished", async () => {
  for (const [mode, says] of [["error", /reported an error \(out of memory\)/], ["cut", /stopped sending/]]) {
    const m = await modelServer({ mode, gapMs: 5 });
    const co = await startCoordinator();
    const w = await worker(co, "pc-2", m.url);
    try {
      const msg = await (await post(co, "/v1/messages", { model: SHORT, max_tokens: 50, stream: true, messages: [{ role: "user", content: "hi" }] })).text();
      assert.match(msg, /^event: error$/m, mode);
      assert.match(msg, says);
      assert.doesNotMatch(msg, /message_stop/);
      const res = await (await post(co, "/v1/responses", { model: SHORT, stream: true, input: "hi" })).text();
      assert.match(res, /^event: response\.failed$/m, mode);
      assert.doesNotMatch(res, /response\.completed/);
    } finally {
      await w.close();
      await co.close();
      await m.close();
    }
  }
});

test("a request whose client left while it waited for a slot never reaches the model server", async () => {
  const m = await modelServer({ mode: "hold" });
  const co = await startCoordinator({ core: { gateway: { concurrency: 1, queueMs: 10_000 } } });
  const w = await worker(co, "pc-2", m.url);
  try {
    const first = chat(co);
    await sleep(100);
    const gone = new AbortController();
    const left = fetch(`${co.url}/v1/chat/completions`, { method: "POST", signal: gone.signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ model: SHORT, messages: [{ role: "user", content: "left" }] }) }).catch((e) => e.name);
    await sleep(100);
    gone.abort();
    assert.equal(await left, "AbortError");
    await sleep(100);
    m.release();
    assert.equal((await first).status, 200);
    assert.equal((await chat(co)).status, 200, "its slot is free for the next");
    assert.deepEqual(m.seen.map((s) => s.body.messages[0].content), ["hi", "hi"]);
  } finally {
    await w.close();
    await co.close();
    await m.close();
  }
});

test("a client that stops reading an answer is cut off, and the model server isn't blamed for it", async () => {
  // It has sent far more than fits in between, and is still at it.
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req);
    if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: MODEL }] }));
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (let i = 0; i < 400; i++) res.write(chunk("x".repeat(60_000)));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const co = await startCoordinator({ core: { gateway: { idleMs: 1000, concurrency: 1 } } });
  const fw = await worker(co, "a", `http://127.0.0.1:${srv.address().port}/v1`);
  const s = net.connect(co.port, "127.0.0.1");
  try {
    const body = JSON.stringify({ model: SHORT, stream: true, messages: [{ role: "user", content: "hi" }] });
    s.on("error", () => {});
    s.write(`POST /v1/chat/completions HTTP/1.1\r\nhost: 127.0.0.1:${co.port}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
    s.pause();
    await waitFor(() => co.c.gateway.inFlight("a") === 1, { what: "the answer to start" });
    await waitFor(() => co.c.gateway.inFlight("a") === 0, { timeoutMs: 30_000, what: "the client to be cut off" });
    assert.equal(co.c.aiBackedOff("a"), undefined);
  } finally {
    s.destroy();
    await fw.close();
    await co.close();
    srv.closeAllConnections();
    srv.close();
  }
});
