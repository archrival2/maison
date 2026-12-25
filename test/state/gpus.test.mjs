// GPUs of every vendor. The parsers replay what the pool's own machines printed (test/fixtures/gpus/*.json,
// recorded with `maison-worker gpus --raw`: mini's Apple M6, pc-1's RTX 3090, pc-2's RTX 5090 Laptop and Intel
// iGPU, laptop's Quadro P520 and Intel UHD on Linux, the 3090 inside WSL, the container with none) and, for hardware
// the pool lacks, outputs real AMD and Intel discrete cards printed (test/fixtures/gpus/vendors/, sources in its
// README). The facts they give are usable in `needs`; tool probes mark an interface used, or an engine unusable;
// a job needing gpu.vram>=20000 lands only on a 24 GB card and is refused elsewhere naming the closest.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cliPush, FakeWorker, makeRepo, ROOT, startCoordinator, waitJobs } from "../helpers.mjs";
import { chipLacks, factsOf, gpuFacts, gpusProved, gpuLine, gpuApisLine, hardwareShort, hardwareText, meets, parseNeed, unmetNeeds } from "../../packages/shared/dist/index.js";
import { nvidiaSmi, parseGpus, scrubGpuRaw, parseVulkanSummary, parseCudaVersion, parseNvidiaSmi, parseAmdSmi, parseRocmSmi, parseRocminfo, parseXpuSmi, parseClinfoList } from "../../packages/worker/dist/gpus.js";

const FIX = path.join(ROOT, "test/fixtures/gpus");
const raw = (m) => JSON.parse(fs.readFileSync(path.join(FIX, `${m}.json`), "utf8"));
const gpusOf = (m) => parseGpus(raw(m)).gpus;
const pick = (g) => ({ vendor: g.vendor, name: g.name, integrated: g.integrated, vramMB: g.vramMB });
const state = (g, k) => (g.apis[k] ?? g.media[k])?.state;

test("the pool's machines, replayed: every GPU listed with its interfaces", () => {
  // pc-1: the RTX 3090 (its Intel iGPU is off in the firmware: Windows doesn't list it).
  const a = gpusOf("pc-1");
  assert.deepEqual(a.map(pick), [{ vendor: "nvidia", name: "NVIDIA GeForce RTX 3090", integrated: false, vramMB: 24576 }]);
  assert.equal(a[0].apis.cuda.version, "13.5");
  assert.equal(a[0].apis.cuda.detail, "compute 8.6");
  assert.equal(a[0].apis.vulkan.state, "used", "vulkaninfo made a device");
  for (const k of ["opencl", "directml", "nvenc", "nvdec"]) assert.equal(state(a[0], k), "listed", k);
  assert.equal(a[0].driver, "621.24");

  // pc-2: RTX 5090 Laptop first (discrete), then the Intel iGPU with Vulkan, OpenCL, oneAPI, QSV.
  const l = gpusOf("pc-2");
  assert.deepEqual(l.map(pick), [
    { vendor: "nvidia", name: "NVIDIA GeForce RTX 5090 Laptop GPU", integrated: false, vramMB: 24463 },
    { vendor: "intel", name: "Intel(R) Graphics", integrated: true, vramMB: undefined },
  ]);
  assert.equal(l[0].apis.cuda.detail, "compute 12.0");
  assert.equal(l[1].apis.vulkan.state, "used");
  assert.match(l[1].apis.vulkan.version, /^1\.4\./);
  for (const k of ["opencl", "oneapi", "directml", "qsv"]) assert.equal(state(l[1], k), "listed", k);
  assert.equal(l[1].sharedMB > 16000, true);

  // laptop (Linux): Quadro P520 through nvidia-smi and sysfs, as one entry; Intel UHD from sysfs and pci.ids.
  const z = gpusOf("laptop");
  assert.deepEqual(z.map(pick), [
    { vendor: "nvidia", name: "Quadro P520", integrated: false, vramMB: 4096 },
    { vendor: "intel", name: "Intel Comet Lake UHD Graphics", integrated: true, vramMB: undefined },
  ]);
  assert.equal(z[0].apis.cuda.version, "13.0");
  assert.equal(z[0].pci, "10de:1d34");
  assert.match(z[1].via, /sysfs \(i915\)/);
  assert.equal(z[1].apis.vulkan.state, "listed");

  // WSL: the host's 3090 through WSL's nvidia-smi (not on PATH there); DirectML through D3D12.
  const w = gpusOf("pc-1-wsl");
  assert.deepEqual(w.map(pick), [{ vendor: "nvidia", name: "NVIDIA GeForce RTX 3090", integrated: false, vramMB: 24576 }]);
  assert.equal(w[0].apis.directml.state, "listed");
  assert.match(w[0].via, /WSL/);

  // The Mac: Apple M6, 12 GPU cores, Metal 4, unified memory (not counted as VRAM).
  const m = gpusOf("mac-mini");
  assert.deepEqual(m.map(pick), [{ vendor: "apple", name: "Apple M6", integrated: true, vramMB: undefined }]);
  assert.equal(m[0].cores, 12);
  assert.equal(m[0].apis.metal.version, "4");
  assert.equal(m[0].media.videotoolbox.state, "listed");
  assert.equal(m[0].sharedMB, raw("mac-mini").ramMB);

  // The container: none, and that is known (not "unknown").
  assert.deepEqual(parseGpus(raw("mac-mini-arm")), { gpus: [] });
});

