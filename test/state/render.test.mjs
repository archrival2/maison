// Plugins, split-and-gather jobs, Blender as the first plugin. A plugin's work is cut into many small pieces
// that the coordinator hands to whichever suitable worker has room; outputs come back as one folder. Inputs go by
// content hash (only changed files are sent again); a piece whose worker stops or whose GPU fails moves elsewhere;
// a straggling piece is copied to an idle machine late in the job; a machine the user is busy on gets no new
// pieces until it settles. Blender and nvidia-smi are stand-ins (test/fixtures) speaking the same command lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { cliPush, makeRepo, ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli, SLOW } from "../helpers.mjs";
import { builtinDefinitionsDir, expand, factsOf, formatShards, loadDefinitions, meets, parseFrames, parseJsonc, parseNeed } from "../../packages/shared/dist/index.js";
import { evenSizes, pieceSize } from "../../packages/coordinator/dist/plugins.js";

// (On Windows the .cmd twins: Windows can't run the shell scripts.)
const CMD = process.platform === "win32" ? ".cmd" : "";
const BLENDER = path.join(ROOT, "test/fixtures/fake-blender/blender" + CMD);
const SMI = path.join(ROOT, "test/fixtures/fake-nvidia-smi/nvidia-smi" + CMD);
const BLENDER_MJS = path.join(ROOT, "test/fixtures/fake-blender/blender.mjs");

const cli = (url, home, ...args) => runCli(args, { url, home });

/** A worker with the fake Blender as its only install (no searching the machine); jobs get its FAKE_* settings. */
const renderWorker = (url, workerId, env = {}, config = {}) =>
  startRealWorker(url, { workerId, maxJobs: 2, env: { FAKE_BLENDER_MS: "40", ...env }, config: { tools: { blender: [{ path: BLENDER }] }, findTools: false, jobEnv: { pass: ["FAKE_*"] }, ...config } });

/** A copy of the fake Blender that reports another version or build (a second install). */
function blenderBuild(version, hash) {
  const dir = tmpDir("bm-blender-");
  const exe = path.join(dir, "blender" + CMD);
  if (CMD) fs.writeFileSync(exe, `@set FAKE_BLENDER_VERSION=${version}\r\n@set FAKE_BLENDER_HASH=${hash}\r\n@node "${BLENDER_MJS}" %*\r\n`);
  else fs.writeFileSync(exe, `#!/bin/sh\nFAKE_BLENDER_VERSION=${version} FAKE_BLENDER_HASH=${hash} exec node "${BLENDER_MJS}" "$@"\n`, { mode: 0o755 });
  return exe;
}

/** A scene folder: scene.blend (the fake's JSON) and a 2 MB texture it uses. */
function sceneDir(spec = { uses: ["textures/noise.png"] }) {
  const dir = tmpDir("bm-scene-");
  fs.mkdirSync(path.join(dir, "textures"));
  fs.writeFileSync(path.join(dir, "textures", "noise.png"), crypto.randomBytes(2 * 1048576));
  fs.writeFileSync(path.join(dir, "scene.blend"), JSON.stringify(spec));
  return dir;
}

/** A fake nvidia-smi state file for one worker: the test changes the load. */
function gpuState(s = {}) {
  const file = path.join(tmpDir("bm-smi-"), "state.json");
  const set = (x) => fs.writeFileSync(file, JSON.stringify({ util: 0, memUsed: 1000, memTotal: 24576, enc: 0, apps: [], ...x }));
  set(s);
  return { file, set, env: { MAISON_NVIDIA_SMI: SMI, FAKE_SMI_STATE: file, FAKE_SMI_MS: "150" } };
}

