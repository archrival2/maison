// Hardware details per machine: what each worker reports about its CPU, virtualization, disks and memory,
// the facts jobs can name in `needs` (cpu.avx2, virt.kvm, disk.nvme, disk.seqreadmbps>=1000, ...), and the short
// lines the dashboard, CLI and indicators show. Nothing here identifies the unit: no serial numbers, MAC addresses
// or UUIDs are read or kept, only product names and measured numbers.
import { z } from "zod";

export const DiskKind = z.enum(["nvme", "ssd", "hdd", "usb", "network", "virtual", "unknown"]);
export type DiskKind = z.infer<typeof DiskKind>;

export const DiskSpeed = z.object({
  /** Sequential read and write, MB/s (1 MB blocks, past the OS's file cache). */
  seqReadMBps: z.number(),
  seqWriteMBps: z.number(),
  /** Random 4 KB reads, one at a time, per second. */
  rand4kReadIops: z.number().optional(),
  measuredAt: z.string(),
  /** How much was written and read (MB): a short burst, not a sustained figure. */
  sizeMB: z.number().optional(),
});
export type DiskSpeed = z.infer<typeof DiskSpeed>;

export const DiskInfo = z.object({
  /** Which of the worker's folders live here: "data" (its home) and/or "work" (job folders). */
  roles: z.array(z.enum(["data", "work"])).min(1),
  path: z.string().max(1000),
  /** Mount point or drive letter. */
  volume: z.string().max(300).optional(),
  kind: DiskKind,
  solidState: z.boolean().optional(),
  /** How it is attached, as the OS says: "NVMe", "SATA", "USB", "Apple Fabric", "nfs", "9p"... */
  bus: z.string().max(40).optional(),
  /** The device's product name ("Samsung SSD 870 EVO 4TB"), never its serial number. */
  model: z.string().max(100).optional(),
  fs: z.string().max(40).optional(),
  sizeGB: z.number().optional(),
  freeGB: z.number().optional(),
  speed: DiskSpeed.optional(),
  /** Why there is no measured speed ("placement on-request: labels only", "jobs were running", ...). */
  unmeasured: z.string().max(200).optional(),
});
export type DiskInfo = z.infer<typeof DiskInfo>;

/** Compute and graphics interfaces a GPU can offer. */
export const GPU_APIS = ["cuda", "rocm", "oneapi", "metal", "vulkan", "opencl", "directml"] as const;
/** Video engines. vaapi: Linux's VA-API, through which AMD's VCN and Intel's media engine are used there. */
export const GPU_MEDIA = ["nvenc", "nvdec", "amf", "qsv", "vaapi", "videotoolbox"] as const;
export type GpuApiName = (typeof GPU_APIS)[number];
export type GpuMediaName = (typeof GPU_MEDIA)[number];

/**
 * One interface on one GPU. Listed: the driver or OS says it is there (a library, a registry entry, an ICD file).
 * used: a tool really used it (vulkaninfo made a device, clinfo or rocminfo listed it, Blender or FFmpeg proved it:
 * `by` names which). unusable: a tool that would have used it failed (`why`); it then doesn't count as a fact.
 */
export const GpuApi = z.object({
  version: z.string().max(40).optional(),
  /** "compute 8.6", "gfx1100", "Metal 4 family". */
  detail: z.string().max(100).optional(),
  state: z.enum(["listed", "used", "unusable"]),
  by: z.string().max(60).optional(),
  why: z.string().max(200).optional(),
});
export type GpuApi = z.infer<typeof GpuApi>;

export const GpuVendor = z.enum(["nvidia", "amd", "intel", "apple", "qualcomm", "other"]);
export type GpuVendor = z.infer<typeof GpuVendor>;

/** One GPU, any vendor, discrete or integrated. Product names and numbers only: no serials or UUIDs. */
export const GpuInfo = z.object({
  vendor: GpuVendor,
  name: z.string().max(120),
  /** Shares the system's memory (an iGPU, Apple silicon). Undefined: not known. */
  integrated: z.boolean().optional(),
  /** Its own memory, MB (discrete cards; an iGPU's carve-out isn't counted). */
  vramMB: z.number().optional(),
  /** System memory it can use, MB (Apple: unified memory; Windows: up to half of RAM). */
  sharedMB: z.number().optional(),
  driver: z.string().max(60).optional(),
  /** Apple: GPU cores. */
  cores: z.number().int().optional(),
  /** PCI "vendor:device", lower-case hex ("10de:2204"); absent for Apple's. */
  pci: z.string().max(12).optional(),
  apis: z.record(z.string(), GpuApi).default({}),
  media: z.record(z.string(), GpuApi).default({}),
  /** Where it was found: "nvidia-smi", "sysfs", "registry", "system_profiler", ... */
  via: z.string().max(80),
});
export type GpuInfo = z.infer<typeof GpuInfo>;

