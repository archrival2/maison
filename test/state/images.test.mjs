// Image generation. A ComfyUI on a worker is found by asking its API (absence is normal and quiet), reported as
// an install with its capabilities, and driven by a declarative profile (plugins/tools/comfyui) and a workflow
// template (plugins/image-generate). Images come back as artifacts with their seeds; GPU memory gates placement;
// with no generator anywhere the tools say so and nothing else changes. ComfyUI is a stand-in (test/fixtures).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import net from "node:net";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, track, running, runCli } from "../helpers.mjs";
import { builtinDefinitionsDir, loadDefinitions } from "../../packages/shared/dist/index.js";
import { fillRequest, jsonAt, runService } from "../../packages/worker/dist/service.js";
import { ServiceDef } from "../../packages/shared/dist/definitions.js";
import http from "node:http";

const CMD = process.platform === "win32" ? ".cmd" : "";
const SMI = path.join(ROOT, "test/fixtures/fake-nvidia-smi/nvidia-smi" + CMD);

/** The stand-in ComfyUI on a free port. */
async function comfy(env = {}) {
  const p = spawn(process.execPath, [path.join(ROOT, "test/fixtures/fake-comfyui/server.mjs")], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((res, rej) => {
    let out = "";
    p.stdout.on("data", (d) => {
      out += d;
      const m = /listening (\d+)/.exec(out);
      if (m) res(Number(m[1]));
    });
    p.on("exit", (c) => rej(new Error(`fake ComfyUI exited ${c}`)));
  });
  const url = `http://127.0.0.1:${port}`;
  return { url, stats: () => fetch(url + "/fake/stats").then((r) => r.json()), stop: () => new Promise((r) => (!running(p) ? r() : (p.once("exit", r), p.kill()))) };
}

function gpuState(s = {}) {
  const file = path.join(tmpDir("bm-smi-"), "state.json");
  const set = (x) => fs.writeFileSync(file, JSON.stringify({ util: 0, memUsed: 1000, memTotal: 24576, enc: 0, apps: [], ...x }));
  set(s);
  return { file, set, env: { MAISON_NVIDIA_SMI: SMI, FAKE_SMI_STATE: file, FAKE_SMI_MS: "150" } };
}

/** A worker whose only tool is the ComfyUI at `url` (re-checked every second). */
const imgWorker = (co, id, url, gpu, more = {}) =>
  startRealWorker(co.url, { workerId: id, maxJobs: 2, env: { MAISON_SERVICE_CHECK_MS: "1000", ...(gpu?.env ?? {}) }, config: { tools: url ? { comfyui: [{ path: url }] } : {}, findTools: false, ...more } });

const cli = (url, home, cwd, ...args) => runCli(args, { url, home, cwd });

/** `maison mcp` (stdio, where the plugin tools are) against this coordinator. */
async function stdioMcp(t, url, cwd) {
  const home = tmpDir("bm-mcp-");
  const client = new Client({ name: "test-agent", version: "0" }, {});
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, "packages/cli/dist/index.js"), "mcp"], cwd, env: { ...process.env, MAISON_URL: url, MAISON_HOME: home }, stderr: "pipe" });
  await client.connect(transport);
  const pid = transport.pid;
  t.after(async () => {
    await Promise.race([client.close(), new Promise((r) => setTimeout(r, 5000))]);
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
    rmQuiet(home);
  });
  return async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
  };
}

/** A PNG's width and height. */
const pngSize = (b) => (assert.equal(b.subarray(1, 4).toString(), "PNG"), [b.readUInt32BE(16), b.readUInt32BE(20)]);
const comfyOf = (co, id) => co.c.workers.get(id)?.info.tools?.find((t) => t.tool === "comfyui");

