// Hardware details: CPU model and instruction-set features, virtualization, the disks under the data and
// work folders, memory type. Read once at start with the OS's own tools, without admin rights:
//   Linux: /proc/cpuinfo, /sys, /proc/self/mountinfo.   macOS: sysctl, diskutil, system_profiler.
//   Windows: CIM (Win32_Processor, Win32_PhysicalMemory, Get-Disk) through Windows PowerShell, and the CPU's
//   feature bits through PowerShell 7's .NET (X86Base.CpuId): nothing is compiled on the machine.
// Disk speed is measured separately (measureDisk), past the OS's file cache, and only while the worker is idle.
// Never read: serial numbers, MAC addresses, UUIDs, anything that identifies the unit.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readGpus } from "./gpus.js";
import { diskLine, hardwareShort, type DiskInfo, type DiskKind, type DiskSpeed, type Hardware } from "@maison/shared";

type Out = { code: number; out: string };
export type Run = (file: string, args: string[], timeoutMs?: number) => Promise<Out>;

const run: Run = (file, args, timeoutMs = 20_000) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0, out: err && !stdout ? `${stderr || err.message}` : String(stdout) }),
    );
  });

const read = (f: string) => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return undefined;
  }
};

// ---------------------------------------------------------------- CPU features

/** Linux /proc/cpuinfo flag (x86) or Features entry (ARM) -> the name Maison uses. */
const LINUX_FLAGS: Record<string, string> = {
  sse4_2: "sse4_2", avx: "avx", avx2: "avx2", fma: "fma", f16c: "f16c", bmi2: "bmi2", aes: "aes", sha_ni: "sha",
  avx512f: "avx512f", avx512bw: "avx512bw", avx512cd: "avx512cd", avx512dq: "avx512dq", avx512vl: "avx512vl",
  avx512_vnni: "avx512vnni", avx512_bf16: "avx512bf16", avx512_fp16: "avx512fp16", avx512vbmi: "avx512vbmi",
  avx_vnni: "avxvnni", amx_tile: "amx", amx_bf16: "amxbf16", amx_int8: "amxint8",
  // ARM (Features:)
  asimd: "neon", sve: "sve", sve2: "sve2", sme: "sme", sme2: "sme2", sha2: "sha2", sha3: "sha3", sha512: "sha512",
  asimddp: "dotprod", i8mm: "i8mm", bf16: "bf16", fphp: "fp16", crc32: "crc32", atomics: "lse",
};

export type CpuVirtInfo = Pick<Hardware, "cpu" | "virt">;

/** /proc/cpuinfo -> vendor, model, cores, threads, features; plus the virtualization flags it shows. */
export function parseCpuinfo(text: string): { cpu: Hardware["cpu"]; flags: Set<string> } {
  const blocks = text.split(/\n\s*\n/).filter((b) => /^processor\s*:/m.test(b));
  const field = (b: string, k: string) => b.match(new RegExp(`^${k}\\s*:\\s*(.*)$`, "mi"))?.[1]?.trim();
  const first = blocks[0] ?? text;
  const flags = new Set((field(first, "flags") ?? field(first, "Features") ?? "").split(/\s+/).filter(Boolean));
  const vendorId = field(first, "vendor_id");
  const implementer = field(first, "CPU implementer");
  const vendor = vendorId === "GenuineIntel" ? "intel" : vendorId === "AuthenticAMD" ? "amd" : implementer === "0x61" ? "apple" : implementer ? "arm" : (vendorId ?? "unknown").toLowerCase();
  const model = field(first, "model name") ?? field(first, "Model") ?? field(first, "Hardware") ?? "";
  const cores = new Set(blocks.map((b) => `${field(b, "physical id") ?? 0}:${field(b, "core id") ?? field(b, "processor")}`));
  const features = [...new Set([...flags].filter((f) => LINUX_FLAGS[f]).map((f) => LINUX_FLAGS[f]))].sort();
  return { cpu: { vendor, model, threads: blocks.length || undefined, cores: blocks.some((b) => field(b, "core id")) ? cores.size : undefined, features }, flags };
}

/** sysctl names (macOS) -> the name Maison uses. */
const MAC_ARM: Record<string, string> = {
  "hw.optional.neon": "neon", "hw.optional.arm.FEAT_FP16": "fp16", "hw.optional.arm.FEAT_DotProd": "dotprod",
  "hw.optional.arm.FEAT_I8MM": "i8mm", "hw.optional.arm.FEAT_BF16": "bf16", "hw.optional.arm.FEAT_AES": "aes",
  "hw.optional.arm.FEAT_SHA256": "sha2", "hw.optional.arm.FEAT_SHA3": "sha3", "hw.optional.arm.FEAT_SHA512": "sha512",
  "hw.optional.armv8_crc32": "crc32", "hw.optional.arm.FEAT_CRC32": "crc32", "hw.optional.arm.FEAT_LSE": "lse",
  "hw.optional.arm.FEAT_SME": "sme", "hw.optional.arm.FEAT_SME2": "sme2", "hw.optional.arm.FEAT_SVE": "sve", "hw.optional.arm.FEAT_SVE2": "sve2",
};
/** Intel Mac machdep.cpu.features / leaf7_features words -> Maison's names. */
const MAC_X86: Record<string, string> = {
  "SSE4.2": "sse4_2", "AVX1.0": "avx", AVX2: "avx2", FMA: "fma", F16C: "f16c", BMI2: "bmi2", AES: "aes", SHA: "sha",
  AVX512F: "avx512f", AVX512BW: "avx512bw", AVX512CD: "avx512cd", AVX512DQ: "avx512dq", AVX512VL: "avx512vl", AVX512VNNI: "avx512vnni",
};

