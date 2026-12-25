// Live GPU load for every vendor, from recorded readings (no GPU needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFdinfo, parseIoreg, readAmdgpuCards, DrmSampler } from "../../packages/worker/dist/gpuload.js";
import { othersFromWindows, othersFromLinux, othersFromMac } from "../../packages/worker/dist/gpu.js";
import { parseWindowsBlock } from "../../packages/worker/dist/procs.js";
import { parseGpus } from "../../packages/worker/dist/gpus.js";
import { hardwareShort } from "../../packages/shared/dist/index.js";
import { ROOT, startCoordinator, startRealWorker, tmpDir, rmQuiet, waitFor } from "../helpers.mjs";

const LOAD = path.join(ROOT, "test", "fixtures", "gpus", "load");
const read = (f) => fs.readFileSync(path.join(LOAD, f), "utf8");

test("macOS: IOAccelerator statistics (the M6, recorded) become the Apple GPU's load", () => {
  const e = parseIoreg(read("ioreg-m6.txt"));
  assert.equal(e.length, 1);
  assert.equal(e[0].utilPct, 0);
  assert.equal(e[0].memUsedMB, 14);
  const busy = parseIoreg('"PerformanceStatistics" = {"Device Utilization %"=73,"In use system memory"=2147483648}');
  const [g] = othersFromMac(busy, [{ vendor: "apple", name: "Apple M6", integrated: true, apis: {}, media: {}, via: [] }]);
  assert.deepEqual(g, { name: "Apple M6", utilPct: 73, memUsedMB: 2048, memTotalMB: 0, vendor: "apple", integrated: true, source: "ioreg" });
  assert.deepEqual(parseIoreg("no accelerator here"), []);
});

test("Linux: DRM client statistics (i915 on laptop, recorded; amdgpu and xe forms) parse", () => {
  const c = parseFdinfo(read("fdinfo-i915-laptop.txt"), 42);
  assert.equal(c.driver, "i915");
  assert.equal(c.pdev, "0000:00:02.0");
  assert.equal(c.engines.render, 623164);
  assert.equal(c.engines.copy, 0);
  assert.equal(c.vramMB, 0, "system memory isn't GPU memory");
  const amd = parseFdinfo("drm-driver:\tamdgpu\ndrm-client-id:\t7\ndrm-pdev:\t0000:03:00.0\ndrm-memory-vram:\t1048576 KiB\ndrm-engine-gfx:\t5000000 ns\ndrm-engine-compute:\t0 ns\n", 1);
  assert.equal(amd.vramMB, 1024);
  // Newer amdgpu prints the same memory under both names.
  assert.equal(parseFdinfo("drm-driver:\tamdgpu\ndrm-client-id:\t7\ndrm-memory-vram:\t1048576 KiB\ndrm-resident-vram:\t1048576 KiB\n").vramMB, 1024);
  assert.equal(amd.engines.gfx, 5000000);
  const xe = parseFdinfo("drm-driver:\txe\ndrm-client-id:\t3\ndrm-pdev:\t0000:03:00.0\ndrm-resident-vram0:\t512 MiB\ndrm-cycles-rcs:\t100\ndrm-total-cycles-rcs:\t1000\n", 1);
  assert.equal(xe.vramMB, 512);
  assert.deepEqual(xe.cycles.rcs, { c: 100, total: 1000 });
  assert.equal(parseFdinfo("pos:\t0\nflags:\t02\n"), undefined);
});