export const Hardware = z.object({
  cpu: z.object({
    /** intel, amd, apple, arm, or what the OS said. */
    vendor: z.string().max(40),
    model: z.string().max(120),
    /** Physical cores and hardware threads. */
    cores: z.number().int().optional(),
    threads: z.number().int().optional(),
    /** Kinds of cores, where the OS tells them apart (Apple: Super / Performance / Efficiency). */
    coreKinds: z.array(z.object({ name: z.string().max(30), cores: z.number().int() })).max(4).optional(),
    baseMHz: z.number().optional(),
    boostMHz: z.number().optional(),
    /** Instruction-set features, lower case: avx2, avx512f, amx, avxvnni, sha, aes, neon, sve, sme... */
    features: z.array(z.string().max(30)).max(80),
    /** Feature detection didn't run (and why): features is then empty, not "has none". */
    featuresUnknown: z.string().max(200).optional(),
    /** Apple silicon generation ("m4"). */
    gen: z.string().max(20).optional(),
  }),
  virt: z.object({
    /** Hardware virtualization (VT-x / AMD-V / the Apple hypervisor) is available and on. */
    hw: z.boolean().optional(),
    /** VT-d / AMD-Vi (IOMMU) is on. */
    iommu: z.boolean().optional(),
    /** VMs can run VMs here. */
    nested: z.boolean().optional(),
    /** The hypervisor this OS runs on or with: "hyper-v", "kvm", "wsl", "vmware", "apple"... */
    hypervisor: z.string().max(40).optional(),
    /** This user can start KVM guests (/dev/kvm readable and writable). */
    kvm: z.boolean().optional(),
    /** Hyper-V is running (Windows; WSL2 and Windows Sandbox use it). */
    hyperv: z.boolean().optional(),
    /** Apple's Virtualization framework can run guests. */
    apple: z.boolean().optional(),
    /** The worker itself runs in a VM, or in WSL. */
    vm: z.boolean().optional(),
    wsl: z.boolean().optional(),
  }),
  disks: z.array(DiskInfo).max(4),
  memory: z.object({
    totalMB: z.number(),
    /** DDR4, DDR5, LPDDR5..., where the OS gives it without admin rights; shown, never used for placement. */
    type: z.string().max(20).optional(),
    speedMTs: z.number().optional(),
    modules: z.number().int().optional(),
  }),
  /** GPUs, every vendor. Absent from older workers; [] when there are none. */
  gpus: z.array(GpuInfo).max(8).optional(),
  /** Why GPUs couldn't be read, when they couldn't. */
  gpusUnknown: z.string().max(200).optional(),
  /** When the labels were read. */
  readAt: z.string(),
});
export type Hardware = z.infer<typeof Hardware>;

/** The disk that holds the work folder (jobs run there), else the first one. */
export const workDisk = (h: Hardware) => h.disks.find((d) => d.roles.includes("work")) ?? h.disks[0];

/**
 * Facts for `needs`, all under cpu., virt. and disk.: cpu.vendor, cpu.model, cpu.<feature>, cpu.gen, virt.hw,
 * virt.iommu, virt.nested, virt.kvm, virt.hyperv, virt.apple, virt.vm, virt.wsl, and the work folder's disk:
 * disk.kind, disk.<kind>, disk.ssd, disk.seqreadmbps, disk.seqwritembps, disk.rand4kiops. A false virtualization
 * fact is "false" (so "virt.kvm" isn't met); an unknown one is absent.
 */