/** `sysctl -a` lines ("name: value") -> CPU and virtualization. */
export function parseMacSysctl(text: string, macosMajor: number): CpuVirtInfo {
  const s = new Map<string, string>();
  for (const l of text.split("\n")) {
    const m = l.match(/^([\w.]+):\s?(.*)$/);
    if (m) s.set(m[1], m[2].trim());
  }
  const num = (k: string) => (s.has(k) && s.get(k) !== "" ? Number(s.get(k)) : undefined);
  const brand = s.get("machdep.cpu.brand_string") ?? "";
  const intel = s.get("machdep.cpu.vendor") === "GenuineIntel";
  const features = new Set<string>();
  if (intel) for (const w of `${s.get("machdep.cpu.features") ?? ""} ${s.get("machdep.cpu.leaf7_features") ?? ""}`.split(/\s+/)) MAC_X86[w] && features.add(MAC_X86[w]);
  else for (const [k, v] of Object.entries(MAC_ARM)) if (num(k) === 1) features.add(v);
  const gen = brand.match(/\bApple (M\d+)/i)?.[1]?.toLowerCase();
  const hv = num("kern.hv_support") === 1;
  return {
    cpu: {
      vendor: intel ? "intel" : brand.startsWith("Apple") ? "apple" : (s.get("machdep.cpu.vendor") ?? "unknown").toLowerCase(),
      model: brand,
      cores: num("hw.physicalcpu"),
      threads: num("hw.logicalcpu"),
...((num("hw.nperflevels") ?? 0) >= 2
        ? { coreKinds: Array.from({ length: Math.min(4, num("hw.nperflevels")!) }, (_, i) => ({ name: s.get(`hw.perflevel${i}.name`) ?? `level ${i}`, cores: num(`hw.perflevel${i}.physicalcpu`) ?? 0 })) }
        : {}),
      ...(num("hw.cpufrequency") ? { baseMHz: Math.round(num("hw.cpufrequency")! / 1e6) } : {}),
      ...(num("hw.cpufrequency_max") ? { boostMHz: Math.round(num("hw.cpufrequency_max")! / 1e6) } : {}),
      features: [...features].sort(),
      ...(gen ? { gen } : {}),
    },
    virt: {
      hw: hv,
      apple: hv,
      // Apple's Virtualization framework runs nested guests on M3 and later from macOS 15.
      ...(gen ? { nested: hv && Number(gen.slice(1)) >= 3 && macosMajor >= 15 } : {}),
      vm: num("kern.hv_vmm_present") === 1,
      wsl: false,
      ...(num("kern.hv_vmm_present") === 1 ? { hypervisor: "vm" } : hv ? { hypervisor: "apple" } : {}),
    },
  };
}

/** x86 CPUID leaves (from PowerShell 7's X86Base.CpuId) -> Maison's names. Bits per Intel SDM / AMD APM. */
export function featuresFromCpuid(l: { l1ecx: number; l7ebx: number; l7ecx: number; l7edx: number; l71eax: number }, os: { avx: boolean; avx512: boolean }): string[] {
  const bit = (v: number, b: number) => ((v >>> b) & 1) === 1;
  const f: string[] = [];
  const add = (cond: boolean, name: string) => cond && f.push(name);
  add(bit(l.l1ecx, 20), "sse4_2");
  add(bit(l.l1ecx, 25), "aes");
  add(bit(l.l7ebx, 8), "bmi2");
  add(bit(l.l7ebx, 29), "sha");
  if (os.avx) {
    add(bit(l.l1ecx, 28), "avx");
    add(bit(l.l1ecx, 12), "fma");
    add(bit(l.l1ecx, 29), "f16c");
    add(bit(l.l7ebx, 5), "avx2");
    add(bit(l.l71eax, 4), "avxvnni");
  }
  if (os.avx512) {
    add(bit(l.l7ebx, 16), "avx512f");
    add(bit(l.l7ebx, 17), "avx512dq");
    add(bit(l.l7ebx, 28), "avx512cd");
    add(bit(l.l7ebx, 30), "avx512bw");
    add(bit(l.l7ebx, 31), "avx512vl");
    add(bit(l.l7ecx, 1), "avx512vbmi");
    add(bit(l.l7ecx, 11), "avx512vnni");
    add(bit(l.l7edx, 23), "avx512fp16");
    add(bit(l.l71eax, 5), "avx512bf16");
  }
  add(bit(l.l7edx, 24), "amx");
  add(bit(l.l7edx, 22), "amxbf16");
  add(bit(l.l7edx, 25), "amxint8");
  return f.sort();
}

/** SMBIOS memory type numbers (Win32_PhysicalMemory.SMBIOSMemoryType). */
const SMBIOS_MEM: Record<number, string> = { 24: "DDR3", 26: "DDR4", 27: "LPDDR", 28: "LPDDR2", 29: "LPDDR3", 30: "LPDDR4", 34: "DDR5", 35: "LPDDR5" };

// ---------------------------------------------------------------- disks

/** The mount that holds `p` in /proc/self/mountinfo: mount point, file system type and source. */
export function mountOf(mountinfo: string, p: string): { mountPoint: string; fstype: string; source: string } | undefined {
  let best: { mountPoint: string; fstype: string; source: string } | undefined;
  for (const line of mountinfo.split("\n")) {
    const [pre, post] = line.split(" - ");
    if (!post) continue;
    const mp = pre.split(" ")[4]?.replace(/\\040/g, " ");
    const [fstype, source] = post.split(" ");
    if (!mp) continue;
    if ((p === mp || p.startsWith(mp.endsWith("/") ? mp : mp + "/")) && (!best || mp.length >= best.mountPoint.length)) best = { mountPoint: mp, fstype, source };
  }
  return best;
}

const NETWORK_FS = /^(nfs4?|cifs|smb3?|smbfs|afpfs|webdav|sshfs|fuse\.sshfs|fuse\.rclone|ceph|glusterfs|davfs)$/;
const HOST_SHARE_FS = /^(9p|drvfs|virtiofs|vboxsf|fuse\.vmhgfs-fuse|prl_fs)$/;

