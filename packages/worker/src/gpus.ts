// GPUs of every vendor: NVIDIA, AMD, Intel (integrated and Arc), Apple, whatever Windows lists. Read in two
// halves so tests and contributors can replay a machine:
//   collectGpuRaw: everything read on this machine, as is (sysfs files, command outputs, which libraries exist);
//   parseGpus: that bundle -> GpuInfo[], with no I/O.
// `maison gpus --raw` (or `maison-worker gpus --raw`) prints the bundle; docs/gpus.md asks owners of hardware we lack to send theirs.
// Tools used where installed, never required: nvidia-smi, amd-smi / rocm-smi / rocminfo, xpu-smi, vulkaninfo,
// clinfo, system_profiler, and on Windows a Windows PowerShell script reading CIM and the display class's registry
// keys. Nothing is compiled. Nothing identifying is kept: no serial numbers, UUIDs or bus addresses.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chipLacks, gpuApisLine, gpuLine, type GpuApi, type GpuInfo, type GpuVendor } from "@maison/shared";
import { filesStamp, keptLabel, keptOr, keyOf, type KeptResults } from "@maison/shared/kept";

export type CmdOut = { code: number; out: string };
export type GpuRaw = {
  /** Bundle format; raise when a field changes meaning. */
  v: 1;
  platform: "linux" | "darwin" | "win32";
  ramMB: number;
  wsl?: boolean;
  /** Linux: file path -> contents (sysfs values, ICD manifests, ROCm's version file). */
  files?: Record<string, string>;
  /** Paths that exist (libraries, devices). */
  exists?: string[];
  /** Command name -> output: nvidia-smi, nvidia-smi-header, vulkaninfo, clinfo, amd-smi, rocm-smi, rocminfo, xpu-smi, lspci, system_profiler, windows. */
  cmds?: Record<string, CmdOut>;
};

// ------------------------------------------------------------------------------------------------ collecting

const run = (file: string, args: string[], timeoutMs = 20_000): Promise<CmdOut> =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof (err as any).code === "number" ? (err as any).code : -1) : 0, out: err && !stdout ? `${stderr || err.message}`.slice(0, 2000) : String(stdout) }),
    );
  });

const readF = (f: string) => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return undefined;
  }
};

/** The first of these programs that exists: on PATH (by name), or at a full path. */
function which(names: string[]): string | undefined {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".exe"] : [""];
  for (const n of names) {
    if (path.isAbsolute(n)) {
      if (fs.existsSync(n)) return n;
      continue;
    }
    for (const d of dirs) for (const e of exts) if (fs.existsSync(path.join(d, n + e))) return path.join(d, n + e);
  }
  return undefined;
}

/** nvidia-smi: on PATH, inside WSL (the host driver's copy), or where Windows drivers put it. */
export function nvidiaSmi(): string | undefined {
  // Said outright (tests; a machine with it elsewhere): that one only. A path that isn't there means "none here".
  if (process.env.MAISON_NVIDIA_SMI) return which([process.env.MAISON_NVIDIA_SMI]);
  return which([
    "nvidia-smi",
    "/usr/lib/wsl/lib/nvidia-smi",
    ...(process.platform === "win32" ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "nvidia-smi.exe"), path.join(process.env.ProgramFiles ?? "C:\\Program Files", "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe")] : []),
  ]);
}

const NV_QUERY = "index,name,memory.total,driver_version,pci.device_id,compute_cap";

async function nvidiaCmds(cmds: Record<string, CmdOut>) {
  const smi = nvidiaSmi();
  if (!smi) return;
  let q = await run(smi, [`--query-gpu=${NV_QUERY}`, "--format=csv,noheader,nounits"]);
  // Drivers before 510 don't know compute_cap.
  if (q.code !== 0 && /compute_cap/.test(q.out)) q = await run(smi, [`--query-gpu=${NV_QUERY.replace(",compute_cap", "")}`, "--format=csv,noheader,nounits"]);
  cmds["nvidia-smi"] = q;
  const h = await run(smi, []);
  cmds["nvidia-smi-header"] = { code: h.code, out: h.out.split(/\r?\n/).slice(0, 4).join("\n") };
}

/** Commands any OS may have: Vulkan and OpenCL listings, vendor tools. */
async function commonCmds(cmds: Record<string, CmdOut>) {
  const vk = which(["vulkaninfo"]);
  if (vk) cmds.vulkaninfo = await run(vk, ["--summary"], 30_000);
  const cl = which(["clinfo"]);
  if (cl) cmds.clinfo = await run(cl, ["-l"]);
  const amd = which(["amd-smi"]);
  if (amd) cmds["amd-smi"] = await run(amd, ["static", "--json"], 30_000);
  else {
    const rs = which(["rocm-smi", "/opt/rocm/bin/rocm-smi"]);
    if (rs) cmds["rocm-smi"] = await run(rs, ["--showproductname", "--showmeminfo", "vram", "--showdriverversion", "--json"], 30_000);
  }
  const ri = which(["rocminfo", "/opt/rocm/bin/rocminfo"]);
  if (ri) cmds.rocminfo = await run(ri, [], 30_000);
  const xpu = which(["xpu-smi"]);
  if (xpu) cmds["xpu-smi"] = await run(xpu, ["discovery", "-j"], 30_000);
}

/** Linux libraries and devices whose presence says an interface or engine is installed. */
const LINUX_LIB_DIRS = ["/usr/lib/x86_64-linux-gnu", "/usr/lib/aarch64-linux-gnu", "/usr/lib64", "/usr/lib", "/usr/lib/wsl/lib", "/opt/rocm/lib"];
const LINUX_LIBS = [
  "libcuda.so.1", "libnvidia-encode.so.1", "libnvcuvid.so.1", "libze_loader.so.1", "libze_intel_gpu.so.1", "libvpl.so.2", "libmfx-gen.so.1.2",
  "libamfrt64.so.1", "libamdhip64.so", "libd3d12.so", "libdxcore.so", "libva.so.2",
  "dri/iHD_drv_video.so", "dri/radeonsi_drv_video.so", "dri/nvidia_drv_video.so",
];
const ICD_DIRS = ["/usr/share/vulkan/icd.d", "/etc/vulkan/icd.d"];

