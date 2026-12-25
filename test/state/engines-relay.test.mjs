// Any OpenAI-compatible engine. Workers find a GPU-loaded engine, Ollama and LM Studio on their default ports with
// no model config (here: replay doubles on moved ports); found servers are listed but not used until exposed;
// requests reach them through the worker's own connection (relay), never directly; a model that isn't loaded is
// never requested (unless the owner allows loading on that server); a server that refuses an optional parameter
// gets it dropped once and remembered; servers registered by URL work without a worker; summaries come only from
// models that passed the eval; heartbeats keep coming while 4 long answers stream.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FakeWorker, ROOT, shellJob, sleep, startCoordinator, startRealWorker, waitFor, waitJobs } from "../helpers.mjs";

const { parseTestOutput, parseErrors, loadDefinitions, builtinDefinitionsDir } = await import(pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href);
const { RelayServer } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/relay.js")).href);
const ENGINES = loadDefinitions([builtinDefinitionsDir(), path.join(ROOT, "test/fixtures/definitions")]).engines;

const chunk = (t) => `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: t } }] })}\n\n`;

/**
 * A summary the way a good model writes it: the failing test (or "build/compile") that Maison's parser finds in the
 * log of the prompt. A "bad" model says nothing failed.
 */
function summaryFor(prompt, bad) {
  if (bad) return "Failed: nothing\nCause: the run looks fine.\nWhere: unknown";
  const log = prompt.split("--- LOG ---")[1]?.split("--- END LOG ---")[0] ?? "";
  const lines = log.split("\n");
  const f = parseTestOutput(lines).failures[0];
  const name = f ? f.name : parseErrors(lines).length ? "build/compile" : "unknown";
  return `Failed: ${name}\nCause: see the log.\nWhere: unknown`;
}

/**
 * A replay double of an engine: its model list, its own loaded-model API, chat completions (streamed with gaps, or
 * fast and large for the backpressure test), parameters it refuses with a 400, and every request it got.
 */
async function engine(kind, o = {}) {
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const u = req.url;
    const json = (code, v) => (res.writeHead(code, { "content-type": "application/json" }), res.end(JSON.stringify(v)));
    if (req.method === "GET" && u.endsWith("/models") && !u.startsWith("/api/")) return json(200, { object: "list", data: o.models.map((m) => (typeof m === "string" ? { id: m, object: "model" } : m)) });
    if (kind === "ollama" && u === "/api/ps") return json(200, { models: (o.loaded ?? []).map((n) => ({ name: n, model: n, context_length: 4096 })) });
    if (kind === "lmstudio" && u === "/api/v0/models") return json(200, { object: "list", data: o.native });
    seen.push({ method: req.method, url: u, body: body ? JSON.parse(body) : undefined });
    if (!u.endsWith("/chat/completions")) return json(404, { error: "not found" });
    const b = JSON.parse(body);
    for (const p of o.refuse ?? []) if (p in b) return json(400, { error: `Unrecognized request argument supplied: ${p}` });
    const prompt = b.messages?.[0]?.content ?? "";
    if (!b.stream) return json(200, { choices: [{ message: { role: "assistant", content: prompt.includes("--- LOG ---") ? summaryFor(prompt, o.bad) : `${kind} says hi to ${b.model}` } }] });
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (o.bigChunks || o.bigMs) {
      // Fast and large: as much as the relay lets through (a number of chunks, or for a while).
      const piece = chunk("x".repeat(8000));
      const until = Date.now() + (o.bigMs ?? 0);
      for (let i = 0; o.bigMs ? Date.now() < until : i < o.bigChunks; i++) if (!res.write(piece)) await new Promise((r) => res.once("drain", r));
      return res.end("data: [DONE]\n\n");
    }
    res.write(chunk("Hel"));
    await sleep(o.gapMs ?? 300);
    res.write(chunk("lo"));
    await sleep(o.gapMs ?? 300);
    res.end(chunk("!") + "data: [DONE]\n\n");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const chats = () => seen.filter((s) => s.url.endsWith("/chat/completions"));
  return { port, seen, chats, close: () => (srv.closeAllConnections(), new Promise((r) => srv.close(r))) };
}

