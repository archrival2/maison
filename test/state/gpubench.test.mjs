// GPU benchmarks by kind: which run, when, what is kept, and placement by the score for the job's kind.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { builtinDefinitionsDir, gpuBenchText, loadDefinitions, seesGpusOf, sharedBench } from "../../packages/shared/dist/index.js";
import { benchNotRun, benchTasks, due, reason, GpuBenchRunner, gpusPrint, IdleWindow, parseScore } from "../../packages/worker/dist/gpubench.js";
import { FakeWorker, ROOT, startCoordinator, startRealWorker, tmpDir, rmQuiet, waitFor } from "../helpers.mjs";

const builtin = loadDefinitions([builtinDefinitionsDir()]);
const HW = (gpus) => ({ cpu: { vendor: "intel", model: "Test CPU", features: [] }, virt: {}, disks: [], memory: { totalMB: 32000 }, gpus: gpus.map((g) => ({ ...g, via: "test" })), readAt: "2026-12-17T00:00:00Z" });
const GPU = [{ vendor: "nvidia", name: "NVIDIA GeForce RTX 3090", vramMB: 24576, driver: "621.24", apis: {}, media: {}, via: [] }];
const ffmpeg = (caps, o = {}) => ({ tool: "ffmpeg", name: "ffmpeg@8.0", path: "/f", version: "8.0", fingerprint: "8.0", caps, ...o });
const blender = (caps, o = {}) => ({ tool: "blender", name: "blender@4.5.0", path: "/b", version: "4.5.0", fingerprint: "4.5.0+abc", caps, ...o });

test("the definitions: Blender's render backends, FFmpeg's hardware encoders and PyTorch compute carry a benchmark", () => {
  const benched = (t) => Object.entries(builtin.tools.get(t).capabilities).filter(([, c]) => c.bench).map(([k, c]) => `${k}:${c.bench.kind}`);
  assert.deepEqual(benched("blender"), ["optix:render", "cuda:render", "hip:render", "oneapi:render", "metal:render"]);
  assert.deepEqual(benched("lora"), ["gpu:compute"]);
  for (const e of ["h264_nvenc", "hevc_nvenc", "av1_nvenc", "h264_qsv", "hevc_qsv", "av1_qsv", "h264_amf", "hevc_amf", "av1_amf", "h264_videotoolbox", "hevc_videotoolbox", "prores_videotoolbox"]) assert.ok(benched("ffmpeg").includes(`${e}:encode`), e);
  // CPU encoders aren't GPU benchmarks.
  assert.ok(!benched("ffmpeg").some((x) => x.startsWith("libx264")));
  // The render plugin now asks for any vendor's GPU.
  const dev = builtin.plugins.get("blender-render").params.device;
  assert.deepEqual(dev.choose.GPU, ["OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"]);
  // Blender's probes for the new backends: a CPU fallback ([CPU]) doesn't count; the GPU's name is read.
  const hip = new RegExp(builtin.tools.get("blender").capabilities.hip.expect);
  assert.equal(hip.exec("Path tracing on: AMD Radeon RX 7900 XTX (HIP) [HIP_AMD Radeon RX 7900 XTX_0000:03:00]\nMAISON_RENDERED 0.4")?.groups.gpu, "AMD Radeon RX 7900 XTX");
  assert.equal(hip.exec("Path tracing on: AMD Ryzen 9 [CPU]\nMAISON_RENDERED 0.4"), null);
  const metal = new RegExp(builtin.tools.get("blender").capabilities.metal.expect);
  assert.equal(metal.exec("Path tracing on: Apple M6 [METAL_Apple M6]\nMAISON_RENDERED 0.2")?.groups.gpu, "Apple M6");
});