// Windows reads the fake /proc's links back with backslashes; the sampler runs only on Linux.
test("Linux: the DRM sampler turns busy time into use per process and per device (a fake /proc)", { skip: process.platform === "win32" }, () => {
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), "bm-proc-"));
  const client = (pid, fd, text) => {
    fs.mkdirSync(path.join(proc, String(pid), "fd"), { recursive: true });
    fs.mkdirSync(path.join(proc, String(pid), "fdinfo"), { recursive: true });
    const link = path.join(proc, String(pid), "fd", String(fd));
    fs.rmSync(link, { force: true });
    fs.symlinkSync("/dev/dri/renderD128", link);
    fs.writeFileSync(path.join(proc, String(pid), "fdinfo", String(fd)), text);
  };
  const i915 = (id, render, video) => `drm-driver:\ti915\ndrm-client-id:\t${id}\ndrm-pdev:\t0000:00:02.0\ndrm-engine-render:\t${render} ns\ndrm-engine-video:\t${video} ns\ndrm-engine-copy:\t0 ns\n`;
  try {
    client(100, 5, i915(1, 0, 0));
    client(200, 7, i915(2, 0, 0));
    client(201, 3, i915(2, 0, 0)); // the same client shared by a child: counted once, for the lower pid
    const s = new DrmSampler(proc);
    const first = s.sample(1_000);
    assert.equal(first.any, true);
    assert.equal(first.procs.get(100).gpuPct, 0, "no use known from one reading");
    client(100, 5, i915(1, 1_500_000_000, 0)); // 1.5 s of render in 2 s: 75%
    client(200, 7, i915(2, 0, 400_000_000)); // 0.4 s of video: 20%
    client(201, 3, i915(2, 0, 400_000_000));
    const next = s.sample(3_000);
    assert.equal(Math.round(next.procs.get(100).gpuPct), 75);
    assert.equal(Math.round(next.procs.get(200).gpuPct), 20);
    assert.equal(next.procs.has(201), false);
    const d = next.devices.get("0000:00:02.0");
    assert.equal(d.driver, "i915");
    assert.equal(Math.round(d.utilPct), 75, "the device's busiest engine");
  } finally {
    fs.rmSync(proc, { recursive: true, force: true });
  }
  assert.equal(new DrmSampler("/nonexistent-proc").sample().any, false);
});