const ollamaDouble = (o = {}) => engine("ollama", { models: ["qwen3:0.6b", "llama3.2:1b"], loaded: ["qwen3:0.6b"], ...o });
const lmstudioDouble = (o = {}) =>
  engine("lmstudio", {
    models: ["qwen2.5-0.5b-instruct", "text-embedding-nomic", "gemma-3-1b"],
    native: [
      { id: "qwen2.5-0.5b-instruct", type: "llm", state: "loaded", max_context_length: 32768, loaded_context_length: 4096, capabilities: ["tool_use"] },
      { id: "text-embedding-nomic", type: "embeddings", state: "loaded", max_context_length: 2048 },
      { id: "gemma-3-1b", type: "vlm", state: "not-loaded", max_context_length: 8192 },
    ],
    refuse: ["reasoning_effort"],
    ...o,
  });
const MAG = "hf:Org/Repo/Model-Q4-00001-of-00002.gguf";
const gpuEngineDouble = () =>
  engine("gpuengine", {
    models: [
      { id: MAG, name: "Model Q4", context_length: 65536, architecture: { input_modalities: ["text", "image"] }, supported_parameters: ["tools", "reasoning_effort"] },
      { id: "hf:Org/Other/Other-Q2.gguf", context_length: 1048576 },
    ],
  });

/** A port nothing listens on. */
async function deadPort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