test("which benchmarks run: passed capabilities only, one install each (the preferred), again on a driver or install change", () => {
  const tools = [
    ffmpeg({ h264_nvenc: { ok: true, detail: "25" }, hevc_nvenc: { ok: false, detail: "no NVENC" }, libx264: { ok: true } }),
    ffmpeg({ h264_nvenc: { ok: true } }, { name: "ffmpeg-nightly", path: "/n", fingerprint: "9.0", preferred: true }),
    blender({ optix: { ok: true, detail: "NVIDIA GeForce RTX 3090" }, cuda: { ok: true } }),
  ];
  const tasks = benchTasks(builtin, tools, GPU);
  assert.deepEqual(tasks.map((t) => `${t.key}@${t.inst.name}`), ["ffmpeg.h264_nvenc@ffmpeg-nightly", "blender.optix@blender@4.5.0", "blender.cuda@blender@4.5.0"]);
  const saved = { v: 1, results: Object.fromEntries(tasks.map((t) => [t.key, { kind: "render", score: 1, unit: "x", install: t.inst.name, measuredAt: new Date().toISOString(), fp: t.fp }])) };
  assert.deepEqual(due(tasks, saved), []);
  // A new driver: every benchmark again. Nothing identifying goes into the fingerprint.
  const newDriver = benchTasks(builtin, tools, [{ ...GPU[0], driver: "622.00" }]);
  assert.equal(due(newDriver, saved).length, 3);
  assert.equal(gpusPrint(GPU), "NVIDIA GeForce RTX 3090/621.24/24576");
  // Another Blender build: its benchmarks only.
  const newBlender = benchTasks(builtin, [tools[0], tools[1], blender(tools[2].caps, { fingerprint: "4.5.1+def" })], GPU);
  assert.deepEqual(due(newBlender, saved).map((t) => t.key), ["blender.optix", "blender.cuda"]);
  // One that gave no score is tried again after a day.
  const old = { v: 1, results: { ...saved.results, "blender.optix": { ...saved.results["blender.optix"], score: 0, measuredAt: new Date(Date.now() - 25 * 3600_000).toISOString() } } };
  assert.deepEqual(due(tasks, old).map((t) => t.key), ["blender.optix"]);
});

test("scores and idleness: the last score printed counts; idle means quiet for the whole window", () => {
  assert.equal(parseScore("speed=2.1x\nprogress=continue\nspeed=  14.25x\nprogress=end\n", "^speed=\\s*(?<score>[\\d.]+)x"), 14.25);
  assert.equal(parseScore("MAISON_BENCH 41.257 512 samples in 3.98 s\n", "^MAISON_BENCH (?<score>[\\d.]+)"), 41.257);
  assert.equal(parseScore("Error: no device\n", "^MAISON_BENCH (?<score>[\\d.]+)"), undefined);
  const w = new IdleWindow();
  const t0 = 1_000_000;
  for (let i = 0; i <= 120; i += 5) w.push(i === 60 ? 40 : 1, t0 + i * 1000);
  assert.equal(w.quiet(120_000, 5, t0 + 120_000), false, "a busy moment a minute ago");
  assert.equal(w.quiet(50_000, 5, t0 + 120_000), true);
  assert.equal(w.quiet(300_000, 5, t0 + 120_000), false, "not watched that long yet");
  assert.equal(w.maxSince(t0 + 30_000), 40);
});

/** A stand-in GPU tool (node printing a score) in its own definitions folder. */
function fakeGpuTool(dir) {
  const defDir = path.join(dir, "defs", "tools", "fakegpu");
  fs.mkdirSync(defDir, { recursive: true });
  fs.writeFileSync(
    path.join(defDir, "tool.jsonc"),
    JSON.stringify({
      schemaVersion: 1,
      kind: "tool",
      name: "fakegpu",
      description: "a stand-in GPU tool for tests",
      find: { names: ["node"] },
      version: { args: ["--version"], match: "^v(?<version>[\\d.]+)" },
      capabilities: {
        render: {
          description: "renders on the GPU",
          args: ["-e", "console.log('ok on Test GPU')"],
          expect: "^ok on (?<gpu>.+)$",
          gpu: true,
          bench: { kind: "render", args: ["-e", "console.log('MAISON_BENCH 12.5')"], score: "^MAISON_BENCH (?<score>[\\d.]+)", unit: "Mpx samples/s" },
        },
      },
    }),
  );
  return path.join(dir, "defs");
}

