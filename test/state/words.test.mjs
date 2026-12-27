// The dashboard's words (static/words.js): what jobs are called, headings, times and what a machine can do.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "../helpers.mjs";

const w = await import(pathToFileURL(path.join(ROOT, "packages/coordinator/static/words.js")).href);
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();
const now = at(17, 9, 30);
const e = (o) => ({ id: "j-1", kind: "job", project: "blender", type: "shell", action: "run", command: "node a.js\nnode b.js", machines: ["pc"], state: "passed", at: now - 60_000, tookMs: 12_000, ...o });
const render = { command: undefined, plugin: { name: "blender-render", file: "scene.blend" } };
const tests = { command: undefined, type: "node", action: "test", project: "app" };

test("a job's name and heading, whatever kind it is", () => {
  assert.equal(w.nameOf(e()), "node a.js");
  assert.equal(w.nameOf(e(tests)), "Node tests");
  assert.equal(w.nameOf(e({ ...tests, kind: "systems" })), "Node tests on all systems");
  assert.equal(w.nameOf(e(render)), "Render of scene.blend");
  assert.equal(w.nameOf(e({ command: undefined, plugin: { name: "blender-render" } })), "Render");
  assert.equal(w.nameOf(e({ command: undefined, plugin: { name: "my-own", file: "x" } })), "my-own x", "a plugin of the user's own");
  assert.equal(w.nameOf(e({ agent: { name: "codex", mode: "review" } })), "Codex: a review");
  assert.equal(w.titleOf(e({ state: "failed" })), "blender failed after 12 s");
  assert.equal(w.titleOf(e({ state: "failed", tookMs: 90 })), "blender failed immediately");
  assert.equal(w.titleOf(e({ state: "failed", timedOut: true })), "blender timed out after 12 s");
  assert.equal(w.titleOf(e({ ...tests, state: "failed", tookMs: 74_000 })), "app tests failed after 1 min 14 s");
  assert.equal(w.titleOf(e({ ...render, state: "running" })), "Rendering scene.blend");
  assert.equal(w.titleOf(e(render)), "Rendered scene.blend");
  assert.equal(w.titleOf(e({ ...render, state: "cancelled", tookMs: undefined })), "Render of scene.blend was cancelled");
});

test("times: exact ones, estimates, and how long ago", () => {
  assert.deepEqual([200, 44_000, 180_000, 188_000, 3_600_000, 7_500_000].map(w.took), ["under a second", "44 s", "3 min", "3 min 8 s", "1 h", "2 h 5 min"]);
  assert.deepEqual([1000, 22_000, 60_000, 130_000, 3_600_000, 3 * 3_600_000].map(w.about), ["a few seconds", "about 20 seconds", "about 1 minute", "about 2 minutes", "about 1 hour", "about 3 hours"]);
  assert.equal(w.ago(now - 20_000, now), "just now");
  assert.equal(w.ago(now - 6 * 60_000, now), "6 minutes ago");
  assert.match(w.ago(at(17, 3, 17), now), /^6 hours ago/);
  assert.match(w.ago(at(16, 23, 10), now), /^yesterday at /);
  assert.match(w.ago(at(16, 11), now), /^yesterday at 11:00/);
  assert.match(w.ago(at(14, 3), now), /^on \S+ at /);
  assert.equal(w.dayName(at(17, 1), now), "Today");
  assert.equal(w.dayName(at(16, 1), now), "Yesterday");
});

test("the headline and the line under it", () => {
  const m = (id, o) => ({ id, online: true, current: true, lastSeen: now, ...o });
  const home = (open, machines) => ({ now, open, machines, host: "mini" });
  assert.equal(w.headline(home([], [])), "No jobs running");
  assert.equal(w.headline(home([e({ state: "running" }), e({ state: "waiting" })], [])), "1 job running");
  assert.equal(w.headline(home([e({ state: "waiting" }), e({ state: "waiting" })], [])), "2 jobs waiting");
  assert.equal(w.standing(home([], [m("a")])), "a is online.");
  assert.equal(w.standing(home([e({ state: "running" }), e({ state: "waiting" })], [m("a"), m("b"), m("c")])), "All 3 machines are online. 1 job waiting.");
  assert.equal(w.standing(home([], [m("a"), m("b", { online: false, lastSeen: now - 3 * 3_600_000 })])), "1 of 2 machines online. Offline: b (3 hours).");
  assert.equal(w.poolLine(home([], [m("a"), m("b")])), "Pool host: mini.");
  assert.equal(w.poolLine(home([], [m("a"), m("b", { current: false })])), "Pool host: mini. Different version on b.");
});

test("what a machine can do, its system and card, and why a machine takes no part", () => {
  assert.deepEqual(["windows Windows 11 Pro (10.0.26300) x64", "macos 27.2 arm64", "linux Ubuntu 26.10 x64", "windows Windows Server 2025 x64"].map(w.osName), ["Windows 11", "macOS 27", "Ubuntu 26.10", "Windows Server 2025"]);
  assert.deepEqual(["NVIDIA GeForce RTX 5090 Laptop GPU", "Intel(R) Graphics", "AMD Radeon RX 9070", "Apple M6"].map(w.card), ["RTX 5090 Laptop", "Intel Graphics", "RX 9070", "Apple M6"]);
  const can = w.canDo({
    gpus: [{ name: "NVIDIA GeForce RTX 3090" }], capabilities: [{ type: "node", versions: ["26.1.0"] }, { type: "dotnet", versions: ["10.0.1", "11.0.2"] }],
    tools: [{ tool: "blender", version: "5.3.1", caps: ["optix", "cuda"] }, { tool: "ffmpeg", version: "9.1", caps: ["h264_nvenc", "av1_nvenc", "libx264"] }],
  });
  assert.deepEqual(can, [["Render with Blender 5.3.1", "RTX 3090"], ["Convert video with FFmpeg 9.1", "Hardware encoding: H.264, AV1"], ["Build and test", "Node 26, .NET 10 and 11"]]);
  assert.deepEqual(w.canDo({ gpus: [], capabilities: [], tools: [] }).map((x) => x[0]), ["Run commands"]);
  const scripts = [{ tool: "python-script", version: "3.14.1", caps: [] }, { tool: "python-script", version: "3.9.6", caps: [] }, { tool: "node-script", version: "24.5.0", caps: [] }, { tool: "shell-script", version: "1", caps: [] }];
  assert.deepEqual(w.canDo({ gpus: [], capabilities: [], tools: scripts }), [["Run your scripts", "Python 3.14 and 3.9, Node 24, shell"]]);
  assert.deepEqual(w.notUsed("mini (no blender)"), ["mini", "Blender isn't installed."]);
  assert.deepEqual(w.notUsed("mini (offline)"), ["mini", "Offline."]);
  assert.equal(w.extras({ extras: [], services: [] }), "Off. Turn on in Maison on that computer");
  assert.equal(w.extras({ extras: ["services", "screenshots"], services: [{ name: "comfyui", state: "running" }] }), "App screenshots, start comfyui (running)");
  assert.equal(w.extras({ extras: ["apps"], services: [] }), "Show apps to agents");
  assert.equal(w.speed({ place: 1, of: 5 }), "1 of 5 (fastest)");
  assert.equal(w.speed({ place: 2, of: 5 }), "2 of 5");
});