const online = (co, n) => waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === n, { timeoutMs: 30_000, what: `${n} workers` });
const getJ = (url, p) => fetch(url + p).then((r) => r.json());
const post = (url, p, body) => fetch(url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
const doneBy = (g) => Object.fromEntries(g.jobs.reduce((m, j) => (j.worker ? m.set(j.worker, (m.get(j.worker) ?? 0) + (j.frames?.done ?? 0)) : m), new Map()));

test("definitions: the built-in ones load and validate; templates; needs name a tool, an install, a version or a capability; piece sizes", async () => {
  const d = loadDefinitions([builtinDefinitionsDir()]);
  assert.deepEqual(d.problems, []);
  assert.ok(d.tools.get("blender") && d.plugins.get("blender-render"));
  assert.match(d.plugins.get("blender-render").hash, /^[0-9a-f]{64}$/);
  // The JSON Schemas editors and the settings UI use are generated from the same types, and checked in up to date.
  const { schemaFiles, schemaDir } = await import("../../scripts/gen-schema.mjs");
  for (const [name, text] of Object.entries(schemaFiles())) assert.equal(fs.readFileSync(path.join(schemaDir, name), "utf8"), text, `schemas/${name} is stale: run node scripts/gen-schema.mjs`);
  // A bad definition is named with what is wrong, and the rest still load.
  const dir = tmpDir("bm-defs-");
  fs.mkdirSync(path.join(dir, "bad"));
  fs.writeFileSync(path.join(dir, "bad", "plugin.json"), JSON.stringify({ kind: "plugin", name: "bad", description: "bad one", tool: "nope", command: ["x"] }));
  fs.mkdirSync(path.join(dir, "worse"));
  fs.writeFileSync(path.join(dir, "worse", "plugin.json"), JSON.stringify({ kind: "plugin", name: "Worse!", command: [] }));
  const d2 = loadDefinitions([builtinDefinitionsDir(), dir]);
  assert.ok(d2.problems.some((p) => /bad.*uses tool nope, which no definition describes/.test(p)), d2.problems.join("\n"));
  assert.ok(d2.problems.some((p) => /worse[\\/]plugin\.json/.test(p)), d2.problems.join("\n"));
  assert.ok(d2.plugins.get("blender-render"));
  // A checkout with CRLF line ends (git on Windows) hashes the same as one with LF.
  for (const [sub, eol] of [["lf", "\n"], ["crlf", "\r\n"]]) {
    fs.mkdirSync(path.join(dir, sub, "r"), { recursive: true });
    fs.writeFileSync(path.join(dir, sub, "r", "plugin.json"), JSON.stringify({ kind: "plugin", name: "r", description: "eol", tool: "blender", command: ["x"] }, null, 2).replace(/\n/g, eol));
    fs.writeFileSync(path.join(dir, sub, "r", "go.py"), ["import sys", "print(1)", ""].join(eol));
  }
  const hashOf = (sub) => loadDefinitions([builtinDefinitionsDir(), path.join(dir, sub)]).plugins.get("r").hash;
  assert.equal(hashOf("crlf"), hashOf("lf"));
  rmQuiet(dir);
  // Templates: {if}, {split}, joins, padding, a list argument that becomes several.
  const cmd = d.plugins.get("blender-render").command;
  const v = { scene: "/in/s.blend", def: "/r", out: "/o", device: "OPTIX", from: "1", to: "8" };
  assert.deepEqual(expand(cmd, v, "range"), ["-b", "/in/s.blend", "--python", "/r/render.py", "-o", "/o/frame_####", "-s", "1", "-e", "8", "-a", "--", "OPTIX"]);
  assert.deepEqual(expand(cmd, { ...v, engine: "CYCLES", items: ["3", "7"] }, "list").slice(2, 4), ["-E", "CYCLES"]);
  assert.ok(expand(cmd, { ...v, items: ["3", "7"] }, "list").join(" ").includes("-f 3,7"));
  assert.deepEqual(expand(["a{shard:03}", "{input}"], { shard: "7", input: ["x y", "z"] }, "files"), ["a007", "x y", "z"]);
  assert.throws(() => expand(["{nope}"], {}, "none"), /no value for \{nope\}/);
  // Needs: a tool, a named install, a version, a capability.
  assert.deepEqual(parseNeed("blender:optix"), { raw: "blender:optix", name: "blender", op: "has", cap: "optix" });
  assert.deepEqual(parseNeed("blender@nightly>=5"), { raw: "blender@nightly>=5", name: "blender", install: "nightly", op: ">=", value: "5" });
  const tools = [
    { tool: "blender", name: "blender@5.3.1", path: "/a", version: "5.3.1", fingerprint: "h1", caps: { optix: { ok: true }, cuda: { ok: true } } },
    { tool: "blender", name: "nightly", path: "/b", version: "5.4.0", fingerprint: "h2", custom: true, caps: { optix: { ok: false, detail: "rendered on CPU" } } },
  ];
  const facts = { blender: "5.3.1 5.4.0" };
  for (const [n, want] of [["blender", true], ["blender>=5.4", true], ["blender>=6", false], ["blender:optix", true], ["blender@nightly:optix", false], ["blender@nightly>=5.4", true], ["blender@other", false]])
    assert.equal(meets(facts, parseNeed(n), tools), want, n);
  // Pieces: about perSlot per slot until the time per item is known, then about pieceSec each.
  const split = { by: ["range"], unit: "frame", units: "frames", pieceSec: 20, perSlot: 8 };
  assert.equal(pieceSize(120, 2, split), 8);
  assert.equal(pieceSize(120, 2, split, 1500), 8);
  assert.equal(pieceSize(1200, 2, split, 500), 40);
  assert.equal(pieceSize(120, 2, split, 30_000), 1);
  assert.equal(pieceSize(120, 2, split, undefined, 50), 50);
  assert.deepEqual(evenSizes(10, 4), [4, 3, 3]);
  assert.deepEqual(parseFrames("1,5,10-12"), { items: ["1", "5", "10", "11", "12"] });
  // The group text: units, copies, where and why.
  const txt = formatShards({
    groupId: "g-1",
    kind: "shards",
    what: "blender-render s.blend on GPU",
    units: "frames",
    jobs: [
      { jobId: "j-1", status: "passed", worker: "a", shard: { index: 1, count: 2, label: "frames 1-4" }, frames: { done: 4, total: 4 }, durationMs: 1000 },
      { jobId: "j-2", status: "passed", worker: "b", shard: { index: 2, count: 2, label: "frames 5-8" }, frames: { done: 4, total: 4 }, durationMs: 1000, copyOf: "j-9" },
    ],
    where: [
      { worker: "a", items: 4, why: "GPU 0% busy" },
      { worker: "b", items: 4, why: "GPU 3% busy" },
    ],
    notUsed: ["c (busy: GPU 90% busy with other programs)"],
  });
  assert.match(txt, /^passed: blender-render s\.blend on GPU: 8 frames in 2 pieces/);
  assert.match(txt, /a copy; it finished first/);
  assert.match(txt, /where:\n  a \(4 frames\): GPU 0% busy\n  b \(4 frames\): GPU 3% busy\n  not used: c \(busy: GPU 90% busy with other programs\)/);
});

test("the GPU probe: an install whose render falls back to the CPU has Blender but no GPU capability, and gets no GPU renders", async () => {
  const co = await startCoordinator();
  const cpuOnly = renderWorker(co.url, "cpu-only", { FAKE_BLENDER_GPU: "CPU" });
  const home = tmpDir("bm-cli-");
  const scene = sceneDir();
  try {
    await online(co, 1);
    const [t] = co.c.workers.get("cpu-only").info.tools;
    assert.equal(t.tool, "blender");
    assert.equal(t.version, "5.3.1");
    assert.equal(t.fingerprint, "5.3.1+fa4e00000001");
    assert.equal(t.caps.optix.ok, false);
    assert.equal(t.caps.cuda.ok, false);
    assert.match(t.caps.optix.detail, /Fake CPU \(CPU\)/);
    assert.equal(factsOf(co.c.workers.get("cpu-only").info).blender, "5.3.1");
    assert.match(cpuOnly.log(), /blender: blender@5\.3\.1 optix \([^)]*\): REFUSED: .*Fake CPU/);
    const list = await cli(co.url, home, "plugin", "list");
    assert.equal(list.code, 0, list.err);
    assert.match(list.out, /^blender-render: /m);
    assert.match(list.out, /not on: cpu-only: .*(optix|OPTIX|cuda|CUDA)/);
    const r = await cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-4", "--out", path.join(home, "out"));
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.out + r.err, /no registered worker can run blender-render scene\.blend: .*cpu-only/);
    // On the CPU it renders.
    const c = await cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-4", "--device", "CPU", "--out", path.join(home, "out"));
    assert.equal(c.code, 0, c.out + c.err);
    assert.deepEqual(fs.readdirSync(path.join(home, "out")).sort(), ["frame_0001.png", "frame_0002.png", "frame_0003.png", "frame_0004.png"]);
    // Results say which install ran.
    const j = co.c.listJobs(10).find((x) => x.plugin && x.status === "passed");
    assert.equal(j.summary.ran.install, "blender@5.3.1");
  } finally {
    await cpuOnly.stop();
    rmQuiet(home);
    rmQuiet(scene);
    await co.close();
  }
});