test("the runner: waits while blocked, keeps a result, throws a disturbed one away, drops what's gone, re-runs on request", async () => {
  const dir = tmpDir("bm-gpubench-");
  fakeGpuTool(dir);
  const defs = loadDefinitions([path.join(dir, "defs")]);
  assert.deepEqual(defs.problems, []);
  const inst = { tool: "fakegpu", name: "fakegpu@1", path: process.execPath, version: "1", fingerprint: "1", caps: { render: { ok: true, detail: "Test GPU" } } };
  const file = path.join(dir, "gpu-bench.json");
  const logs = [];
  const r = new GpuBenchRunner({ file, tmp: path.join(dir, "tmp"), log: (l) => logs.push(l) });
  const tasks = benchTasks(defs, [inst], GPU);
  try {
    await r.tick(defs, tasks, () => "the GPU was busy in the last 2 minutes", () => undefined);
    assert.equal(r.report(tasks).note, "1 GPU benchmark(s) waiting: the GPU was busy in the last 2 minutes");
    assert.deepEqual(r.report(tasks).results, {});
    // Disturbed: thrown away.
    await r.tick(defs, tasks, () => undefined, () => "another program used the GPU (40%)");
    assert.deepEqual(r.report(tasks).results, {});
    assert.ok(logs.some((l) => /thrown away \(another program used the GPU \(40%\)\)/.test(l)));
    // Idle and undisturbed: kept, on disk too, with the GPU the probe named.
    await r.tick(defs, tasks, () => undefined, () => undefined);
    const got = r.report(tasks);
    assert.equal(got.note, undefined);
    assert.deepEqual({ ...got.results["fakegpu.render"], measuredAt: "-" }, { kind: "render", score: 12.5, unit: "Mpx samples/s", install: "fakegpu@1", version: "1", gpu: "Test GPU", measuredAt: "-" });
    assert.equal(r.takeChange(), true);
    assert.equal(new GpuBenchRunner({ file, tmp: dir, log: () => {} }).report(tasks).results["fakegpu.render"].score, 12.5, "kept across restarts");
    // Nothing due: nothing runs.
    const n = logs.length;
    await r.tick(defs, tasks, () => undefined, () => undefined);
    assert.equal(logs.length, n);
    // A requested re-run waits for idleness, keeping the result meanwhile; then runs.
    await r.tick(defs, tasks, () => "Maison jobs running", () => undefined, true);
    assert.equal(r.report(tasks).results["fakegpu.render"].score, 12.5);
    assert.match(r.report(tasks).note, /1 GPU benchmark\(s\) waiting: Maison jobs running/);
    await r.tick(defs, tasks, () => undefined, () => undefined);
    assert.ok(logs.slice(n).some((l) => /fakegpu\.render: 12\.5 Mpx samples\/s/.test(l)));
    // The capability gone (its probe fails now): its result goes.
    const none = benchTasks(defs, [{ ...inst, caps: { render: { ok: false } } }], GPU);
    await r.tick(defs, none, () => undefined, () => undefined);
    assert.equal(r.report(none), undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).results, {});
  } finally {
    rmQuiet(dir);
  }
});

test("placement by kind: a render goes by the render benchmark, an encode by its encoder's; unknown machines count as the median", async () => {
  const co = await startCoordinator();
  const at = new Date().toISOString();
  const res = (kind, score, unit = "u") => ({ kind, score, unit, install: "x", measuredAt: at });
  // fast-cpu has the best CPU score but the slowest GPU; gpu-box the reverse.
  const mk = (id, bench, gpuBench, tools) => new FakeWorker(co.url, id, { info: { benchScore: bench, tools, ...(gpuBench ? { gpuBench } : {}) } });
  const ws = [
    mk("fast-cpu", 3000, { results: { "blender.cuda": res("render", 5), "ffmpeg.h264_nvenc": res("encode", 20) } }, [blender({ cuda: { ok: true } }), ffmpeg({ h264_nvenc: { ok: true } })]),
    mk("gpu-box", 800, { results: { "blender.optix": res("render", 40), "blender.cuda": res("render", 30), "ffmpeg.h264_nvenc": res("encode", 8) } }, [blender({ optix: { ok: true }, cuda: { ok: true } }), ffmpeg({ h264_nvenc: { ok: true } })]),
    mk("unknown", 1000, undefined, [blender({ cuda: { ok: true } })]),
  ];
  try {
    for (const w of ws) await w.connect();
    await waitFor(() => co.c.workers.size === 3, { what: "workers" });
    const all = [...co.c.workers.values()];
    const spec = (name, params) => ({ plugin_json: JSON.stringify({ name, hash: "h", params, split: "none", gpu: true, key: "k", unit: "u", units: "us", title: name }) });
    const render = co.c.gpuSpeed(spec("blender-render", { scene: "s.blend", device: "GPU" }), all);
    // OptiX first where it has a result (the order "choose" gives), else CUDA; unknown = median of the known.
    assert.equal(render.of(co.c.workers.get("gpu-box")).key, "blender.optix");
    assert.equal(render.of(co.c.workers.get("fast-cpu")).key, "blender.cuda");
    assert.ok(render.speed("gpu-box") > render.speed("unknown") && render.speed("unknown") >= render.speed("fast-cpu"));
    assert.equal(render.speed("unknown"), 1000, "the median scales to 1000");
    const encode = co.c.gpuSpeed(spec("ffmpeg-encode", { input: "a.mov", codec: "h264_nvenc" }), all);
    assert.ok(encode.speed("fast-cpu") > encode.speed("gpu-box"));
    // A CPU encode and a non-GPU job: the CPU score, as before.
    assert.equal(co.c.gpuSpeed({ plugin_json: JSON.stringify({ name: "ffmpeg-encode", params: { codec: "libx264" }, gpu: false }) }, all), undefined);
    assert.equal(co.c.gpuSpeed({ plugin_json: null }, all), undefined);
    // Nobody measured: the CPU score decides.
    assert.equal(co.c.gpuSpeed(spec("blender-render", { scene: "s.blend", device: "HIP" }), all), undefined);
    // The worker list (dashboard, CLI, MCP) carries the results; the CLI's lines read them.
    const list = await (await fetch(`${co.url}/api/workers`)).json();
    const gb = list.find((w) => w.workerId === "gpu-box").gpuBench;
    assert.equal(gb.results["blender.optix"].score, 40);
    assert.match(gpuBenchText(gb), /^Bench render {3}optix 40 u \(x\); cuda 30 u \(x\)\nBench encode {3}h264_nvenc 8 u \(x\)$/);
  } finally {
    for (const w of ws) await w.close?.();
    await co.close();
  }
});