/** Linux: what kind of disk a block device is, from /sys (no root). */
export function linuxBlockKind(o: { dev: string; sysPath?: string; rotational?: string; model?: string; vendor?: string }): Pick<DiskInfo, "kind" | "bus" | "solidState" | "model"> {
  const model = [o.vendor, o.model].filter(Boolean).join(" ").replace(/\s+/g, " ").trim() || undefined;
  const sp = o.sysPath ?? "";
  if (/^(vd|xvd)/.test(o.dev) || /virtual disk|^msft|qemu|vmware|vbox/i.test(model ?? "")) return { kind: "virtual", bus: /msft|virtual disk/i.test(model ?? "") ? "Hyper-V" : "virtio", ...(model ? { model } : {}) };
  const solid = o.rotational === undefined ? undefined : o.rotational.trim() === "0";
  if (/\/usb\d*\//.test(sp)) return { kind: "usb", bus: "USB", ...(solid !== undefined ? { solidState: solid } : {}), ...(model ? { model } : {}) };
  if (/^nvme/.test(o.dev) || /\/nvme\//.test(sp)) return { kind: "nvme", bus: "NVMe", solidState: true, ...(model ? { model } : {}) };
  if (/^mmcblk/.test(o.dev)) return { kind: "ssd", bus: "MMC", solidState: true, ...(model ? { model } : {}) };
  const bus = /\/ata\d+\//.test(sp) ? "SATA" : /\/host\d+\//.test(sp) ? "SCSI" : undefined;
  if (solid === undefined) return { kind: "unknown", ...(bus ? { bus } : {}), ...(model ? { model } : {}) };
  return { kind: solid ? "ssd" : "hdd", solidState: solid, ...(bus ? { bus } : {}), ...(model ? { model } : {}) };
}

function linuxDisk(p: string): Omit<DiskInfo, "roles" | "path"> {
  const m = mountOf(read("/proc/self/mountinfo") ?? "", p);
  if (!m) return { kind: "unknown" };
  const base = { volume: m.mountPoint, fs: m.fstype };
  if (NETWORK_FS.test(m.fstype)) return { ...base, kind: "network", bus: m.fstype };
  if (HOST_SHARE_FS.test(m.fstype)) return { ...base, kind: "virtual", bus: `${m.fstype} (host folder)` };
  let dev = path.basename(m.source);
  if (!m.source.startsWith("/dev/")) return { ...base, kind: m.fstype === "tmpfs" ? "virtual" : "unknown" };
  try {
    // /dev/mapper/x and /dev/dm-N (LVM, LUKS): the device under it.
    let real = path.basename(fs.realpathSync(m.source));
    for (let i = 0; i < 4 && real.startsWith("dm-"); i++) {
      const slaves = fs.readdirSync(`/sys/class/block/${real}/slaves`);
      if (!slaves.length) break;
      real = slaves[0];
    }
    dev = real;
    let sys = fs.realpathSync(`/sys/class/block/${dev}`);
    if (fs.existsSync(path.join(sys, "partition"))) sys = path.dirname(sys);
    const whole = path.basename(sys);
    const k = linuxBlockKind({
      dev: whole,
      sysPath: sys,
      rotational: read(path.join(sys, "queue", "rotational")),
      model: read(path.join(sys, "device", "model"))?.trim(),
      vendor: /^nvme/.test(whole) ? undefined : read(path.join(sys, "device", "vendor"))?.trim(),
    });
    return { ...base, ...k };
  } catch {
    return { ...base, kind: "unknown" };
  }
}

/** macOS: `diskutil info -plist` (as JSON) of the volume -> kind, bus, model. */
export function macDiskKind(info: Record<string, any>, wholeName?: string): Pick<DiskInfo, "kind" | "bus" | "solidState" | "model"> {
  const bus = String(info.BusProtocol ?? "");
  const solid = typeof info.SolidState === "boolean" ? info.SolidState : undefined;
  const model = (wholeName || info.MediaName || "").trim() || undefined;
  const extra = { ...(bus ? { bus } : {}), ...(solid !== undefined ? { solidState: solid } : {}), ...(model ? { model } : {}) };
  if (/^(Apple Fabric|PCI-Express|PCI|NVMe)$/i.test(bus)) return { kind: "nvme", ...extra, solidState: true };
  if (/USB/i.test(bus)) return { kind: "usb", ...extra };
  if (/Disk Image|Virtual/i.test(bus) || info.VirtualOrPhysical === "Virtual") return { kind: "virtual", ...extra };
  if (/Thunderbolt/i.test(bus)) return { kind: solid === false ? "hdd" : "nvme", ...extra };
  if (/SATA|ATA|SAS/i.test(bus)) return { kind: solid === false ? "hdd" : solid ? "ssd" : "unknown", ...extra };
  return { kind: "unknown", ...extra };
}

async function plist(args: string[]): Promise<Record<string, any> | undefined> {
  const r = await run("diskutil", ["info", "-plist", ...args]);
  if (r.code !== 0) return undefined;
  const j = await new Promise<Out>((resolve) => {
    const c = execFile("plutil", ["-convert", "json", "-o", "-", "-"], { timeout: 10_000 }, (err, stdout) => resolve({ code: err ? 1 : 0, out: String(stdout) }));
    c.stdin?.on("error", () => {}); // plutil exiting early would otherwise throw EPIPE
    c.stdin?.end(r.out);
  });
  try {
    return JSON.parse(j.out);
  } catch {
    return undefined;
  }
}

async function macDisk(p: string): Promise<Omit<DiskInfo, "roles" | "path">> {
  const df = await run("df", ["-P", p]);
  const line = df.out.trim().split("\n").pop() ?? "";
  const cols = line.split(/\s+/);
  const source = cols[0] ?? "";
  const mountPoint = line.match(/\s(\/.*)$/)?.[1] ?? cols[cols.length - 1];
  const mounts = (await run("mount", [])).out;
  const ml = mounts.split("\n").find((l) => l.includes(` on ${mountPoint} (`));
  const fstype = ml?.match(/\(([^,)]+)/)?.[1];
  const base = { volume: mountPoint, ...(fstype ? { fs: fstype } : {}) };
  if (!source.startsWith("/dev/") || (ml && !/\blocal\b/.test(ml))) return { ...base, kind: "network", ...(fstype ? { bus: fstype } : {}) };
  const info = await plist([mountPoint]);
  if (!info) return { ...base, kind: "unknown" };
  // The product name lives on the whole physical disk (an APFS volume's container is synthesized).
  const store = info.APFSPhysicalStores?.[0]?.APFSPhysicalStore ?? info.ParentWholeDisk;
  const storeInfo = store ? await plist([store]) : undefined;
  const whole = storeInfo?.ParentWholeDisk && storeInfo.ParentWholeDisk !== store ? await plist([storeInfo.ParentWholeDisk]) : storeInfo;
  return { ...base, ...macDiskKind({ ...info, ...(storeInfo?.BusProtocol ? { BusProtocol: storeInfo.BusProtocol } : {}) }, whole?.MediaName) };
}

// ---------------------------------------------------------------- Windows

const WIN_SCRIPT = String.raw`
param([string]$Drives)
$ErrorActionPreference = 'SilentlyContinue'
$p = @(Get-CimInstance Win32_Processor)
$cs = Get-CimInstance Win32_ComputerSystem
$dg = Get-CimInstance -Namespace root\Microsoft\Windows\DeviceGuard -ClassName Win32_DeviceGuard
# The OS's own IsProcessorFeaturePresent, through a P/Invoke stub defined at run time (no source compiled).
$pf = @{}
try {
  $asm = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'MaisonPF'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
  $tb = $asm.DefineDynamicModule('MaisonPF').DefineType('MaisonPF', 'Public,Class')
  # PreserveSig: as [DllImport] has it (without it every answer reads false).
  $pm = $tb.DefinePInvokeMethod('IsProcessorFeaturePresent', 'kernel32.dll', 'Public,Static,PinvokeImpl', 'Standard', [bool], [Type[]]@([uint32]), 'Winapi', 'Auto')
  $pm.SetImplementationFlags('PreserveSig')
  $t = $tb.CreateType()
  foreach ($n in 30, 31, 34, 38, 39, 40, 41, 43) { $pf["$n"] = [bool]$t::IsProcessorFeaturePresent([uint32]$n) }
} catch {}
$mem = @(Get-CimInstance Win32_PhysicalMemory | ForEach-Object { @{ type = [int]$_.SMBIOSMemoryType; speed = [int]$_.ConfiguredClockSpeed; rated = [int]$_.Speed } })
$disks = @(foreach ($d in ($Drives -split ',')) {
  if (-not $d) { continue }
  $ld = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$d'"
  $o = @{ drive = $d; driveType = [int]$ld.DriveType; fs = [string]$ld.FileSystem; size = [double]$ld.Size; free = [double]$ld.FreeSpace }
  $part = Get-Partition -DriveLetter $d.TrimEnd(':')
  if ($part) {
    $disk = Get-Disk -Number $part.DiskNumber
    $pd = Get-PhysicalDisk | Where-Object { $_.DeviceId -eq [string]$part.DiskNumber }
    $o.bus = [string]$disk.BusType; $o.model = [string]$disk.FriendlyName; $o.media = [string]$pd.MediaType
  }
  $o
})
@{
  cpu = @($p | ForEach-Object { @{ name = [string]$_.Name; maker = [string]$_.Manufacturer; cores = [int]$_.NumberOfCores; threads = [int]$_.NumberOfLogicalProcessors; maxMHz = [int]$_.MaxClockSpeed; vfw = $_.VirtualizationFirmwareEnabled } })
  hv = [bool]$cs.HypervisorPresent; maker = [string]$cs.Manufacturer; model = [string]$cs.Model
  build = [int][Environment]::OSVersion.Version.Build
  dg = @($dg.AvailableSecurityProperties)
  pf = $pf
  mem = $mem; disks = $disks
} | ConvertTo-Json -Depth 5 -Compress
`;

// PowerShell 7 (.NET Core) has the CPU's own feature bits; Windows PowerShell 5 doesn't, and nothing gets compiled.
const CPUID_SCRIPT = String.raw`
$x = [System.Runtime.Intrinsics.X86.X86Base]
$a = $x::CpuId(1, 0); $b = $x::CpuId(7, 0); $c = $x::CpuId(7, 1)
$avx512 = $false; try { $avx512 = [bool][System.Runtime.Intrinsics.X86.Avx512F]::IsSupported } catch {}
@{ l1ecx = $a.Item3; l7ebx = $b.Item2; l7ecx = $b.Item3; l7edx = $b.Item4; l71eax = $c.Item1;
   avx = [bool][System.Runtime.Intrinsics.X86.Avx]::IsSupported; avx512 = $avx512 } | ConvertTo-Json -Compress
`;

function scriptFile(dir: string, name: string, body: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  if (read(f) !== body) fs.writeFileSync(f, body);
  return f;
}

/** PowerShell 7 installs to try: for all users, then this user's (a Store install is an alias existsSync can't see). */
function pwshPaths(): string[] {
  return [
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
    ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "pwsh.exe")] : []),
  ];
}

