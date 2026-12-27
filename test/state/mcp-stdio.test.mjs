// `maison mcp`, a stdio MCP server with four tools (run, job, workers, cancel), driven here by the MCP SDK
// client over stdio the way agent clients start it; and tool schemas any strict client accepts (stdio and HTTP).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ROOT, makeRepo, sleep, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, CLI } from "../helpers.mjs";


/** Whether `text` names folder `dir` (Windows paths are case-insensitive: git and node may spell the case differently). */
const names = (text, dir) => (process.platform === "win32" ? text.toLowerCase().includes(fs.realpathSync(dir).toLowerCase()) : text.includes(fs.realpathSync(dir)));

function nodeStrings({ fixed = false } = {}) {
  const files = {};
  const src = path.join(ROOT, "samples/node-strings");
  for (const f of ["package.json", "src/strings.js", "test/strings.test.js"]) files[f] = fs.readFileSync(path.join(src, f), "utf8");
  if (fixed) files["src/strings.js"] = files["src/strings.js"].replace("capitalize = (s) => s.toLowerCase()", "capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1)");
  return makeRepo(files);
}

/** `maison mcp` as an agent client starts it: a child process speaking MCP over stdio, in `cwd`. */
async function stdioClient(t, url, cwd, { roots } = {}) {
  const home = tmpDir("bm-mcp-");
  const client = new Client({ name: "test-agent", version: "0" }, roots ? { capabilities: { roots: {} } } : {});
  if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map((r) => ({ uri: pathToFileURL(r).href, name: path.basename(r) })) }));
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd, env: { ...process.env, MAISON_URL: url, MAISON_HOME: home }, stderr: "pipe" });
  await client.connect(transport);
  const pid = transport.pid;
  t.after(async () => {
    // Bounded: a close that doesn't finish (Windows, a loaded machine) must not hold the file open.
    await Promise.race([client.close(), sleep(5000)]);
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
    rmQuiet(home);
  });
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
  };
  return { client, call };
}

async function pool(t) {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "mcp-w", maxJobs: 2 });
  t.after(async () => {
    await w.stop();
    await co.close();
  });
  await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 15_000, what: "worker online" });
  return co;
}

/** The rules a strict MCP client applies to a tool's inputSchema. Returns the problems found. */
function schemaProblems(schema, where = "") {
  const out = [];
  const walk = (s, p) => {
    if (!s || typeof s !== "object") return;
    for (const k of ["$ref", "oneOf", "anyOf", "allOf", "not", "propertyNames", "patternProperties", "$defs", "definitions"]) if (k in s) out.push(`${p}: uses ${k}`);
    for (const k of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) if (typeof s[k] === "number" && Math.abs(s[k]) > 1e9) out.push(`${p}: ${k} ${s[k]}`);
    if (s.type === "object") {
      if (s.additionalProperties !== false) out.push(`${p}: additionalProperties is not false`);
      for (const [name, prop] of Object.entries(s.properties ?? {})) {
        if (!prop.description || prop.description.length < 10) out.push(`${p}.${name}: no description`);
        walk(prop, `${p}.${name}`);
      }
    }
    if (s.items) walk(s.items, `${p}[]`);
  };
  walk(schema, where);
  return out;
}

test("schema checker catches what strict clients reject", () => {
  assert.deepEqual(schemaProblems({ type: "object", properties: { a: { type: "integer", description: "a number of things", maximum: 9007199254740991 } }, additionalProperties: false }), [".a: maximum 9007199254740991"]);
  assert.deepEqual(schemaProblems({ type: "object", properties: { a: { $ref: "#/x", description: "points elsewhere" } }, additionalProperties: false }), [".a: uses $ref"]);
  assert.deepEqual(schemaProblems({ type: "object", properties: { a: { type: "string" } }, additionalProperties: false }), [".a: no description"]);
  assert.deepEqual(schemaProblems({ type: "object", properties: {} }), [": additionalProperties is not false"]);
});