test("a real worker: measures once idle, reports it, and reports it again to a restarted coordinator", async () => {
  let co = await startCoordinator();
  const { port, home } = co;
  const dir = tmpDir("bm-gpubench-w-");
  const defs = fakeGpuTool(dir);
  const rw = startRealWorker(co.url, {
    workerId: "bench-w",
    env: { MAISON_GPU_BENCH: "1", MAISON_GPU_BENCH_TICK_MS: "300", MAISON_GPU_BENCH_IDLE_MS: "1500", MAISON_SAMPLE_SEC: "0.5" },
    config: { definitions: [defs], tools: { fakegpu: [{ path: process.execPath }] } },
  });
  const result = () => co.c.workers.get("bench-w")?.info.gpuBench?.results["fakegpu.render"];
  try {
    await waitFor(() => result(), { timeoutMs: 45_000, what: "the benchmark result" });
    assert.equal(result().score, 12.5);
    assert.equal(result().gpu, "Test GPU");
    await co.close({ keep: true });
    co = await startCoordinator({ home, cfg: { port } });
    await waitFor(() => result(), { timeoutMs: 45_000, what: "the result after the coordinator's restart" });
    // Measured once: the restart didn't run it again.
    assert.equal(rw.log().split("GPU benchmark fakegpu.render: 12.5").length - 1, 1, rw.log());
  } finally {
    await rw.stop();
    await co.close();
    rmQuiet(dir);
  }
});