export function hardwareFacts(h: Hardware | undefined): Record<string, string> {
  if (!h) return {};
  const f: Record<string, string> = {};
  f["cpu.vendor"] = h.cpu.vendor.toLowerCase();
  if (h.cpu.model) f["cpu.model"] = h.cpu.model;
  if (h.cpu.gen) f["cpu.gen"] = h.cpu.gen.toLowerCase();
  for (const x of h.cpu.features) f[`cpu.${x.toLowerCase()}`] = "true";
  for (const k of ["hw", "iommu", "nested", "kvm", "hyperv", "apple", "vm", "wsl"] as const) {
    const v = h.virt[k];
    if (v !== undefined) f[`virt.${k}`] = String(v);
  }
  if (h.virt.hypervisor) f["virt.hypervisor"] = h.virt.hypervisor;
  Object.assign(f, gpuFacts(h.gpus));
  const d = workDisk(h);
  if (d) {
    f["disk.kind"] = d.kind;
    if (d.kind !== "unknown") f[`disk.${d.kind}`] = "true";
    if (d.solidState !== undefined) f["disk.ssd"] = String(d.solidState);
    if (d.speed) {
      f["disk.seqreadmbps"] = String(Math.round(d.speed.seqReadMBps));
      f["disk.seqwritembps"] = String(Math.round(d.speed.seqWriteMBps));
      if (d.speed.rand4kReadIops !== undefined) f["disk.rand4kiops"] = String(Math.round(d.speed.rand4kReadIops));
    }
  }
  return f;
}

/** Interfaces that count as facts: listed or used, not unusable. */
const counts = (a: GpuApi | undefined) => !!a && a.state !== "unusable";

/**
 * GPU facts, one value per GPU joined by spaces, so any GPU can meet a need: gpu.count, gpu.vendor, gpu.vram
 * (MB of each GPU's own memory), gpu.discrete and gpu.integrated (true when some GPU is), gpu.<api> (its versions,
 * or "true"), gpu.computecap (CUDA compute capability), gpu.<engine> for video engines. A machine whose GPUs were
 * read and that has none says gpu.count=0 and gpu.discrete=false.
 */
export function gpuFacts(gpus: GpuInfo[] | undefined): Record<string, string> {
  if (!gpus) return {};
  const f: Record<string, string> = { "gpu.count": String(gpus.length) };
  const join = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))].join(" ");
  if (gpus.length) f["gpu.vendor"] = join(gpus.map((g) => g.vendor));
  const vram = join(gpus.filter((g) => !g.integrated && g.vramMB).map((g) => String(Math.round(g.vramMB!))));
  if (vram) f["gpu.vram"] = vram;
  f["gpu.discrete"] = String(gpus.some((g) => g.integrated === false));
  f["gpu.integrated"] = String(gpus.some((g) => g.integrated === true));
  for (const k of GPU_APIS) {
    const on = gpus.map((g) => g.apis[k]).filter(counts);
    if (on.length) f[`gpu.${k}`] = join(on.map((a) => a!.version)) || "true";
  }
  const cc = join(gpus.map((g) => (counts(g.apis.cuda) ? g.apis.cuda!.detail?.match(/compute (\S+)/)?.[1] : undefined)));
  if (cc) f["gpu.computecap"] = cc;
  for (const k of GPU_MEDIA) if (gpus.some((g) => counts(g.media[k]))) f[`gpu.${k}`] = "true";
  return f;
}

const API_LABEL: Record<string, string> = { cuda: "CUDA", rocm: "ROCm/HIP", oneapi: "oneAPI", metal: "Metal", vulkan: "Vulkan", opencl: "OpenCL", directml: "DirectML" };
const MEDIA_LABEL: Record<string, string> = { nvenc: "NVENC", nvdec: "NVDEC", amf: "AMF", qsv: "QSV", vaapi: "VA-API", videotoolbox: "VideoToolbox" };

/** "NVIDIA GeForce RTX 3090, discrete, 24576 MB, driver 621.24". */
export function gpuLine(g: GpuInfo): string {
  const mem = g.vramMB ? `${Math.round(g.vramMB)} MB` : g.sharedMB ? `${Math.round(g.sharedMB / 1024)} GB shared` : undefined;
  return [g.name, g.integrated === undefined ? undefined : g.integrated ? "integrated" : "discrete", g.cores ? `${g.cores} GPU cores` : undefined, mem, g.driver ? `driver ${g.driver}` : undefined].filter(Boolean).join(", ");
}

/** "used: CUDA 13.5 (compute 8.6; Blender), Vulkan 1.4.348; listed: OpenCL, DirectML; unusable: ROCm (why)". */
export function gpuApisLine(g: GpuInfo): string {
  const one = (label: string, a: GpuApi) => {
    const extra = [a.detail, a.state === "used" && a.by ? a.by : undefined, a.state === "unusable" ? a.why : undefined].filter(Boolean).join("; ");
    return `${label}${a.version ? ` ${a.version}` : ""}${extra ? ` (${extra})` : ""}`;
  };
  const all = [...Object.entries(g.apis).map(([k, a]) => [API_LABEL[k] ?? k, a] as const), ...Object.entries(g.media).map(([k, a]) => [MEDIA_LABEL[k] ?? k, a] as const)];
  return (["used", "listed", "unusable"] as const)
    .map((st) => {
      const xs = all.filter(([, a]) => a.state === st).map(([l, a]) => one(l, a));
      return xs.length ? `${st}: ${xs.join(", ")}` : "";
    })
    .filter(Boolean)
    .join("; ");
}