test("facts for needs: gpu.vendor, gpu.vram, gpu.discrete, gpu.<api>, engines", () => {
  const f = (m) => gpuFacts(gpusOf(m));
  assert.equal(f("pc-1")["gpu.vram"], "24576");
  assert.equal(f("pc-1")["gpu.cuda"], "13.5");
  assert.equal(f("pc-1")["gpu.computecap"], "8.6");
  assert.equal(f("pc-2")["gpu.vendor"], "nvidia intel");
  assert.equal(f("pc-2")["gpu.vram"], "24463", "the iGPU has no VRAM of its own");
  assert.equal(f("pc-2")["gpu.oneapi"], "true");
  assert.equal(f("pc-2")["gpu.qsv"], "true");
  assert.equal(f("laptop")["gpu.vram"], "4096");
  assert.equal(f("mac-mini")["gpu.metal"], "4");
  assert.equal(f("mac-mini")["gpu.discrete"], "false");
  assert.equal(f("mac-mini")["gpu.vram"], undefined, "unified memory is not VRAM");
  assert.equal(f("mac-mini")["gpu.videotoolbox"], "true");
  assert.deepEqual(f("mac-mini-arm"), { "gpu.count": "0", "gpu.discrete": "false", "gpu.integrated": "false" });

  const need = (m, n) => meets(f(m), parseNeed(n));
  for (const m of ["pc-1", "pc-2", "pc-1-wsl"]) assert.equal(need(m, "gpu.vram>=20000"), true, m);
  for (const m of ["laptop", "mac-mini", "mac-mini-arm"]) assert.equal(need(m, "gpu.vram>=20000"), false, m);
  assert.equal(need("mac-mini", "gpu.metal"), true);
  assert.equal(need("pc-1", "gpu.metal"), false);
  assert.equal(need("pc-1", "gpu.cuda>=12"), true);
  assert.equal(need("pc-1", "gpu.vulkan>=1.3"), true);
  assert.equal(need("laptop", "gpu.computecap>=7"), false, "Pascal is compute 6.1");
  assert.equal(need("mac-mini", "gpu.discrete"), false);
  assert.equal(need("pc-2", "gpu.vendor=intel"), true);
  // The closest machines named, as for CPU facts.
  const why = unmetNeeds([parseNeed("gpu.vram>=32000")], ["pc-1", "laptop", "mac-mini"].map((m) => ({ workerId: m, facts: f(m) })));
  assert.match(why, /no worker meets "gpu\.vram>=32000"\. Closest: .*pc-1 has gpu\.vram=24576/);
});