test("kinds with nothing to measure say why; install names with their version; a shared GPU shows and places as its host's", async () => {
  // pc-1's case: PyTorch without CUDA. Encoders the build lacks aren't reasons; a kind that was measured has none.
  const lora = { tool: "lora", name: "lora@0.22.0", path: "/l", version: "0.22.0", fingerprint: "x", caps: { train: { ok: true, detail: "cpu" }, gpu: { ok: false, detail: "PyTorch sees no GPU here (a CPU-only build, or no driver)" } } };
  const ff = ffmpeg({ h264_nvenc: { ok: true }, h264_amf: { ok: false, detail: "not built in" }, hevc_qsv: { ok: false, detail: "no device" } });
  const tasks = benchTasks(builtin, [lora, ff], GPU);
  assert.deepEqual(benchNotRun(builtin, [lora, ff], tasks), { "lora.gpu": { kind: "compute", why: "PyTorch sees no GPU here (a CPU-only build, or no driver)" } });
  const at = new Date().toISOString();
  const host = {
    results: {
      "ffmpeg.h264_nvenc": { kind: "encode", score: 6.86, unit: "x", install: "btbn", version: "9.1", measuredAt: at },
      "blender.optix": { kind: "render", score: 99.86, unit: "Mpx samples/s", install: "blender@5.3.1", version: "5.3.1", measuredAt: at },
    },
    notRun: { "lora.gpu": { kind: "compute", why: "PyTorch sees no GPU here" } },
  };
  const txt = gpuBenchText(host);
  assert.match(txt, /^Bench encode {3}h264_nvenc 6\.86 x \(ffmpeg@9\.1, install btbn\)$/m);
  assert.match(txt, /^Bench render {3}optix 99\.86 Mpx samples\/s \(blender@5\.3\.1\)$/m);
  assert.match(txt, /^Bench compute {2}not run: lora gpu: PyTorch sees no GPU here$/m);
  assert.match(gpuBenchText(undefined, "", { workerId: "pc-1", bench: host }), /^Bench render {3}optix 99\.86 .*\(shared with pc-1\)$/m);
  assert.doesNotMatch(gpuBenchText(undefined, "", { workerId: "pc-1", bench: host }), /compute/, "the host's reasons are its own");
  // Whether a guest uses its host's GPU: WSL lists it; a VM without passthrough lists none (or another).
  assert.equal(seesGpusOf({ gpus: GPU }, { gpus: GPU }), true);
  assert.equal(seesGpusOf({ gpus: [] }, { gpus: GPU }), false);
  assert.equal(seesGpusOf(undefined, { gpus: GPU }), false);
  assert.equal(seesGpusOf({ gpus: [{ name: "Virtio GPU" }] }, { gpus: GPU }), false);
  // Per capability: a guest that sees the GPU but whose FFmpeg failed its NVENC probe (WSL) shows only its own
  // "not run" for encode, and the host's render only where its own Blender passed.
  const wslTools = [ffmpeg({ h264_nvenc: { ok: false, detail: "No capable devices found" } }), blender({ optix: { ok: true } })];
  const wslOwn = { results: {}, notRun: { "ffmpeg.h264_nvenc": { kind: "encode", why: "No capable devices found" } } };
  const wslTxt = gpuBenchText(wslOwn, "", { workerId: "pc-1", bench: sharedBench(wslTools, host) });
  assert.match(wslTxt, /^Bench render {3}optix 99\.86 .*\(shared with pc-1\)$/m);
  assert.match(wslTxt, /^Bench encode {3}not run: ffmpeg h264_nvenc: No capable devices found$/m);
  assert.doesNotMatch(wslTxt, /h264_nvenc 6\.86/);
  // No Blender there: no shared render line either.
  assert.doesNotMatch(gpuBenchText(wslOwn, "", { workerId: "pc-1", bench: sharedBench([wslTools[0]], host) }), /render/);
  // A nightly snapshot reads as a build, not a release.
  assert.match(gpuBenchText({ results: { "ffmpeg.h264_nvenc": { kind: "encode", score: 6.86, unit: "x", install: "btbn", version: "N-130073", measuredAt: at } } }), /\(ffmpeg N-130073, install btbn\)/);
  const ffv = new RegExp(builtin.tools.get("ffmpeg").version.match, "m");
  assert.deepEqual(["ffmpeg version N-130073-g2a475454f8-20261216 Copyright", "ffmpeg version n7.1 Copyright", "ffmpeg version 9.1-full_build Copyright"].map((l) => ffv.exec(l)?.groups.version), ["N-130073", "7.1", "9.1"]);

  // Placement: the WSL worker on pc-1's GPU counts as pc-1's score, not the median, and pc-1 counts once in it.
  const co = await startCoordinator();
  const res = (score) => ({ results: { "blender.optix": { kind: "render", score, unit: "u", install: "x", measuredAt: at } } });
  const b = [blender({ optix: { ok: true } })];
  const ws = [
    new FakeWorker(co.url, "pc-1", { info: { tools: b, gpuBench: res(100), hardware: HW(GPU) } }),
    new FakeWorker(co.url, "pc-1-wsl", { info: { tools: b, sharesHardwareWith: "pc-1", hardware: HW(GPU) } }),
    // WSL on pc-1 whose FFmpeg failed its NVENC probe: pc-1's encode score isn't its.
    new FakeWorker(co.url, "pc-1-wsl2", { info: { tools: [...b, ffmpeg({ h264_nvenc: { ok: false, detail: "No capable devices found" } })], sharesHardwareWith: "pc-1", hardware: HW(GPU) } }),
    // A VM on pc-1 without the GPU passed through: not pc-1's GPU.
    new FakeWorker(co.url, "pc-1-vm", { info: { tools: b, sharesHardwareWith: "pc-1", hardware: HW([]) } }),
    new FakeWorker(co.url, "pc-2", { info: { tools: b, gpuBench: res(150) } }),
    new FakeWorker(co.url, "pc-3", { info: { tools: b, gpuBench: res(400) } }),
  ];
  try {
    for (const w of ws) await w.connect();
    await waitFor(() => co.c.workers.size === 6, { what: "workers" });
    const spec = { plugin_json: JSON.stringify({ name: "blender-render", hash: "h", params: { scene: "s.blend", device: "GPU" }, split: "none", gpu: true, key: "k", unit: "u", units: "us", title: "t" }) };
    const sp = co.c.gpuSpeed(spec, [...co.c.workers.values()]);
    assert.equal(sp.speed("pc-1-wsl"), sp.speed("pc-1"));
    assert.equal(sp.of(co.c.workers.get("pc-1-wsl")).result.score, 100);
    // Median of 100, 150, 400 (pc-1 once) = 150 → 1000; the VM counts as the median.
    assert.equal(sp.speed("pc-2"), 1000);
    assert.equal(sp.of(co.c.workers.get("pc-1-vm")), undefined);
    assert.equal(sp.speed("pc-1-vm"), 1000);
    assert.equal(sp.of(co.c.workers.get("pc-1-wsl2")).result.score, 100, "its Blender passed: pc-1's render result");
    co.c.workers.get("pc-1").info.gpuBench.results["ffmpeg.h264_nvenc"] = { kind: "encode", score: 7, unit: "x", install: "x", measuredAt: at };
    const enc = co.c.gpuSpeed({ plugin_json: JSON.stringify({ name: "ffmpeg-encode", hash: "h", params: { input: "a.mov", codec: "h264_nvenc" }, split: "time", gpu: true, key: "k", unit: "u", units: "us", title: "t" }) }, [...co.c.workers.values()]);
    assert.equal(enc.of(co.c.workers.get("pc-1")).result.score, 7);
    assert.equal(enc.of(co.c.workers.get("pc-1-wsl2")), undefined, "its FFmpeg failed NVENC");
  } finally {
    for (const w of ws) await w.close?.();
    await co.close();
  }
});