/** The GPU the short form names: the discrete one with the most memory, else the first. */
/**
 * Engines a chip is known to lack, though its driver's libraries are there: NVIDIA's GP108 (GT 1030, MX150/250/330,
 * Quadro P500/P520) and GM108 (920MX-940MX, Quadro K620M/M500M/M520) have no NVENC. By PCI id, else by name.
 */
const NO_NVENC: { chip: string; pci: RegExp; name: RegExp }[] = [
  { chip: "GP108", pci: /^10de:1d[0-7][0-9a-f]$/i, name: /\bGT 1030\b|\bMX ?(150|250|330)\b|\bQuadro P5[02]0\b/i },
  { chip: "GM108", pci: /^10de:(134[0-9a-f]|137[abd])$/i, name: /\b9[234]0MX\b|\bQuadro (K620M|M500M|M520)\b/i },
];
/** A why that says the chip itself lacks the engine ("GP108 has no NVENC"): no tool's result changes it. */
export const chipLack = (why: string | undefined) => !!why && /^G[A-Z]\d{3} has no /.test(why);
/** The engines this GPU's chip lacks, each with why: {nvenc: "GP108 has no NVENC"}. */
export function chipLacks(g: Pick<GpuInfo, "vendor" | "name" | "pci">): Partial<Record<(typeof GPU_MEDIA)[number], string>> {
  if (g.vendor !== "nvidia") return {};
  const c = NO_NVENC.find((x) => (g.pci ? x.pci.test(g.pci) : false) || x.name.test(g.name));
  return c ? { nvenc: `${c.chip} has no NVENC` } : {};
}

const mainGpu = (gs: GpuInfo[] | undefined) => (gs ?? []).filter((g) => !g.integrated).sort((a, b) => (b.vramMB ?? 0) - (a.vramMB ?? 0))[0] ?? gs?.[0];

const KIND_LABEL: Record<DiskKind, string> = { nvme: "NVMe", ssd: "SSD", hdd: "HDD", usb: "USB", network: "network", virtual: "virtual disk", unknown: "disk" };

/** "NVMe, read 3100 MB/s, write 2400 MB/s" / "USB SSD (not measured: on request only)". */
const kindLabel = (d: DiskInfo) => (d.kind === "usb" && d.solidState ? "USB SSD" : d.kind === "usb" && d.solidState === false ? "USB HDD" : KIND_LABEL[d.kind]);

export function diskLine(d: DiskInfo): string {
  const kind = kindLabel(d);
  const s = d.speed;
  return s
    ? `${kind}, read ${Math.round(s.seqReadMBps)} MB/s, write ${Math.round(s.seqWriteMBps)} MB/s${s.rand4kReadIops !== undefined ? `, ${Math.round(s.rand4kReadIops)} random 4K reads/s` : ""}`
    : `${kind}${d.unmeasured ? ` (not measured: ${d.unmeasured})` : ""}`;
}

/** The short form the indicators show: "Intel Core i9-10900K · NVMe 2400 MB/s · Hyper-V". */
export function hardwareShort(h: Hardware | undefined): string | undefined {
  if (!h) return undefined;
  const cpu = h.cpu.model.replace(/\((R|TM)\)/gi, "").replace(/\s+CPU\b/, "").replace(/\s*@.*$/, "").replace(/\s+/g, " ").trim();
  const d = workDisk(h);
  const disk = d ? `${kindLabel(d)}${d.speed ? ` ${Math.round(d.speed.seqReadMBps)} MB/s` : ""}` : undefined;
  const v = h.virt.wsl ? "WSL" : h.virt.vm ? "VM" : h.virt.hyperv ? "Hyper-V" : h.virt.kvm ? "KVM" : h.virt.apple ? "Apple VZ" : undefined;
  // Every GPU, the biggest discrete first: "RTX 5090 Laptop GPU 24 GB + Intel iGPU". A chip whose GPU shares its
  // name (Apple M6) is named once, by the CPU.
  const main = mainGpu(h.gpus);
  const names = [...(h.gpus ?? [])]
    .sort((a, b) => Number(b === main) - Number(a === main))
    .map((g) => {
      const n = g.name.replace(/\((R|TM)\)/gi, "").replace(/^NVIDIA GeForce /, "").replace(/\s+/g, " ").trim();
      if (g.integrated && (n === cpu || cpu.startsWith(n))) return undefined;
      if (g.integrated && g.vendor !== "apple") return `${g.vendor === "amd" ? "AMD" : g.vendor === "intel" ? "Intel" : n} iGPU`;
      return n + (g.vramMB ? ` ${Math.round(g.vramMB / 1024)} GB` : "");
    })
    .filter(Boolean);
  const gpu = names.length ? names.join(" + ") : undefined;
  return [cpu, gpu, disk, v].filter(Boolean).join(" · ");
}