test("Linux: amdgpu sysfs counters (a fake card) and the per-GPU reading", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bm-drm-"));
  const card = (n, files) => {
    const d = path.join(root, n, "device");
    fs.mkdirSync(d, { recursive: true });
    for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(d, f), v + "\n");
  };
  try {
    card("card0", { uevent: "DRIVER=amdgpu\nPCI_ID=1002:7480\nPCI_SLOT_NAME=0000:03:00.0", vendor: "0x1002", device: "0x7480", gpu_busy_percent: "64", mem_info_vram_used: String(3 * 1024 ** 3), mem_info_vram_total: String(8 * 1024 ** 3) });
    card("card1", { uevent: "DRIVER=i915", vendor: "0x8086", device: "0x9bc4" });
    card("card2", { uevent: "DRIVER=amdgpu\nPCI_SLOT_NAME=0000:04:00.0", vendor: "0x1002", device: "0x1681", gpu_busy_percent: "N/A" });
    const cards = readAmdgpuCards(root);
    assert.deepEqual(cards, [
      { card: "card0", slot: "0000:03:00.0", pci: "1002:7480", driver: "amdgpu", utilPct: 64, vramUsedMB: 3072, vramTotalMB: 8192 },
      { card: "card2", slot: "0000:04:00.0", pci: "1002:1681", driver: "amdgpu" },
    ]);
    const inv = [
      { vendor: "amd", name: "AMD Radeon RX 7600", pci: "1002:7480", vramMB: 8192, apis: {}, media: {}, via: [] },
      { vendor: "amd", name: "AMD Radeon 680M", integrated: true, pci: "1002:1681", apis: {}, media: {}, via: [] },
      { vendor: "intel", name: "Intel UHD Graphics", integrated: true, pci: "8086:9bc4", apis: {}, media: {}, via: [] },
      { vendor: "nvidia", name: "Quadro P520", pci: "10de:1d33", vramMB: 4096, apis: {}, media: {}, via: [] },
    ];
    const drm = new Map([
      ["0000:00:02.0", { driver: "i915", utilPct: 40, vramMB: 0 }],
      ["0000:04:00.0", { driver: "amdgpu", utilPct: 90, vramMB: 0 }], // a client on the 680M saw more than its sysfs (N/A)
      ["0000:01:00.0", { driver: "nvidia", utilPct: 10, vramMB: 0 }],
    ]);
    const pciOf = (p) => ({ "0000:00:02.0": "8086:9bc4", "0000:04:00.0": "1002:1681", "0000:01:00.0": "10de:1d33" })[p];
    const gs = othersFromLinux(cards, drm, inv, true, pciOf);
    assert.deepEqual(
      gs.map((g) => [g.name, g.utilPct, g.memUsedMB, g.memTotalMB, g.integrated ?? false, g.source]),
      [
        ["AMD Radeon RX 7600", 64, 3072, 8192, false, "amdgpu"],
        ["AMD Radeon 680M", 90, 0, 0, true, "amdgpu"],
        ["Intel UHD Graphics", 40, 0, 0, true, "drm"],
      ],
      "NVIDIA's card stays nvidia-smi's while it runs",
    );
    // Two of the same card: two readings.
    const twins = othersFromLinux([cards[0], { ...cards[0], card: "card3", slot: "0000:05:00.0", utilPct: 5 }], undefined, [inv[0], inv[0]], true, pciOf);
    assert.deepEqual(twins.map((g) => g.utilPct), [64, 5]);
    const noSmi = othersFromLinux([], drm, inv, false, pciOf);
    assert.ok(noSmi.some((g) => g.name === "Quadro P520"), "without nvidia-smi (nouveau or the open driver) the card still counts");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Windows: the counters' adapters (any vendor) become per-GPU readings", () => {
  // Instance names as on pc-2 (RTX 5090 Laptop + Intel Graphics): LUIDs as the counters give them.
  const s = parseWindowsBlock(
    [
      "P 10 1 0.5 game",
      "G 10 3d 80 0x00000000_0x0000eecb",
      "G 10 copy 99 0x00000000_0x0000eecb",
      "G 20 3d 30 0x00000000_0x0000d2a1",
      "G 21 videodecode 45 0x00000000_0x0000d2a1",
      "G 22 3d 5",
      `D 0x00000000_0x0000eecb ${18 * 1024 ** 3}`,
      `S 0x00000000_0x0000eecb ${200 * 1024 ** 2}`,
      `D 0x00000000_0x0000d2a1 ${128 * 1024 ** 2}`,
      `S 0x00000000_0x0000d2a1 ${1500 * 1024 ** 2}`,
      "D 0x00000000_0x00001111 0",
      "E",
    ],
    16,
  );
  assert.equal(s.procs.get(10).gpuPct, 80, "the busiest engine aside from copy");
  assert.deepEqual(s.adapters, [
    { luid: "0x00000000_0x0000eecb", utilPct: 80, dedicatedMB: 18432, sharedMB: 200 },
    { luid: "0x00000000_0x0000d2a1", utilPct: 45, dedicatedMB: 128, sharedMB: 1500 },
    { luid: "0x00000000_0x00001111", utilPct: 0, dedicatedMB: 0, sharedMB: 0 },
  ]);
  const inv = [
    { vendor: "nvidia", name: "NVIDIA GeForce RTX 5090 Laptop GPU", vramMB: 24463, apis: {}, media: {}, via: [] },
    { vendor: "intel", name: "Intel(R) Graphics", integrated: true, sharedMB: 16000, apis: {}, media: {}, via: [] },
  ];
  // nvidia-smi reads the 5090: its adapter is set aside; the Intel GPU takes the busiest one left.
  const withSmi = othersFromWindows(s.adapters, [{ index: 0, name: "NVIDIA GeForce RTX 5090 Laptop GPU", utilPct: 80, memUsedMB: 18400, memTotalMB: 24463 }], inv);
  assert.deepEqual(withSmi, [{ name: "Intel(R) Graphics", utilPct: 45, memUsedMB: 1500, memTotalMB: 16000, vendor: "intel", integrated: true, source: "counters" }]);
  // An AMD or Intel discrete card (no nvidia-smi): the adapter with the most dedicated memory in use.
  const amd = [
    { vendor: "amd", name: "AMD Radeon RX 7900 XTX", vramMB: 24560, apis: {}, media: {}, via: [] },
    { vendor: "amd", name: "AMD Radeon(TM) Graphics", integrated: true, apis: {}, media: {}, via: [] },
  ];
  const noSmi = othersFromWindows(s.adapters, [], amd);
  assert.deepEqual(
    noSmi.map((g) => [g.name, g.utilPct, g.memUsedMB, g.memTotalMB]),
    [
      ["AMD Radeon RX 7900 XTX", 80, 18432, 24560],
      ["AMD Radeon(TM) Graphics", 45, 1500, 0],
    ],
  );
  assert.equal(parseWindowsBlock(["P 1 0 0 x", "E"], 4).adapters, undefined, "no adapters: no field");
});