test("why a kind wasn't run reads cleanly: the chip's note, no per-run addresses, one entry per reason", async () => {
  const { parseGpus } = await import("../../packages/worker/dist/gpus.js");
  const laptop = parseGpus(JSON.parse(fs.readFileSync(path.join(ROOT, "test/fixtures/gpus/laptop.json"), "utf8"))).gpus;
  const failed = (c) => ({ ok: false, detail: `[${c} @ 0x5f7e6a9b0880] No capable devices found` });
  // The laptop's GP108 has no NVENC: its note, whatever FFmpeg printed.
  assert.equal(reason("h264_nvenc", failed("h264_nvenc").detail, laptop), "GP108 has no NVENC");
  // Elsewhere: FFmpeg's reason without its per-run prefix.
  assert.equal(reason("h264_nvenc", failed("h264_nvenc").detail, GPU), "No capable devices found");
  const ff = ffmpeg({ h264_nvenc: failed("h264_nvenc"), hevc_nvenc: failed("hevc_nvenc"), av1_nvenc: failed("av1_nvenc") });
  const nr = benchNotRun(builtin, [ff], [], GPU);
  assert.deepEqual(Object.values(nr).map((n) => n.why), ["No capable devices found", "No capable devices found", "No capable devices found"]);
  assert.equal(gpuBenchText({ results: {}, notRun: nr }), "Bench encode   not run: NVENC: No capable devices found (h264, hevc, av1)");
  assert.equal(gpuBenchText({ results: {}, notRun: benchNotRun(builtin, [ff], [], laptop) }), "Bench encode   not run: NVENC: GP108 has no NVENC (h264, hevc, av1)");
  // One capability, or names that don't share an engine: as before.
  assert.equal(gpuBenchText({ results: {}, notRun: { "lora.gpu": { kind: "compute", why: "PyTorch sees no GPU here" } } }), "Bench compute  not run: lora gpu: PyTorch sees no GPU here");
});