/** IsProcessorFeaturePresent numbers (winnt.h PF_*) -> Maison's names. */
const PF: Record<string, string[]> = { "38": ["sse4_2"], "39": ["avx"], "40": ["avx2"], "41": ["avx512f"], "30": ["aes", "sha2"], "31": ["crc32"], "34": ["lse"], "43": ["dotprod"] };

/** Windows CIM JSON (WIN_SCRIPT's output) -> CPU (without features), virtualization, memory and the drives' kinds. */
export function parseWindows(j: any, cpuid?: any): { cpu: Hardware["cpu"]; virt: Hardware["virt"]; memory: Omit<Hardware["memory"], "totalMB">; drives: Record<string, Omit<DiskInfo, "roles" | "path">> } {
  const cpus: any[] = Array.isArray(j.cpu) ? j.cpu : [j.cpu].filter(Boolean);
  const c0 = cpus[0] ?? {};
  const vendor = /Intel/i.test(c0.maker) ? "intel" : /AMD/i.test(c0.maker) ? "amd" : /ARM|Qualcomm/i.test(c0.maker) ? "arm" : String(c0.maker ?? "unknown").toLowerCase();
  const pf = Object.entries(j.pf ?? {}).filter(([, v]) => v === true).flatMap(([k]) => PF[k] ?? []);
  const features = cpuid ? featuresFromCpuid(cpuid, { avx: !!cpuid.avx, avx512: !!cpuid.avx512 }) : [...new Set(pf)].sort();
  const partial = !cpuid && Object.keys(j.pf ?? {}).length > 0;
  const vm = /virtual machine|vmware|virtualbox|kvm|qemu|parallels|xen|hvm domu/i.test(`${j.maker} ${j.model}`);
  const hv = !!j.hv;
  const mem: any[] = Array.isArray(j.mem) ? j.mem : [j.mem].filter(Boolean);
  const dg: number[] = Array.isArray(j.dg) ? j.dg : [];
  const drives: Record<string, Omit<DiskInfo, "roles" | "path">> = {};
  for (const d of Array.isArray(j.disks) ? j.disks : [j.disks].filter(Boolean)) {
    const base = { volume: d.drive + "\\", ...(d.fs ? { fs: d.fs } : {}), ...(d.size ? { sizeGB: Math.round(d.size / 1e9) } : {}), ...(d.free ? { freeGB: Math.round(d.free / 1e9) } : {}) };
    const model = d.model || undefined;
    const media = String(d.media ?? "");
    const solid = media === "SSD" ? true : media === "HDD" ? false : undefined;
    const extra = { ...(d.bus ? { bus: d.bus } : {}), ...(model ? { model } : {}), ...(solid !== undefined ? { solidState: solid } : {}) };
    let kind: DiskKind;
    if (d.driveType === 4) kind = "network";
    else if (/^NVMe$/i.test(d.bus)) kind = "nvme";
    else if (/^USB$/i.test(d.bus)) kind = "usb";
    else if (/Virtual|File Backed/i.test(d.bus)) kind = "virtual";
    else if (/iSCSI/i.test(d.bus)) kind = "network";
    else kind = solid === true ? "ssd" : solid === false ? "hdd" : "unknown";
    drives[String(d.drive).toUpperCase()] = { ...base, kind, ...extra, ...(kind === "nvme" ? { solidState: true } : {}) };
  }
  return {
    cpu: {
      vendor,
      model: String(c0.name ?? "").trim(),
      cores: cpus.reduce((a, c) => a + (c.cores || 0), 0) || undefined,
      threads: cpus.reduce((a, c) => a + (c.threads || 0), 0) || undefined,
      ...(c0.maxMHz ? { baseMHz: c0.maxMHz } : {}),
      features,
      ...(cpuid ? {} : partial ? { featuresUnknown: "only SSE4.2, AVX, AVX2 and AVX-512F checked; PowerShell 7 for all users reads the rest" } : { featuresUnknown: "couldn't read the CPU's feature bits" }),
    },
    virt: {
      // With Hyper-V running, Windows reports the firmware flags as false: the hypervisor itself proves they're on.
      hw: hv || c0.vfw === true,
      hyperv: hv,
      // VT-d / AMD-Vi: Device Guard's "DMA protection" (3) needs the IOMMU; absent otherwise (unknown, not false).
      ...(dg.includes(3) ? { iommu: true } : {}),
      // Hyper-V runs nested guests on Intel VT-x and AMD-V from Windows 11 / Server 2022.
      ...(hv && !vm && (vendor === "intel" || vendor === "amd") ? { nested: (j.build ?? 0) >= 22000 } : {}),
      ...(hv ? { hypervisor: "hyper-v" } : {}),
      vm,
      wsl: false,
    },
    memory: {
      ...(SMBIOS_MEM[mem[0]?.type] ? { type: SMBIOS_MEM[mem[0].type] } : {}),
      ...(mem[0]?.speed || mem[0]?.rated ? { speedMTs: mem[0].speed || mem[0].rated } : {}),
      ...(mem.length ? { modules: mem.length } : {}),
    },
    drives,
  };
}