test("a render split across two workers in many small pieces: the faster renders more, all frames come back in one folder, it says where and why", async () => {
  const co = await startCoordinator();
  const fast = renderWorker(co.url, "fast", { FAKE_BLENDER_MS: "30" });
  const slow = renderWorker(co.url, "slow", { FAKE_BLENDER_MS: "300" }); // (a busy machine takes a second to start a piece)
  const home = tmpDir("bm-cli-");
  const scene = sceneDir();
  const out = path.join(home, "renders");
  try {
    await online(co, 2);
    for (const id of ["fast", "slow"]) assert.equal(co.c.workers.get(id).info.tools[0].caps.optix.ok, true);
    const run = cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-64", "--out", out);
    let gid;
    await waitFor(() => (gid = co.c.listJobs(50).find((j) => j.groupId)?.groupId), { what: "group" });
    await waitFor(async () => (await getJ(co.url, `/api/groups/${gid}`)).frames.done >= 5, { timeoutMs: 20_000, what: "some frames" });
    const mid = await getJ(co.url, `/api/groups/${gid}`);
    assert.equal(mid.kind, "shards");
    // Small pieces: about 8 per GPU slot (2 slots), 4 frames each.
    assert.equal(mid.jobs.length, 16);
    assert.match(mid.text, /^running: blender-render scene\.blend on GPU: \d+ of 64 frames \(\d+%\), \d+ of 16 pieces done; now /);
    // GPU slots: at most one render at a time per worker (maxGpuJobs 1), though each has two job slots.
    assert.ok(co.c.gpuJobsOn("fast") <= 1 && co.c.gpuJobsOn("slow") <= 1);
    const r = await run;
    assert.equal(r.code, 0, r.out + r.err);
    const files = fs.readdirSync(out).sort();
    assert.equal(files.length, 64);
    assert.equal(files[0], "frame_0001.png");
    assert.equal(files[63], "frame_0064.png");
    const sha = crypto.createHash("sha256").update(fs.readFileSync(path.join(scene, "scene.blend"))).digest("hex");
    assert.equal(fs.readFileSync(path.join(out, "frame_0042.png"), "utf8"), `${sha} frame 42\n`);
    const g = await getJ(co.url, `/api/groups/${gid}`);
    const by = doneBy(g);
    assert.equal(by.fast + by.slow, 64);
    assert.ok(by.fast > by.slow, JSON.stringify(by));
    assert.match(r.out, new RegExp(`^passed: blender-render scene\\.blend on GPU: 64 frames in 16 pieces \\(fast ${by.fast} frames, slow ${by.slow} frames\\) in `));
    // Where each piece ran and why.
    assert.match(r.out, /\nwhere:\n  (fast|slow) \(\d+ frames\): /);
    assert.ok(g.where.every((w) => w.why.length > 3), JSON.stringify(g.where));
    assert.ok(g.jobs.every((j) => /^(fast|slow): /.test(j.placement)), JSON.stringify(g.jobs.map((j) => j.placement)));
    assert.ok(g.jobs.every((j) => j.plugin.ran?.install === "blender@5.3.1"));
    assert.match(r.out, /\ng-\w+: 64 files from 16 pieces -> /);
    assert.match(r.err, /maison: frames \d+\/64 \(\d+%\)/);
    // No piece overlapped another on the same worker.
    for (const w of ["fast", "slow"]) {
      const js = co.c.groupJobs(gid).filter((j) => j.workerId === w).sort((a, b) => a.startedAt - b.startedAt);
      for (let i = 1; i < js.length; i++) assert.ok(js[i].startedAt >= js[i - 1].finishedAt - 50, `${w}: pieces overlap`);
    }
    // The time per frame is learned: the next render of this scene gets pieces of about pieceSec (20 s): one piece.
    const fp = co.c.db.prepare("SELECT * FROM footprints").all();
    assert.ok(fp.length >= 16 && fp.every((x) => x.job_key.startsWith("plugin:blender-render:")), JSON.stringify(fp.slice(0, 2)));
    const again = await post(co.url, "/api/jobs", { plugin: "blender-render", params: { scene: "scene.blend" }, assets: co.c.getJob(g.jobs[0].jobId).source.manifest, shards: { frames: "1-64" } });
    assert.equal(again.status, 201, JSON.stringify(again.body));
    // One piece on a quiet machine; a loaded one (the suite in parallel) learns slower frames, so allow a few (pc-1
    // made 5 at 2f367d7; the first render made 16 or more).
    assert.ok(again.body.jobs.length <= 6, `64 frames at well under a second each make one piece or a few, not ${again.body.jobs.length}`);
    // (A piece on the slow machine may be overtaken by a copy on the fast one, and is cancelled then.)
    const second = () => co.c.groupJobs(again.body.groupId);
    await waitFor(() => second().every((j) => j.status === "passed" || second().some((x) => x.dupOf === j.id && x.status === "passed")), { timeoutMs: 30_000 * SLOW, what: "second render" });
  } finally {
    await Promise.all([fast.stop(), slow.stop()]);
    rmQuiet(home);
    rmQuiet(scene);
    await co.close();
  }
});