test("tool probes: Blender/FFmpeg mark an interface used; an engine every encoder failed on is unusable (and not a fact)", () => {
  const z = gpusOf("laptop");
  const tools = [
    { tool: "blender", name: "blender@4.5", version: "4.5.0", path: "/b", caps: { cuda: { ok: true }, optix: { ok: false } } },
    // GP108 (the P520) has no NVENC, whatever the driver installs.
    { tool: "ffmpeg", name: "ffmpeg", version: "8.0", path: "/f", caps: { h264_nvenc: { ok: false }, hevc_nvenc: { ok: false }, libx264: { ok: true } } },
  ];
  const p = gpusProved(z, tools);
  assert.deepEqual([p[0].apis.cuda.state, p[0].apis.cuda.by, p[0].apis.cuda.version], ["used", "Blender CUDA", "13.0"]);
  assert.equal(p[0].media.nvenc.state, "unusable");
  assert.equal(p[0].media.nvenc.why, "GP108 has no NVENC", "known from the chip, before any tool tries");
  assert.deepEqual(z[0].media.nvenc, { state: "unusable", why: "GP108 has no NVENC" });
  assert.equal(gpuFacts(z)["gpu.nvenc"], undefined, "laptop never gets gpu.nvenc");
  assert.equal(gpuFacts(p)["gpu.nvenc"], undefined);
  // A working NVENC elsewhere on the machine doesn't make the P520's true.
  assert.equal(gpusProved(z, [{ tool: "ffmpeg", name: "ffmpeg", version: "8.0", path: "/f", caps: { h264_nvenc: { ok: true } } }])[0].media.nvenc.state, "unusable");
  assert.deepEqual(chipLacks({ vendor: "nvidia", name: "NVIDIA GeForce MX250" }), { nvenc: "GP108 has no NVENC" });
  assert.deepEqual(chipLacks({ vendor: "nvidia", name: "NVIDIA GeForce 940MX", pci: "10de:134d" }), { nvenc: "GM108 has no NVENC" });
  assert.deepEqual(chipLacks({ vendor: "nvidia", name: "NVIDIA GeForce GTX 1050", pci: "10de:1c81" }), {});
  // A chip not in the table: the encoders' failure decides it.
  const a = gpusProved(gpusOf("pc-1"), [{ tool: "ffmpeg", name: "ffmpeg", version: "8.0", path: "/f", caps: { h264_nvenc: { ok: false }, hevc_nvenc: { ok: false } } }]);
  assert.match(a[0].media.nvenc.why, /ffmpeg: h264_nvenc, hevc_nvenc failed/);
  assert.equal(gpuFacts(p)["gpu.nvdec"], "true");
  assert.equal(p[1].apis.cuda, undefined, "Intel's GPU gets nothing from NVIDIA's proofs");
  const m = gpusProved(gpusOf("mac-mini"), [{ tool: "ffmpeg", name: "ffmpeg", version: "8.0", path: "/f", caps: { h264_videotoolbox: { ok: true } } }]);
  assert.equal(m[0].media.videotoolbox.state, "used");
  assert.equal(m[0].media.videotoolbox.by, "FFmpeg h264_videotoolbox");
});

test("the lines people read, and nothing that identifies the unit", () => {
  const l = gpusOf("pc-2");
  assert.equal(gpuLine(l[0]), "NVIDIA GeForce RTX 5090 Laptop GPU, discrete, 24463 MB, driver 621.47");
  assert.match(gpuApisLine(l[0]), /^used: Vulkan 1\.4\.\d+ \(vulkaninfo\); listed: .*CUDA 13\.5 \(compute 12\.0\)/);
  const hw = { cpu: { vendor: "intel", model: "Intel(R) Core(TM) Ultra 9 275HX", features: [] }, virt: {}, disks: [], memory: { totalMB: 65000 }, gpus: l, readAt: "2026-12-17T00:00:00Z" };
  assert.match(hardwareShort(hw), /Core Ultra 9 275HX · RTX 5090 Laptop GPU 24 GB \+ Intel iGPU/);
  assert.match(hardwareText(hw), /^GPU 1 {4}NVIDIA GeForce RTX 5090 Laptop GPU, discrete/m);
  assert.match(hardwareText(hw), /^GPU 2 {4}Intel Graphics, integrated|^GPU 2 {4}Intel\(R\) Graphics, integrated/m);
  assert.match(hardwareText({ ...hw, gpus: hw.gpus.slice(0, 1) }), /^GPU {6}NVIDIA/m, "one GPU: not numbered");
  assert.match(hardwareText({ ...hw, gpus: [] }), /^GPU {6}none$/m);
  // The bundles keep no UUIDs, serials or bus addresses.
  for (const f of fs.readdirSync(FIX).filter((x) => x.endsWith(".json"))) {
    const s = fs.readFileSync(path.join(FIX, f), "utf8");
    assert.doesNotMatch(s, /UUID|serial|PCI_SLOT_NAME|GPU-[0-9a-f]{8}-/i, f);
  }
  const dirty = { v: 1, platform: "linux", ramMB: 1, files: { "/sys/class/drm/card0/device/uevent": "DRIVER=amdgpu\nPCI_SLOT_NAME=0000:03:00.0\n" }, cmds: { vulkaninfo: { code: 0, out: "\tdeviceUUID = 12345678-aaaa\n\tdeviceName = X\n" } } };
  const clean = scrubGpuRaw(dirty);
  assert.equal(clean.files["/sys/class/drm/card0/device/uevent"], "DRIVER=amdgpu");
  assert.equal(clean.cmds.vulkaninfo.out, "\tdeviceName = X\n");
});