// ---------------------------------------------------------------- memory (macOS)

/** `system_profiler SPMemoryDataType -json` -> type, speed, modules (never serial numbers). */
export function parseMacMemory(j: any): Omit<Hardware["memory"], "totalMB"> {
  const top = j?.SPMemoryDataType?.[0];
  if (!top) return {};
  const items: any[] = (top._items ?? []).filter((i: any) => i.dimm_size && !/empty/i.test(i.dimm_size));
  const type = top.dimm_type ?? items[0]?.dimm_type;
  const speed = Number(String(items[0]?.dimm_speed ?? top.dimm_speed ?? "").match(/\d+/)?.[0]);
  return { ...(type && !/empty/i.test(type) ? { type } : {}), ...(speed ? { speedMTs: speed } : {}), ...(items.length ? { modules: items.length } : {}) };
}

// ---------------------------------------------------------------- all together

export type ReadOpts = {
  data: string;
  work: string;
  /** Where to keep the Windows scripts. */
  scratch: string;
};

/** Read everything but disk speed. Never throws: a part it can't read is left out or "unknown". */
export async function readHardware(o: ReadOpts): Promise<Hardware> {
  const roots = o.data === o.work ? [{ p: o.data, roles: ["data", "work"] as const }] : [{ p: o.data, roles: ["data"] as const }, { p: o.work, roles: ["work"] as const }];
  const totalMB = Math.round(os.totalmem() / 1048576);
  let cpu: Hardware["cpu"] = { vendor: "unknown", model: os.cpus()[0]?.model?.trim() ?? "", threads: os.cpus().length, features: [] };
  let virt: Hardware["virt"] = {};
  let memory: Hardware["memory"] = { totalMB };
  let disks: DiskInfo[] = [];
  const sizes = (p: string) => {
    try {
      const s = fs.statfsSync(p);
      return { sizeGB: Math.round((s.blocks * s.bsize) / 1e9), freeGB: Math.round((s.bavail * s.bsize) / 1e9) };
    } catch {
      return {};
    }
  };
  try {
    if (process.platform === "linux") {
      const ci = parseCpuinfo(read("/proc/cpuinfo") ?? "");
      cpu = { ...ci.cpu, model: ci.cpu.model || cpu.model };
      const khz = (f: string) => Number(read(`/sys/devices/system/cpu/cpu0/cpufreq/${f}`)) || undefined;
      const base = khz("base_frequency");
      const max = khz("cpuinfo_max_freq");
      if (base) cpu.baseMHz = Math.round(base / 1000);
      if (max) cpu.boostMHz = Math.round(max / 1000);
      const osrel = read("/proc/sys/kernel/osrelease") ?? "";
      const wsl = /microsoft/i.test(osrel) || !!process.env.WSL_DISTRO_NAME;
      const dv = await run("systemd-detect-virt", [], 5000);
      const detected = dv.out.trim();
      const hyper = ci.flags.has("hypervisor");
      const nested = ["kvm_intel", "kvm_amd"].map((m) => read(`/sys/module/${m}/parameters/nested`)?.trim()).find((v) => v !== undefined);
      let iommu: boolean | undefined;
      try {
        iommu = fs.readdirSync("/sys/class/iommu").length > 0;
      } catch {
        iommu = undefined;
      }
      let kvm = false;
      if (fs.existsSync("/dev/kvm")) {
        try {
          fs.accessSync("/dev/kvm", fs.constants.R_OK | fs.constants.W_OK);
          kvm = true;
        } catch {}
      }
      virt = {
        hw: ci.flags.has("vmx") || ci.flags.has("svm"),
        ...(iommu !== undefined ? { iommu } : {}),
        ...(nested !== undefined ? { nested: /^(y|1)$/i.test(nested) } : {}),
        kvm,
        vm: hyper || wsl,
        wsl,
        ...(wsl ? { hypervisor: "wsl" } : dv.code === 0 && detected && detected !== "none" ? { hypervisor: detected } : hyper ? { hypervisor: "vm" } : {}),
      };
      disks = roots.map((r) => ({ roles: [...r.roles], path: r.p, ...linuxDisk(r.p), ...sizes(r.p) }));
    } else if (process.platform === "darwin") {
      const sc = await run("sysctl", ["-a"]);
      const major = Number(os.release().split(".")[0]) - 9; // Darwin 24 = macOS 15
      const mac = parseMacSysctl(sc.out, major >= 11 ? major : 0);
      cpu = mac.cpu;
      virt = mac.virt;
      const sp = await run("system_profiler", ["SPMemoryDataType", "-json"], 30_000);
      try {
        memory = { totalMB, ...parseMacMemory(JSON.parse(sp.out)) };
      } catch {}
      disks = [];
      for (const r of roots) disks.push({ roles: [...r.roles], path: r.p, ...(await macDisk(r.p)), ...sizes(r.p) });
    } else if (process.platform === "win32") {
      const drives = [...new Set(roots.map((r) => path.parse(path.resolve(r.p)).root.replace(/\\$/, "").toUpperCase()))].filter((d) => /^[A-Z]:$/.test(d));
      const ps = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const r = await run(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptFile(o.scratch, "hardware.ps1", WIN_SCRIPT), "-Drives", drives.join(",")], 60_000);
      let cpuid: any;
      for (const pw of pwshPaths()) {
        const c = await run(pw, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptFile(o.scratch, "cpuid.ps1", CPUID_SCRIPT)], 30_000);
        try {
          cpuid = JSON.parse(c.out);
          break;
        } catch {}
      }
      const w = parseWindows(JSON.parse(r.out), cpuid);
      cpu = w.cpu;
      virt = w.virt;
      memory = { totalMB, ...w.memory };
      disks = roots.map((x) => {
        const root = path.parse(path.resolve(x.p)).root;
        const unc = root.startsWith("\\\\");
        const d = unc ? { kind: "network" as const, volume: root } : (w.drives[root.replace(/\\$/, "").toUpperCase()] ?? { kind: "unknown" as const });
        return { roles: [...x.roles], path: x.p, ...sizes(x.p), ...d };
      });
    }
  } catch {
    // Whatever was read so far stands.
  }
  // One entry per volume: the data and work folders on one disk share it.
  const merged: DiskInfo[] = [];
  for (const d of disks) {
    const same = merged.find((m) => m.volume && m.volume === d.volume);
    if (same) same.roles = [...new Set([...same.roles, ...d.roles])];
    else merged.push(d);
  }
  // GPUs, every vendor.
  const g = await readGpus(path.join(o.scratch, "gpus")).catch((e) => ({ gpus: [], unknown: `could not read them: ${String(e?.message ?? e).slice(0, 150)}` }));
  return { cpu, virt, disks: merged, memory, gpus: g.gpus, ...(g.unknown ? { gpusUnknown: g.unknown } : {}), readAt: new Date().toISOString() };
}