test("the format: a service tool and its request; values keep their types; WxH splits", () => {
  const d = loadDefinitions([builtinDefinitionsDir()]);
  assert.deepEqual(d.problems, []);
  const t = d.tools.get("comfyui");
  assert.equal(t.service.port, 8188);
  assert.equal(t.version, undefined);
  const r = d.plugins.get("image-generate");
  assert.equal(r.serves, "images");
  assert.equal(r.expose.command, "generate-image");
  const tpl = JSON.parse(fs.readFileSync(path.join(r.dir, r.request), "utf8"));
  const filled = fillRequest(tpl, { prompt: "a {fox}", negative: "", size: "512x768", seed: 7, steps: 20, cfg: 6.5, checkpoint: "x.safetensors" });
  assert.deepEqual(filled["5"].inputs, { width: 512, height: 768, batch_size: 1 });
  assert.equal(filled["3"].inputs.seed, 7);
  assert.equal(filled["3"].inputs.cfg, 6.5);
  assert.equal(filled["6"].inputs.text, "a {fox}");
  assert.deepEqual(jsonAt({ a: { x: { images: [{ f: 1 }, { f: 2 }] }, y: { images: [{ f: 3 }] } } }, "{id}.*.images.*", { id: "a" }), [{ f: 1 }, { f: 2 }, { f: 3 }]);
});

test("another backend: an OpenAI-compatible image server (no poll, files as base64) plugs in the same way", async () => {
  const seen = [];
  const one = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      seen.push({ path: req.url, body: JSON.parse(b) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: one }] }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const out = tmpDir("bm-oai-img-");
  try {
    const def = ServiceDef.parse({ port: 8000, probe: { path: "/v1/models" }, submit: { path: "/v1/images/generations" }, files: { list: "data.*", base64: "b64_json" } });
    const made = await runService({ def, url: `http://127.0.0.1:${srv.address().port}`, template: { model: "sdxl", prompt: "{prompt}", size: "{size}", seed: "{seed}" }, vars: { prompt: "a bell", size: "64x64", seed: 9 }, count: 2, seedParam: "seed", outDir: out, signal: AbortSignal.timeout(10_000), log: () => {} });
    assert.deepEqual(made, [{ file: "001-seed9.png", seed: 9 }, { file: "002-seed10.png", seed: 10 }]);
    assert.deepEqual(seen.map((x) => [x.path, x.body.seed, x.body.size]), [["/v1/images/generations", 9, "64x64"], ["/v1/images/generations", 10, "64x64"]]);
    assert.deepEqual(pngSize(fs.readFileSync(path.join(out, "002-seed10.png"))), [1, 1]);
  } finally {
    srv.close();
    rmQuiet(out);
  }
});