const post = (co, p, body) => fetch(`${co.url}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const chat = (co, model, over = {}) => post(co, "/v1/chat/completions", { model, messages: [{ role: "user", content: "hi" }], ...over });

async function mcp(co, name, args = {}) {
  const r = await fetch(`${co.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const j = await r.json();
  return { text: j.result?.content?.[0]?.text ?? JSON.stringify(j), isError: !!j.result?.isError };
}

async function readStream(r, t0) {
  const dec = new TextDecoder();
  let buf = "";
  let firstAt;
  let lastAt;
  for await (const part of r.body) {
    firstAt ??= Date.now() - t0;
    lastAt = Date.now() - t0;
    buf += dec.decode(part, { stream: true });
  }
  const events = buf.split("\n\n").filter((e) => e.startsWith("data: ")).map((e) => e.slice(6));
  const json = events.filter((e) => e !== "[DONE]").map((e) => JSON.parse(e));
  return { text: json.map((e) => e.choices?.[0]?.delta?.content ?? "").join(""), done: events.includes("[DONE]"), firstAt, spreadMs: (lastAt ?? 0) - (firstAt ?? 0), bytes: buf.length };
}

/** A real worker that looks for the known engines with their ports moved to the doubles (no model config at all). */
async function detectingWorker(co, ports, extraEnv = {}) {
  const dead = await deadPort();
  const all = { gpuengine: dead, ollama: dead, lmstudio: dead, jan: dead, koboldcpp: dead, magnitude: dead, ...ports };
  return startRealWorker(co.url, {
    workerId: "real",
    env: { MAISON_LLM_DETECT: "1", MAISON_ENGINE_PORTS: Object.entries(all).map(([k, v]) => `${k}=${v}`).join(","), MAISON_LLM_PROBE_MS: "300", ...extraEnv },
  });
}

test("found, not exposed, then used through the relay: detection with no config, metadata, never-load, allowLoading, portable parameters, ask_local_model", async () => {
  const ollama = await ollamaDouble();
  const lms = await lmstudioDouble();
  const mag = await gpuEngineDouble();
  const co = await startCoordinator();
  const w = await detectingWorker(co, { ollama: ollama.port, lmstudio: lms.port, gpuengine: mag.port });
  try {
    // Found, and each engine's metadata read (on a loaded machine the context lengths can come a probe later).
    const meta = () => {
      const by = Object.fromEntries(co.c.models.servers().filter((s) => s.owner === "real").map((s) => [s.id, s]));
      return ["ollama", "lmstudio"].every((e) => by[e]?.models?.some((x) => x.loaded && x.contextLength)) && by.gpuengine?.models?.some((x) => x.contextLength);
    };
    await waitFor(() => co.c.models.servers().filter((s) => s.owner === "real").length === 3 && meta(), { timeoutMs: 20_000, what: `three servers found with their metadata\n${w.log()}` });
    const by = Object.fromEntries(co.c.models.servers().map((s) => [s.id, s]));
    // Found, not exposed: listed, used for nothing.
    for (const s of Object.values(by)) {
      assert.equal(s.exposed, false, s.id);
      assert.match(s.note, /found, not exposed: add "real\/\w+" to models.expose/);
    }
    assert.deepEqual((await (await fetch(`${co.url}/v1/models`)).json()).data, []);
    const refused = await chat(co, "qwen3:0.6b");
    assert.equal(refused.status, 404);
    assert.equal((await refused.json()).error.code, "model_not_exposed");
    assert.match((await mcp(co, "list_models")).text, /real\/ollama \(ollama, 2 model\(s\)\): found, not exposed/);

    // Loaded state and metadata, the way each engine reports them.
    const m = (srv, id) => by[srv].models.find((x) => x.id === id);
    assert.deepEqual(m("ollama", "qwen3:0.6b"), { id: "qwen3:0.6b", loaded: true, contextLength: 4096 });
    assert.equal(m("ollama", "llama3.2:1b").loaded, false);
    assert.deepEqual(m("lmstudio", "qwen2.5-0.5b-instruct"), { id: "qwen2.5-0.5b-instruct", loaded: true, contextLength: 4096, tools: true });
    assert.equal(m("lmstudio", "text-embedding-nomic").embeddings, true);
    assert.deepEqual([m("lmstudio", "gemma-3-1b").vision, m("lmstudio", "gemma-3-1b").loaded], [true, false]);
    assert.deepEqual(m("gpuengine", MAG), { id: MAG, loaded: false, contextLength: 65536, tools: true, vision: true });
    assert.equal(by.gpuengine.engine, "gpuengine");

    // Exposed: the loaded models are offered (not the unloaded one), with metadata.
    co.c.opts.models = { expose: ["*/ollama", "real/lmstudio"] };
    const list = (await (await fetch(`${co.url}/v1/models`)).json()).data;
    // Chat models, and (for /v1/embeddings) the loaded embedding model.
    assert.deepEqual(list.map((x) => [x.id, x.capabilities.embeddings]).sort(), [["qwen2.5-0.5b-instruct", false], ["qwen3:0.6b", false], ["text-embedding-nomic", true]]);
    assert.deepEqual(list.find((x) => x.id === "qwen2.5-0.5b-instruct").capabilities, { tools: true, vision: false, embeddings: false });
    assert.equal(list.find((x) => x.id === "qwen3:0.6b").context_length, 4096);
    assert.ok(co.c.models.targets().every((t) => /relay/.test(t.up.describe)), "through the worker's connection");

    // Streaming through the relay: the chunks arrive as the server sends them (300 ms apart), not together at the
    // end. Measured as their spread, not from the request (on a loaded machine the request's own trip takes longer).
    const t0 = Date.now();
    const r = await chat(co, "qwen3:0.6b", { stream: true });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-maison-server"), "real");
    const s = await readStream(r, t0);
    assert.equal(s.text, "Hello!");
    assert.ok(s.done);
    assert.ok(s.spreadMs >= 400, `chunks arrived within ${s.spreadMs} ms of each other (sent over 600 ms): buffered somewhere`);

    // Never load: a listed model that isn't loaded is refused, and the server never hears of it.
    const before = ollama.chats().length;
    const nl = await chat(co, "llama3.2:1b");
    assert.equal(nl.status, 404);
    const nle = await nl.json();
    assert.equal(nle.error.code, "model_not_loaded");
    assert.match(nle.error.message, /listed on real\/ollama but not loaded there/);
    assert.equal(ollama.chats().length, before);

    // Portable requests: LM Studio refuses reasoning_effort; dropped, retried once, remembered for next time.
    const pr = await chat(co, "qwen2.5-0.5b-instruct", { reasoning_effort: "low" });
    assert.equal(pr.status, 200);
    assert.match((await pr.json()).choices[0].message.content, /lmstudio says hi/);
    assert.deepEqual(lms.chats().map((x) => "reasoning_effort" in x.body), [true, false]);
    await chat(co, "qwen2.5-0.5b-instruct", { reasoning_effort: "low" });
    assert.deepEqual(lms.chats().map((x) => "reasoning_effort" in x.body), [true, false, false], "remembered: not sent again");
    assert.deepEqual(co.c.db.prepare("SELECT server_key, param FROM refused_params").all(), [{ server_key: "real/lmstudio", param: "reasoning_effort" }]);

    // ask_local_model through each exposed engine.
    for (const [model, who] of [["qwen3:0.6b", "ollama"], ["qwen2.5-0.5b-instruct", "lmstudio"]]) {
      const a = await mcp(co, "ask_local_model", { prompt: "hello", model, waitSec: 10 });
      assert.equal(a.isError, false, a.text);
      assert.match(a.text, new RegExp(`${who} says hi to ${model.replace(".", "\\.")}`));
    }

    // The worker relays only what each profile allows, and only to servers it found.
    const send = (msg) => co.c.send(co.c.workers.get("real"), msg);
    const pull = await co.c.relay.upstream("real", "ollama", send).request("/api/pull", JSON.stringify({ name: "x" }), AbortSignal.timeout(5000));
    assert.equal(pull.status, 403);
    assert.match(await pull.text(), /not relayed to ollama/);
    assert.equal((await co.c.relay.upstream("real", "llamacpp", send).request("/models", undefined, AbortSignal.timeout(5000))).status, 404);
    assert.equal(ollama.seen.filter((x) => x.url.startsWith("/api/pull")).length, 0);

    // Allowed to load on this server: now the unloaded model is requested.
    co.c.opts.models = { expose: ["*/ollama", "real/lmstudio"], allowLoading: ["real/ollama"] };
    const al = await chat(co, "llama3.2:1b");
    assert.equal(al.status, 200);
    assert.equal(ollama.chats().at(-1).body.model, "llama3.2:1b");
  } finally {
    await w.stop();
    await co.close();
    await ollama.close();
    await lms.close();
    await mag.close();
  }
});

test("a server registered by URL only (no worker on that machine) is listed, exposed and used directly", async () => {
  const nas = await ollamaDouble({ loaded: ["qwen3:0.6b"] });
  const co = await startCoordinator({ core: { models: { endpoints: [{ name: "nas", url: `http://127.0.0.1:${nas.port}/v1`, engine: "ollama" }] } } });
  try {
    await waitFor(() => co.c.models.servers().some((s) => s.owner === "nas" && s.online), { timeoutMs: 10_000, what: "endpoint probed" });
    const v = co.c.models.servers().find((s) => s.owner === "nas");
    assert.deepEqual([v.via, v.exposed, v.exposedBy, v.engine], ["url", true, "endpoint", "ollama"]);
    const list = (await (await fetch(`${co.url}/v1/models`)).json()).data;
    assert.deepEqual(list.map((x) => [x.id, x.servers]), [["qwen3:0.6b", ["nas"]]]);
    const r = await chat(co, "qwen3:0.6b");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-maison-server"), "nas");
    assert.equal(nas.chats().length, 1);
    const ask = await mcp(co, "ask_local_model", { prompt: "hello", waitSec: 10 });
    assert.match(ask.text, /ollama says hi to qwen3:0\.6b/);
  } finally {
    await co.close();
    await nas.close();
  }
});

test("summaries only from tested models: the eval runs on its own, a model that fails it is skipped with the reason", async () => {
  const good = await ollamaDouble();
  const bad = await ollamaDouble({ bad: true });
  const co = await startCoordinator({ core: { aiSummaries: { enabled: true, workers: ["weak", "strong"] }, models: { expose: ["*/ollama"] } } });
  const report = (port) => [{ id: "ollama", engine: "ollama", url: `http://127.0.0.1:${port}/v1`, models: ["qwen3:0.6b"], entries: [{ id: "qwen3:0.6b", loaded: true }], loaded: true }];
  const failing = (job, w) => {
    w.send({ type: "job_started", jobId: job.jobId });
    w.send({ type: "log", jobId: job.jobId, stream: "stdout", data: "  Failed Shop.Tests.Discount_Applies [4 ms]\n" });
    w.send({ type: "job_done", jobId: job.jobId, status: "failed", exitCode: 1, durationMs: 5, summary: { failures: [{ name: "Shop.Tests.Discount_Applies" }], errors: [], steps: [], tests: { total: 2, passed: 1, failed: 1, skipped: 0 } } });
  };
  const weak = new FakeWorker(co.url, "weak", { relay: { ollama: `http://127.0.0.1:${bad.port}/v1` }, onJob: failing });
  const strong = new FakeWorker(co.url, "strong", { relay: { ollama: `http://127.0.0.1:${good.port}/v1` }, onJob: failing });
  try {
    await weak.connect();
    await strong.connect();
    weak.heartbeat({ llm: report(bad.port) });
    strong.heartbeat({ llm: report(good.port) });
    await sleep(50);
    // Not tested yet: no summaries from either; the eval starts.
    const [j0] = await waitJobs(co.c, [co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "t", { requirements: { workerId: "strong" } })).id]);
    await co.c.aiIdle();
    assert.equal(co.c.getJob(j0.id).aiSummary, undefined);
    assert.match(co.c.getLogs(j0.id, 0, 50).lines.find((l) => /AI summary/.test(l)) ?? "", /not tested for summaries yet|being tested/);
    co.c.checkSummaryModels();
    await co.c.evals.idle();
    const st = (w) => co.c.evals.status({ key: `${w}/ollama`, model: "qwen3:0.6b" });
    assert.deepEqual([st("strong").state, st("strong").named, st("strong").total, st("strong").contradictions], ["passed", 20, 20, 0]);
    assert.deepEqual([st("weak").state, st("weak").named], ["failed", 0]);
    assert.equal(bad.chats().length, 20, "the eval: one request per log");
    // Now: the weak model (first in order) is skipped with the reason; the tested one writes the summary.
    const [j] = await waitJobs(co.c, [co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "t", { requirements: { workerId: "strong" } })).id]);
    await co.c.aiIdle();
    assert.equal(co.c.getJob(j.id).aiSummary?.workerId, "strong");
    assert.match(co.c.getLogs(j.id, 0, 50).lines.find((l) => /AI summary/.test(l)) ?? "", /qwen3:0\.6b on weak failed the summary eval \(0\/20 named/);
    assert.equal(bad.chats().length, 20, "no summary request to the model that failed");
    // Still usable for chat: failing the eval only keeps a model from writing summaries.
    assert.equal((await chat(co, "qwen3:0.6b@weak")).status, 200);
    const ms = co.c.modelsStatus().servers.find((s) => s.owner === "strong").models[0].summaries;
    assert.equal(ms.state, "passed");
  } finally {
    await weak.close();
    await strong.close();
    await co.close();
    await good.close();
    await bad.close();
  }
});