test("maison mcp: the whole catalogue plus one tool per plugin that declares a command, with strict schemas and standalone descriptions; the HTTP /mcp tools pass the same rules", async (t) => {
  const co = await pool(t);
  const repo = nodeStrings();
  const { client } = await stdioClient(t, co.url, repo.dir);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), ["agent_pipeline", "apple_app", "ask_local_model", "bisect", "cancel", "compete_fixes", "container_image", "delegate", "encode", "fetch_artifacts", "ffmpeg", "generate_image", "get_answer", "get_logs", "godot_export", "job", "list_agents", "list_artifacts", "list_jobs", "list_models", "list_plugins", "list_sessions", "lora", "mutate", "rebench_worker", "release", "render", "run", "run_plugin", "screenshot", "screenshot_app", "session_control", "session_send", "start_session", "submit_job", "transcode_audio", "use_app", "workers"]);
  for (const tool of tools) {
    assert.deepEqual(schemaProblems(tool.inputSchema, tool.name), [], `${tool.name} schema`);
    assert.ok(tool.description.length > 150, `${tool.name}: description stands on its own`);
  }
  // Clients that honour annotations can approve the safe tools without asking (Codex exec cancels calls that need approval).
  const ann = Object.fromEntries(tools.map((x) => [x.name, x.annotations ?? {}]));
  assert.equal(ann.workers.readOnlyHint, true);
  assert.equal(ann.job.readOnlyHint, true);
  assert.equal(ann.cancel.destructiveHint, true);
  assert.deepEqual([ann.run.readOnlyHint, ann.run.destructiveHint, ann.run.openWorldHint], [false, false, false]);
  const run = tools.find((x) => x.name === "run");
  assert.match(run.description, /build|test/i);
  assert.match(run.description, /50 s|50 seconds/);
  assert.match(run.inputSchema.properties.needs.description, /facts the machine must have/i);
  assert.equal(run.inputSchema.properties.allOs.type, "boolean");
  assert.equal(run.inputSchema.properties.needs.type, "array");
  // Placement is the pool's: a plugin run has no machine to name, and run pins one only when the user asks.
  const rr = tools.find((x) => x.name === "run_plugin");
  assert.equal(rr.inputSchema.properties.worker, undefined);
  assert.match(rr.description, /there is no machine to choose/);
  assert.match(run.inputSchema.properties.worker.description, /^Only when the user asks for one machine by name/);
  // The plugin's own tool (blender-render declares "render"): its parameters as fields, no machine to name.
  const render = tools.find((x) => x.name === "render");
  assert.equal(render.title ?? render.annotations?.title, "Render frames of a Blender scene across the pool");
  assert.equal(render.inputSchema.properties.worker, undefined);
  assert.match(render.description, /There is no machine to choose/);
  assert.deepEqual(render.inputSchema.required, ["scene"]);
  assert.deepEqual(render.inputSchema.properties.device.enum, ["GPU", "OPTIX", "CUDA", "HIP", "ONEAPI", "METAL", "CPU"]);
  assert.match(render.inputSchema.properties.frames.description, /frames to do/);

  const http = new Client({ name: "t", version: "0" });
  await http.connect(new StreamableHTTPClientTransport(new URL(`${co.url}/mcp`)));
  for (const tool of (await http.listTools()).tools) assert.deepEqual(schemaProblems(tool.inputSchema, tool.name), [], `HTTP ${tool.name} schema`);
  await http.close();
});

test("maison mcp run/job/workers/cancel over stdio: verdict text, the folder pushed, bounded waits", async (t) => {
  const co = await pool(t);
  const repo = nodeStrings();
  const { call } = await stdioClient(t, co.url, repo.dir);

  const bad = await call("run", {});
  assert.equal(bad.isError, false, "a failing test is a result, not a tool error");
  assert.match(bad.text, /^failed: .* on mcp-w in [\d.]+ s/m);
  assert.match(bad.text, /capitalize/);
  assert.match(bad.text, /test\/strings\.test\.js:7/);
  assert.ok(names(bad.text, repo.dir), "says which folder was pushed");

  const fixed = nodeStrings({ fixed: true });
  const ok = await call("run", { path: fixed.dir, type: "node", action: "test" });
  assert.match(ok.text, /^passed: /m, ok.text);

  const ws = await call("workers");
  assert.match(ws.text, /^mcp-w +\S+ .*online/m);

  const slow = makeRepo({ "package.json": JSON.stringify({ name: "slow", scripts: { test: 'node -e "setTimeout(() => {}, 30000)"' } }) });
  const r = await call("run", { path: slow.dir, wait: 1 });
  assert.equal(r.isError, false);
  const id = r.text.match(/\b(j-[0-9a-f]+)\b/)?.[1];
  assert.ok(id, r.text);
  assert.match(r.text, /job tool/i, "says to call job");
  const j = await call("job", { jobId: id, wait: 1 });
  assert.match(j.text, /^(running|queued)/m);
  const c = await call("cancel", { jobId: id });
  assert.equal(c.isError, false);
  assert.match(c.text, /cancel/i);
  const after = await call("job", { jobId: id, wait: 30 });
  assert.match(after.text, /^error: .*cancelled/m);

  // With a wait too: the id is the job's alone, never the query after it in the URL (?wait=22).
  for (const args of [{ jobId: "j-0000000000" }, { jobId: "j-0000000000", wait: 22 }, { jobId: "g-0000000000", wait: 3 }]) {
    const missing = await call("job", args);
    assert.equal(missing.isError, true);
    assert.match(missing.text, new RegExp(`no such (job|group) ${args.jobId}$`, "m"), missing.text);
    assert.doesNotMatch(missing.text, /\?|wait=/, missing.text);
  }
});