// Not on Windows: stopping the test worker there is a hard kill (no SIGTERM), so it can't say it shut down mid-job.
test("stopping a worker mid-render moves its piece to the other; a GPU out of memory does too; a missing texture fails naming the piece", { skip: process.platform === "win32" && "a hard kill on Windows: the worker can't announce its shut-down" }, async () => {
  const co = await startCoordinator();
  const a = renderWorker(co.url, "a", { FAKE_BLENDER_MS: "300" });
  let b = renderWorker(co.url, "b", { FAKE_BLENDER_MS: "300" });
  const home = tmpDir("bm-cli-");
  const scene = sceneDir();
  try {
    await online(co, 2);
    const run = cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-40", "--chunk", "8", "--out", path.join(home, "out"));
    let gid;
    await waitFor(() => (gid = co.c.listJobs(50).find((j) => j.groupId)?.groupId), { what: "group" });
    await waitFor(() => co.c.groupJobs(gid).some((j) => j.workerId === "b" && j.status === "running" && (co.c.framesOf(j)?.done ?? 0) >= 1), { timeoutMs: 20_000, what: "b rendering" });
    const moved = co.c.groupJobs(gid).find((j) => j.workerId === "b" && j.status === "running").id;
    await b.stop();
    const r = await run;
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(fs.readdirSync(path.join(home, "out")).length, 40);
    const j = co.c.getJob(moved);
    assert.equal(j.status, "passed");
    assert.equal(j.workerId, "a");
    assert.ok(co.c.getLogs(moved, 0, 1000).lines.some((l) => /requeued: rejected by b: worker shut down mid-job/.test(l)));

    // A GPU that runs out of memory: its piece goes to the other worker, and the render still completes; the job
    // is now known to need more GPU memory than b had to give (its 24 GB less 1 GB other programs held).
    const gb = gpuState({ memUsed: 1000 });
    b = renderWorker(co.url, "b", { FAKE_BLENDER_OOM: "1", FAKE_BLENDER_MS: "40", ...gb.env });
    await online(co, 2);
    const oom = await cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-12", "--chunk", "3", "--out", path.join(home, "out2"));
    assert.equal(oom.code, 0, oom.out + oom.err);
    assert.equal(fs.readdirSync(path.join(home, "out2")).length, 12);
    const g2 = co.c.listJobs(50).find((x) => x.groupId && x.groupId !== gid).groupId;
    const retried = co.c.groupJobs(g2).filter((x) => co.c.getLogs(x.id, 0, 1000).lines.some((l) => /b could not run it \(GPU out of memory: CUDA error: Out of memory in cuMemAlloc/.test(l)));
    assert.ok(retried.length >= 1, `b took a piece (one GPU piece per worker at a time)\n${oom.out}\n${co.c.groupJobs(g2).map((x) => co.c.getLogs(x.id, 0, 1000).lines.filter((l) => /requeue|could not|b /.test(l)).join("\n")).join("\n")}\n${b.log().slice(-3000)}`);
    for (const x of retried) {
      assert.equal(x.workerId, "a");
      const lines = co.c.getLogs(x.id, 0, 1000).lines;
      // The free memory read at the time (24576 MB, less 1000 MB while the earlier piece still held it): the job then
      // goes only where 1.25 times that is free.
      const said = lines.map((l) => /out of GPU memory on b with about (\d+) MB to use: the job is placed only where more than (\d+) MB is free/.exec(l)).find(Boolean);
      assert.ok(said, lines.filter((l) => /GPU|memory|requeue/.test(l)).join("\n"));
      assert.ok([23576, 24576].includes(Number(said[1])), said[0]);
      assert.equal(Number(said[2]), Math.round(Number(said[1]) * 1.25), said[0]);
    }
    assert.equal(co.c.db.prepare("SELECT COUNT(*) n FROM footprints WHERE oom=1 AND worker_id='b' AND vram_mb IN (23576, 24576)").get().n >= 1, true);

    // A texture that wasn't sent: a real failure, named with its piece; the rest is not started.
    await b.stop();
    fs.rmSync(path.join(scene, "textures", "noise.png"));
    const bad = await cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-20", "--chunk", "5", "--out", path.join(home, "out3"));
    assert.equal(bad.code, 1, bad.out + bad.err);
    assert.match(bad.out, /^failed: blender-render scene\.blend on GPU: piece 1 of 4 \(frames 1-5\) failed on a; 0 of 20 frames done/);
    assert.match(bad.out, /piece 1 \(frames 1-5\) on a: the scene uses a file that was not sent \(or is not where it looks\): .*textures\/noise\.png/);
    assert.match(bad.out, /  4  frames 16-20  cancelled/);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    rmQuiet(home);
    rmQuiet(scene);
    await co.close();
  }
});

test("inputs by content hash: a re-render after changing the scene sends and fetches only that file; cancel stops every piece; unused inputs expire", async () => {
  const co = await startCoordinator();
  const w = renderWorker(co.url, "w", { FAKE_BLENDER_MS: "40", FAKE_BLENDER_LOG: "4" });
  const home = tmpDir("bm-cli-");
  const scene = sceneDir({ uses: ["textures/noise.png"], v: 1 });
  try {
    await online(co, 1);
    const first = await cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-4", "--out", path.join(home, "o1"));
    assert.equal(first.code, 0, first.out + first.err);
    assert.match(first.out, /\nsent 2 file\(s\) \(2\.0 MB\)$/m);
    fs.writeFileSync(path.join(scene, "scene.blend"), JSON.stringify({ uses: ["textures/noise.png"], v: 2 }));
    const second = await cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-4", "--out", path.join(home, "o2"));
    assert.equal(second.code, 0, second.out + second.err);
    assert.match(second.out, /\nsent 1 file\(s\) \(0\.0 MB\); 1 unchanged file\(s\) \(2\.0 MB\) already on the coordinator$/m);
    // The worker fetched only the changed file too: over all its pieces, the changed scene once; the texture never.
    const g2 = co.c.listJobs(50).filter((j) => j.groupId)[0].groupId;
    const st = co.c.groupJobs(g2).map((j) => j.summary.assets);
    const sceneBytes = fs.statSync(path.join(scene, "scene.blend")).size;
    assert.equal(st.reduce((a, x) => a + x.fetched, 0), 1, JSON.stringify(st));
    assert.equal(st.reduce((a, x) => a + x.fetchedBytes, 0), sceneBytes);
    assert.ok(st.every((x) => x.cachedBytes >= 2 * 1048576), "the texture was already on the worker");
    assert.notEqual(fs.readFileSync(path.join(home, "o1", "frame_0001.png"), "utf8"), fs.readFileSync(path.join(home, "o2", "frame_0001.png"), "utf8"));
    // Cancel: every piece, running or queued.
    const run = cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-200", "--chunk", "20", "--out", path.join(home, "o3"));
    let gid;
    await waitFor(() => (gid = co.c.listJobs(50).find((j) => j.groupId && j.groupId !== g2 && j.status === "running")?.groupId), { timeoutMs: 20_000, what: "running piece" });
    const c = await cli(co.url, home, "cancel", gid);
    // Every piece not already finished (a loaded machine may finish one before the cancel lands).
    const [, n] = c.out.match(/cancelling (\d+) of 10 jobs/) ?? [];
    assert.ok(Number(n) >= 8, c.out);
    const r = await run;
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /^cancelled: blender-render scene\.blend on GPU: /);
    await waitFor(() => co.c.groupJobs(gid).every((j) => j.status === "cancelled" || j.status === "passed"), { what: "all cancelled" });
    // The piece that was running may still finish while its worker is being told.
    const cancelled = co.c.groupJobs(gid).filter((j) => j.status === "cancelled").length;
    assert.ok(cancelled === Number(n) || cancelled === Number(n) - 1, `${cancelled} of ${n}`);
    // A streamed input (no content-length) is checked against the coordinator's spare disk by x-maison-bytes.
    const free = co.c.artifacts.freeBytes();
    co.c.opts.artifactMinFreeMB = Math.floor(free / 1048576) - 1024;
    const body = Buffer.from("small");
    const sha = crypto.createHash("sha256").update(body).digest("hex");
    const put = (bytes) =>
      fetch(`${co.url}/api/assets/blobs/${sha}`, { method: "PUT", duplex: "half", headers: { "content-type": "application/octet-stream", "x-maison-bytes": String(bytes) }, body: new Blob([body]).stream() });
    const big = await put(4 * 1024 * 1048576);
    assert.equal(big.status, 507, await big.text());
    assert.equal((await put(body.length)).status, 201);
    co.c.opts.artifactMinFreeMB = 0;
    // Unused inputs go after assetRetentionDays (30).
    assert.equal((await co.c.expireAssets(Date.now() + 29 * 86400_000)).blobs, 0);
    const gone = await co.c.expireAssets(Date.now() + 31 * 86400_000);
    assert.equal(gone.blobs, 4);
    assert.equal(gone.manifests, 2);
  } finally {
    await w.stop();
    rmQuiet(home);
    rmQuiet(scene);
    await co.close();
  }
});