test("generate-image: ComfyUI found and reported; a batch of 8 at the asked size, each with its seed, one at a time; files come back as artifacts", async (t) => {
  const c = await comfy();
  const co = await startCoordinator();
  const gpu = gpuState();
  const w = imgWorker(co, "gpu-box", c.url, gpu);
  const home = tmpDir("bm-cli-");
  try {
    await waitFor(() => comfyOf(co, "gpu-box"), { timeoutMs: 30_000, what: "comfyui found" });
    const inst = comfyOf(co, "gpu-box");
    assert.equal(inst.name, "comfyui@0.3.99");
    assert.equal(inst.path, c.url);
    assert.match(inst.fingerprint, /^0\.3\.99\+[0-9a-f]{12}\+2\.9\.0\+cu128$/);
    assert.deepEqual([inst.caps.cuda.ok, inst.caps.checkpoint.ok, inst.caps.sdxl.ok], [true, true, true]);
    assert.match(inst.caps.cuda.detail, /RTX 3090/);
    assert.match(w.log(), /comfyui: comfyui@0\.3\.99 at http:\/\/127\.0\.0\.1:\d+/);

    const out = path.join(home, "imgs");
    const r = await cli(co.url, home, home, "generate-image", "a red fox in snow", "--count", "8", "--size", "512x768", "--seed", "1000", "--steps", "10", "--out", out, "--wait", "120");
    assert.equal(r.code, 0, r.out + r.err);
    const files = fs.readdirSync(out).sort();
    assert.deepEqual(files, Array.from({ length: 8 }, (_, i) => `${String(i + 1).padStart(3, "0")}-seed${1000 + i}.png`));
    for (const f of files) assert.deepEqual(pngSize(fs.readFileSync(path.join(out, f))), [512, 768]);
    // Different seeds, different images.
    assert.equal(new Set(files.map((f) => fs.readFileSync(path.join(out, f)).toString("base64"))).size, 8);
    const job = co.c.listJobs(5).find((j) => j.plugin?.name === "image-generate");
    assert.deepEqual(job.summary.made.map((m) => m.seed), [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007]);
    assert.equal(job.plugin.gpu, true);
    assert.deepEqual(job.summary.frames, { done: 8, total: 8 });
    const st = await c.stats();
    assert.equal(st.prompts.length, 8);
    assert.equal(st.maxRunning, 1);
    assert.ok(st.prompts.every((p) => p.width === 512 && p.height === 768 && p.steps === 10));
    // The job's text names the seeds.
    assert.match(r.out, /made 8 files \(seeds 1000-1007; give seed to make one again\): 001-seed1000\.png/);

    // MCP generate_image: the job's verdict names the files and seeds; fetch_artifacts lists them.
    const mcp = await stdioMcp(t, co.url, home);
    const m = await mcp("generate_image", { prompt: "a green door", count: 2, size: "640x448", seed: 5, wait: 45 });
    assert.equal(m.isError, false, m.text);
    assert.match(m.text, /^passed: .*image-generate/m);
    assert.match(m.text, /made 2 files \(seeds 5-6; give seed to make one again\): 001-seed5\.png, 002-seed6\.png/);
    const mj = /\b(j-[0-9a-f]+)\b/.exec(m.text)[1];
    await waitFor(() => co.c.getJob(mj).artifactRecord?.status === "stored", { what: "stored" });
    const la = await mcp("list_artifacts", { jobId: mj });
    assert.match(la.text, /001-seed5\.png/);
    // No generator for a malformed size: refused before anything runs.
    const bad = await mcp("generate_image", { prompt: "x", size: "big" });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /size/);

    // A random seed when none is given, reported.
    const one = await cli(co.url, home, home, "generate-image", "a blue whale", "--out", path.join(home, "one"), "--wait", "60");
    assert.equal(one.code, 0, one.out + one.err);
    const [f] = fs.readdirSync(path.join(home, "one"));
    assert.match(f, /^001-seed\d+\.png$/);
    assert.deepEqual(pngSize(fs.readFileSync(path.join(home, "one", f))), [1024, 1024]);
  } finally {
    await w.stop();
    await c.stop();
    rmQuiet(home);
    await co.close();
  }
});

test("/v1/images/generations: an OpenAI client's images.generate gets correct-size images (b64_json and url), seeds reported; errors in OpenAI's shape", async () => {
  const c = await comfy();
  const co = await startCoordinator();
  const w = imgWorker(co, "gpu-box", c.url, gpuState());
  try {
    await waitFor(() => comfyOf(co, "gpu-box"), { timeoutMs: 30_000, what: "comfyui found" });
    const post = (b) => fetch(co.url + "/v1/images/generations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    // What the OpenAI SDK sends for client.images.generate({ model, prompt, n, size }) (b64_json is the default).
    const r = await post({ model: "sdxl", prompt: "a teapot", n: 2, size: "768x512", seed: 42 });
    assert.equal(r.status, 200, await r.clone().text());
    const b = await r.json();
    assert.equal(b.data.length, 2);
    for (const d of b.data) assert.deepEqual(pngSize(Buffer.from(d.b64_json, "base64")), [768, 512]);
    assert.deepEqual(b.data.map((d) => d.seed), [42, 43]);
    assert.deepEqual(b.maison.seeds, [42, 43]);
    assert.equal(b.maison.worker, "gpu-box");
    const u = await (await post({ prompt: "a kettle", response_format: "url" })).json();
    assert.match(u.data[0].url, /\/api\/jobs\/j-[0-9a-f]+\/artifacts\/file\?path=001-seed\d+\.png$/);
    // (The test coordinator's publicUrl has no port.)
    const img = Buffer.from(await (await fetch(co.url + new URL(u.data[0].url).pathname + new URL(u.data[0].url).search)).arrayBuffer());
    assert.deepEqual(pngSize(img), [1024, 1024]);
    const bad = await post({ prompt: "x", size: "huge" });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, "invalid_size");
    // ComfyUI gone: 503, "no image generator available".
    await c.stop();
    await waitFor(() => !comfyOf(co, "gpu-box"), { timeoutMs: 30_000, what: "comfyui gone" });
    const gone = await post({ prompt: "a teapot" });
    assert.equal(gone.status, 503);
    const e = await gone.json();
    assert.equal(e.error.type, "service_unavailable");
    assert.match(e.error.message, /^no image generator available/);
  } finally {
    await w.stop();
    await c.stop();
    await co.close();
  }
});