test("maison mcp run: relative paths resolve against the client's roots; non-git folders are refused in plain English", async (t) => {
  const co = await pool(t);
  const repo = nodeStrings({ fixed: true });
  const elsewhere = tmpDir("bm-start-"); // where a client may start the server: not the project
  const { call } = await stdioClient(t, co.url, elsewhere, { roots: [repo.dir] });

  const r = await call("run", {});
  assert.match(r.text, /^passed: /m, r.text);
  assert.ok(names(r.text, repo.dir), "pushed the client's root, not the server's start folder");
  const rel = await call("run", { path: "." });
  assert.ok(names(rel.text, repo.dir), rel.text);

  const plain = tmpDir("bm-plain-");
  fs.writeFileSync(path.join(plain, "package.json"), JSON.stringify({ scripts: { test: "true" } }));
  const bad = await call("run", { path: plain });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /not inside a git repository/);
  assert.ok(bad.text.includes(plain) || names(bad.text, plain), "names the folder");
  assert.doesNotMatch(bad.text, /\n\s+at /, "no stack trace");
});

test("maison mcp: two concurrent runs in one repo both succeed; an unreachable coordinator is a plain tool error", async (t) => {
  const co = await pool(t);
  const repo = nodeStrings({ fixed: true });
  const { call } = await stdioClient(t, co.url, repo.dir);
  const [a, b] = await Promise.all([call("run", {}), call("run", { path: repo.dir })]);
  assert.match(a.text, /^passed: /m, a.text);
  assert.match(b.text, /^passed: /m, b.text);

  const dead = await stdioClient(t, "http://127.0.0.1:9", repo.dir);
  const e = await dead.call("run", {});
  assert.equal(e.isError, true);
  assert.match(e.text, /cannot reach the Maison coordinator at http:\/\/127\.0\.0\.1:9/);
  assert.doesNotMatch(e.text, /\n\s+at /);
});

test("maison mcp run_plugin: only what the plugin calls a file becomes a path", async (t) => {
  const co = await pool(t);
  const { call } = await stdioClient(t, co.url, makeRepo().dir);
  const sent = [];
  const submit = co.c.submitWork.bind(co.c);
  co.c.submitWork = (p, ...rest) => (sent.push(p.plugin.params), submit(p, ...rest));
  const prompt = "a red car, 35mm f/1.8";
  const r = await call("run_plugin", { plugin: "image-generate", params: [`prompt=${prompt}`], wait: 1 });
  assert.equal(sent[0]?.prompt, prompt, r.text);
});

test("maison mcp bisect: from a failed job to the commit that broke it, in the words of maison bisect", async (t) => {
  const co = await pool(t);
  const files = { "package.json": JSON.stringify({ type: "module", scripts: { test: "node --test *.test.mjs" } }), "sum.mjs": "export const sum = (a, b) => a + b;\n", "sum.test.mjs": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "./sum.mjs";\ntest("adds", () => assert.equal(sum(1, 2), 3));\ntest("other", () => {});\n' };
  const repo = makeRepo(files);
  t.after(() => rmQuiet(repo.dir));
  for (const i of [1, 2, 3, 4]) {
    if (i === 3) fs.writeFileSync(path.join(repo.dir, "sum.mjs"), "export const sum = (a, b) => a - b;\n");
    else fs.writeFileSync(path.join(repo.dir, `f${i}.txt`), "x");
    repo.git("add", "-A");
    repo.git("commit", "-qm", `Change ${i}`);
  }
  const { call } = await stdioClient(t, co.url, repo.dir);
  const bad = await call("run", { wait: 50 });
  assert.match(bad.text, /^failed: /);
  const id = /j-[0-9a-f]+/.exec(bad.text)[0];
  let r = await call("bisect", { job: id, good: "HEAD~4", wait: 50 });
  if (/^running/.test(r.text)) r = await call("job", { jobId: /g-[0-9a-f]+/.exec(r.text)[0], wait: 50 });
  assert.match(r.text, /^adds on \w+: 4 commits from /, r.text);
  assert.match(r.text, new RegExp(`\\nbroken by ${repo.git("rev-parse", "--short=7", "HEAD~1")} "Change 3"`));
  assert.ok((await call("bisect", { good: "HEAD~4" })).isError, "neither a job nor what to test");
});