test("several installs: each is reported with version and build; needs pick one by name; a split job mixes only one build", async () => {
  const co = await startCoordinator();
  const nightly = blenderBuild("5.4.0", "ae1100000002");
  // a has three GPU slots; b and c one each, with another build: more machines, fewer slots.
  const a = renderWorker(co.url, "a", {}, { maxGpuJobs: 3, tools: { blender: [{ path: BLENDER }, { path: nightly, name: "nightly" }] } });
  const other = blenderBuild("5.3.1", "0ther0000003");
  const b = renderWorker(co.url, "b", {}, { tools: { blender: [{ path: other }] } });
  const c = renderWorker(co.url, "c", {}, { tools: { blender: [{ path: other }] } });
  const home = tmpDir("bm-cli-");
  const scene = sceneDir();
  try {
    await online(co, 3);
    const ta = co.c.workers.get("a").info.tools.filter((t) => t.tool !== "images");
    assert.deepEqual(ta.map((t) => [t.name, t.version, t.fingerprint, !!t.preferred, !!t.custom]), [
      ["blender@5.3.1", "5.3.1", "5.3.1+fa4e00000001", false, true],
      ["nightly", "5.4.0", "5.4.0+ae1100000002", true, true],
    ]);
    // A worker's fact lists every version, no single "blender=x" pretending to be the one.
    assert.equal(factsOf(co.c.workers.get("a").info).blender, "5.3.1 5.4.0");
    // A named install: only a has it, and the job says it ran there.
    const r = await cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-6", "--needs", "blender@nightly", "--out", path.join(home, "n"));
    assert.equal(r.code, 0, r.out + r.err);
    const gN = co.c.listJobs(50).find((j) => j.groupId).groupId;
    assert.ok(co.c.groupJobs(gN).every((j) => j.workerId === "a" && j.summary.ran.install === "nightly"), JSON.stringify(co.c.groupJobs(gN).map((j) => [j.workerId, j.summary.ran])));
    // Unnamed: a's preferred build is nightly; b and c have another 5.3.1 build. The pieces use one build only,
    // chosen before any runs: the one with the most slots (a's three against b's and c's two), and of a's two
    // builds the preferred one. b and c are named with why.
    const s = await cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-16", "--out", path.join(home, "m"));
    assert.equal(s.code, 0, s.out + s.err);
    const gM = co.c.listJobs(50).find((j) => j.groupId && j.groupId !== gN).groupId;
    const fps = new Set(co.c.groupJobs(gM).map((j) => j.summary.ran.fingerprint));
    assert.equal(fps.size, 1, [...fps].join(" "));
    assert.match(s.out + s.err, /not used \(another build of blender\): (b, c|c, b)\b/);
    assert.deepEqual([...fps], ["5.4.0+ae1100000002"]);
    assert.equal(fs.readdirSync(path.join(home, "m")).length, 16);
  } finally {
    await Promise.all([a.stop(), b.stop(), c.stop()]);
    rmQuiet(home);
    rmQuiet(scene);
    await co.close();
  }
});

test("a straggling piece late in the job is copied to an idle worker; the first to finish wins and the other is cancelled", async () => {
  const co = await startCoordinator();
  // Slow enough (a minute a piece) that the copy is worth it even when a loaded machine slows "fast" down too.
  const slow = renderWorker(co.url, "slow", { FAKE_BLENDER_MS: "15000" });
  let fast;
  const home = tmpDir("bm-cli-");
  const scene = sceneDir();
  try {
    // "slow" alone first, until it renders a piece; then "fast" takes the rest and, idle, copies slow's piece.
    // (Not left to timing: on a busy machine "fast" could take every piece before "slow" got one.)
    await online(co, 1);
    const run = cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-16", "--chunk", "4", "--out", path.join(home, "out"));
    await waitFor(() => co.c.listJobs(50).some((j) => j.groupId && j.workerId === "slow" && j.status === "running"), { timeoutMs: 30_000, what: "slow rendering a piece" });
    fast = renderWorker(co.url, "fast", { FAKE_BLENDER_MS: "20" });
    const r = await run;
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(fs.readdirSync(path.join(home, "out")).length, 16);
    const gid = co.c.listJobs(50).find((j) => j.groupId).groupId;
    const all = co.c.groupJobs(gid);
    const copies = all.filter((j) => j.dupOf);
    assert.equal(copies.length, 1, "the slow piece was copied, once");
    assert.match(r.out, /\nwhere:\n  fast \(16 frames\): GPU slot free; blender@5\.3\.1 optix\n  slow \(0 frames\): GPU slot free; blender@5\.3\.1 optix\n/);
    for (const c of copies) {
      assert.equal(c.workerId, "fast");
      assert.equal(c.status, "passed");
      const orig = co.c.getJob(c.dupOf);
      assert.equal(orig.workerId, "slow");
      await waitFor(() => co.c.getJob(c.dupOf).status === "cancelled", { timeoutMs: 10_000, what: "the slow copy cancelled" });
    }
    // The group shows one row per piece: the copy that counts, marked.
    const g = await getJ(co.url, `/api/groups/${gid}`);
    assert.equal(g.jobs.length, 4);
    assert.match(r.out, /a copy; it finished first/);
    assert.match(copies[0].placement, /copy of j-\w+, which is slow/);
  } finally {
    await Promise.all([fast?.stop(), slow.stop()]);
    rmQuiet(home);
    rmQuiet(scene);
    await co.close();
  }
});