// ---------------------------------------------------------------- disk speed

// Sequential write (1 MB blocks, flushed to the device), sequential read and random 4 KB reads, past the file
// cache: macOS F_NOCACHE (and no read-ahead), Linux posix_fadvise(DONTNEED) then RANDOM (a plain syscall, no root).
const PERL = String.raw`
use strict; use warnings; use Time::HiRes qw(time); use Fcntl qw(O_RDONLY O_WRONLY O_CREAT O_TRUNC); use IO::Handle;
my ($file, $mb, $cap, $rsecs) = @ARGV;
my $mac = $^O eq 'darwin';
my $arch = $mac ? '' : (POSIX::uname())[4]; use POSIX ();
my %nr = (x86_64 => 221, aarch64 => 223);
sub adv { my ($fh, $a) = @_; return 1 if $mac; my $n = $nr{$arch}; return 0 unless $n; return syscall($n, fileno($fh), 0, 0, $a) == 0; }
my $bs = 1 << 20; my $buf = ''; $buf .= pack('N', int(rand(4294967296))) for 1 .. $bs / 4;
sysopen(my $w, $file, O_WRONLY | O_CREAT | O_TRUNC, 0600) or die "open: $!";
fcntl($w, 48, 1) if $mac;
my $seg = 32; my (@ws, @rs);
sub flush { my $fh = shift; if ($mac) { fcntl($fh, 51, 0) or $fh->sync } else { $fh->sync } }
# A first, untimed pass allocates the file: the timed pass overwrites it, so a file system (or a growing virtual
# disk) allocating space doesn't count as the disk's speed.
my $pre = time; my $m = 0;
while ($m < $mb) { (syswrite($w, $buf) // -1) == $bs or die "write: $!"; $m++; last if time - $pre > $cap; }
flush($w); sysseek($w, 0, 0); $mb = $m;
my $t0 = time; my $ts = $t0; my $n = 0;
while ($n < $mb) { (syswrite($w, $buf) // -1) == $bs or die "write: $!"; $n++;
  if ($n % $seg == 0) { flush($w); my $t = time; push @ws, $t - $ts; $ts = $t; }
  last if time - $t0 > $cap; }
flush($w);
my $tw = time - $t0;
my $dropped = adv($w, 4) ? 1 : 0; close $w;
sysopen(my $r, $file, O_RDONLY) or die "open: $!";
if ($mac) { fcntl($r, 48, 1) } else { $dropped = adv($r, 4) ? 1 : 0 }
$t0 = time; $ts = $t0; my $got = 0; my $rb;
while (1) { my $k = sysread($r, $rb, $bs); last unless $k; $got += $k;
  if ($got % ($seg * $bs) == 0) { my $t = time; push @rs, $t - $ts; $ts = $t; }
  last if time - $t0 > $cap; }
my $tr = time - $t0;
sub med { my @a = sort { $a <=> $b } @_; return @a ? $a[int($#a / 2)] : 0; }
if ($mac) { fcntl($r, 45, 0) } else { adv($r, 4); adv($r, 1) }
my $blocks = int($n * $bs / 4096); my $c = 0; my %seen; $t0 = time;
while (time - $t0 < $rsecs && $c < $blocks / 2) { my $b = int(rand($blocks)); next if $seen{$b}++; sysseek($r, $b * 4096, 0); (sysread($r, $rb, 4096) // -1) == 4096 or die "read: $!"; $c++; }
my $trr = time - $t0;
close $r; unlink $file;
printf "{\"writeMB\":%d,\"writeS\":%.5f,\"readMB\":%.3f,\"readS\":%.5f,\"segMB\":%d,\"writeSeg\":%.5f,\"readSeg\":%.5f,\"rand\":%d,\"randS\":%.5f,\"bypassed\":%d}\n", $n, $tw, $got / $bs, $tr, $seg, med(@ws), med(@rs), $c, $trr, ($mac || $dropped) ? 1 : 0;
`;