test("the Mac's short line names its GPU once", () => {
  const { gpus } = parseGpus(JSON.parse(fs.readFileSync(path.join(ROOT, "test", "fixtures", "gpus", "mac-mini.json"), "utf8")));
  const h = { cpu: { model: "Apple M6", cores: 12, threads: 12 }, memMB: 16384, disks: [], virt: {}, gpus };
  const s = hardwareShort(h);
  assert.equal((s.match(/Apple M6/g) ?? []).length, 1, s);
  const pc = hardwareShort({ ...h, cpu: { model: "Intel(R) Core(TM) i9-14900K", cores: 24 }, gpus: [{ vendor: "nvidia", name: "NVIDIA GeForce RTX 3090", vramMB: 24576, apis: {}, media: {}, via: [] }] });
  assert.match(pc, /RTX 3090 24 GB/);
});

test("a real worker: another vendor's GPU load reaches the coordinator and, busy, backs the machine off", async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-gpuload-");
  const file = path.join(home, "load.json");
  const reading = (util) => [{ name: "AMD Radeon RX 7600", utilPct: util, memUsedMB: 2000, memTotalMB: 8192, vendor: "amd", source: "amdgpu" }];
  fs.writeFileSync(file, JSON.stringify(reading(5)));
  const w = startRealWorker(co.url, {
    workerId: "amd-box",
    env: { MAISON_FAKE_GPU_LOAD: file, MAISON_SAMPLE_SEC: "1" },
    config: { backOff: { thresholdPct: 50, windowSec: 2, resumeSec: 2 } },
  });
  try {
    await waitFor(() => co.c.workers.get("amd-box")?.gpu?.[0]?.vendor === "amd", { timeoutMs: 30_000, what: "the AMD reading in a heartbeat" });
    const g = co.c.workers.get("amd-box").gpu[0];
    assert.deepEqual([g.name, g.utilPct, g.memUsedMB, g.memTotalMB, g.source], ["AMD Radeon RX 7600", 5, 2000, 8192, "amdgpu"]);
    assert.equal(co.c.workers.get("amd-box").busy?.gpu, undefined);
    // Windows tells whose use it is (the counters, per process), so a whole-GPU reading alone doesn't back off there.
    if (process.platform !== "win32") {
      fs.writeFileSync(file, JSON.stringify(reading(90)));
      await waitFor(() => /GPU/.test(co.c.workers.get("amd-box")?.busy?.gpu ?? ""), { timeoutMs: 30_000, what: "GPU back-off" });
      fs.writeFileSync(file, JSON.stringify(reading(0)));
      await waitFor(() => !co.c.workers.get("amd-box")?.busy?.gpu, { timeoutMs: 30_000, what: "calm again" });
    }
  } finally {
    await w.stop();
    rmQuiet(home);
    await co.close();
  }
});

test("maison gpus: the CLI reads this machine's GPUs itself, and refuses unknown options", async () => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, [path.join(ROOT, "packages", "cli", "dist", "index.js"), "gpus", "--json"], { encoding: "utf8", timeout: 90_000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(Array.isArray(out.gpus));
  const bad = spawnSync(process.execPath, [path.join(ROOT, "packages", "cli", "dist", "index.js"), "gpus", "--bogus"], { encoding: "utf8" });
  assert.equal(bad.status, 2);
});