async function collectLinux(raw: GpuRaw) {
  const files: Record<string, string> = (raw.files = {});
  const exists: string[] = (raw.exists = []);
  const cmds: Record<string, CmdOut> = (raw.cmds = {});
  const put = (f: string) => {
    const v = readF(f);
    if (v !== undefined) files[f] = v.length > 4000 ? v.slice(0, 4000) : v;
  };
  let cards: string[] = [];
  try {
    cards = fs.readdirSync("/sys/class/drm").filter((n) => /^card\d+$/.test(n));
  } catch {}
  for (const c of cards) {
    const d = `/sys/class/drm/${c}/device`;
    for (const f of ["vendor", "device", "class", "boot_vga", "uevent", "mem_info_vram_total", "mem_info_vis_vram_total", "product_name"]) put(`${d}/${f}`);
    // Intel discrete (i915: local memory; xe: per tile).
    for (const f of ["lmem_total_bytes"]) put(`/sys/class/drm/${c}/${f}`);
    put(`${d}/tile0/vram0/size`);
    try {
      for (const t of fs.readdirSync(d).filter((n) => /^tile\d+$/.test(n))) put(`${d}/${t}/physical_vram_size_bytes`);
    } catch {}
  }
  for (const dir of LINUX_LIB_DIRS) for (const l of LINUX_LIBS) if (fs.existsSync(`${dir}/${l}`)) exists.push(`${dir}/${l}`);
  for (const p of ["/dev/dxg", "/dev/kfd", "/opt/rocm"]) if (fs.existsSync(p)) exists.push(p);
  put("/opt/rocm/.info/version");
  for (const dir of ICD_DIRS)
    try {
      for (const n of fs.readdirSync(dir)) if (n.endsWith(".json")) put(`${dir}/${n}`);
    } catch {}
  try {
    for (const n of fs.readdirSync("/etc/OpenCL/vendors")) files[`/etc/OpenCL/vendors/${n}`] = readF(`/etc/OpenCL/vendors/${n}`) ?? "";
  } catch {}
  // Names for the PCI ids found, from the system's PCI database (only the lines needed).
  const ids = new Set(Object.entries(files).filter(([f]) => /\/device\/(vendor|device)$/.test(f)).map(([f, v]) => `${f.split("/")[4]}:${v.trim()}`));
  const pciIds = ["/usr/share/hwdata/pci.ids", "/usr/share/misc/pci.ids", "/usr/share/pci.ids"].map(readF).find(Boolean);
  if (pciIds && ids.size) {
    const want = new Map<string, string>();
    for (const c of cards) {
      const v = files[`/sys/class/drm/${c}/device/vendor`]?.trim().replace(/^0x/, "");
      const dv = files[`/sys/class/drm/${c}/device/device`]?.trim().replace(/^0x/, "");
      if (v && dv) want.set(`${v}:${dv}`, "");
    }
    files["pci.ids"] = pciIdsLines(pciIds, [...want.keys()]);
  }
  await nvidiaCmds(cmds);
  await commonCmds(cmds);
}

/** Just the vendor and device lines of pci.ids for these "vvvv:dddd" ids. */
export function pciIdsLines(db: string, ids: string[]): string {
  const out: string[] = [];
  let vendor = "";
  let vendorLine = "";
  const want = new Set(ids.map((x) => x.toLowerCase()));
  const vendors = new Set([...want].map((x) => x.split(":")[0]));
  for (const line of db.split("\n")) {
    if (/^[0-9a-f]{4} /.test(line)) {
      vendor = line.slice(0, 4);
      vendorLine = line;
      if (vendors.has(vendor)) out.push(vendorLine);
    } else if (/^\t[0-9a-f]{4} /.test(line) && want.has(`${vendor}:${line.slice(1, 5)}`)) out.push(line);
  }
  return out.join("\n");
}

async function collectMac(raw: GpuRaw) {
  const cmds: Record<string, CmdOut> = (raw.cmds = {});
  const sp = await run("system_profiler", ["SPDisplaysDataType", "-json"], 30_000);
  // Keep the GPUs' own fields only: the attached displays carry serial numbers.
  try {
    const j = JSON.parse(sp.out);
    for (const g of j.SPDisplaysDataType ?? []) delete g.spdisplays_ndrvs;
    cmds.system_profiler = { code: sp.code, out: JSON.stringify(j) };
  } catch {
    cmds.system_profiler = { code: sp.code || 1, out: sp.out.slice(0, 300) };
  }
  raw.exists = ["/System/Library/Frameworks/OpenCL.framework", "/System/Library/Frameworks/VideoToolbox.framework"].filter((p) => fs.existsSync(p));
  await commonCmds(cmds);
}

