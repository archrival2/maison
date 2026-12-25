// Backing off for the user with one rule (other programs' load averaged over a window, a threshold, a calm
// time before resuming), and telling Maison's own processes from other programs' per process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BackOff, BACKOFF_DEFAULTS } from "../../packages/worker/dist/gpu.js";
import fs from "node:fs";
import path from "node:path";
import { ROOT, tmpDir, waitFor, rmQuiet } from "../helpers.mjs";
import { ProcSampler, othersLoad, parsePmon, parseWindowsBlock, treeOf } from "../../packages/worker/dist/procs.js";

test("the defaults: a sudden heavy load pauses new pieces within 30 s; pieces resume after 2 minutes of calm, not before", () => {
  const b = new BackOff(BACKOFF_DEFAULTS);
  let t = 1_000_000;
  // Light use for a while (a browser): no back-off.
  for (let i = 0; i < 30; i++) b.sample("gpu", 10, "", (t += 5000));
  assert.equal(b.why.gpu, undefined);
  // A game starts: 100% every 5 s.
  const start = t;
  while (!b.why.gpu) b.sample("gpu", 100, "game.exe (pid 9, 100%)", (t += 5000));
  assert.ok(t - start <= 30_000, `paused after ${(t - start) / 1000} s`);
  assert.match(b.why.gpu, /^GPU \d+% busy with other programs \(average over 60 s\): game\.exe \(pid 9, 100%\)$/);
  // It stops: the average falls below 30% after a while, then 2 more minutes of calm.
  const stop = t;
  let lowAt;
  while (b.why.gpu) {
    b.sample("gpu", 0, "", (t += 5000));
    if (lowAt === undefined && b.average("gpu", t) <= 30) lowAt = t;
    assert.ok(t - stop < 600_000);
  }
  assert.ok(t - lowAt >= 120_000, `resumed ${(t - lowAt) / 1000} s after the average fell`);
  // A brief spike while calm (one 5 s reading at 100%) is not enough.
  for (let i = 0; i < 20; i++) b.sample("cpu", i === 10 ? 100 : 5, "", (t += 5000));
  assert.equal(b.why.cpu, undefined);
});

test("configurable: threshold, window and calm time", () => {
  const b = new BackOff({ thresholdPct: 50, windowSec: 10, resumeSec: 5 });
  let t = 0;
  for (let i = 0; i < 10; i++) b.sample("cpu", 40, "", (t += 1000));
  assert.equal(b.why.cpu, undefined, "40% is under a 50% threshold");
  for (let i = 0; i < 10 && !b.why.cpu; i++) b.sample("cpu", 90, "", (t += 1000));
  assert.match(b.why.cpu, /^CPU \d+% busy with other programs \(average over 10 s\)$/);
});

test("per process: Maison's own process tree is left out of other programs' load and GPU memory", () => {
  const procs = new Map(
    [
      { pid: 1, ppid: 0, name: "init", cpuPct: 1 },
      { pid: 100, ppid: 1, name: "node (worker)", cpuPct: 2 },
      { pid: 101, ppid: 100, name: "blender", cpuPct: 20, gpuPct: 95, gpuMemMB: 3000 },
      { pid: 102, ppid: 101, name: "helper", cpuPct: 5 },
      { pid: 200, ppid: 1, name: "model-inference", cpuPct: 1, gpuPct: 0, gpuMemMB: 20000 },
      { pid: 300, ppid: 1, name: "game", cpuPct: 30, gpuPct: 60, gpuMemMB: 500 },
    ].map((p) => [p.pid, p]),
  );
  const ours = treeOf(100, procs);
  assert.deepEqual([...ours].sort(), [100, 101, 102]);
  const o = othersLoad({ at: 0, procs, cpu: true, gpu: true, gpuMem: true }, ours);
  assert.equal(o.cpuPct, 32);
  assert.equal(o.gpuPct, 60);
  assert.equal(o.gpuMemMB, 20500);
  assert.equal(o.oursGpuMemMB, 3000);
  assert.deepEqual(o.users.map((u) => u.name), ["game"]);
});

test("Windows counters: one sample block gives each process's CPU (of the machine), parent, busiest GPU engine and GPU memory", () => {
  const s = parseWindowsBlock(
    [
      "G 5768 3d 1.5",
      "G 5768 compute_0 80.2",
      "G 5768 compute_0 10",
      "G 5768 copy 99",
      "M 5768 24000000000",
      "M 2112 400000000",
      "P 5768 900 160 model-inference",
      "P 900 4 0 services",
      "P 2112 900 3.2 dwm",
      "T 2112 1798088149113",
      "P 4 0 0 system",
      "P 7000 900 0 svchost",
      "P 7001 900 0 svchost",
    ],
    16,
  );
  assert.deepEqual(s.procs.get(5768), { pid: 5768, ppid: 900, name: "model-inference", cpuPct: 10, gpuPct: 90.2, gpuMemMB: 22888 });
  assert.equal(s.procs.get(2112).gpuMemMB, 381);
  assert.equal(s.procs.get(2112).at, 1798088149113);
  assert.equal(s.cpu && s.gpu && s.gpuMem, true);
  // Counters missing (or localized): nothing claimed.
  const none = parseWindowsBlock([], 16);
  assert.equal(none.cpu || none.gpu || none.gpuMem, false);
});

test("nvidia-smi pmon: columns by the header, '-' as zero, one process on two GPUs added up", () => {
  const m = parsePmon([
    "# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command",
    "# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name",
    "    0       1234     C     80     10      -      -      -      -   3000      0    blender",
    "    1       1234     C     20      5      -      -      -      -   1000      0    blender",
    "    0       2222   C+G      -      -      -      -      -      -    120      0    Xorg",
  ]);
  assert.deepEqual(m.get(1234), { gpuPct: 100, gpuMemMB: 4000, name: "blender" });
  assert.deepEqual(m.get(2222), { gpuPct: 0, gpuMemMB: 120, name: "Xorg" });
});

test("nvidia-smi pmon as it runs: a process on two GPUs, whose lines come one by one, counts with both", { skip: process.platform === "win32" && "pmon isn't used there" }, async (t) => {
  const dir = tmpDir("bm-pmon-");
  const state = path.join(dir, "smi.json");
  fs.writeFileSync(state, JSON.stringify({ loads: [0, 1].map((gpu) => ({ gpu, pid: process.pid, name: "blender", pct: 30, memMB: 1000 })) }));
  process.env.FAKE_SMI_STATE = state;
  let last;
  const s = new ProcSampler({ smi: path.join(ROOT, "test/fixtures/fake-nvidia-smi/nvidia-smi"), intervalSec: 1 });
  s.onSample((x) => (last = x.procs.get(process.pid)));
  s.start();
  t.after(() => (s.stop(), delete process.env.FAKE_SMI_STATE, rmQuiet(dir)));
  await waitFor(() => last?.gpuPct, { timeoutMs: 15_000, what: "a reading" });
  assert.deepEqual([last.gpuPct, last.gpuMemMB], [60, 2000]);
});