const yn = (v: boolean | undefined, yes: string, no: string) => (v === undefined ? undefined : v ? yes : no);

/** Several lines for `maison workers --hardware` and `maison-worker hardware`. */
export function hardwareText(h: Hardware, indent = ""): string {
  const c = h.cpu;
  const cores = [c.cores ? `${c.cores} cores` : undefined, c.threads && c.threads !== c.cores ? `${c.threads} threads` : undefined].filter(Boolean).join(" / ");
  const kinds = c.coreKinds?.map((k) => `${k.cores} ${k.name}`).join(" + ");
  const clock = [c.baseMHz ? `${c.baseMHz} MHz base` : undefined, c.boostMHz ? `${c.boostMHz} MHz max` : undefined].filter(Boolean).join(", ");
  const v = h.virt;
  const virt = [
    yn(v.hw, "hardware virtualization on", "no hardware virtualization"),
    v.hyperv ? "Hyper-V running" : undefined,
    yn(v.kvm, "KVM usable by its jobs", "KVM not usable by its jobs"),
    v.apple ? "Apple Virtualization framework" : undefined,
    yn(v.nested, "nested guests", "no nested guests"),
    yn(v.iommu, "IOMMU on", "no IOMMU"),
    v.wsl ? "this worker runs in WSL" : v.vm ? `this worker runs in a VM${v.hypervisor && v.hypervisor !== "vm" ? ` (${v.hypervisor})` : ""}` : undefined,
  ].filter(Boolean);
  const m = h.memory;
  const mem = `${Math.round(m.totalMB / 1024)} GB${m.type ? ` ${m.type}${m.speedMTs ? `-${m.speedMTs}` : ""}` : ""}${m.modules ? `, ${m.modules} module${m.modules > 1 ? "s" : ""}` : ""}`;
  const lines = [
    `CPU      ${c.model || "unknown"}${cores ? `, ${cores}` : ""}${kinds ? ` (${kinds})` : ""}${clock ? `, ${clock}` : ""}`,
    `         features: ${c.features.length ? c.features.join(" ") : "none read"}${c.featuresUnknown ? ` (${c.featuresUnknown})` : ""}`,
    `Virtual  ${virt.join(", ") || "unknown"}`,
    ...h.disks.map(
      (d, i) =>
        `${i ? "         " : "Disks    "}${d.roles.join("+")} ${d.path}${d.volume ? ` on ${d.volume}` : ""}${d.fs ? ` (${d.fs})` : ""}: ${diskLine(d)}${d.model ? `; ${d.model}` : ""}${d.bus && !diskLine(d).includes(d.bus) ? `, ${d.bus}` : ""}${d.sizeGB ? `; ${d.sizeGB} GB, ${d.freeGB ?? "?"} GB free` : ""}${d.speed ? `; measured ${d.speed.measuredAt.slice(0, 10)}` : ""}`,
    ),
    `Memory   ${mem}`,
    ...(h.gpus === undefined
      ? []
      : h.gpus.length
        ? h.gpus.flatMap((g, i) => [`${h.gpus!.length > 1 ? `GPU ${i + 1}    ` : "GPU      "}${gpuLine(g)}`, ...(gpuApisLine(g) ? [`           ${gpuApisLine(g)}`] : [])])
        : [`GPU      none${h.gpusUnknown ? ` (${h.gpusUnknown})` : ""}`]),
  ];
  return lines.map((l) => indent + l).join("\n");
}

/**
 * Whether a worker on another's hardware (WSL, a container, a VM) uses that machine's GPU: its own hardware lists one
 * of the machine's GPUs by name. WSL does; a VM or container without the GPU passed through doesn't.
 */