test("GPU memory: an image job waits while another program holds the GPU's memory, and runs once it is freed", async () => {
  const c = await comfy({ FAKE_COMFY_MS_PER_STEP: "5" });
  const co = await startCoordinator();
  const gpu = gpuState({ memUsed: 20000 });
  const w = imgWorker(co, "gpu-box", c.url, gpu);
  const home = tmpDir("bm-cli-");
  try {
    await waitFor(() => comfyOf(co, "gpu-box") && co.c.workers.get("gpu-box").gpu?.length, { timeoutMs: 30_000, what: "comfyui and GPU" });
    const run = cli(co.url, home, home, "generate-image", "a lighthouse", "--count", "2", "--out", path.join(home, "o"), "--wait", "120");
    let id;
    await waitFor(() => (id = co.c.listJobs(5).find((j) => j.plugin?.name === "image-generate")?.id), { what: "job" });
    await waitFor(() => /needs about 9000 MB of GPU memory/.test(co.c.waitingWhy(co.c.getJob(id)) ?? ""), { timeoutMs: 10_000, what: "waiting for GPU memory" });
    assert.equal((await c.stats()).prompts.length, 0);
    gpu.set({ memUsed: 2000 });
    const r = await run;
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(fs.readdirSync(path.join(home, "o")).length, 2);
  } finally {
    await w.stop();
    await c.stop();
    rmQuiet(home);
    await co.close();
  }
});

test("no generator: ComfyUI stopped (or without a checkpoint) -> 'no image generator available', and other jobs are unaffected; started again -> found within seconds", async () => {
  const c = await comfy();
  const co = await startCoordinator();
  const gpu = gpuState();
  const w = imgWorker(co, "gpu-box", c.url, gpu);
  const home = tmpDir("bm-cli-");
  let c2;
  try {
    await waitFor(() => comfyOf(co, "gpu-box"), { timeoutMs: 30_000, what: "comfyui found" });
    await c.stop();
    await waitFor(() => !comfyOf(co, "gpu-box") && co.c.workers.get("gpu-box")?.status === "online", { timeoutMs: 30_000, what: "comfyui gone" });
    assert.match(w.log(), /tools changed/);
    const r = await cli(co.url, home, home, "generate-image", "a cat", "--out", path.join(home, "o"));
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /no image generator available \(image-generate[^)]*\): gpu-box: no comfyui/);
    // Nothing else is affected: the worker stays online and healthy, and takes other work.
    const w0 = co.c.workers.get("gpu-box");
    assert.equal(w0.status, "online");
    assert.notEqual(w0.healthy, false);
    const other = co.c.submitJob({ type: "shell", action: "run", command: "node", args: ["-e", "console.log('still here')"], repoName: "none", source: { kind: "none" }, requirements: { workerId: "gpu-box" }, timeoutSec: 60 });
    await waitFor(() => co.c.getJob(other.id).status === "passed", { timeoutMs: 20_000, what: "other job passes" });
    // A ComfyUI without any checkpoint: found, but can't generate.
    c2 = await comfy({ FAKE_COMFY_CKPTS: "" });
    const w2 = imgWorker(co, "empty-box", c2.url, gpuState());
    try {
      await waitFor(() => comfyOf(co, "empty-box"), { timeoutMs: 30_000, what: "second comfyui" });
      assert.equal(comfyOf(co, "empty-box").caps.checkpoint.ok, false);
      const r2 = await cli(co.url, home, home, "generate-image", "a cat", "--out", path.join(home, "o"));
      assert.equal(r2.code, 2);
      assert.match(r2.err, /no image generator available .*empty-box: comfyui@0\.3\.99 has no checkpoint/);
    } finally {
      await w2.stop();
    }
  } finally {
    await w.stop();
    await c2?.stop();
    rmQuiet(home);
    await co.close();
  }
});