test("small parsers: nvidia-smi rows, CUDA versions old and new, vulkaninfo's apiVersion forms", () => {
  assert.deepEqual(parseNvidiaSmi("0, NVIDIA GeForce RTX 3090, 24576, 621.24, 0x220410DE, 8.6\n"), [{ name: "NVIDIA GeForce RTX 3090", vramMB: 24576, driver: "621.24", pci: "10de:2204", cc: "8.6" }]);
  assert.equal(parseCudaVersion("| NVIDIA-SMI 580.196.07   Driver Version: 580.196.07   CUDA Version: 13.0 |"), "13.0");
  assert.equal(parseCudaVersion("| NVIDIA-SMI 621.24   KMD Version: 621.24   CUDA UMD Version: 13.5 |"), "13.5");
  const vk = parseVulkanSummary("Devices:\n========\nGPU0:\n\tapiVersion         = 4206847 (1.3.255)\n\tvendorID           = 0x1002\n\tdeviceID           = 0x744c\n\tdeviceType         = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU\n\tdeviceName         = AMD Radeon RX 7900 XTX\n");
  assert.deepEqual(vk, [{ apiVersion: "1.3.255", vendor: "1002", device: "744c", type: "PHYSICAL_DEVICE_TYPE_DISCRETE_GPU", name: "AMD Radeon RX 7900 XTX" }]);
});

const VEN = path.join(FIX, "vendors");
const vread = (f) => fs.readFileSync(path.join(VEN, f), "utf8");
const bundle = (b) => parseGpus(JSON.parse(vread(`bundle-${b}.json`))).gpus;

test("AMD and Intel discrete (not tested live): machines replayed from what real cards printed", () => {
  // RX 7600 + Radeon 680M, no vendor tool: amdgpu's sysfs alone. The APU's 512 MB carve-out is not VRAM.
  const a = bundle("amd-rx7600-680m");
  assert.deepEqual(a.map(pick), [
    { vendor: "amd", name: "AMD Radeon RX 7600/7600 XT/7600M XT/7600S/7700S / PRO W7600", integrated: false, vramMB: 8176 },
    { vendor: "amd", name: "AMD Radeon 680M", integrated: true, vramMB: undefined },
  ]);
  assert.equal(gpuFacts(a)["gpu.vram"], "8176");
  assert.equal(meets(gpuFacts(a), parseNeed("gpu.vendor=amd")), true);
  // RX 7900 XTX + Raphael: amd-smi names the card and its gfx target; vulkaninfo used both, and says which is integrated.
  const x = bundle("amd-7900xtx-raphael");
  assert.deepEqual(x.map((g) => [g.name, g.integrated, g.apis.vulkan?.state, g.apis.vulkan?.version]), [
    ["AMD Radeon RX 7900 XTX", false, "used", "1.4.363"],
    ["AMD Raphael", true, "used", "1.4.363"],
  ]);
  assert.equal(x[0].apis.rocm.detail, "gfx1100");
  assert.equal(meets(gpuFacts(x), parseNeed("gpu.rocm")), true);
  // Arc B580 on the upstream xe driver, which has no VRAM file: discrete by name and Vulkan; oneAPI used by xpu-smi.
  const b = bundle("intel-arc-b580");
  assert.deepEqual(b.map(pick), [{ vendor: "intel", name: "Intel(R) Arc(TM) B580 Graphics", integrated: false, vramMB: undefined }]);
  assert.deepEqual(["oneapi", "vulkan", "opencl"].map((k) => [k, b[0].apis[k].state, b[0].apis[k].by]), [
    ["oneapi", "used", "xpu-smi"],
    ["vulkan", "used", "vulkaninfo"],
    ["opencl", "used", "clinfo"],
  ]);
  const f = gpuFacts(b);
  assert.deepEqual([f["gpu.vendor"], f["gpu.discrete"], f["gpu.oneapi"], f["gpu.vulkan"]], ["intel", "true", "true", "1.4.328"]);
});