// Windows: unbuffered I/O (FILE_FLAG_NO_BUFFERING, write-through) from Windows PowerShell; the buffer is pinned and
// used from a sector-aligned offset, as unbuffered I/O requires.
const PS_SPEED = String.raw`
param([string]$File, [int]$MB, [double]$Cap, [double]$RandSecs)
$ErrorActionPreference = 'Stop'
$bs = 1MB; $sector = 4096
$raw = New-Object byte[] ($bs + $sector); (New-Object Random).NextBytes($raw)
$h = [Runtime.InteropServices.GCHandle]::Alloc($raw, 'Pinned')
try {
  $off = [int](($sector - ($h.AddrOfPinnedObject().ToInt64() % $sector)) % $sector)
  $nobuf = [IO.FileOptions]0x20000000
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $fs = New-Object IO.FileStream($File, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, ($nobuf -bor [IO.FileOptions]::WriteThrough))
  $seg = 32; $ws = New-Object 'System.Collections.Generic.List[double]'; $rs = New-Object 'System.Collections.Generic.List[double]'; $ts = 0.0
  # A first, untimed pass allocates the file: the timed pass overwrites it.
  $m = 0; while ($m -lt $MB) { $fs.Write($raw, $off, $bs); $m++; if ($sw.Elapsed.TotalSeconds -gt $Cap) { break } }
  $fs.Position = 0; $MB = $m; $sw.Restart()
  $n = 0; while ($n -lt $MB) { $fs.Write($raw, $off, $bs); $n++; if ($n % $seg -eq 0) { $t = $sw.Elapsed.TotalSeconds; $ws.Add($t - $ts); $ts = $t }; if ($sw.Elapsed.TotalSeconds -gt $Cap) { break } }
  $fs.Dispose(); $tw = $sw.Elapsed.TotalSeconds
  $fs = New-Object IO.FileStream($File, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None, 4096, $nobuf)
  $sw.Restart(); $got = 0; $ts = 0.0
  while ($true) { $k = $fs.Read($raw, $off, $bs); if ($k -le 0) { break }; $got += $k; if ($got % ($seg * $bs) -eq 0) { $t = $sw.Elapsed.TotalSeconds; $rs.Add($t - $ts); $ts = $t }; if ($sw.Elapsed.TotalSeconds -gt $Cap) { break } }
  $tr = $sw.Elapsed.TotalSeconds
  function med($l) { if ($l.Count -eq 0) { return 0.0 }; $a = $l.ToArray(); [Array]::Sort($a); return $a[[int][Math]::Floor(($a.Length - 1) / 2)] }
  $blocks = [int64]($n * $bs / $sector); $rnd = New-Object Random; $seen = New-Object 'System.Collections.Generic.HashSet[long]'; $c = 0
  $sw.Restart()
  while ($sw.Elapsed.TotalSeconds -lt $RandSecs -and $c -lt ($blocks / 2)) {
    $b = [int64]($rnd.NextDouble() * $blocks); if (-not $seen.Add($b)) { continue }
    $fs.Position = $b * $sector; [void]$fs.Read($raw, $off, $sector); $c++
  }
  $trr = $sw.Elapsed.TotalSeconds; $fs.Dispose()
  $ic = [Globalization.CultureInfo]::InvariantCulture
  '{{"writeMB":{0},"writeS":{1},"readMB":{2},"readS":{3},"segMB":{4},"writeSeg":{5},"readSeg":{6},"rand":{7},"randS":{8},"bypassed":1}}' -f $n, $tw.ToString($ic), ($got / $bs).ToString($ic), $tr.ToString($ic), $seg, (med $ws).ToString($ic), (med $rs).ToString($ic), $c, $trr.ToString($ic)
} finally { $h.Free(); Remove-Item -Force $File -ErrorAction SilentlyContinue }
`;

export type SpeedOpts = { sizeMB?: number; capSec?: number; randSec?: number; scratch: string };

