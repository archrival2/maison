#!/usr/bin/env node
// Record the requests real clients send to Maison's /v1/responses and /v1/messages: Codex (Responses), Claude Code
// (Messages) and the official OpenAI Node client (Responses with store and previous_response_id). They talk to a
// test coordinator in front of a scripted chat-only engine (test/llm-double.mjs), on 127.0.0.1 only; nothing goes to
// any outside service. The requests are written to test/corpus/gateway/ with the clients' own long texts (system
// prompts, tool descriptions) cut down, and test/state/translate.test.mjs replays them.
//
//   node scripts/record-agents.mjs --tools DIR   (DIR/node_modules/.bin/{codex,claude}, DIR/node_modules/openai)
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { startCoordinator, ROOT } from "../test/helpers.mjs";
import { chatDouble } from "../test/llm-double.mjs";

const arg = (k) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const TOOLS = arg("--tools");
if (!TOOLS) {
  console.error("usage: node scripts/record-agents.mjs --tools DIR");
  process.exit(2);
}
const OUT = path.join(ROOT, "test/corpus/gateway");
const MODEL = "qwen3:0.6b";

/**
 * The clients' own texts (prompts, tool descriptions) are kept as their length only, and their install and device
 * ids not at all: what the translation needs is the structure.
 */
function redact(v, key = "") {
  if (typeof v === "string") {
    if (/installation-id|device_id|user_id/i.test(key)) return "[an id]";
    return v.length > 300 || key === "description" ? `[${v.length} characters of the client's own text]` : v;
  }
  if (Array.isArray(v)) return v.map((x) => redact(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, k)]));
  return v;
}

const engine = await chatDouble({ models: [MODEL], embed: ["nomic-embed-text"] });
const co = await startCoordinator({ core: { models: { endpoints: [{ name: "double", url: `http://127.0.0.1:${engine.port}/v1`, engine: "ollama" }] } } });
for (let i = 0; i < 50 && !co.c.models.servers().some((s) => s.owner === "double" && s.online); i++) await new Promise((r) => setTimeout(r, 200));

// A recording proxy in front of the coordinator: each POST under /v1 is kept with the client that sent it.
const recorded = [];
let client = "?";
const proxy = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  if (req.method === "POST" && req.url.startsWith("/v1/")) {
    try {
      recorded.push({ client, method: req.method, path: req.url.split("?")[0], body: JSON.parse(raw) });
    } catch {}
  }
  const up = await fetch(co.url + req.url, { method: req.method, headers: { "content-type": req.headers["content-type"] ?? "application/json" }, body: raw || undefined });
  res.writeHead(up.status, Object.fromEntries([...up.headers].filter(([k]) => !["content-length", "transfer-encoding", "content-encoding"].includes(k))));
  if (up.body) for await (const c of up.body) res.write(c);
  res.end();
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${proxy.address().port}`;

const work = fs.mkdtempSync(path.join(os.tmpdir(), "maison-record-"));
const repo = path.join(work, "repo");
fs.mkdirSync(repo);
fs.writeFileSync(path.join(repo, "README.md"), "# demo\n");
execFileSync("git", ["init", "-q"], { cwd: repo });

function run(cmd, args, env) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: repo, env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => p.kill("SIGKILL"), 120_000);
    p.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, out });
    });
  });
}
const bin = (n) => path.join(TOOLS, "node_modules/.bin", n);
const version = (n) => execFileSync(bin(n), ["--version"], { encoding: "utf8" }).trim();
const versions = {};

// Codex: a provider with the Responses wire API, in a throwaway CODEX_HOME.
client = "codex";
versions.codex = version("codex");
const codexHome = path.join(work, "codex-home");
fs.mkdirSync(codexHome);
fs.writeFileSync(
  path.join(codexHome, "config.toml"),
  `model = "${MODEL}"\nmodel_provider = "maison"\ncheck_for_update_on_startup = false\n[model_providers.maison]\nname = "Maison"\nbase_url = "${BASE}/v1"\nwire_api = "responses"\nenv_key = "MAISON_KEY"\n`,
);
for (const prompt of ["List the files in this folder.", "Say hello."]) {
  const r = await run(bin("codex"), ["exec", "--skip-git-repo-check", "--sandbox", "read-only", prompt], { CODEX_HOME: codexHome, HOME: work, MAISON_KEY: "unused" });
  console.log(`codex (${prompt}): exit ${r.code}\n${r.out.split("\n").slice(-6).join("\n")}`);
}

// Claude Code: the Messages API with a bearer token, in a throwaway HOME, no traffic but to Maison.
client = "claude-code";
versions["claude-code"] = version("claude");
const claudeEnv = {
  HOME: work,
  ANTHROPIC_BASE_URL: BASE,
  ANTHROPIC_AUTH_TOKEN: "unused",
  ANTHROPIC_MODEL: MODEL,
  ANTHROPIC_SMALL_FAST_MODEL: MODEL,
  ANTHROPIC_DEFAULT_HAIKU_MODEL: MODEL,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
};
for (const prompt of ["List the files in this folder.", "Say hello."]) {
  const r = await run(bin("claude"), ["-p", prompt, "--allowedTools", "Bash(ls:*)", "--max-turns", "4"], claudeEnv);
  console.log(`claude (${prompt}): exit ${r.code}\n${r.out.split("\n").slice(-6).join("\n")}`);
}

// The official OpenAI Node client: stored responses, previous_response_id, streaming with a tool.
client = "openai-node";
const { default: OpenAI } = await import(pathToFileURL(path.join(TOOLS, "node_modules/openai/index.mjs")).href);
versions["openai-node"] = JSON.parse(fs.readFileSync(path.join(TOOLS, "node_modules/openai/package.json"), "utf8")).version;
const oa = new OpenAI({ baseURL: `${BASE}/v1`, apiKey: "unused" });
const first = await oa.responses.create({ model: MODEL, instructions: "Be brief.", input: "Hello", store: true });
const second = await oa.responses.create({ model: MODEL, input: "And again?", previous_response_id: first.id });
console.log(`openai-node: ${first.output_text} / ${second.output_text}`);
const tool = { type: "function", name: "get_weather", description: "Weather for a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } };
const s = await oa.responses.create({ model: MODEL, input: [{ role: "user", content: "Weather in Oslo?" }], tools: [tool], stream: true });
let call;
for await (const e of s) if (e.type === "response.output_item.done" && e.item.type === "function_call") call = e.item;
const third = await oa.responses.create({ model: MODEL, input: [{ role: "user", content: "Weather in Oslo?" }, call, { type: "function_call_output", call_id: call.call_id, output: "rain, 9 C" }], tools: [tool], stream: true });
for await (const e of third) if (e.type === "response.completed") console.log(`openai-node stream: ${e.response.output_text}`);
await oa.embeddings.create({ model: "nomic-embed-text", input: ["one", "two"] });

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
recorded.forEach((r, i) => {
  const name = `${String(i + 1).padStart(2, "0")}-${r.client}-${r.path.replace(/^\/v1\//, "").replace(/\W+/g, "_")}.json`;
  fs.writeFileSync(path.join(OUT, name), JSON.stringify({ client: r.client, version: versions[r.client], method: r.method, path: r.path, body: redact(r.body) }, null, 2) + "\n");
});
console.log(`${recorded.length} requests written to ${path.relative(ROOT, OUT)}: ${[...new Set(recorded.map((r) => `${r.client} ${r.path}`))].join(", ")}`);

proxy.close();
await co.close();
await engine.close();
fs.rmSync(work, { recursive: true, force: true });