test("back-off: when other programs load a worker's GPU it gets no new pieces (running ones finish), and it takes pieces again once calm", async () => {
  const co = await startCoordinator();
  const ga = gpuState();
  const gb = gpuState({ loads: [] });
  const a = renderWorker(co.url, "a", { FAKE_BLENDER_MS: "150", ...ga.env });
  // A short window here (the defaults, 30% over 60 s and 2 minutes calm, are checked in backoff.test.mjs).
  const b = renderWorker(co.url, "b", { FAKE_BLENDER_MS: "150", MAISON_SAMPLE_SEC: "1", ...gb.env }, { backOff: { thresholdPct: 30, windowSec: 3, resumeSec: 3 } });
  const home = tmpDir("bm-cli-");
  const scene = sceneDir();
  try {
    await online(co, 2);
    await waitFor(() => co.c.workers.get("b").gpu?.length === 1, { timeoutMs: 10_000, what: "live GPU data" });
    // A worker whose nvidia-smi fails at first (busy driver) reports GPU data within seconds once it works.
    const failing = path.join(home, "smi-fails");
    fs.writeFileSync(failing, "");
    const late = renderWorker(co.url, "late", { ...gpuState().env, FAKE_SMI_FAIL_WHILE: failing });
    try {
      // It fails until the worker is online and its monitor has tried, however long the worker takes to start.
      await waitFor(() => co.c.workers.get("late")?.status === "online" && /GPU monitor: .*without a reading/.test(late.log()), { timeoutMs: 60_000, what: "late online, its GPU monitor failing" });
      fs.rmSync(failing);
      await waitFor(() => co.c.workers.get("late")?.gpu?.length === 1, { timeoutMs: 15_000, what: "late GPU data" });
      assert.match(late.log(), /GPU monitor: .*nvidia-smi(\.cmd)? exited \(code 15\) without a reading: Unable to determine the device handle.*; trying again every 5 s/);
    } finally {
      await late.stop();
    }
    assert.deepEqual(co.c.workers.get("b").gpu[0], { index: 0, name: "Fake GPU", utilPct: 0, memUsedMB: 1000, memTotalMB: 24576, encSessions: 0 });
    const run = cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-200", "--chunk", "2", "--out", path.join(home, "out"));
    let gid;
    await waitFor(() => (gid = co.c.listJobs(80).find((j) => j.groupId)?.groupId), { what: "group" });
    await waitFor(() => co.c.groupJobs(gid).some((j) => j.workerId === "b" && j.status === "running"), { timeoutMs: 20_000, what: "b rendering" });
    // A program that barely uses the GPU (a window, an idle model server holding memory) is no reason to back off:
    // b's own render keeps the GPU at 97%, and what Maison's own processes use doesn't count.
    gb.set({ util: 97, memUsed: 20000, loads: [{ pid: process.pid, name: "browser", pct: 2, memMB: 19000 }] });
    await new Promise((r) => setTimeout(r, 6000));
    assert.equal(co.c.workers.get("b").busy?.gpu, undefined);
    // Measured per process, the memory other programs hold is all but Maison's: 20000 used, none of it ours.
    await waitFor(() => co.c.workers.get("b").gpuOthersMB === 20000, { timeoutMs: 15_000, what: `gpuOthersMB 20000 (is ${co.c.workers.get("b").gpuOthersMB})` });
    // Another program (this test process, as far as b can tell) takes b's GPU.
    const heavyAt = Date.now();
    gb.set({ util: 97, memUsed: 20000, loads: [{ pid: process.pid, name: "other-blender", pct: 80 }] });
    await waitFor(() => co.c.workers.get("b").busy?.gpu, { timeoutMs: 20_000, what: "b backing off" });
    assert.ok(Date.now() - heavyAt < 10_000, "backs off within the window");
    // Named as the process list names it (here: this test's node), with its pid and share.
    assert.match(co.c.workers.get("b").busy.gpu, new RegExp(`GPU \\d+% busy with other programs \\(average over 3 s\\): \\S+ \\(pid ${process.pid}, 80%\\)`));
    // (The worker's own log comes through a pipe and can arrive after the coordinator has heard: wait for it.)
    await waitFor(() => /backing off: GPU \d+% busy with other programs/.test(b.log()), { timeoutMs: 10_000, what: "b's log says it backs off" });
    const at = Date.now();
    await new Promise((r) => setTimeout(r, 3000));
    // Running pieces finished; none started on b while it was busy.
    const startedOnB = co.c.groupJobs(gid).filter((j) => j.workerId === "b" && j.startedAt > at + 500);
    assert.deepEqual(startedOnB.map((j) => j.id), []);
    const g = await getJ(co.url, `/api/groups/${gid}`);
    assert.match(g.text, /not used: b \(busy: GPU \d+% busy|b \(\d+ frames\)/);
    // The load stops: once it has stayed low for resumeSec, b takes pieces again.
    const calmAt = Date.now();
    gb.set({ util: 0, memUsed: 1000, loads: [] });
    await waitFor(() => !co.c.workers.get("b").busy?.gpu, { timeoutMs: 20_000, what: "b calm" });
    assert.ok(Date.now() - calmAt >= 3000, "not before the load stayed low for resumeSec");
    await waitFor(() => /GPU calm again \(other programs at or below 30% for 3 s\); taking pieces/.test(b.log()), { timeoutMs: 10_000, what: "b's log says it is calm again" });
    const calm = Date.now();
    await waitFor(() => co.c.groupJobs(gid).some((j) => j.workerId === "b" && j.startedAt > calm - 200), { timeoutMs: 20_000, what: "b picks up again" });
    const r = await run;
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(fs.readdirSync(path.join(home, "out")).length, 200);
    // Peaks: the GPU memory each piece saw is recorded with its footprint.
    const fp = co.c.db.prepare("SELECT * FROM footprints WHERE worker_id='a'").all();
    assert.ok(fp.length && fp.every((x) => x.vram_mb >= 0), JSON.stringify(fp.slice(0, 2)));
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    rmQuiet(home);
    rmQuiet(scene);
    await co.close();
  }
});

test("GPU memory: a GPU whose memory another program holds gets no pieces until it is freed; our own pieces' memory doesn't count against the next", async () => {
  const co = await startCoordinator();
  const ga = gpuState();
  const gb = gpuState({ memUsed: 23000 }); // an idle model server holding 23 of 24 GB
  const a = renderWorker(co.url, "a", { FAKE_BLENDER_MS: "100", ...ga.env });
  const b = renderWorker(co.url, "b", { FAKE_BLENDER_MS: "100", ...gb.env });
  const home = tmpDir("bm-cli-");
  const scene = sceneDir();
  try {
    await online(co, 2);
    await waitFor(() => co.c.workers.get("b").gpuOthersMB === 23000 && co.c.workers.get("a").gpuOthersMB === 1000, { timeoutMs: 10_000, what: "GPU memory of others" });
    const run = cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-60", "--chunk", "2", "--out", path.join(home, "out"));
    let gid;
    await waitFor(() => (gid = co.c.listJobs(80).find((j) => j.groupId)?.groupId), { what: "group" });
    await waitFor(async () => (await getJ(co.url, `/api/groups/${gid}`)).frames.done >= 10, { timeoutMs: 20_000, what: "frames on a" });
    let g = await getJ(co.url, `/api/groups/${gid}`);
    assert.ok(g.jobs.every((j) => j.worker !== "b"), "nothing on b while its GPU memory is taken");
    assert.match(g.text, /not used: b \(needs about 3072 MB of GPU memory, 1576 MB free \(23000 MB held by other programs\)\)/);
    // The other program lets go: b joins in.
    gb.set({ memUsed: 1000 });
    const r = await run;
    assert.equal(r.code, 0, r.out + r.err);
    g = await getJ(co.url, `/api/groups/${gid}`);
    assert.ok(doneBy(g).b > 0, JSON.stringify(doneBy(g)));
    assert.equal(fs.readdirSync(path.join(home, "out")).length, 60);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    rmQuiet(home);
    rmQuiet(scene);
    await co.close();
  }
});

test("no copies of late pieces for a plugin that isn't marked idempotent (pieces may have side effects)", async () => {
  // The Blender plugin without "idempotent": a definitions folder both sides load.
  const defs = tmpDir("bm-defs-");
  const src = path.join(builtinDefinitionsDir(), "blender-render");
  fs.mkdirSync(path.join(defs, "render-once"));
  fs.copyFileSync(path.join(src, "render.py"), path.join(defs, "render-once", "render.py"));
  const def = parseJsonc(fs.readFileSync(path.join(src, "plugin.jsonc"), "utf8"));
  delete def.expose;
  delete def.idempotent;
  fs.writeFileSync(path.join(defs, "render-once", "plugin.jsonc"), JSON.stringify({ ...def, name: "render-once" }));
  const co = await startCoordinator({ core: { definitions: [defs] } });
  const fast = renderWorker(co.url, "fast", { FAKE_BLENDER_MS: "20" }, { definitions: [defs] });
  const slow = renderWorker(co.url, "slow", { FAKE_BLENDER_MS: "4000" }, { definitions: [defs] });
  const home = tmpDir("bm-cli-");
  const scene = sceneDir();
  try {
    await online(co, 2);
    const r = await cli(co.url, home, "plugin", "run", "render-once", "--param", `scene=${path.join(scene, "scene.blend")}`, "--frames", "1-16", "--chunk", "4", "--out", path.join(home, "out"));
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(fs.readdirSync(path.join(home, "out")).length, 16);
    const gid = co.c.listJobs(50).find((j) => j.groupId).groupId;
    assert.equal(co.c.groupJobs(gid).filter((j) => j.dupOf).length, 0, "no copy");
    assert.match(r.out, /slow \(4 frames\)/);
  } finally {
    await Promise.all([fast.stop(), slow.stop()]);
    for (const d of [home, scene, defs]) rmQuiet(d);
    await co.close();
  }
});

test("a plugin split by input files: each piece gets {input} (and only its own files), outputs come back together", async () => {
  // A plugin of the test's own (a folder of definitions both sides load): node counts the lines of each file.
  const defs = tmpDir("bm-defs-");
  fs.mkdirSync(path.join(defs, "node"));
  fs.writeFileSync(
    path.join(defs, "node", "tool.json"),
    JSON.stringify({ kind: "tool", name: "node", description: "Node.js", find: { names: [] }, version: { args: ["--version"], match: "^v(?<version>\\d+\\.\\d+\\.\\d+)" } }),
  );
  fs.mkdirSync(path.join(defs, "count-lines"));
  fs.writeFileSync(
    path.join(defs, "count-lines", "count.mjs"),
    "import fs from 'node:fs'; import path from 'node:path';\nconst [out, ...files] = process.argv.slice(2);\nfor (const f of files) { fs.writeFileSync(path.join(out, path.basename(f) + '.count'), String(fs.readFileSync(f, 'utf8').split('\\n').length - 1)); console.log('counted ' + f); }\nconsole.log('inputs here: ' + fs.readdirSync(path.dirname(files[0])).filter((n) => !n.startsWith('.')).join(' '));\nconsole.log(`env: SECRET=${process.env.WORKER_SECRET ?? '-'} PASSED=${process.env.MY_TOOL_HOME ?? '-'} JOB=${process.env.MAISON_JOB_ID ? 'yes' : 'no'} URL=${process.env.MAISON_URL ?? '-'}`);\n",
  );
  fs.writeFileSync(
    path.join(defs, "count-lines", "plugin.json"),
    JSON.stringify({
      kind: "plugin",
      name: "count-lines",
      description: "Count the lines of each input file",
      tool: "node",
      split: { by: ["files"], unit: "file", units: "files", inputs: "piece" },
      command: ["{def}/count.mjs", "{out}", "{input}"],
      outputs: { globs: ["*.count"], perItem: true },
      progress: { item: "^counted (.+)" },
    }),
  );
  // Another worker has an older copy of the plugin (a different script): it gets none of its pieces.
  const old = tmpDir("bm-defs-");
  fs.cpSync(defs, old, { recursive: true });
  fs.appendFileSync(path.join(old, "count-lines", "count.mjs"), "// older\n");
  const co = await startCoordinator({ core: { definitions: [defs] } });
  // The worker's own settings and secrets don't reach a plugin job; variables worker.json passes do.
  const w = startRealWorker(co.url, { workerId: "n", maxJobs: 2, env: { WORKER_SECRET: "s3cret", MY_TOOL_HOME: "/opt/x" }, config: { definitions: [defs], tools: { node: [{ path: process.execPath }] }, findTools: false, jobEnv: { pass: ["MY_TOOL_*"] } } });
  const m = startRealWorker(co.url, { workerId: "m", maxJobs: 2, config: { definitions: [old], tools: { node: [{ path: process.execPath }] }, findTools: false } });
  const home = tmpDir("bm-cli-");
  const inputs = tmpDir("bm-in-");
  try {
    await online(co, 2);
    const list = await cli(co.url, home, "plugin", "list");
    assert.match(list.out, /count-lines: [^]*runs on: n: node@[\d.]+\n  not on: m: has another version of plugin count-lines \([0-9a-f]{16}; here [0-9a-f]{16}\): update it/);
    const files = [];
    for (let i = 1; i <= 6; i++) {
      const f = path.join(inputs, `f${i}.txt`);
      fs.writeFileSync(f, "x\n".repeat(i));
      files.push(f);
    }
    const r = await cli(co.url, home, "plugin", "run", "count-lines", "--files", files.join(","), "--chunk", "2", "--out", path.join(home, "out"));
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^passed: count-lines: 6 files in 3 pieces/);
    assert.deepEqual(fs.readdirSync(path.join(home, "out")).sort(), files.map((f) => path.basename(f) + ".count").sort());
    assert.equal(fs.readFileSync(path.join(home, "out", "f5.txt.count"), "utf8"), "5");
    const gid = co.c.listJobs(10).find((j) => j.groupId).groupId;
    assert.ok(co.c.groupJobs(gid).every((j) => j.workerId === "n"));
    for (const j of co.c.groupJobs(gid)) assert.ok(co.c.getLogs(j.id, 0, 100).lines.some((l) => /^inputs here: f\d\.txt f\d\.txt$/.test(l)), "each piece got only its own files");
    for (const j of co.c.groupJobs(gid)) assert.ok(co.c.getLogs(j.id, 0, 100).lines.includes("env: SECRET=- PASSED=/opt/x JOB=yes URL=-"), co.c.getLogs(j.id, 0, 100).lines.join("\n"));
    // A plugin that can't split that way is refused, saying how it can.
    const bad = await post(co.url, "/api/jobs", { plugin: "count-lines", shards: { frames: "1-4" } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /count-lines can't be split by range \(only by files\)/);
    // Parameters are checked against the plugin.
    const p = await post(co.url, "/api/jobs", { plugin: "blender-render", params: { scene: "x.blend", device: "TPU" }, shards: { frames: "1-4" } });
    assert.equal(p.status, 400);
    assert.match(p.body.error, /device/);
  } finally {
    await Promise.all([w.stop(), m.stop()]);
    rmQuiet(home);
    rmQuiet(inputs);
    rmQuiet(defs);
    rmQuiet(old);
    await co.close();
  }
});

test("general sharded jobs: a command sees its piece (MAISON_SHARD_* and {start}/{end}/{items})", async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "sh", maxJobs: 2 });
  const repo = makeRepo();
  try {
    await online(co, 1);
    const { bundleId } = await cliPush(co.url, repo.dir);
    const g = (await post(co.url, "/api/jobs", { bundleId, type: "shell", action: "run", command: 'node -e "console.log(\'piece\', process.env.MAISON_SHARD_INDEX, process.env.MAISON_SHARD_START, process.env.MAISON_SHARD_END)" {start} {end}', shards: { frames: "1-10", size: 4 } })).body;
    assert.equal(g.kind, "shards");
    assert.equal(g.jobs.length, 3);
    await waitFor(() => co.c.groupJobs(g.groupId).every((j) => j.status === "passed"), { timeoutMs: 30_000, what: "pieces" });
    const logs = co.c.groupJobs(g.groupId).map((j) => co.c.getLogs(j.id, 0, 100).lines.find((l) => l.startsWith("piece")));
    assert.deepEqual(logs.sort(), ["piece 1 1 4", "piece 2 5 8", "piece 3 9 10"]);
    const it = (await post(co.url, "/api/jobs", { bundleId, type: "shell", action: "run", command: "node -e \"console.log('items', process.argv.slice(1).join('+'))\" {items}", shards: { items: ["a b", "c", "d"], size: 2 } })).body;
    await waitFor(() => co.c.groupJobs(it.groupId).every((j) => j.status === "passed"), { timeoutMs: 30_000, what: "item pieces" });
    const il = co.c.groupJobs(it.groupId).map((j) => co.c.getLogs(j.id, 0, 100).lines.find((l) => l.startsWith("items")));
    assert.deepEqual(il.sort(), ["items a b+c", "items d"]);
  } finally {
    await w.stop();
    await co.close();
  }
});