test("AMD and Intel tools' own outputs, as real cards printed them: every format seen", () => {
  // amd-smi 26.x ({ gpu_data: [...] }) and the older top-level list; VRAM in its own units; an old build's generic name.
  const n = parseAmdSmi(vread("amdsmi-static-json_rx7800xt.json"));
  assert.equal(n.length, 1);
  assert.deepEqual([n[0].name, n[0].pci, n[0].gfx, n[0].vramMB > 16000, n[0].integrated], ["AMD Radeon RX 7800 XT", "1002:747e", "gfx1101", true, false]);
  const mi = parseAmdSmi(vread("amdsmi-static-asic-vram-bus-json-legacy-list_mi300x-vf.json"));
  assert.deepEqual([mi[0].name, mi[0].gfx, mi[0].vramMB], ["AMD Instinct MI300X VF", "gfx942", 196288]);
  assert.equal(parseAmdSmi(vread("amdsmi-static-asic-vram-bus-json-legacy-list_mi300x-vf_marketname-generic.json"))[0].pci, "1002:74b5");
  // rocm-smi --json, pretty-printed and on one line; a Raphael iGPU beside an RX 6900 XT.
  const r = parseRocmSmi(vread("rocm-smi-productname-meminfo-uniqueid-json_rx6900xt-raphael_prettyprinted.json"));
  assert.deepEqual(r.map((c) => [c.pci, c.gfx, c.vramMB, !!c.integrated]), [
    ["1002:73bf", "gfx1030", 16368, false],
    ["1002:164e", "gfx1036", 64, true],
  ]);
  assert.deepEqual(parseRocmSmi(vread("rocm-smi-productname-memuse-json_rx7800xt.json")).map((c) => [c.name, c.gfx]), [["AMD Radeon RX 7800 XT", "gfx1101"]]);
  // rocminfo: GPU agents only (the CPU is an agent too), with their gfx targets.
  assert.deepEqual(parseRocminfo(vread("rocminfo_2x-rx7900xtx_gfx1201_rx6900xt.txt")).map((a) => a.gfx), ["gfx1100", "gfx1100", "gfx1201", "gfx1030"]);
  assert.deepEqual(parseRocminfo(vread("rocminfo_mi300x-vf.txt")).map((a) => a.name), ["AMD Instinct MI300X VF"]);
  // xpu-smi: two Arc Pro B70s and the iGPU.
  assert.deepEqual(parseXpuSmi(vread("xpu-smi-discovery-json_2x-arc-pro-b70-plus-igpu.json")).map((d) => [d.name, d.pci]), [
    ["Intel(R) Arc(TM) Pro B70 Graphics", "8086:e223"],
    ["Intel(R) Arc(TM) Pro B70 Graphics", "8086:e223"],
    ["Intel(R) Graphics", "8086:7d67"],
  ]);
  // vulkaninfo: Windows drivers (AMD proprietary, Intel with a loader line mixed in), Mesa's iGPU + Arc pair.
  assert.deepEqual(parseVulkanSummary(vread("vulkaninfo-summary_windows-amd-proprietary_rx580.txt")).map((d) => [d.vendor, d.type]), [["1002", "PHYSICAL_DEVICE_TYPE_DISCRETE_GPU"]]);
  const w = parseVulkanSummary(vread("vulkaninfo-summary-devices_windows_arc-a750-rtx3080ti-llvmpipe_with-loader-debug-line.txt"));
  assert.deepEqual(w.map((d) => d.vendor).sort(), ["10005", "10de", "8086"], "llvmpipe (10005), the RTX, the Arc");
  assert.equal(w.find((d) => d.vendor === "8086").name.includes("A750"), true);
  const m = parseVulkanSummary(vread("vulkaninfo-summary_linux-mesa_uhd-adl-plus-arc-a530m.txt"));
  assert.deepEqual(m.filter((d) => d.vendor === "8086").map((d) => d.type).sort(), ["PHYSICAL_DEVICE_TYPE_DISCRETE_GPU", "PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU"]);
  // clinfo -l: ROCm's platform; NEO's two same-named platforms.
  assert.equal(parseClinfoList(vread("clinfo-l_amd-rocm_gfx1034.txt"))[0].devices.some((d) => /gfx1034/.test(d)), true);
  assert.equal(parseClinfoList(vread("clinfo-l_intel-neo_arc-a770m-plus-iris-xe.txt")).filter((p) => /Graphics/.test(p.platform)).length, 2);
  // The bundles keep no identifiers either.
  for (const f of fs.readdirSync(VEN).filter((x) => x.startsWith("bundle-"))) assert.doesNotMatch(vread(f), /"bdf"|uuid|serial|Unique ID/i, f);
});