test("no heartbeat missed while 4 long answers stream through the relay at full speed", async () => {
  const big = await ollamaDouble({ bigMs: 2500 }); // each answer streams at full speed for 2.5 s
  const co = await startCoordinator({ core: { models: { expose: ["*/ollama"] }, gateway: { concurrency: 4 } } });
  const beats = [];
  const orig = co.c.heartbeat.bind(co.c);
  co.c.heartbeat = (id, m) => (id === "real" && beats.push(Date.now()), orig(id, m));
  const w = await detectingWorker(co, { ollama: big.port }, { MAISON_HEARTBEAT_MS: "200" });
  try {
    await waitFor(() => co.c.models.targets().length === 1, { timeoutMs: 20_000, what: `ollama found\n${w.log()}` });
    const t0 = Date.now();
    const streams = await Promise.all(Array.from({ length: 4 }, () => chat(co, "qwen3:0.6b", { stream: true }).then((r) => readStream(r, t0))));
    const t1 = Date.now();
    for (const s of streams) {
      assert.ok(s.done, "every stream finished");
      assert.ok(s.bytes > 1_000_000, `${s.bytes} bytes`);
    }
    const during = beats.filter((b) => b >= t0 && b <= t1);
    const gaps = during.slice(1).map((b, i) => b - during[i]);
    assert.ok(t1 - t0 > 2000, `the streams took ${t1 - t0} ms`);
    console.log(`4 streams: ${streams.map((s) => (s.bytes / 1e6).toFixed(0)).join(" + ")} MB in ${t1 - t0} ms; ${during.length} heartbeats, longest gap ${Math.max(...gaps)} ms`);
    // Every 200 ms, drifting a little on a busy machine; what matters is that none goes missing (the gap).
    assert.ok(during.length >= Math.floor((t1 - t0) / 1000), `${during.length} heartbeats in ${t1 - t0} ms (every 200 ms)`);
    assert.ok(Math.max(...gaps) < 1000, `longest gap between heartbeats ${Math.max(...gaps)} ms`);
  } finally {
    await w.stop();
    await co.close();
    await big.close();
  }
});