/** Windows: CIM's display adapters, the display class's registry keys (memory, driver, Vulkan/OpenCL), runtimes. */
export const WIN_GPU_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
function Num($v) { if ($v -is [byte[]]) { if ($v.Length -ge 8) { return [BitConverter]::ToUInt64($v, 0) } elseif ($v.Length -ge 4) { return [BitConverter]::ToUInt32($v, 0) } else { return $null } } elseif ($v -is [array]) { return $v[0] } else { return $v } }
$vc = @(Get-CimInstance Win32_VideoController | ForEach-Object { [ordered]@{ name = $_.Name; maker = $_.AdapterCompatibility; driver = $_.DriverVersion; pnp = ($_.PNPDeviceID -replace '\\[^\\]*$', '') } })
$base = 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}'
$keys = @(Get-ChildItem $base | Where-Object { $_.PSChildName -match '^\d{4}$' } | ForEach-Object {
  $p = Get-ItemProperty $_.PSPath
  $vk = $p.VulkanDriverName; if ($vk -is [array]) { $vk = $vk[0] }
  $vkApi = $null; if ($vk -and (Test-Path $vk)) { $vkApi = (Get-Content $vk -Raw | ConvertFrom-Json).ICD.api_version }
  $mem = Num $p.'HardwareInformation.qwMemorySize'; if (-not $mem) { $mem = Num $p.'HardwareInformation.MemorySize' }
  [ordered]@{ desc = $p.DriverDesc; match = $p.MatchingDeviceId; driver = $p.DriverVersion; mem = $mem; vk = [bool]$vk; vkApi = $vkApi; ocl = [bool]$p.OpenCLDriverName }
})
$sys = Join-Path $env:SystemRoot 'System32'
$dlls = [ordered]@{}
foreach ($d in 'DirectML.dll', 'd3d12.dll', 'nvcuda.dll', 'nvEncodeAPI64.dll', 'nvcuvid.dll', 'ze_loader.dll', 'ze_intel_gpu64.dll', 'libvpl.dll', 'libmfxhw64.dll', 'amfrt64.dll', 'OpenCL.dll', 'vulkan-1.dll') { $dlls[$d] = Test-Path (Join-Path $sys $d) }
$hip = @(Get-ChildItem $sys -Filter 'amdhip64*.dll' | ForEach-Object { $_.Name })
$hipSdk = @(Get-ChildItem (Join-Path $env:ProgramFiles 'AMD\ROCm') -Directory | ForEach-Object { $_.Name })
[ordered]@{ vc = $vc; keys = $keys; dlls = $dlls; hip = $hip; hipSdk = $hipSdk } | ConvertTo-Json -Depth 4 -Compress
`;

async function collectWindows(raw: GpuRaw, scratch: string) {
  const cmds: Record<string, CmdOut> = (raw.cmds = {});
  fs.mkdirSync(scratch, { recursive: true });
  const f = path.join(scratch, "gpus.ps1");
  if (readF(f) !== WIN_GPU_SCRIPT) fs.writeFileSync(f, WIN_GPU_SCRIPT);
  const ps = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  cmds.windows = await run(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", f], 60_000);
  await nvidiaCmds(cmds);
  await commonCmds(cmds);
}

/** Out of a bundle: UUIDs (vulkaninfo's device/driver UUIDs), bus addresses and serials, whatever printed them. */
export function scrubGpuRaw(raw: GpuRaw): GpuRaw {
  const clean = (s: string) =>
    s
      .replace(/^.*\b(device|driver)UUID\b.*$\r?\n?/gim, "")
      .replace(/^.*\b(PCI_SLOT_NAME|serial|Unique ID|bdf)\b.*$\r?\n?/gim, "")
      .replace(/\bGPU-[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, "GPU-<uuid>");
  const files = raw.files && Object.fromEntries(Object.entries(raw.files).map(([k, v]) => [k, /\/uevent$/.test(k) ? (v.match(/^DRIVER=.*$/m)?.[0] ?? "") : clean(v)]));
  // JSON outputs (amd-smi, rocm-smi, xpu-smi): drop identifying keys wherever they are (bus addresses, serials, ids).
  const BAD = /uuid|serial|bdf|unique id|^guid$|drm_device/i;
  const strip = (x: any): any => (Array.isArray(x) ? x.map(strip) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => !BAD.test(k)).map(([k, v]) => [k, strip(v)])) : x);
  const scrubOut = (out: string) => {
    const t = out.trim();
    if (/^[[{]/.test(t))
      try {
        return JSON.stringify(strip(JSON.parse(t)));
      } catch {}
    return clean(out);
  };
  const cmds = raw.cmds && Object.fromEntries(Object.entries(raw.cmds).map(([k, v]) => [k, { ...v, out: scrubOut(v.out) }]));
  return { ...raw, ...(files ? { files } : {}), ...(cmds ? { cmds } : {}) };
}

/** Everything this machine says about its GPUs. Never throws. */
export async function collectGpuRaw(scratch: string): Promise<GpuRaw> {
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
  const raw: GpuRaw = { v: 1, platform, ramMB: Math.round(os.totalmem() / 1048576) };
  try {
    if (platform === "linux") {
      raw.wsl = /microsoft/i.test(readF("/proc/sys/kernel/osrelease") ?? "") || !!process.env.WSL_DISTRO_NAME;
      await collectLinux(raw);
    } else if (platform === "darwin") await collectMac(raw);
    else await collectWindows(raw, scratch);
  } catch {}
  return scrubGpuRaw(raw);
}

// ------------------------------------------------------------------------------------------------ parsing

const PCI_VENDOR: Record<string, GpuVendor> = { "10de": "nvidia", "1002": "amd", "1022": "amd", "8086": "intel", "106b": "apple", "5143": "qualcomm", "17cb": "qualcomm" };
const vendorOfPci = (v: string | undefined): GpuVendor => PCI_VENDOR[(v ?? "").toLowerCase().replace(/^0x/, "")] ?? "other";
const vendorOfName = (s: string): GpuVendor =>
  /nvidia|geforce|quadro|tesla|rtx/i.test(s) ? "nvidia" : /\bamd\b|radeon|instinct|advanced micro/i.test(s) ? "amd" : /intel/i.test(s) ? "intel" : /apple/i.test(s) ? "apple" : /qualcomm|adreno/i.test(s) ? "qualcomm" : "other";

const listed = (o: Partial<GpuApi> = {}): GpuApi => ({ state: "listed", ...o });
const used = (by: string, o: Partial<GpuApi> = {}): GpuApi => ({ state: "used", by, ...o });
const num = (s: unknown) => (typeof s === "number" ? s : typeof s === "string" && /^\s*\d+(\.\d+)?\s*$/.test(s) ? Number(s) : undefined);

/** "1.4.348" from a Vulkan api_version / apiVersion ("1.3.275", "4206847 (1.3.255)"). */
const vkVersion = (s: string | undefined) => s?.match(/(\d+\.\d+\.\d+)/)?.[1];

/** NVIDIA's query: index, name, memory.total (MiB), driver, pci.device_id (0xDDDDVVVV), compute_cap. */
export function parseNvidiaSmi(out: string): { name: string; vramMB?: number; driver?: string; pci?: string; cc?: string }[] {
  const rows: ReturnType<typeof parseNvidiaSmi> = [];
  for (const line of out.split(/\r?\n/)) {
    const p = line.split(",").map((x) => x.trim());
    if (p.length < 4 || num(p[0]) === undefined) continue;
    const id = p[4]?.match(/^0x([0-9a-f]{4})([0-9a-f]{4})$/i);
    rows.push({ name: p[1], vramMB: num(p[2]), driver: p[3] || undefined, ...(id ? { pci: `${id[2].toLowerCase()}:${id[1].toLowerCase()}` } : {}), ...(p[5] && /^\d+\.\d+$/.test(p[5]) ? { cc: p[5] } : {}) });
  }
  return rows;
}

/** The CUDA version the driver supports: "CUDA Version: 13.0" (Linux) or "CUDA UMD Version: 13.5" (newer drivers). */
export const parseCudaVersion = (header: string | undefined) => header?.match(/CUDA (?:UMD )?Version:\s*(\d+\.\d+)/)?.[1];

export type VkDevice = { apiVersion?: string; vendor: string; device?: string; type?: string; name: string; driverName?: string };

/** vulkaninfo --summary's Devices section. */
export function parseVulkanSummary(out: string): VkDevice[] {
  const devs: VkDevice[] = [];
  const at = out.search(/^Devices:/m);
  if (at < 0) return devs;
  for (const block of out.slice(at).split(/^GPU\d+:/m).slice(1)) {
    const kv: Record<string, string> = {};
    for (const l of block.split(/\r?\n/)) {
      // Tab-indented as printed; some copies (from web pages) lost the indentation.
      const m = l.match(/^\s*(\w+)\s*=\s*(.+?)\s*$/);
      if (m) kv[m[1]] = m[2];
    }
    if (!kv.deviceName) continue;
    devs.push({
      apiVersion: vkVersion(kv.apiVersion),
      vendor: (kv.vendorID ?? "").toLowerCase().replace(/^0x/, "").padStart(4, "0"),
      ...(kv.deviceID ? { device: kv.deviceID.toLowerCase().replace(/^0x/, "").padStart(4, "0") } : {}),
      ...(kv.deviceType ? { type: kv.deviceType } : {}),
      name: kv.deviceName,
      ...(kv.driverName ? { driverName: kv.driverName } : {}),
    });
  }
  return devs;
}

/** clinfo -l: platform names, each with its devices' names. */
export function parseClinfoList(out: string): { platform: string; devices: string[] }[] {
  const ps: { platform: string; devices: string[] }[] = [];
  for (const l of out.split(/\r?\n/)) {
    const p = l.match(/^Platform #\d+:\s*(.+?)\s*$/);
    if (p) ps.push({ platform: p[1], devices: [] });
    const d = l.match(/Device #\d+:\s*(.+?)\s*$/);
    if (d && ps.length) ps[ps.length - 1].devices.push(d[1]);
  }
  return ps;
}

/** rocminfo: GPU agents' marketing names and gfx targets. */
export function parseRocminfo(out: string): { name: string; gfx: string }[] {
  const agents: { name: string; gfx: string }[] = [];
  for (const block of out.split(/\*{5,}\s*\r?\nAgent \d+/).slice(1)) {
    if (!/Device Type:\s*GPU/.test(block)) continue;
    const gfx = block.match(/^\s*Name:\s*(gfx\w+)/m)?.[1];
    const name = block.match(/Marketing Name:\s*(.+?)\s*$/m)?.[1];
    if (gfx) agents.push({ name: name || gfx, gfx });
  }
  return agents;
}

const asArray = (x: any): any[] => (Array.isArray(x) ? x : x && typeof x === "object" ? (Array.isArray(x.gpu_data) ? x.gpu_data : [x]) : []);
/** amd-smi's sizes: "24560 MB", { value: 24560, unit: "MB" }, or a number of MB. */
const mbOf = (v: any): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "object" && "value" in v) return mbOf(`${v.value} ${v.unit ?? "MB"}`);
  const m = String(v).match(/^\s*(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|MiB|GiB)?\s*$/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  const u = (m[2] ?? "MB").toLowerCase();
  return Math.round(u === "b" ? n / 1048576 : u === "kb" ? n / 1024 : u === "gb" || u === "gib" ? n * 1024 : n);
};

/** amd-smi static --json: one entry per GPU. */
export function parseAmdSmi(out: string): { name: string; vramMB?: number; driver?: string; pci?: string; gfx?: string; integrated?: boolean }[] {
  let j: any;
  try {
    j = JSON.parse(out);
  } catch {
    return [];
  }
  return asArray(j).map((g: any) => {
    const asic = g.asic ?? {};
    const vram = g.vram ?? {};
    const ven = String(asic.vendor_id ?? "").toLowerCase().replace(/^0x/, "");
    const dev = String(asic.device_id ?? "").toLowerCase().replace(/^0x/, "");
    const type = String(vram.type ?? vram.vram_type ?? "");
    return {
      name: String(asic.market_name ?? asic.asic_name ?? g.board?.product_name ?? "AMD GPU"),
      vramMB: mbOf(vram.size ?? vram.vram_size),
      ...(g.driver?.version ? { driver: String(g.driver.version) } : {}),
      ...(ven && dev ? { pci: `${ven.padStart(4, "0")}:${dev.padStart(4, "0")}` } : {}),
      ...(asic.target_graphics_version ? { gfx: String(asic.target_graphics_version) } : {}),
      // APUs carve their "VRAM" out of system memory: DDR/LPDDR rather than GDDR/HBM.
      ...(type ? { integrated: /^(LP)?DDR/i.test(type) } : {}),
    };
  });
}

/** rocm-smi --json: { card0: { "Card Series": ..., "VRAM Total Memory (B)": ... }, system: { "Driver version": ... } }. */
export function parseRocmSmi(out: string): { name: string; vramMB?: number; driver?: string; pci?: string; gfx?: string; integrated?: boolean }[] {
  let j: any;
  try {
    j = JSON.parse(out);
  } catch {
    return [];
  }
  const driver = j.system?.["Driver version"];
  return Object.entries(j)
    .filter(([k]) => /^card\d+$/.test(k))
    .map(([, c]: [string, any]) => ({
      name: String(c["Card Series"] ?? c["Card series"] ?? c["Card Model"] ?? "AMD GPU"),
      ...(/^0x[0-9a-f]{4}$/i.test(String(c["Card Model"] ?? "")) ? { pci: `1002:${String(c["Card Model"]).slice(2).toLowerCase()}` } : {}),
      ...(c["GFX Version"] ? { gfx: String(c["GFX Version"]) } : {}),
      ...(amdIntegratedName(String(c["Card Series"] ?? "")) ? { integrated: true } : {}),
      vramMB: num(c["VRAM Total Memory (B)"]) !== undefined ? Math.round(num(c["VRAM Total Memory (B)"])! / 1048576) : undefined,
      ...(driver ? { driver: String(driver) } : {}),
    }));
}

/** xpu-smi discovery -j: { device_list: [{ device_name, pci_device_id, vendor_name, ... }] }. */
export function parseXpuSmi(out: string): { name: string; pci?: string; vramMB?: number; driver?: string }[] {
  let j: any;
  try {
    j = JSON.parse(out);
  } catch {
    return [];
  }
  return (j.device_list ?? []).map((d: any) => {
    const dev = String(d.pci_device_id ?? "").toLowerCase().replace(/^0x/, "");
    return {
      name: String(d.device_name ?? "Intel GPU"),
      ...(dev ? { pci: `8086:${dev.padStart(4, "0")}` } : {}),
      ...(mbOf(d.memory_physical_size_byte !== undefined ? `${d.memory_physical_size_byte} B` : undefined) ? { vramMB: mbOf(`${d.memory_physical_size_byte} B`) } : {}),
      ...(d.driver_version ? { driver: String(d.driver_version) } : {}),
    };
  });
}

/** A device name from the pci.ids lines: the marketing name in brackets when there is one. */
function pciName(lines: string | undefined, pci: string): string | undefined {
  if (!lines) return undefined;
  const [v, d] = pci.split(":");
  let vendorName = "";
  let cur = "";
  for (const l of lines.split("\n")) {
    if (/^[0-9a-f]{4} /.test(l)) (cur = l.slice(0, 4)), cur === v && (vendorName = l.slice(6).trim());
    else if (cur === v && l.startsWith(`\t${d} `)) {
      const full = l.slice(7).trim();
      const br = full.match(/\[([^\]]+)\]\s*$/)?.[1];
      const short = vendorName.replace(/ Corporation$/, "").replace(/^Advanced Micro Devices, Inc\. \[AMD\/ATI\]$/, "AMD");
      return `${short} ${br ?? full}`.trim();
    }
  }
  return undefined;
}

const NV_DISCRETE_NOT = /tegra|orin|xavier|gb10\b|thor/i;

/** Intel: discrete only for Arc A/B-series desktop and laptop cards and the data-centre parts. */
const intelDiscreteName = (n: string) => /\bArc\b.*\b[AB]\d{3}|Arc Pro|Data Center GPU|Flex \d|Max \d|\bDG[12]\b/i.test(n);
/** AMD on Windows without a better source: "AMD Radeon(TM) Graphics", "Radeon 780M", "Radeon 8060S" are APUs. */
const amdIntegratedName = (n: string) =>
  /Radeon(\(TM\))? Graphics$|Radeon(\(TM\))? \d{3,4}[MS]\b|Vega \d+ Graphics|^(AMD )?(Raphael|Rembrandt|Renoir|Cezanne|Lucienne|Picasso|Raven|Phoenix|Hawk Point|Strix|Krackan|Barcelo|Mendocino|Van Gogh|Granite Ridge)\b/i.test(n);

type Draft = GpuInfo & { key: string };

/** Interfaces from Vulkan / OpenCL / ROCm listings and tools, onto each GPU. */
function applyListings(gpus: Draft[], raw: GpuRaw) {
  const cmds = raw.cmds ?? {};
  // Vulkan: vulkaninfo made an instance and saw the device: used; it ran but didn't see it: unusable.
  if (cmds.vulkaninfo) {
    const devs = cmds.vulkaninfo.code === 0 ? parseVulkanSummary(cmds.vulkaninfo.out).filter((d) => !/^(llvmpipe|lavapipe|microsoft basic|swiftshader)/i.test(d.name) && d.type !== "PHYSICAL_DEVICE_TYPE_CPU") : [];
    const taken = new Set<VkDevice>();
    for (const g of gpus) {
      const d =
        devs.find((x) => !taken.has(x) && g.pci && x.device && `${x.vendor}:${x.device}` === g.pci) ??
        devs.find((x) => !taken.has(x) && vendorOfPci(x.vendor) === g.vendor && (x.name === g.name || x.name.includes(g.name) || g.name.includes(x.name))) ??
        devs.find((x) => !taken.has(x) && vendorOfPci(x.vendor) === g.vendor);
      if (d) {
        taken.add(d);
        g.apis.vulkan = used("vulkaninfo", d.apiVersion ? { version: d.apiVersion } : {});
        if (d.type === "PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU") g.integrated = true;
        if (d.type === "PHYSICAL_DEVICE_TYPE_DISCRETE_GPU") g.integrated = false;
      } else if (g.apis.vulkan || raw.platform !== "darwin")
        g.apis.vulkan = { ...(g.apis.vulkan ?? {}), state: "unusable", why: cmds.vulkaninfo.code === 0 ? "vulkaninfo doesn't list it" : `vulkaninfo failed: ${cmds.vulkaninfo.out.trim().split(/\r?\n/).pop()?.slice(0, 120)}` };
    }
  }
  if (cmds.clinfo?.code === 0) {
    const ps = parseClinfoList(cmds.clinfo.out);
    for (const g of gpus) {
      const gpuDevs = (x: { devices: string[] }) => x.devices.filter((d) => !/\bCPU\b|^cpu-|Processor$/i.test(d));
      const norm = (s: string) => s.replace(/\((R|TM|tm)\)/g, "").replace(/\s+/g, " ").trim().toLowerCase();
      const p =
        ps.find((x) => gpuDevs(x).some((d) => norm(d) === norm(g.name) || norm(d).includes(norm(g.name)) || norm(g.name).includes(norm(d)))) ??
        ps.find((x) => gpuDevs(x).length && (vendorOfName(x.platform) === g.vendor || (g.vendor === "apple" && /apple/i.test(x.platform)) || gpuDevs(x).some((d) => vendorOfName(d) === g.vendor)));
      if (p) g.apis.opencl = used("clinfo", { detail: p.platform });
      else if (g.apis.opencl) g.apis.opencl = { ...g.apis.opencl, state: "unusable", why: "clinfo lists no device for it" };
    }
  }
  if (cmds.rocminfo) {
    const agents = cmds.rocminfo.code === 0 ? parseRocminfo(cmds.rocminfo.out) : [];
    const amd = gpus.filter((g) => g.vendor === "amd");
    amd.forEach((g, i) => {
      const a = agents.find((x) => x.name === g.name) ?? agents[i];
      if (a) g.apis.rocm = used("rocminfo", { ...(g.apis.rocm ?? {}), state: "used", detail: a.gfx });
      else g.apis.rocm = { ...(g.apis.rocm ?? {}), state: "unusable", why: cmds.rocminfo!.code === 0 ? "rocminfo lists no GPU agent for it" : "rocminfo failed" };
    });
  }
}

function parseLinux(raw: GpuRaw): Draft[] {
  const files = raw.files ?? {};
  const has = (re: RegExp) => (raw.exists ?? []).some((p) => re.test(p));
  const out: Draft[] = [];
  const nv = raw.cmds?.["nvidia-smi"]?.code === 0 ? parseNvidiaSmi(raw.cmds["nvidia-smi"].out) : [];
  const cuda = parseCudaVersion(raw.cmds?.["nvidia-smi-header"]?.out);
  // ICD manifests: which Vulkan driver is installed for which vendor, and its API version.
  const icd = (re: RegExp) => {
    const f = Object.entries(files).find(([k]) => /\/icd\.d\//.test(k) && re.test(path.basename(k)));
    if (!f) return undefined;
    try {
      return vkVersion(JSON.parse(f[1]).ICD?.api_version) ?? "";
    } catch {
      return "";
    }
  };
  const oclVendor = (re: RegExp) => Object.keys(files).some((k) => k.startsWith("/etc/OpenCL/vendors/") && re.test(path.basename(k)));
  const rocmVersion = files["/opt/rocm/.info/version"]?.trim().split("-")[0];
  const cards = [...new Set(Object.keys(files).map((f) => f.match(/^\/sys\/class\/drm\/(card\d+)\//)?.[1]).filter(Boolean))] as string[];
  for (const c of cards.sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))) {
    const d = `/sys/class/drm/${c}/device`;
    const v = files[`${d}/vendor`]?.trim().replace(/^0x/, "").toLowerCase();
    const dev = files[`${d}/device`]?.trim().replace(/^0x/, "").toLowerCase();
    if (!v || !dev || !/^0x03/.test(files[`${d}/class`]?.trim() ?? "0x03")) continue;
    const driver = files[`${d}/uevent`]?.match(/^DRIVER=(\S+)/m)?.[1];
    const vendor = vendorOfPci(v);
    const pci = `${v}:${dev}`;
    const name = files[`${d}/product_name`]?.trim() || pciName(files["pci.ids"], pci) || `${vendor.toUpperCase()} GPU ${pci}`;
    const g: Draft = { key: pci, vendor, name, pci, apis: {}, media: {}, via: `sysfs (${driver ?? "no driver"})` };
    if (vendor === "amd") {
      const vram = num(files[`${d}/mem_info_vram_total`]);
      if (vram) g.vramMB = Math.round(vram / 1048576);
      // An APU's carve-out is small and not its own memory; a discrete card has its own (a few GB at least).
      g.integrated = amdIntegratedName(name.replace(/^AMD /, "")) ? true : vram === undefined ? undefined : vram < 4 * 1024 ** 3 && !/Radeon (RX|Pro)|Instinct/i.test(name);
      if (g.integrated) delete g.vramMB;
      const ver = icd(/^(radeon_icd|amd_icd64|amd_icd)/);
      if (ver !== undefined) g.apis.vulkan = listed(ver ? { version: ver } : {});
      if (oclVendor(/amdocl|rusticl|mesa/i)) g.apis.opencl = listed();
      if (rocmVersion || has(/\/dev\/kfd$/)) g.apis.rocm = listed(rocmVersion ? { version: rocmVersion } : {});
      if (has(/radeonsi_drv_video\.so$/)) g.media.vaapi = listed();
      if (has(/libamfrt64\.so/)) g.media.amf = listed();
    } else if (vendor === "intel") {
      const lmem = num(files[`/sys/class/drm/${c}/lmem_total_bytes`]) ?? num(files[`${d}/tile0/vram0/size`]) ?? num(files[`${d}/tile0/physical_vram_size_bytes`]);
      // Upstream i915 and xe have no VRAM-size file (lmem_* is Intel's backport driver only): the name says,
      // and Vulkan's device type or xpu-smi below can correct it.
      g.integrated = !lmem && !intelDiscreteName(name);
      if (lmem) g.vramMB = Math.round(lmem / 1048576);
      const ver = icd(/^intel_icd/) ?? icd(/^intel_hasvk_icd/);
      if (ver !== undefined) g.apis.vulkan = listed(ver ? { version: ver } : {});
      if (oclVendor(/intel/i)) g.apis.opencl = listed();
      if (has(/libze_intel_gpu\.so/) && has(/libze_loader\.so/)) g.apis.oneapi = listed({ detail: "Level Zero" });
      if (has(/libvpl\.so|libmfx-gen\.so/) && has(/iHD_drv_video\.so$/)) g.media.qsv = listed();
      if (has(/iHD_drv_video\.so$/)) g.media.vaapi = listed();
    } else if (vendor === "nvidia") {
      g.integrated = NV_DISCRETE_NOT.test(name) ? true : false;
    }
    out.push(g);
  }
  // NVIDIA's own tool names the cards (and, in WSL, is the only way to see them: there is no PCI device there).
  for (const n of nv) {
    const g: Draft = {
      key: n.pci ?? `nv:${n.name}`,
      vendor: "nvidia",
      name: n.name,
      integrated: NV_DISCRETE_NOT.test(n.name),
      ...(n.vramMB ? { vramMB: n.vramMB } : {}),
      ...(n.driver ? { driver: n.driver } : {}),
      ...(n.pci ? { pci: n.pci } : {}),
      apis: {},
      media: {},
      via: raw.wsl ? "nvidia-smi (WSL)" : "nvidia-smi",
    };
    if (has(/libcuda\.so/) || cuda) g.apis.cuda = listed({ ...(cuda ? { version: cuda } : {}), ...(n.cc ? { detail: `compute ${n.cc}` } : {}) });
    const ver = icd(/^nvidia_icd/);
    if (ver !== undefined) g.apis.vulkan = listed(ver ? { version: ver } : {});
    if (oclVendor(/nvidia/i)) g.apis.opencl = listed();
    if (has(/libnvidia-encode\.so/)) g.media.nvenc = listed();
    if (has(/libnvcuvid\.so/)) g.media.nvdec = listed();
    // An NVIDIA PCI device seen before: nvidia-smi's facts win, the card stays one entry.
    const twin = out.find((x) => x.vendor === "nvidia" && !(x as any)._nv && (x.pci === n.pci || !n.pci));
    if (twin) {
      Object.assign(twin, { ...g, apis: { ...twin.apis, ...g.apis }, media: { ...twin.media, ...g.media } });
      (twin as any)._nv = true;
    } else out.push(g);
  }
  // WSL: the host's GPUs reach Linux through D3D12 (/dev/dxg); DirectML runs there.
  if (raw.wsl && has(/\/dev\/dxg$/) && has(/libd3d12\.so/)) for (const g of out) g.apis.directml = listed({ detail: "through WSL's D3D12" });
  // AMD and Intel details from their own tools, where installed.
  const amdTool: { name: string; vramMB?: number; driver?: string; pci?: string; gfx?: string; integrated?: boolean }[] = raw.cmds?.["amd-smi"]?.code === 0 ? parseAmdSmi(raw.cmds["amd-smi"].out) : raw.cmds?.["rocm-smi"]?.code === 0 ? parseRocmSmi(raw.cmds["rocm-smi"].out) : [];
  const amd = out.filter((g) => g.vendor === "amd");
  amdTool.forEach((t, i) => {
    const g = (t.pci ? amd.find((x) => x.pci === t.pci) : undefined) ?? amd[i];
    if (!g) return;
    g.name = t.name || g.name;
    if (t.integrated !== undefined) g.integrated = t.integrated;
    if (t.vramMB && !g.integrated) g.vramMB = t.vramMB;
    if (g.integrated) delete g.vramMB;
    if (t.driver) g.driver = t.driver;
    if (t.gfx) g.apis.rocm = { ...(g.apis.rocm ?? listed()), detail: t.gfx };
    g.via += raw.cmds?.["amd-smi"] ? ", amd-smi" : ", rocm-smi";
  });
  const xpu = raw.cmds?.["xpu-smi"]?.code === 0 ? parseXpuSmi(raw.cmds["xpu-smi"].out) : [];
  const intel = out.filter((g) => g.vendor === "intel");
  xpu.forEach((t, i) => {
    const g = intel.find((x) => x.pci === t.pci) ?? intel[i];
    if (!g) return;
    g.name = t.name || g.name;
    if (intelDiscreteName(g.name)) g.integrated = false;
    if (t.vramMB && !g.integrated) g.vramMB = t.vramMB;
    if (t.driver) g.driver = t.driver;
    // xpu-smi works through Level Zero: it seeing the GPU is a real use.
    g.apis.oneapi = used("xpu-smi", { detail: "Level Zero" });
    g.via += ", xpu-smi";
  });
  return out;
}

function parseMac(raw: GpuRaw): Draft[] {
  const sp = raw.cmds?.system_profiler;
  let j: any;
  try {
    j = JSON.parse(sp?.out ?? "");
  } catch {
    return [];
  }
  const has = (re: RegExp) => (raw.exists ?? []).some((p) => re.test(p));
  return (j.SPDisplaysDataType ?? [])
    .filter((g: any) => g.sppci_device_type === "spdisplays_gpu" || g.sppci_model)
    .map((g: any): Draft => {
      const name = String(g.sppci_model ?? g._name ?? "GPU");
      const vendor = /apple/i.test(String(g.spdisplays_vendor ?? name)) ? "apple" : vendorOfName(`${g.spdisplays_vendor ?? ""} ${name}`);
      const builtin = g.sppci_bus === "spdisplays_builtin";
      const metal = String(g.spdisplays_mtlgpufamilysupport ?? g.spdisplays_metal ?? "").match(/metal(\d+)/i)?.[1];
      const vramStr = g.spdisplays_vram ?? g.spdisplays_vram_shared;
      const vram = vramStr && !builtin ? mbOf(String(vramStr).replace(/\s+/g, " ").replace(/^(\d+) (MB|GB)$/, "$1 $2")) : undefined;
      return {
        key: `mac:${name}`,
        vendor,
        name,
        integrated: builtin || vendor === "apple",
        ...(builtin || vendor === "apple" ? { sharedMB: raw.ramMB } : vram ? { vramMB: vram } : {}),
        ...(num(g.sppci_cores) ? { cores: num(g.sppci_cores) } : {}),
        apis: {
          ...(metal ? { metal: listed({ version: metal, detail: `Metal ${metal} family` }) } : {}),
          ...(has(/OpenCL\.framework/) ? { opencl: listed({ detail: "deprecated by Apple" }) } : {}),
        },
        media: has(/VideoToolbox\.framework/) ? { videotoolbox: listed() } : {},
        via: "system_profiler",
      };
    });
}

function parseWindows(raw: GpuRaw): Draft[] {
  let j: any;
  try {
    j = JSON.parse(raw.cmds?.windows?.out ?? "");
  } catch {
    j = { vc: [], keys: [], dlls: {} };
  }
  const arr = (x: any) => (Array.isArray(x) ? x : x ? [x] : []);
  const dll = (n: string) => !!j.dlls?.[n];
  const keys: any[] = arr(j.keys);
  const out: Draft[] = [];
  const nv = raw.cmds?.["nvidia-smi"]?.code === 0 ? parseNvidiaSmi(raw.cmds["nvidia-smi"].out) : [];
  const cuda = parseCudaVersion(raw.cmds?.["nvidia-smi-header"]?.out);
  const usedKeys = new Set<any>();
  for (const a of arr(j.vc)) {
    const pnp = String(a.pnp ?? "");
    const ids = pnp.match(/VEN_([0-9A-F]{4})&DEV_([0-9A-F]{4})/i);
    // Real adapters only: not Remote Display, Basic Display or other software adapters.
    if (!/^(PCI|ACPI)\\/i.test(pnp) || !ids) continue;
    const pci = `${ids[1].toLowerCase()}:${ids[2].toLowerCase()}`;
    const vendor = vendorOfPci(ids[1]) !== "other" ? vendorOfPci(ids[1]) : vendorOfName(`${a.maker} ${a.name}`);
    const k = keys.find((x) => !usedKeys.has(x) && new RegExp(`ven_${ids[1]}&dev_${ids[2]}`, "i").test(String(x.match ?? ""))) ?? keys.find((x) => !usedKeys.has(x) && x.desc === a.name);
    if (k) usedKeys.add(k);
    const name = String(a.name ?? k?.desc ?? "GPU");
    const memMB = num(k?.mem) ? Math.round(num(k!.mem)! / 1048576) : undefined;
    const integrated = vendor === "intel" ? !intelDiscreteName(name) : vendor === "amd" ? amdIntegratedName(name) || (memMB !== undefined && memMB < 1024) : vendor === "qualcomm" ? true : vendor === "nvidia" ? false : undefined;
    const g: Draft = {
      key: pci,
      vendor,
      name,
      pci,
      ...(integrated !== undefined ? { integrated } : {}),
      ...(memMB && !integrated ? { vramMB: memMB } : {}),
      // WDDM lets every GPU use up to half of system memory.
      sharedMB: Math.round(raw.ramMB / 2),
      ...(a.driver ? { driver: String(a.driver) } : {}),
      apis: {},
      media: {},
      via: "Windows (CIM, registry)",
    };
    if (k?.vk) g.apis.vulkan = listed(k.vkApi ? { version: vkVersion(String(k.vkApi)) } : {});
    if (k?.ocl) g.apis.opencl = listed();
    if (dll("DirectML.dll") && dll("d3d12.dll")) g.apis.directml = listed();
    if (vendor === "nvidia") {
      if (dll("nvcuda.dll")) g.apis.cuda = listed(cuda ? { version: cuda } : {});
      if (dll("nvEncodeAPI64.dll")) g.media.nvenc = listed();
      if (dll("nvcuvid.dll")) g.media.nvdec = listed();
    } else if (vendor === "intel") {
      // The Level Zero loader in System32; Intel's driver half lives in the DriverStore, found through the registry.
      if (dll("ze_loader.dll")) g.apis.oneapi = listed({ detail: "Level Zero" });
      if (dll("libvpl.dll") || dll("libmfxhw64.dll")) g.media.qsv = listed();
    } else if (vendor === "amd") {
      if (dll("amfrt64.dll")) g.media.amf = listed();
      const sdk = arr(j.hipSdk).map(String).sort().pop();
      if (arr(j.hip).length || sdk) g.apis.rocm = listed({ ...(sdk ? { version: sdk } : {}), detail: "HIP" });
    }
    out.push(g);
  }
  // NVIDIA's own figures: exact memory, its driver numbering, compute capability.
  const nvs = out.filter((g) => g.vendor === "nvidia");
  nv.forEach((n, i) => {
    const g = (n.pci ? nvs.find((x) => x.pci === n.pci && !(x as any)._nv) : undefined) ?? nvs[i];
    if (!g) return;
    (g as any)._nv = true;
    g.name = n.name;
    if (n.vramMB) g.vramMB = n.vramMB;
    if (n.driver) g.driver = n.driver;
    g.apis.cuda = { ...(g.apis.cuda ?? listed()), ...(cuda ? { version: cuda } : {}), ...(n.cc ? { detail: `compute ${n.cc}` } : {}) };
    g.via += ", nvidia-smi";
  });
  return out;
}

/** The bundle -> this machine's GPUs, sorted discrete first, then by memory. */
export function parseGpus(raw: GpuRaw): { gpus: GpuInfo[]; unknown?: string } {
  let drafts: Draft[] = [];
  try {
    drafts = raw.platform === "linux" ? parseLinux(raw) : raw.platform === "darwin" ? parseMac(raw) : parseWindows(raw);
    applyListings(drafts, raw);
  } catch (e: any) {
    return { gpus: [], unknown: `could not read them: ${String(e?.message ?? e).slice(0, 150)}` };
  }
  const gpus: GpuInfo[] = drafts
    .map(({ key: _k, ...g }) => {
      const c: any = { ...g };
      delete c._nv;
      // An engine the chip is known to lack (GP108's NVENC): its driver library is there, the engine isn't.
      for (const [k, why] of Object.entries(chipLacks(c))) c.media = { ...c.media, [k]: { state: "unusable", why } };
      return c as GpuInfo;
    })
    .sort((a, b) => Number(a.integrated ?? false) - Number(b.integrated ?? false) || (b.vramMB ?? 0) - (a.vramMB ?? 0))
    .slice(0, 8);
  const why = !gpus.length && raw.platform === "win32" && raw.cmds?.windows?.code ? `the Windows query failed: ${raw.cmds.windows.out.trim().slice(0, 150)}` : undefined;
  return { gpus, ...(why ? { unknown: why } : {}) };
}

/** Read this machine's GPUs. */
export async function readGpus(scratch: string): Promise<{ gpus: GpuInfo[]; unknown?: string }> {
  return parseGpus(await collectGpuRaw(scratch));
}

/**
 * What the GPU reading depends on: the OS build, the memory, and each GPU tool that's there. A driver update
 * replaces those tools, so a kept reading is used only while they look the same.
 */
export function gpuStamp(): string {
  const found = [["vulkaninfo"], ["clinfo"], ["amd-smi"], ["rocm-smi", "/opt/rocm/bin/rocm-smi"], ["rocminfo", "/opt/rocm/bin/rocminfo"], ["xpu-smi"], ["lspci"]].map(which);
  const files = filesStamp([nvidiaSmi(), ...found]);
  return files && `${os.release()}|${os.totalmem()}|${files}`;
}

/** The GPU reading, kept for a day while gpuStamp is the same; fresh: read again and keep that. */
export async function keptGpuRaw(cache: KeptResults | undefined, scratch: string, fresh = false): Promise<{ raw: GpuRaw; at?: number }> {
  const key = `gpus:${keyOf(process.env.MAISON_NVIDIA_SMI ?? "")}`;
  const r = await keptOr(cache, key, { stamp: cache ? gpuStamp() : "", fresh }, () => collectGpuRaw(scratch));
  return { raw: r.v, at: r.at };
}

/**
 * `maison-worker gpus` and `maison gpus`: this machine's GPUs. --raw: everything read, as is, to replay in tests or
 * send with an issue (product names and ids only: no serials, UUIDs or bus addresses); --json: what was made of it.
 * A reading from the last day is used, and said so; --fresh reads again. --raw always reads now.
 */
export async function gpusCommand(scratch: string, args: string[], cache?: KeptResults): Promise<number> {
  if (args.includes("--raw")) {
    console.log(JSON.stringify(await collectGpuRaw(scratch), null, 2));
    return 0;
  }
  const { raw, at } = await keptGpuRaw(cache, scratch, args.includes("--fresh"));
  const r = parseGpus(raw);
  if (args.includes("--json")) console.log(JSON.stringify({ ...r, ...(at !== undefined ? { keptAt: new Date(at).toISOString() } : {}) }, null, 2));
  else {
    console.log(r.gpus.length ? r.gpus.map((g) => `${gpuLine(g)}\n  ${gpuApisLine(g) || "no interfaces found"}\n  (${g.via})`).join("\n") : `no GPU found${r.unknown ? `: ${r.unknown}` : ""}`);
    if (at !== undefined) console.log(`(${keptLabel(at)}. Run with --fresh to check again.)`);
  }
  return 0;
}

// ------------------------------------------------------------------------- checks from outside (the acceptance suite)
// A black-box suite runs LINUX_GPU_PROBE_COMMAND as a shell job on a Linux worker, fetches that worker's GPUs from
// /api/workers, and calls compareLinuxGpus with the two texts; it checks `gpus --raw` with findForbidden.

/** Prints "== lspci" then `lspci -nn` without bus addresses, and "== drm" then "<card> <vendor> <device> <driver>". */
export const LINUX_GPU_PROBE_COMMAND =
  `echo '== lspci'; (lspci -nn 2>/dev/null | cut -d' ' -f2-); echo '== drm'; ` +
  `for d in /sys/class/drm/card[0-9]*; do case "\${d##*/}" in *-*) continue ;; esac; [ -r "$d/device/vendor" ] || continue; ` +
  `echo "\${d##*/} $(cat "$d/device/vendor") $(cat "$d/device/device") $(basename "$(readlink -f "$d/device/driver" 2>/dev/null)" 2>/dev/null)"; done`;

/** The probe's output -> its two texts. */
export function splitLinuxGpuProbe(out: string): { lspci: string; drm: string } {
  const m = out.match(/== lspci\r?\n([\s\S]*?)== drm\r?\n?([\s\S]*)$/);
  return m ? { lspci: m[1], drm: m[2] } : { lspci: "", drm: "" };
}

/**
 * Display devices that are no GPU a job can use: Microsoft's virtual GPU (WSL, Hyper-V: the host's GPUs are reported
 * instead), QEMU/Bochs, virtio, VMware, Cirrus, and servers' management controllers (ASPEED, Matrox G200).
 */
const NOT_A_GPU = /^(1414:|1234:1111|1af4:|15ad:|1013:|1a03:|102b:)/;

/** Mismatches between what a Linux worker reports and what lspci and /sys/class/drm show ([] when they agree). */
export function compareLinuxGpus(reported: Pick<GpuInfo, "name" | "vendor" | "pci">[], lspciText: string, drmText: string): string[] {
  const out: string[] = [];
  // lspci -nn: "VGA compatible controller [0300]: Intel Corporation ... [8086:9bca] (rev 02)" (3D [0302], display [0380]).
  const fromLspci = new Map<string, number>();
  for (const l of lspciText.split(/\r?\n/)) {
    const m = l.match(/\[03(00|02|80)\]:.*\[([0-9a-f]{4}):([0-9a-f]{4})\]/i);
    if (m) fromLspci.set(`${m[2]}:${m[3]}`.toLowerCase(), (fromLspci.get(`${m[2]}:${m[3]}`.toLowerCase()) ?? 0) + 1);
  }
  const fromDrm = new Map<string, { n: number; driver: string }>();
  for (const l of drmText.split(/\r?\n/)) {
    const m = l.trim().match(/^(card\d+)\s+0x([0-9a-f]{4})\s+0x([0-9a-f]{4})(?:\s+(\S+))?/i);
    if (!m) continue;
    const id = `${m[2]}:${m[3]}`.toLowerCase();
    fromDrm.set(id, { n: (fromDrm.get(id)?.n ?? 0) + 1, driver: m[4] ?? "" });
  }
  const host = [...fromLspci.keys(), ...fromDrm.keys()].some((id) => id.startsWith("1414:")); // WSL / Hyper-V guest
  const seen = new Map<string, number>();
  for (const id of new Set([...fromLspci.keys(), ...fromDrm.keys()])) seen.set(id, Math.max(fromLspci.get(id) ?? 0, fromDrm.get(id)?.n ?? 0));
  const count = (id: string) => reported.filter((g) => g.pci?.toLowerCase() === id).length;
  for (const [id, n] of seen) {
    if (NOT_A_GPU.test(id)) continue;
    const have = count(id);
    const where = [fromLspci.has(id) ? "lspci" : "", fromDrm.has(id) ? `/sys/class/drm (${fromDrm.get(id)!.driver || "no driver"})` : ""].filter(Boolean).join(" and ");
    if (have < n) out.push(`${where} show${n > 1 ? ` ${n} of` : ""} [${id}], but the worker reports ${have ? have : "no GPU"} with that id`);
  }
  for (const g of reported) {
    const id = g.pci?.toLowerCase();
    if (!id) {
      if (!host) out.push(`the worker reports "${g.name}" without a PCI id`);
      continue;
    }
    const want = PCI_VENDOR[id.slice(0, 4)];
    if (want && g.vendor !== want) out.push(`"${g.name}" [${id}] is reported as ${g.vendor}, but its PCI vendor is ${want}`);
    // A WSL or Hyper-V guest's GPUs are the host's: lspci shows only Microsoft's virtual device.
    if (!seen.has(id) && !host && (lspciText.trim() || fromDrm.size)) out.push(`the worker reports "${g.name}" [${id}], which neither lspci nor /sys/class/drm shows`);
  }
  return out;
}

/** What must never leave a worker in `gpus --raw` (or a heartbeat): ids that identify the unit or where it sits. */
export const GPU_RAW_FORBIDDEN: { what: string; re: RegExp }[] = [
  { what: "an NVIDIA GPU UUID", re: /\bGPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
  { what: "a device or driver UUID", re: /\b(device|driver)UUID\b/i },
  { what: "a UUID", re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
  { what: "a serial number", re: /\bserial(\s*number)?\b["']?\s*[:=]/i },
  { what: "a PCI bus address", re: /\b[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]\b/i },
  { what: "a PCI slot name", re: /\bPCI_SLOT_NAME\b/ },
  { what: "a unique id or BDF field", re: /["']?(unique[ _]id|bdf|bdfid)["']?\s*[:=]/i },
];

/** The forbidden things a `gpus --raw` text holds, by what each is ([] when clean). */
export function findForbidden(rawText: string): string[] {
  return GPU_RAW_FORBIDDEN.filter((f) => f.re.test(rawText)).map((f) => f.what);
}