test("MAISON_NVIDIA_SMI names the only nvidia-smi: a path that isn't there means none, never a fallback (WSL's, System32's)", () => {
  const was = process.env.MAISON_NVIDIA_SMI;
  try {
    process.env.MAISON_NVIDIA_SMI = path.join(ROOT, "no-such-nvidia-smi");
    assert.equal(nvidiaSmi(), undefined);
  } finally {
    if (was === undefined) delete process.env.MAISON_NVIDIA_SMI;
    else process.env.MAISON_NVIDIA_SMI = was;
  }
});

const HW = (gpus) => ({ cpu: { vendor: "intel", model: "Test CPU", features: [] }, virt: {}, disks: [], memory: { totalMB: 32000 }, gpus, readAt: "2026-12-17T00:00:00Z" });
const post = (url, body) => fetch(`${url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

test("placement: gpu.vram>=20000 lands only on the 24 GB card, gpu.metal on the Mac; none: refused naming the closest", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const ws = [
    new FakeWorker(co.url, "big", { info: { hardware: HW(gpusOf("pc-1")) } }),
    new FakeWorker(co.url, "small", { info: { hardware: HW(gpusOf("laptop")) } }),
    new FakeWorker(co.url, "mac", { info: { hardware: HW(gpusOf("mac-mini")) } }),
  ];
  try {
    for (const w of ws) await w.connect();
    const { bundleId } = await cliPush(co.url, repo.dir);
    const job = (needs) => post(co.url, { bundleId, type: "shell", action: "run", command: "echo hi", requirements: { needs } });
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const r = await job(["gpu.vram>=20000"]);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      ids.push(r.body.jobId);
    }
    const r2 = await job(["gpu.metal"]);
    assert.equal(r2.status, 201, JSON.stringify(r2.body));
    await waitJobs(co.c, [...ids, r2.body.jobId]);
    for (const id of ids) assert.equal(co.c.getJob(id).workerId, "big");
    assert.equal(co.c.getJob(r2.body.jobId).workerId, "mac");
    const r3 = await job(["gpu.vram>=40000"]);
    assert.equal(r3.status, 422);
    assert.match(r3.body.error, /no worker meets "gpu\.vram>=40000"\. Closest: .*big has gpu\.vram=24576/);
    // The details as the dashboard, `maison workers --json` and MCP get them.
    const list = await (await fetch(`${co.url}/api/workers`)).json();
    const big = list.find((w) => w.workerId === "big");
    assert.equal(big.hardware.gpus[0].name, "NVIDIA GeForce RTX 3090");
    assert.equal(big.facts["gpu.vram"], "24576");
  } finally {
    for (const w of ws) await w.close?.();
    await co.close();
  }
});

test("checks from outside: the Linux inventory against lspci and /sys/class/drm, and nothing identifying in --raw", async () => {
  const { compareLinuxGpus, splitLinuxGpuProbe, LINUX_GPU_PROBE_COMMAND, findForbidden } = await import("../../packages/worker/dist/gpus.js");
  // The laptop (P520 + Comet Lake UHD): what the probe prints there.
  const lspci = "VGA compatible controller [0300]: Intel Corporation CometLake-U GT2 [UHD Graphics] [8086:9bca] (rev 02)\n3D controller [0302]: NVIDIA Corporation GP108GLM [Quadro P520] [10de:1d34] (rev a1)\nAudio device [0403]: Intel Corporation Comet Lake PCH-LP cAVS [8086:02c8]\n";
  const drm = "card0 0x10de 0x1d34 nvidia\ncard1 0x8086 0x9bca i915\n";
  const laptop = gpusOf("laptop");
  assert.deepEqual(compareLinuxGpus(laptop, lspci, drm), []);
  assert.deepEqual(splitLinuxGpuProbe(`== lspci\n${lspci}== drm\n${drm}`), { lspci, drm });
  // A GPU the worker missed, one it made up, and a wrong vendor.
  const missed = compareLinuxGpus(laptop.slice(0, 1), lspci, drm);
  assert.equal(missed.length, 1);
  assert.match(missed[0], /lspci and \/sys\/class\/drm \(i915\) show \[8086:9bca\], but the worker reports no GPU with that id/);
  assert.match(compareLinuxGpus([...laptop, { name: "Radeon RX 7600", vendor: "amd", pci: "1002:7480" }], lspci, drm).join("\n"), /reports "Radeon RX 7600" \[1002:7480\], which neither lspci nor/);
  assert.match(compareLinuxGpus([{ ...laptop[0], vendor: "amd" }, laptop[1]], lspci, drm).join("\n"), /reported as amd, but its PCI vendor is nvidia/);
  // Without lspci installed, /sys/class/drm alone still checks.
  assert.deepEqual(compareLinuxGpus(laptop, "", drm), []);
  // WSL: only Microsoft's virtual GPU is there; the 3090 is the host's (nvidia-smi through /usr/lib/wsl).
  assert.deepEqual(compareLinuxGpus(gpusOf("pc-1-wsl"), "3D controller [0302]: Microsoft Corporation Basic Render Driver [1414:008e]\n", ""), []);
  // A VM's emulated display and a server's management controller are no GPU.
  assert.deepEqual(compareLinuxGpus([], "VGA compatible controller [0300]: Device [1234:1111] (rev 02)\nVGA compatible controller [0300]: ASPEED Technology, Inc. ASPEED Graphics Family [1a03:2000] (rev 41)\n", ""), []);
  // The probe runs in any sh (here: no lspci output or DRM cards is fine).
  if (process.platform !== "win32") {
    const { execFileSync } = await import("node:child_process");
    const out = execFileSync("sh", ["-c", LINUX_GPU_PROBE_COMMAND], { encoding: "utf8" });
    assert.match(out, /^== lspci\n[\s\S]*== drm\n/);
    assert.doesNotMatch(splitLinuxGpuProbe(out).lspci, /^[0-9a-f]{2}:[0-9a-f]{2}\.[0-7] /m, "no bus addresses");
  }
  // --raw: the pool's bundles are clean; each kind of identifier is caught.
  for (const m of ["pc-1", "pc-1-wsl", "pc-2", "laptop", "mac-mini", "mac-mini-arm"]) assert.deepEqual(findForbidden(JSON.stringify(raw(m))), [], m);
  assert.deepEqual(findForbidden("GPU 0: Quadro P520 (UUID: GPU-12345678-abcd-ef01-2345-6789abcdef01)"), ["an NVIDIA GPU UUID", "a UUID"]);
  assert.deepEqual(findForbidden('{"bdf": "0000:03:00.0"}'), ["a PCI bus address", "a unique id or BDF field"]);
  assert.deepEqual(findForbidden("Serial Number: 1324"), ["a serial number"]);
});