test("started on demand: with no ComfyUI running, a refused image job asks the machine's helper to start the one it allows; the worker then finds it", async () => {
  const co = await startCoordinator();
  const port = await new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
  const url = `http://127.0.0.1:${port}`;
  const w = imgWorker(co, "box1", url, gpuState());
  const hhome = tmpDir("bm-helper-");
  fs.writeFileSync(path.join(hhome, "helper.json"), JSON.stringify({ schemaVersion: 1, machine: "box1", helperId: "box1-me", features: { services: { enabled: true, allow: { comfyui: { command: [process.execPath, path.join(ROOT, "test/fixtures/fake-comfyui/server.mjs")], env: { PORT: String(port) }, url, healthPath: "/system_stats", startTimeoutSec: 20 } } } } }));
  const e = { ...process.env, MAISON_HELPER_HOME: hhome, MAISON_HOME: path.join(hhome, "no-worker"), MAISON_URL: co.url };
  delete e.NODE_TEST_CONTEXT;
  const h = track(spawn(process.execPath, [path.join(ROOT, "packages/worker/dist/helper/index.js"), "serve"], { env: e, stdio: "ignore" }));
  const home = tmpDir("bm-cli-");
  try {
    await waitFor(() => co.c.workers.get("box1")?.status === "online" && co.c.helpers.find("box1"), { timeoutMs: 30_000, what: "worker and helper" });
    assert.equal(comfyOf(co, "box1"), undefined);
    const r = await cli(co.url, home, home, "generate-image", "a cat", "--out", path.join(home, "o"));
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /no image generator available .*box1: no comfyui; starting comfyui on box1 through its helper: try again in about a minute/);
    await waitFor(() => comfyOf(co, "box1"), { timeoutMs: 30_000, what: "the started ComfyUI found" });
    const ok = await cli(co.url, home, home, "generate-image", "a cat", "--out", path.join(home, "o"), "--wait", "60");
    assert.equal(ok.code, 0, ok.out + ok.err);
    assert.equal(fs.readdirSync(path.join(home, "o")).length, 1);
  } finally {
    // Its services outlive the helper (detached on purpose): stop it the way the owner would.
    await co.c.helpers.request("box1", "service.stop", "comfyui", 15_000).catch(() => {});
    await w.stop();
    if (running(h)) {
      h.kill("SIGTERM");
      await new Promise((r) => h.once("exit", r));
    }
    rmQuiet(hhome);
    rmQuiet(home);
    await co.close();
  }
});

test("stopping a ComfyUI job stops only that job: one that waits leaves the queue, and another program's picture goes on", async () => {
  const { serviceHandle } = await import("../../packages/worker/dist/service.js");
  const defs = loadDefinitions([builtinDefinitionsDir()]);
  const c = await comfy({ FAKE_COMFY_MS_PER_STEP: "200" });
  const plugin = defs.plugins.get("image-generate");
  const start = (seed) => {
    const params = Object.fromEntries(Object.entries(plugin.params).filter(([, p]) => p.default !== undefined).map(([k, p]) => [k, String(p.default)]));
    const job = { plugin: { params: { ...params, prompt: "x", seed: String(seed), steps: "10", checkpoint: "sd_xl_base_1.0.safetensors" }, install: { path: c.url } } };
    return serviceHandle({ job, plugin, svc: defs.tools.get("comfyui").service, outDir: tmpDir("bm-made-"), leftSec: 60, emit: () => {}, outer: new AbortController().signal, progress: () => {} });
  };
  try {
    const first = start(1);
    await waitFor(async () => (await c.stats()).prompts.length === 1, { what: "the first one running" });
    const second = start(2);
    await waitFor(async () => (await c.stats()).prompts.length === 2, { what: "the second one waiting" });
    await new Promise((r) => setTimeout(r, 200)); // its id has come back
    second.cancel("cancelled");
    assert.equal((await second.done).status, "cancelled");
    assert.equal((await first.done).status, "passed");
    const st = await c.stats();
    assert.deepEqual([st.deleted, st.interrupted], [1, 0]);
    const third = start(3);
    await waitFor(async () => (await c.stats()).prompts.length === 3, { what: "the third one running" });
    await new Promise((r) => setTimeout(r, 200));
    third.cancel("cancelled");
    await waitFor(async () => (await c.stats()).interrupted === 1, { what: "the running one interrupted" });
  } finally {
    await c.stop();
  }
});