/**
 * A host's benchmark results that a guest on its hardware can use: those whose capability passed the guest's own
 * probe (WSL with the host's GPU but an FFmpeg without NVENC gets the host's render results only, if its Blender
 * passed).
 */
export function guestCan(tools: { tool: string; caps: Record<string, { ok: boolean }> }[] | undefined, key: string): boolean {
  const [tool, cap] = key.split(".");
  return (tools ?? []).some((t) => t.tool === tool && t.caps[cap]?.ok);
}

/** The host's benchmarks as a guest may show them: only results whose capability passed the guest's own probe. */
export function sharedBench<B extends { results?: Record<string, unknown> }>(guestTools: Parameters<typeof guestCan>[0], hostBench: B | undefined): B | undefined {
  if (!hostBench) return undefined;
  return { ...hostBench, results: Object.fromEntries(Object.entries(hostBench.results ?? {}).filter(([k]) => guestCan(guestTools, k))) };
}

export function seesGpusOf(guest: { gpus?: { name: string }[] } | undefined, host: { gpus?: { name: string }[] } | undefined): boolean {
  const names = new Set((host?.gpus ?? []).map((g) => g.name));
  return (guest?.gpus ?? []).some((g) => names.has(g.name));
}

/**
 * GPU benchmarks for people, one line per kind: "render   optix 41.2 Mpx samples/s (blender@4.5.0 on RTX 3090)".
 * `bench` is a worker's gpuBench as the coordinator gives it; `shared`, the worker whose GPU this one uses (WSL) and
 * that worker's results, shown where this one has none of its own.
 */
type BenchShown = { results: Record<string, { kind: string; score: number; unit: string; install: string; version?: string; gpu?: string }>; note?: string; notRun?: Record<string, { kind: string; why: string }> };
export function gpuBenchText(bench: BenchShown | undefined, indent = "", shared?: { workerId: string; bench?: BenchShown }): string {
  const lines: string[] = [];
  const has = (b: BenchShown | undefined, k: string) => Object.values(b?.results ?? {}).some((r) => r.kind === k && r.score > 0);
  // "ffmpeg@9.1", or "ffmpeg@9.1, install btbn" for an install with its own name.
  const label = (key: string, r: { install: string; version?: string }) => {
    const tool = key.split(".")[0];
    if (!r.version) return r.install;
    const std = `${tool}@${r.version}`;
    // A snapshot ("N-130073") reads as a build, not a release number.
    const shown = /^\d/.test(r.version) ? std : `${tool} ${r.version}`;
    return r.install === std ? shown : `${shown}, install ${r.install}`;
  };
  for (const k of ["render", "encode", "compute"]) {
    const from = has(bench, k) ? bench : has(shared?.bench, k) ? shared!.bench : undefined;
    if (from) {
      const rs = Object.entries(from.results)
        .filter(([, r]) => r.kind === k && r.score > 0)
        .sort((a, b) => b[1].score - a[1].score);
      const tail = from === bench ? "" : ` (shared with ${shared!.workerId})`;
      lines.push(`${`Bench ${k}`.padEnd(15)}${rs.map(([key, r]) => `${key.split(".").pop()} ${r.score} ${r.unit} (${label(key, r)}${r.gpu ? ` on ${r.gpu}` : ""})`).join("; ")}${tail}`);
      continue;
    }
    const why = Object.entries(bench?.notRun ?? {}).filter(([, n]) => n.kind === k);
    if (why.length) {
      // One entry per reason: "NVENC: No capable devices found (h264, hevc, av1)" for capabilities named alike.
      const groups = new Map<string, string[]>();
      for (const [key, n] of why) groups.set(n.why, [...(groups.get(n.why) ?? []), key]);
      const parts = [...groups].map(([w, keys]) => {
        const caps = keys.map((key) => key.split(".").slice(1).join("."));
        const ends = caps.map((c) => c.split("_"));
        const engine = ends.every((e) => e.length > 1 && e.at(-1) === ends[0].at(-1)) ? ends[0].at(-1)! : undefined;
        if (engine && caps.length > 1) return `${engine.toUpperCase()}: ${w} (${ends.map((e) => e.slice(0, -1).join("_")).join(", ")})`;
        return `${keys.map((key) => key.replace(".", " ")).join(", ")}: ${w}`;
      });
      lines.push(`${`Bench ${k}`.padEnd(15)}not run: ${parts.slice(0, 3).join("; ")}`);
    }
  }
  if (bench?.note) lines.push(`${"Bench".padEnd(15)}${bench.note}`);
  return lines.map((l) => indent + l).join("\n");
}