/** A few seconds of sequential write/read and random 4 KB reads in `dir`, past the OS's file cache. */
export async function measureDisk(dir: string, o: SpeedOpts): Promise<DiskSpeed> {
  const sizeMB = o.sizeMB ?? 256;
  const cap = String(o.capSec ?? 3);
  const rs = String(o.randSec ?? 1.5);
  const file = path.join(dir, `.maison-diskspeed-${process.pid}`);
  let r: Out;
  try {
    if (process.platform === "win32") {
      const ps = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      r = await run(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptFile(o.scratch, "diskspeed.ps1", PS_SPEED), "-File", file, "-MB", String(sizeMB), "-Cap", cap, "-RandSecs", rs], 60_000);
    } else {
      r = await run("perl", ["-e", PERL, file, String(sizeMB), cap, rs], 60_000);
    }
  } finally {
    fs.rmSync(file, { force: true });
  }
  let j: any;
  try {
    j = JSON.parse(r.out.trim().split("\n").pop() ?? "");
  } catch {
    throw new Error(`disk speed: ${r.out.trim().slice(0, 200) || `exit ${r.code}`}`);
  }
  if (!j.bypassed) throw new Error("disk speed: couldn't read past the file cache here");
  if (!(j.writeS > 0 && j.readS > 0 && j.readMB > 0)) throw new Error(`disk speed: nothing measured (${r.out.trim().slice(0, 120)})`);
  // The median 32 MB segment, so one stall (a file system extending the file, a drive flushing its cache) doesn't
  // swing the figure; the whole run when it was too short to have segments.
  return {
    seqWriteMBps: Math.round(j.writeSeg > 0 ? j.segMB / j.writeSeg : j.writeMB / j.writeS),
    seqReadMBps: Math.round(j.readSeg > 0 ? j.segMB / j.readSeg : j.readMB / j.readS),
    ...(j.rand > 0 && j.randS > 0 ? { rand4kReadIops: Math.round(j.rand / j.randS) } : {}),
    measuredAt: new Date().toISOString(),
    sizeMB: j.writeMB,
  };
}

// ---------------------------------------------------------------- the worker's view

const DISK_SPEED_MAX_AGE_MS = 7 * 24 * 3600_000;

/**
 * The hardware a running worker reports: read at start; each disk's speed from its last measurement (kept in
 * <home>/hardware.json) until it is measured again, which happens only while no job runs (measure).
 */
export class HardwareState {
  private dirty = false;
  private measuring = false;
  /** Undefined until the first read finishes (a few seconds on Windows): the worker doesn't wait for it. */
  hardware: Hardware | undefined;
  private constructor(
    private o: Omit<ReadOpts, "scratch"> & {
      home: string;
      /** Why this machine isn't to be timed now (labels only), or undefined. */
      noMeasure: () => string | undefined;
      /** A job runs. */
      busy: () => boolean;
      log: (l: string) => void;
      /** Something changed that the coordinator should hear (a heartbeat). */
      changed: () => void;
    },
  ) {}

  private begun = false;

  static start(o: Omit<ReadOpts, "scratch"> & { home: string; noMeasure: () => string | undefined; busy: () => boolean; log: (l: string) => void; changed: () => void }) {
    return new HardwareState(o);
  }

  /** Read in the background (once); the coordinator hears the result in the next heartbeat (changed). */
  begin() {
    if (this.begun) return;
    this.begun = true;
    const o = this.o;
    const h = this;
    void readHardware({ ...o, scratch: path.join(o.home, "hw") }).then((hw) => {
      const saved = h.saved();
      for (const d of hw.disks) {
        const sp = saved[d.path];
        if (sp && (!sp.kind || sp.kind === d.kind)) {
          const { kind: _k, ...speed } = sp;
          d.speed = speed;
        } else d.unmeasured = o.noMeasure() ?? "not measured yet";
      }
      h.hardware = hw;
      h.dirty = true;
      o.log(`hardware: ${hardwareShort(hw)}; ${hw.disks.map((d) => `${d.roles.join("+")}: ${diskLine(d)}`).join("; ")}`);
      o.changed();
    });
    return h;
  }

  private get file() {
    return path.join(this.o.home, "hardware.json");
  }

  private saved(): Record<string, DiskSpeed & { kind?: string }> {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")).speeds ?? {};
    } catch {
      return {};
    }
  }

  /** A disk has no measured speed yet. */
  unmeasured(): boolean {
    return !!this.hardware?.disks.some((d) => !d.speed);
  }

  /** True once after a change, for the next heartbeat to carry the hardware. */
  takeChange(): boolean {
    const d = this.dirty;
    this.dirty = false;
    return d;
  }

  /** Measure the disks whose speed is missing or a week old (all of them with force), while no job runs. */
  async measure(reason: string, force = false): Promise<void> {
    if (!this.hardware) return;
    const why = this.o.noMeasure();
    if (why) {
      if (this.hardware!.disks.some((d) => !d.speed && d.unmeasured !== why)) {
        for (const d of this.hardware!.disks) if (!d.speed) d.unmeasured = why;
        this.dirty = true;
        this.o.changed();
      }
      return;
    }
    if (this.measuring || this.o.busy()) return;
    const todo = this.hardware!.disks.filter((d) => force || !d.speed || Date.now() - Date.parse(d.speed.measuredAt) > DISK_SPEED_MAX_AGE_MS);
    if (!todo.length) return;
    this.measuring = true;
    try {
      for (const d of todo) {
        if (this.o.busy()) return; // a job started: again when idle
        try {
          const sp = await measureDisk(d.path, { scratch: path.join(this.o.home, "hw") });
          if (this.o.busy()) return; // the job's own I/O was in it
          d.speed = sp;
          delete d.unmeasured;
          const all = this.saved();
          all[d.path] = { ...sp, kind: d.kind };
          fs.writeFileSync(this.file, JSON.stringify({ speeds: all }, null, 2));
          this.o.log(`disk speed (${reason}): ${d.roles.join("+")} ${d.path}: ${diskLine(d)}`);
        } catch (e: any) {
          d.unmeasured = String(e.message).slice(0, 200);
          this.o.log(`disk speed (${reason}) failed for ${d.path}: ${e.message}`);
        }
        this.dirty = true;
      }
    } finally {
      this.measuring = false;
      if (this.dirty) this.o.changed();
    }
  }
}