test("a render waiting for a GPU slot says so: which worker, and which job holds the slot", async () => {
  const co = await startCoordinator();
  const a = renderWorker(co.url, "a", { FAKE_BLENDER_MS: "1500" });
  const home = tmpDir("bm-cli-");
  const scene = sceneDir();
  try {
    await online(co, 1);
    const first = cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "1-4", "--chunk", "4", "--out", path.join(home, "one"));
    let holder;
    await waitFor(() => (holder = co.c.listJobs(50).find((j) => j.groupId && j.status === "running")), { timeoutMs: 20_000, what: "first render running" });
    const second = cli(co.url, home, "render", path.join(scene, "scene.blend"), "--frames", "5-8", "--chunk", "4", "--out", path.join(home, "two"));
    let gid;
    await waitFor(() => (gid = co.c.listJobs(50).find((j) => j.groupId && j.groupId !== holder.groupId)?.groupId), { what: "second group" });
    const g = await getJ(co.url, `/api/groups/${gid}`);
    assert.match(g.waiting ?? "", new RegExp(`^waiting for a GPU slot: a \\(GPU slot busy with ${holder.id}\\)$`), JSON.stringify(g.waiting));
    const r2 = await second;
    assert.equal(r2.code, 0, r2.out + r2.err);
    assert.match(r2.out + r2.err, new RegExp(`frames 0/4 \\(0%\\); [^\\n]*waiting for a GPU slot: a \\(GPU slot busy with ${holder.id}\\)`));
    assert.equal((await first).code, 0);
  } finally {
    await a.stop();
    rmQuiet(home);
    rmQuiet(scene);
    await co.close();
  }
});