test("the worker's relay: refuses other paths and unknown servers; never sends more than its window ahead of the credit", async () => {
  const big = await ollamaDouble({ bigChunks: 200 }); // ~1.6 MB
  const e = ENGINES.get("ollama");
  const sent = [];
  const relay = new RelayServer({
    candidate: (id) => (id === "ollama" ? { id, engine: e, url: `http://127.0.0.1:${big.port}/v1` } : undefined),
    send: (m) => (sent.push(m), true),
    buffered: () => 0,
    log: () => {},
  });
  try {
    await relay.handle({ type: "relay_open", id: "a", server: "ollama", path: "/api/delete", body: "{}" });
    assert.equal(sent.find((m) => m.id === "a" && m.type === "relay_head").status, 403);
    await relay.handle({ type: "relay_open", id: "b", server: "lmstudio", path: "/models" });
    assert.equal(sent.find((m) => m.id === "b" && m.type === "relay_head").status, 404);

    const bytes = () => sent.filter((m) => m.id === "c" && m.type === "relay_data").reduce((n, m) => n + Buffer.from(m.data, "base64").length, 0);
    const done = relay.handle({ type: "relay_open", id: "c", server: "ollama", path: "/chat/completions", body: JSON.stringify({ model: "qwen3:0.6b", stream: true, messages: [] }), window: 100_000 });
    // Wait for the first data (a busy machine can take more than 500 ms to start the stream), then a little
    // longer: with no credit the relay must stop at its window however long it waits.
    for (let i = 0; i < 50 && bytes() === 0; i++) await sleep(100);
    await sleep(500);
    const first = bytes();
    assert.ok(first > 0 && first <= 100_000 + 32 * 1024, `${first} bytes sent with a 100 kB window and no credit`);
    relay.credit("c", 300_000);
    await sleep(300);
    assert.ok(bytes() > first, "credit lets more through");
    assert.ok(bytes() <= 400_000 + 32 * 1024);
    relay.cancel("c");
    await done;
    assert.equal(sent.at(-1).type, "relay_end");
    assert.equal(relay.open, 0);
  } finally {
    await big.close();
  }
});
