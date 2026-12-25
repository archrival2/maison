// Hardware details per machine. The parsers are fed what the pool's own machines report (mini: Apple M6;
// pc-1: i9-10900K under Hyper-V, and its WSL; pc-2: Core Ultra 9 275HX); the facts they give are usable in
// `needs`; a job that needs a CPU feature lands only where it is, and one no machine meets is refused naming the
// fact; a hardware update in a heartbeat changes the facts; the disk speed measurement runs here, briefly.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { cliPush, FakeWorker, makeRepo, startCoordinator, tmpDir, waitFor, waitJobs } from "../helpers.mjs";
import { factsOf, hardwareFacts, hardwareShort, hardwareText, diskLine, meets, parseNeed, unmetNeeds } from "../../packages/shared/dist/index.js";
import * as hw from "../../packages/worker/dist/hardware.js";

const post = (url, body) => fetch(`${url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

const CPUINFO_X86 = `processor\t: 0
vendor_id\t: GenuineIntel
model name\t: Intel(R) Xeon(R) Platinum 8480+
physical id\t: 0
core id\t\t: 0
flags\t\t: fpu sse4_2 avx avx2 fma f16c bmi2 aes sha_ni avx512f avx512dq avx512cd avx512bw avx512vl avx512_vnni avx512_bf16 avx512_fp16 avx_vnni amx_tile amx_bf16 amx_int8 vmx hypervisor

processor\t: 1
vendor_id\t: GenuineIntel
model name\t: Intel(R) Xeon(R) Platinum 8480+
physical id\t: 0
core id\t\t: 0
flags\t\t: fpu sse4_2 avx avx2 fma f16c bmi2 aes sha_ni avx512f avx512dq avx512cd avx512bw avx512vl avx512_vnni avx512_bf16 avx512_fp16 avx_vnni amx_tile amx_bf16 amx_int8 vmx hypervisor

processor\t: 2
vendor_id\t: GenuineIntel
model name\t: Intel(R) Xeon(R) Platinum 8480+
physical id\t: 0
core id\t\t: 1
flags\t\t: fpu sse4_2 avx avx2 fma f16c bmi2 aes sha_ni avx512f avx512dq avx512cd avx512bw avx512vl avx512_vnni avx512_bf16 avx512_fp16 avx_vnni amx_tile amx_bf16 amx_int8 vmx hypervisor
`;

const CPUINFO_ARM = `processor\t: 0
BogoMIPS\t: 50.00
Features\t: fp asimd evtstrm aes pmull sha1 sha2 crc32 atomics fphp asimdhp cpuid asimdrdm lrcpc dcpop sha3 sha512 asimddp sve sve2 i8mm bf16
CPU implementer\t: 0x41
CPU part\t: 0xd4f

processor\t: 1
Features\t: fp asimd evtstrm aes pmull sha1 sha2 crc32 atomics fphp asimdhp cpuid asimdrdm lrcpc dcpop sha3 sha512 asimddp sve sve2 i8mm bf16
CPU implementer\t: 0x41
`;

test("CPU features and vendor: /proc/cpuinfo (x86 and ARM), macOS sysctl, Windows CPUID", () => {
  const x = hw.parseCpuinfo(CPUINFO_X86);
  assert.equal(x.cpu.vendor, "intel");
  assert.equal(x.cpu.model, "Intel(R) Xeon(R) Platinum 8480+");
  assert.equal(x.cpu.threads, 3);
  assert.equal(x.cpu.cores, 2, "two threads of core 0 are one core");
  assert.deepEqual(x.cpu.features, ["aes", "amx", "amxbf16", "amxint8", "avx", "avx2", "avx512bf16", "avx512bw", "avx512cd", "avx512dq", "avx512f", "avx512fp16", "avx512vl", "avx512vnni", "avxvnni", "bmi2", "f16c", "fma", "sha", "sse4_2"]);
  assert.ok(x.flags.has("vmx") && x.flags.has("hypervisor"));

  const a = hw.parseCpuinfo(CPUINFO_ARM);
  assert.equal(a.cpu.vendor, "arm");
  assert.deepEqual(a.cpu.features, ["aes", "bf16", "crc32", "dotprod", "fp16", "i8mm", "lse", "neon", "sha2", "sha3", "sha512", "sve", "sve2"]);

  // mini (Apple M6), as `sysctl -a` prints it.
  const m = hw.parseMacSysctl(
    [
      "machdep.cpu.brand_string: Apple M6", "hw.physicalcpu: 12", "hw.logicalcpu: 12", "hw.nperflevels: 3",
      "hw.perflevel0.name: Super", "hw.perflevel0.physicalcpu: 2", "hw.perflevel1.name: Performance", "hw.perflevel1.physicalcpu: 4",
      "hw.perflevel2.name: Efficiency", "hw.perflevel2.physicalcpu: 6", "hw.optional.neon: 1", "hw.optional.arm.FEAT_SME: 1", "hw.optional.arm.FEAT_SME2: 1",
      "hw.optional.arm.FEAT_BF16: 1", "hw.optional.arm.FEAT_I8MM: 1", "hw.optional.arm.FEAT_SPECRES: 0", "kern.hv_support: 1", "kern.hv_vmm_present: 0",
    ].join("\n"),
    26,
  );
  assert.equal(m.cpu.vendor, "apple");
  assert.equal(m.cpu.gen, "m6");
  assert.deepEqual(m.cpu.coreKinds, [{ name: "Super", cores: 2 }, { name: "Performance", cores: 4 }, { name: "Efficiency", cores: 6 }]);
  assert.deepEqual(m.cpu.features, ["bf16", "i8mm", "neon", "sme", "sme2"]);
  assert.deepEqual(m.virt, { hw: true, apple: true, nested: true, vm: false, wsl: false, hypervisor: "apple" });
  const intelMac = hw.parseMacSysctl("machdep.cpu.vendor: GenuineIntel\nmachdep.cpu.brand_string: Intel(R) Core(TM) i9-9980HK CPU @ 2.40GHz\nmachdep.cpu.features: FPU SSE4.2 AVX1.0 FMA F16C AES\nmachdep.cpu.leaf7_features: AVX2 BMI2\nhw.cpufrequency: 2400000000\nkern.hv_support: 1", 14);
  assert.equal(intelMac.cpu.vendor, "intel");
  assert.deepEqual(intelMac.cpu.features, ["aes", "avx", "avx2", "bmi2", "f16c", "fma", "sse4_2"]);
  assert.equal(intelMac.cpu.baseMHz, 2400);
  assert.equal(intelMac.virt.nested, undefined, "not claimed on Intel Macs");

  // pc-1 (i9-10900K) and pc-2 (Core Ultra 9 275HX): the CPUID words PowerShell 7 read there (as signed ints).
  const i32 = (v) => v | 0;
  assert.deepEqual(hw.featuresFromCpuid({ l1ecx: i32(0xffdaf38f), l7ebx: 0x009c67a9, l7ecx: 0, l7edx: i32(0xbc000400), l71eax: 0 }, { avx: true, avx512: false }), ["aes", "avx", "avx2", "bmi2", "f16c", "fma", "sse4_2"]);
  assert.deepEqual(hw.featuresFromCpuid({ l1ecx: 0x7ffafbff, l7ebx: 0x239ca7eb, l7ecx: i32(0x994007ac), l7edx: i32(0xfc18c430), l71eax: 0x44c009d7 }, { avx: true, avx512: false }), ["aes", "avx", "avx2", "avxvnni", "bmi2", "f16c", "fma", "sha", "sse4_2"]);
  // AVX-512 bits count only when the OS saves the registers (.NET's Avx512F.IsSupported).
  const sapphire = { l1ecx: 0x7ffafbff, l7ebx: i32(0xf3bfbfff), l7ecx: 0x1bc05ffe, l7edx: i32(0xffdd4432), l71eax: 0x30 };
  assert.ok(hw.featuresFromCpuid(sapphire, { avx: true, avx512: true }).includes("avx512f"));
  assert.ok(!hw.featuresFromCpuid(sapphire, { avx: true, avx512: false }).includes("avx512f"));
  assert.ok(hw.featuresFromCpuid(sapphire, { avx: true, avx512: true }).includes("amx"));
});

test("Windows: CIM readings to CPU, virtualization, memory and drive kinds; IsProcessorFeaturePresent when there's no PowerShell 7", () => {
  // pc-1: Hyper-V running (WSL2), so the firmware flags read false.
  const pc1 = {
    cpu: { name: "Intel(R) Core(TM) i9-10900K CPU @ 3.70GHz", maker: "GenuineIntel", cores: 10, threads: 20, maxMHz: 3696, vfw: false },
    hv: true, maker: "ASUS", model: "System Product Name", build: 26200, dg: [1, 2, 4, 6, 7, 8],
    pf: { 30: false, 31: false, 34: false, 38: true, 39: true, 40: true, 41: false, 43: false },
    mem: [{ type: 26, speed: 2133, rated: 2133 }, { type: 26, speed: 2133, rated: 2133 }, { type: 26, speed: 2133, rated: 2133 }, { type: 26, speed: 2133, rated: 2133 }],
    disks: [
      { drive: "C:", driveType: 3, fs: "NTFS", size: 1023e9, free: 587e9, bus: "NVMe", model: "NVMe INTEL SSDPEKNW010T9", media: "SSD" },
      { drive: "D:", driveType: 3, fs: "NTFS", size: 2000e9, free: 1000e9, bus: "SATA", model: "ST2000DM008-2FR102", media: "HDD" },
      { drive: "E:", driveType: 3, fs: "NTFS", size: 4000e9, free: 1000e9, bus: "SATA", model: "Samsung SSD 870 EVO 4TB", media: "SSD" },
      { drive: "F:", driveType: 3, fs: "exFAT", size: 64e9, free: 1e9, bus: "USB", model: "SanDisk Ultra", media: "Unspecified" },
      { drive: "Z:", driveType: 4, fs: "NTFS", size: 1e12, free: 1e11 },
    ],
  };
  const w = hw.parseWindows(pc1);
  assert.equal(w.cpu.vendor, "intel");
  assert.equal(w.cpu.cores, 10);
  assert.equal(w.cpu.threads, 20);
  assert.deepEqual(w.cpu.features, ["avx", "avx2", "sse4_2"]);
  assert.match(w.cpu.featuresUnknown, /only SSE4.2, AVX, AVX2 and AVX-512F/);
  assert.deepEqual(w.virt, { hw: true, hyperv: true, nested: true, hypervisor: "hyper-v", vm: false, wsl: false });
  assert.deepEqual(w.memory, { type: "DDR4", speedMTs: 2133, modules: 4 });
  assert.deepEqual(Object.fromEntries(Object.entries(w.drives).map(([k, d]) => [k, d.kind])), { "C:": "nvme", "D:": "hdd", "E:": "ssd", "F:": "usb", "Z:": "network" });
  assert.equal(w.drives["C:"].model, "NVMe INTEL SSDPEKNW010T9");

  // pc-2: no Hyper-V, IOMMU on (Device Guard's DMA protection), DDR5; PowerShell 7's CPUID gives the full list.
  const pc2 = hw.parseWindows(
    { cpu: [{ name: "Intel(R) Core(TM) Ultra 9 275HX", maker: "GenuineIntel", cores: 24, threads: 24, maxMHz: 2700, vfw: true }], hv: false, maker: "LENOVO", model: "83F5", build: 26200, dg: [1, 2, 3, 4, 5, 6, 7, 8], mem: [{ type: 34, speed: 6400 }, { type: 34, speed: 6400 }], disks: [] },
    { l1ecx: 0x7ffafbff, l7ebx: 0x239ca7eb, l7ecx: 0x994007ac | 0, l7edx: 0xfc18c430 | 0, l71eax: 0x44c009d7, avx: true, avx512: false },
  );
  assert.ok(pc2.cpu.features.includes("avxvnni") && !pc2.cpu.featuresUnknown);
  assert.deepEqual(pc2.virt, { hw: true, hyperv: false, iommu: true, vm: false, wsl: false });
  assert.deepEqual(pc2.memory, { type: "DDR5", speedMTs: 6400, modules: 2 });
  // A Windows guest says it's a VM.
  assert.equal(hw.parseWindows({ cpu: { name: "x", maker: "AuthenticAMD" }, hv: true, maker: "Microsoft Corporation", model: "Virtual Machine" }).virt.vm, true);
});

test("disks: Linux mounts and block devices, macOS diskutil", () => {
  const mi = [
    "22 1 8:3 / / rw,relatime shared:1 - ext4 /dev/sdd rw",
    "30 22 0:50 / /mnt/c rw,noatime shared:2 - 9p drvfs rw",
    "31 22 259:2 / /data rw shared:3 - xfs /dev/nvme0n1p2 rw",
    "32 31 0:60 / /data/share rw shared:4 - nfs4 server:/export rw",
    "33 22 8:17 / /media/usb\\040stick rw - exfat /dev/sdb1 rw",
  ].join("\n");
  assert.deepEqual(hw.mountOf(mi, "/home/u/maison-data"), { mountPoint: "/", fstype: "ext4", source: "/dev/sdd" });
  assert.deepEqual(hw.mountOf(mi, "/data/work"), { mountPoint: "/data", fstype: "xfs", source: "/dev/nvme0n1p2" });
  assert.equal(hw.mountOf(mi, "/data/share/x").fstype, "nfs4");
  assert.equal(hw.mountOf(mi, "/datastore").mountPoint, "/", "/data is not a prefix of /datastore");
  assert.equal(hw.mountOf(mi, "/media/usb stick/w").mountPoint, "/media/usb stick");

  // pc-1-wsl: Hyper-V's virtual disk (its "rotational" flag means nothing).
  assert.deepEqual(hw.linuxBlockKind({ dev: "sdd", sysPath: "/sys/devices/LNXSYSTM:00/.../host0/target0:0:0/0:0:0:3/block/sdd", rotational: "1", vendor: "Msft", model: "Virtual Disk" }), { kind: "virtual", bus: "Hyper-V", model: "Msft Virtual Disk" });
  assert.equal(hw.linuxBlockKind({ dev: "nvme0n1", sysPath: "/sys/devices/pci0000:00/0000:00:1d.0/0000:3d:00.0/nvme/nvme0/nvme0n1", rotational: "0", model: "Samsung SSD 990 PRO 2TB" }).kind, "nvme");
  assert.deepEqual(hw.linuxBlockKind({ dev: "sda", sysPath: "/sys/devices/pci0000:00/0000:00:17.0/ata1/host0/target0:0:0/0:0:0:0/block/sda", rotational: "1", vendor: "ATA", model: "ST2000DM008-2FR1" }), { kind: "hdd", solidState: false, bus: "SATA", model: "ATA ST2000DM008-2FR1" });
  assert.equal(hw.linuxBlockKind({ dev: "sda", sysPath: "/sys/devices/pci0000:00/0000:00:17.0/ata1/host0/target0:0:0/0:0:0:0/block/sda", rotational: "0" }).kind, "ssd");
  assert.deepEqual(hw.linuxBlockKind({ dev: "sdb", sysPath: "/sys/devices/pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.0/host6/target6:0:0/6:0:0:0/block/sdb", rotational: "0", vendor: "Samsung", model: "PSSD T7" }), { kind: "usb", bus: "USB", solidState: true, model: "Samsung PSSD T7" });
  assert.equal(hw.linuxBlockKind({ dev: "vda", rotational: "1" }).kind, "virtual");

  // mini: the internal SSD and the USB SSD that holds the data folder.
  assert.deepEqual(hw.macDiskKind({ BusProtocol: "Apple Fabric", SolidState: true, Internal: true }, "APPLE SSD AP0256Z"), { kind: "nvme", bus: "Apple Fabric", solidState: true, model: "APPLE SSD AP0256Z" });
  assert.deepEqual(hw.macDiskKind({ BusProtocol: "USB", SolidState: true, Internal: false }, "CT4000X10PROSSD9"), { kind: "usb", bus: "USB", solidState: true, model: "CT4000X10PROSSD9" });
  assert.equal(hw.macDiskKind({ BusProtocol: "SATA", SolidState: false }).kind, "hdd");
  assert.equal(hw.macDiskKind({ BusProtocol: "Disk Image" }).kind, "virtual");
  assert.deepEqual(hw.parseMacMemory({ SPMemoryDataType: [{ dimm_manufacturer: "Micron", dimm_type: "LPDDR5", SPMemoryDataType: "16 GB" }] }), { type: "LPDDR5" });
  assert.deepEqual(hw.parseMacMemory({ SPMemoryDataType: [{ _items: [{ dimm_size: "16 GB", dimm_speed: "2667 MHz", dimm_type: "DDR4", dimm_serial_number: "0x1234" }, { dimm_size: "16 GB", dimm_speed: "2667 MHz", dimm_type: "DDR4" }, { dimm_size: "empty" }] }] }), { type: "DDR4", speedMTs: 2667, modules: 2 });
});

const HW = (over = {}) => ({
  cpu: { vendor: "intel", model: "Intel(R) Core(TM) i9-10900K CPU @ 3.70GHz", cores: 10, threads: 20, features: ["avx", "avx2", "sse4_2"], ...over.cpu },
  virt: { hw: true, hyperv: true, kvm: false, nested: true, vm: false, wsl: false, hypervisor: "hyper-v", ...over.virt },
  disks: over.disks ?? [{ roles: ["data", "work"], path: "C:\\maison-data", volume: "C:\\", kind: "nvme", bus: "NVMe", solidState: true, model: "NVMe INTEL SSDPEKNW010T9", sizeGB: 1023, freeGB: 587, speed: { seqReadMBps: 1586, seqWriteMBps: 1796, rand4kReadIops: 10843, measuredAt: "2026-12-16T21:10:00.000Z", sizeMB: 256 } }],
  memory: { totalMB: 65442, type: "DDR4", speedMTs: 2133, modules: 4 },
  readAt: "2026-12-16T21:00:00.000Z",
});

test("hardware facts in needs: cpu.<feature>, cpu.vendor, virt.*, disk.* with >= for measured speeds", () => {
  const f = factsOf({ os: { family: "windows", arch: "x64" }, cpuCores: 20, memTotalMB: 65442, capabilities: [], labels: [], hardware: HW() });
  const m = (s) => meets(f, parseNeed(s));
  assert.equal(m("cpu.avx2"), true);
  assert.equal(m("cpu.avx512f"), false);
  assert.equal(m("cpu.vendor=intel"), true);
  assert.equal(m("cpu.vendor=amd"), false);
  assert.equal(m("virt.hyperv"), true);
  assert.equal(m("virt.kvm"), false, "a false fact isn't met");
  assert.equal(m("virt.nested"), true);
  assert.equal(m("disk.nvme"), true);
  assert.equal(m("disk.ssd"), true);
  assert.equal(m("disk.hdd"), false);
  assert.equal(m("disk.seqreadmbps>=1000"), true);
  assert.equal(m("disk.seqreadmbps>=2000"), false);
  assert.equal(m("disk.rand4kiops>=5000"), true);
  // A probe in worker.json still has the last word.
  assert.equal(factsOf({ os: { family: "linux", arch: "x64" }, cpuCores: 1, memTotalMB: 1, capabilities: [], hardware: HW(), facts: { "virt.kvm": "true" } })["virt.kvm"], "true");
  // Unmeasured: no speed facts, so a >= need isn't met.
  const un = hardwareFacts(HW({ disks: [{ roles: ["work"], path: "/w", kind: "usb", solidState: true, unmeasured: "placement on-request: labels only" }] }));
  assert.equal(un["disk.usb"], "true");
  assert.equal(un["disk.seqreadmbps"], undefined);
  assert.equal(unmetNeeds([parseNeed("cpu.avx512f")], [{ workerId: "pc-1", facts: f }]), 'no worker meets "cpu.avx512f". Closest: pc-1 has no cpu.avx512f');
});

test("nothing that identifies the unit, and the lines people read", () => {
  const h = HW();
  const all = JSON.stringify(h);
  for (const k of ["serial", "uuid", "mac", "Serial", "UUID"]) assert.ok(!all.includes(k), k);
  assert.equal(hardwareShort(h), "Intel Core i9-10900K · NVMe 1586 MB/s · Hyper-V");
  assert.equal(diskLine(h.disks[0]), "NVMe, read 1586 MB/s, write 1796 MB/s, 10843 random 4K reads/s");
  assert.equal(diskLine({ roles: ["work"], path: "/w", kind: "usb", solidState: true, unmeasured: "placement on-request: labels only" }), "USB SSD (not measured: placement on-request: labels only)");
  const t = hardwareText(h);
  assert.match(t, /^CPU {6}Intel\(R\) Core\(TM\) i9-10900K CPU @ 3\.70GHz, 10 cores \/ 20 threads/m);
  assert.match(t, /^ {9}features: avx avx2 sse4_2$/m);
  assert.match(t, /^Virtual {2}hardware virtualization on, Hyper-V running, KVM not usable by its jobs, nested guests$/m);
  assert.match(t, /^Disks {4}data\+work C:\\maison-data on C:\\: NVMe, read 1586 MB\/s/m);
  assert.match(t, /^Memory {3}64 GB DDR4-2133, 4 modules$/m);
});

test("this machine: hardware read with the OS's own tools, and a short disk measurement past the file cache", async () => {
  const dir = tmpDir("bm-hw-");
  const h = await hw.readHardware({ data: dir, work: dir, scratch: dir + "/s" });
  assert.ok(h.cpu.model, "a CPU model");
  assert.ok(h.cpu.threads >= 1);
  assert.equal(h.disks.length, 1);
  assert.deepEqual(h.disks[0].roles, ["data", "work"]);
  assert.notEqual(h.disks[0].kind, undefined);
  assert.ok(h.memory.totalMB > 0);
  // Every x64 CPU Maison runs on has SSE4.2: an empty list means the reading failed (as Windows' fallback once did).
  if (os.arch() === "x64") assert.ok(h.cpu.features.includes("sse4_2"), JSON.stringify(h.cpu));
  if (process.platform === "win32") {
    // The fallback without PowerShell 7 (a service account has none): the OS's own answer.
    const w = hw.parseWindows(JSON.parse((await import("node:child_process")).execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", dir + "/s/hardware.ps1", "-Drives", ""]).toString()));
    assert.ok(w.cpu.features.includes("sse4_2"), JSON.stringify(w.cpu));
  }
  if (process.platform === "darwin" && os.arch() === "arm64") assert.ok(h.cpu.features.includes("neon"));
  const s = await hw.measureDisk(dir, { scratch: dir + "/s", sizeMB: 32, capSec: 2, randSec: 0.2 });
  assert.ok(s.seqReadMBps > 0 && s.seqWriteMBps > 0, JSON.stringify(s));
  assert.ok(s.rand4kReadIops > 0, JSON.stringify(s));
  assert.equal(s.sizeMB, 32);
});

test("placement: a job that needs cpu.avx512f lands only where it is; none has it: refused naming the fact; a heartbeat updates the disk facts", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const a = new FakeWorker(co.url, "plain", { info: { hardware: HW() } });
  const b = new FakeWorker(co.url, "wide", { info: { hardware: HW({ cpu: { features: ["avx", "avx2", "avx512f", "sse4_2"] } }) } });
  try {
    await a.connect();
    await b.connect();
    const { bundleId } = await cliPush(co.url, repo.dir);
    const job = (needs) => post(co.url, { bundleId, type: "shell", action: "run", command: "echo hi", requirements: { needs } });
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const r = await job(["cpu.avx512f"]);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      ids.push(r.body.jobId);
    }
    await waitJobs(co.c, ids);
    for (const id of ids) assert.equal(co.c.getJob(id).workerId, "wide");
    let r = await job(["cpu.amx"]);
    assert.equal(r.status, 422);
    assert.match(r.body.error, /^no worker meets "cpu\.amx"\. Closest: plain, wide have no cpu\.amx$/);
    r = await job(["disk.seqreadmbps>=3000"]);
    assert.equal(r.status, 422);
    assert.match(r.body.error, /no worker meets "disk\.seqreadmbps>=3000"\. Closest: plain, wide have disk\.seqreadmbps=1586/);
    // A re-measured disk arrives in a heartbeat: the facts follow it.
    a.heartbeat({ hardware: HW({ disks: [{ ...HW().disks[0], speed: { ...HW().disks[0].speed, seqReadMBps: 6500 } }] }) });
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).find((w) => w.workerId === "plain")?.facts["disk.seqreadmbps"] === "6500", { what: "new disk speed" });
    r = await job(["disk.seqreadmbps>=3000"]);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    await waitJobs(co.c, [r.body.jobId]);
    assert.equal(co.c.getJob(r.body.jobId).workerId, "plain");
    // The details as the dashboard and `maison workers --json` get them.
    const ws = await (await fetch(`${co.url}/api/workers`)).json();
    assert.equal(ws.find((w) => w.workerId === "wide").hardware.cpu.features.includes("avx512f"), true);
  } finally {
    await a.close?.();
    await b.close?.();
    await co.close();
  }
});