test("a tool removed from a worker's disk stops being offered: the worker probes again and registers again", async () => {
  const co = await startCoordinator();
  const exe = blenderBuild("5.3.1", "fa4e00000009");
  const w = renderWorker(co.url, "gone", { MAISON_TOOL_CHECK_MS: "300" }, { tools: { blender: [{ path: exe }] } });
  try {
    await online(co, 1);
    await waitFor(() => co.c.workers.get("gone")?.info.tools?.some((t) => t.tool === "blender"), { what: "blender offered" }).catch((e) => assert.fail(`${e.message}\n${w.log()}`));
    fs.rmSync(exe);
    await waitFor(() => co.c.workers.get("gone")?.status === "online" && !co.c.workers.get("gone")?.info.tools?.some((t) => t.tool === "blender"), { timeoutMs: 20_000, what: "blender no longer offered" });
    assert.match(w.log(), /tools changed on disk: were blender@5\.3\.1, images@1\.0; now images@1\.0; registering again/);
  } finally {
    await w.stop();
    await co.close();
  }
});

const python = ["python3", "python"].find((p) => spawnSync(p, ["--version"]).status === 0);

test("files that come with Blender are taken from the machine's own Blender; the scene's own missing files still stop the render", { skip: !python && "no Python" }, () => {
  const dir = tmpDir("bm-render-py-");
  const nodes = path.join(dir, "datafiles", "assets", "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  for (const f of ["geometry.blend", "old.blend", "broken.blend"]) fs.writeFileSync(path.join(nodes, f), "");
  // Blender's Python module, as far as render.py uses it: SCENE says what the scene refers to.
  fs.writeFileSync(path.join(dir, "bpy.py"), `
import json, os
from types import SimpleNamespace as N
spec = json.loads(os.environ["SCENE"])
class Library:
    def __init__(self, p): self.filepath, self.users_id = p, [N(is_missing=True)]
    def reload(self):
        if "broken" in self.filepath: raise RuntimeError("can't read it")
        self.users_id = [N(is_missing="old" in self.filepath)]
        print("RELOADED", self.filepath)
data = N(libraries=[Library(p) for p in spec.get("libraries", [])])
utils = N(system_resource=lambda kind: os.path.join(os.path.dirname(__file__), "datafiles"),
          blend_paths=lambda **_: spec.get("files", []) + [l.filepath for l in data.libraries])
path = N(abspath=lambda p: p)
context = N(scene=N(render=N(engine="BLENDER_EEVEE")))
`);
  const mac = "/Applications/Blender.app/Contents/Resources/5.3/datafiles/assets";
  const windows = "D:\\Blender 5.3\\5.3\\datafiles\\assets";
  const check = (scene) => {
    const r = spawnSync(python, [path.join(ROOT, "plugins/blender-render/render.py"), "--", "CPU"],
      { encoding: "utf8", env: { ...process.env, PYTHONPATH: dir, SCENE: JSON.stringify(scene) } });
    return { status: r.status, missing: [...r.stdout.matchAll(/^MAISON_MISSING (.+?)\r?$/gm)].map((m) => m[1]), reloaded: [...r.stdout.matchAll(/^RELOADED (.+?)\r?$/gm)].map((m) => m[1]), stderr: r.stderr };
  };
  fs.mkdirSync(path.join(dir, "datafiles", "assets", "brushes"));
  fs.writeFileSync(path.join(dir, "datafiles", "assets", "brushes", "draw.blend"), "");

  for (const from of [`${mac}/brushes/draw.blend`, `${windows}\\brushes\\draw.blend`])
    assert.deepEqual(check({ files: [from] }), { status: 0, missing: [], reloaded: [], stderr: "" }, "every scene names Blender's brushes");
  for (const from of [`${mac}/nodes/geometry.blend`, `${windows}\\nodes\\geometry.blend`])
    assert.deepEqual(check({ libraries: [from] }), { status: 0, missing: [], reloaded: [path.join(nodes, "geometry.blend")], stderr: "" }, "nodes the scene uses are connected again");
  for (const f of ["newer", "old", "broken"])
    assert.deepEqual([check({ libraries: [`${mac}/nodes/${f}.blend`] })].map((r) => [r.status, r.missing.length, r.stderr]), [[3, 1, ""]], `${f}: this Blender can't replace it`);
  assert.deepEqual(check({ files: [`${mac}/brushes/draw.blend`, "/scene/oak.png"] }).missing, ["/scene/oak.png"]);
});
