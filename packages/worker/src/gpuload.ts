// Live GPU load for every vendor. NVIDIA keeps its nvidia-smi stream (gpu.ts); the others:
//   Linux    the kernel's DRM client statistics (/proc/<pid>/fdinfo: drm-engine-<e> busy ns, or drm-cycles-<e> on xe),
//            for i915, xe, amdgpu and any driver that has them: per process (whose GPU use it is) and per device;
//            amdgpu's own gpu_busy_percent and mem_info_vram_used in sysfs, which count every user's work.
//   macOS    IOAccelerator's PerformanceStatistics from ioreg ("Device Utilization %", memory in use): no root.
//   Windows  the GPU Engine and GPU Adapter Memory performance counters, any vendor (procs.ts reads them).
// Only what the worker's user may read: DRM statistics of other users' processes stay unseen (a Linux worker runs
// as the machine's owner, whose games and model servers those are).
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

export type DrmClient = { pid: number; driver: string; pdev: string; id: string; engines: Record<string, number>; capacity: Record<string, number>; cycles: Record<string, { c: number; total: number }>; vramMB: number };

/** "44324 KiB", "36 MiB", "0" -> MB. */
const sizeMB = (v: string) => {
  const m = v.trim().match(/^(\d+)\s*(B|KiB|MiB|GiB)?$/);
  if (!m) return 0;
  const n = Number(m[1]);
  return m[2] === "GiB" ? n * 1024 : m[2] === "MiB" ? n : m[2] === "KiB" ? n / 1024 : n / 1048576;
};

/** One fdinfo file's DRM client statistics (Documentation/gpu/drm-usage-stats.rst); undefined when it has none. */
export function parseFdinfo(text: string, pid = 0): DrmClient | undefined {
  const kv = new Map<string, string>();
  for (const l of text.split("\n")) {
    const i = l.indexOf(":");
    if (i > 0 && l.startsWith("drm-")) kv.set(l.slice(0, i), l.slice(i + 1).trim());
  }
  const driver = kv.get("drm-driver");
  const id = kv.get("drm-client-id");
  if (!driver || !id) return undefined;
  const c: DrmClient = { pid, driver, pdev: kv.get("drm-pdev") ?? "", id, engines: {}, capacity: {}, cycles: {}, vramMB: 0 };
  for (const [k, v] of kv) {
    let m;
    if ((m = k.match(/^drm-engine-capacity-(.+)$/))) c.capacity[m[1]] = Number(v) || 1;
    else if ((m = k.match(/^drm-engine-(.+)$/))) c.engines[m[1]] = Number(v.replace(/\s*ns$/, "")) || 0;
    else if ((m = k.match(/^drm-total-cycles-(.+)$/))) (c.cycles[m[1]] ??= { c: 0, total: 0 }).total = Number(v) || 0;
    else if ((m = k.match(/^drm-cycles-(.+)$/))) (c.cycles[m[1]] ??= { c: 0, total: 0 }).c = Number(v) || 0;
    // The GPU's own memory (amdgpu "vram", xe "vram0"; older amdgpu "drm-memory-vram", which newer ones print too);
    // system memory isn't counted.
    else if ((m = k.match(/^drm-(resident|memory)-(.*vram.*|local.*)$/)) && (m[1] === "resident" || !kv.has(`drm-resident-${m[2]}`))) c.vramMB += sizeMB(v);
  }
  return c;
}

export type DrmLoad = {
  at: number;
  /** Per process: its busiest engine's use (%), and its VRAM (MB). */
  procs: Map<number, { gpuPct: number; gpuMemMB: number }>;
  /** Per device (PCI address, used only here): the busiest engine across every client seen. */
  devices: Map<string, { driver: string; utilPct: number; vramMB: number }>;
  /** Some DRM client could be read (a GPU and a driver with statistics). */
  any: boolean;
};

/** Busy % per client and engine between two readings of the same client. */
function clientUse(prev: DrmClient & { t: number }, cur: DrmClient, t: number): Record<string, number> {
  const out: Record<string, number> = {};
  const dt = (t - prev.t) * 1e6; // ns
  if (dt <= 0) return out;
  for (const [e, ns] of Object.entries(cur.engines)) {
    const d = ns - (prev.engines[e] ?? ns);
    if (d > 0) out[e] = Math.min(100, (100 * d) / dt / (cur.capacity[e] ?? 1));
  }
  for (const [e, cy] of Object.entries(cur.cycles)) {
    const p = prev.cycles[e];
    if (!p || cy.total <= p.total) continue;
    out[e] = Math.min(100, (100 * Math.max(0, cy.c - p.c)) / (cy.total - p.total));
  }
  return out;
}

/** Reads every DRM client the worker's user can see; each sample gives the use since the last one. */
export class DrmSampler {
  private prev = new Map<string, DrmClient & { t: number }>();
  constructor(private proc = "/proc") {}

  /** The clients now: each once (an fd shared by several processes counts for the lowest pid). */
  clients(): DrmClient[] {
    const seen = new Map<string, DrmClient>();
    let pids: string[] = [];
    try {
      pids = fs.readdirSync(this.proc).filter((n) => /^\d+$/.test(n));
    } catch {
      return [];
    }
    for (const p of pids.sort((a, b) => Number(a) - Number(b))) {
      let fds: string[];
      try {
        fds = fs.readdirSync(path.join(this.proc, p, "fd"));
      } catch {
        continue; // another user's process
      }
      for (const fd of fds) {
        let target = "";
        try {
          target = fs.readlinkSync(path.join(this.proc, p, "fd", fd));
        } catch {
          continue;
        }
        if (!target.startsWith("/dev/dri/")) continue;
        let text = "";
        try {
          text = fs.readFileSync(path.join(this.proc, p, "fdinfo", fd), "utf8");
        } catch {
          continue;
        }
        const c = parseFdinfo(text, Number(p));
        if (c && !seen.has(`${c.pdev}|${c.id}`)) seen.set(`${c.pdev}|${c.id}`, c);
      }
    }
    return [...seen.values()];
  }

  sample(now = Date.now(), clients = this.clients()): DrmLoad {
    const procs = new Map<number, { gpuPct: number; gpuMemMB: number }>();
    const perDev = new Map<string, { driver: string; engines: Record<string, number>; vramMB: number }>();
    const next = new Map<string, DrmClient & { t: number }>();
    for (const c of clients) {
      const key = `${c.pdev}|${c.id}`;
      const prev = this.prev.get(key);
      const use = prev ? clientUse(prev, c, now) : {};
      next.set(key, { ...c, t: now });
      // A process's GPU use is its busiest engine (copy aside), as Task Manager and the Windows counters count it.
      const busiest = Math.max(0, ...Object.entries(use).filter(([e]) => e !== "copy").map(([, v]) => v));
      const p = procs.get(c.pid) ?? { gpuPct: 0, gpuMemMB: 0 };
      procs.set(c.pid, { gpuPct: Math.min(100, p.gpuPct + busiest), gpuMemMB: p.gpuMemMB + c.vramMB });
      const d = perDev.get(c.pdev) ?? { driver: c.driver, engines: {}, vramMB: 0 };
      for (const [e, v] of Object.entries(use)) d.engines[e] = Math.min(100, (d.engines[e] ?? 0) + v);
      d.vramMB += c.vramMB;
      perDev.set(c.pdev, d);
    }
    this.prev = next;
    const devices = new Map([...perDev].map(([k, d]) => [k, { driver: d.driver, utilPct: Math.max(0, ...Object.entries(d.engines).filter(([e]) => e !== "copy").map(([, v]) => v)), vramMB: Math.round(d.vramMB) }]));
    return { at: now, procs, devices, any: clients.length > 0 };
  }
}

/** pci: the model (vendor:device). slot: this card's PCI address, as DRM clients name it. */
export type CardLoad = { card: string; slot?: string; pci: string; driver: string; utilPct?: number; vramUsedMB?: number; vramTotalMB?: number };

/** amdgpu's own counters (every user's work): gpu_busy_percent (absent or unsupported on old cards), VRAM in use. */
export function readAmdgpuCards(root = "/sys/class/drm"): CardLoad[] {
  const out: CardLoad[] = [];
  let cards: string[] = [];
  try {
    cards = fs.readdirSync(root).filter((n) => /^card\d+$/.test(n));
  } catch {
    return out;
  }
  const rd = (f: string) => {
    try {
      return fs.readFileSync(f, "utf8").trim();
    } catch {
      return undefined;
    }
  };
  for (const c of cards) {
    const d = path.join(root, c, "device");
    const uevent = rd(path.join(d, "uevent")) ?? "";
    const driver = uevent.match(/^DRIVER=(\S+)/m)?.[1] ?? "";
    if (driver !== "amdgpu") continue;
    const slot = uevent.match(/^PCI_SLOT_NAME=(\S+)/m)?.[1];
    const v = rd(path.join(d, "vendor"))?.replace(/^0x/, "");
    const dev = rd(path.join(d, "device"))?.replace(/^0x/, "");
    const busy = rd(path.join(d, "gpu_busy_percent"));
    const used = rd(path.join(d, "mem_info_vram_used"));
    const total = rd(path.join(d, "mem_info_vram_total"));
    out.push({
      card: c,
      ...(slot ? { slot } : {}),
      pci: `${v}:${dev}`,
      driver,
      ...(busy && /^\d+$/.test(busy) ? { utilPct: Number(busy) } : {}),
      ...(used && /^\d+$/.test(used) ? { vramUsedMB: Math.round(Number(used) / 1048576) } : {}),
      ...(total && /^\d+$/.test(total) ? { vramTotalMB: Math.round(Number(total) / 1048576) } : {}),
    });
  }
  return out;
}

/** The PCI id ("10de:2204") of a device by its address, read once per device. */
const pciIds = new Map<string, string>();
export function pciIdOf(pdev: string, root = "/sys/bus/pci/devices"): string | undefined {
  if (pciIds.has(pdev)) return pciIds.get(pdev);
  try {
    const v = fs.readFileSync(path.join(root, pdev, "vendor"), "utf8").trim().replace(/^0x/, "");
    const d = fs.readFileSync(path.join(root, pdev, "device"), "utf8").trim().replace(/^0x/, "");
    pciIds.set(pdev, `${v}:${d}`);
    return `${v}:${d}`;
  } catch {
    return undefined;
  }
}

/** ioreg -r -d 1 -c IOAccelerator: each accelerator's utilization and memory in use. */
export function parseIoreg(out: string): { utilPct: number; memUsedMB?: number }[] {
  const res: { utilPct: number; memUsedMB?: number }[] = [];
  for (const m of out.matchAll(/"PerformanceStatistics" = \{([^}]*)\}/g)) {
    const kv = new Map<string, number>();
    for (const p of m[1].matchAll(/"([^"]+)"=(\d+)/g)) kv.set(p[1], Number(p[2]));
    const util = kv.get("Device Utilization %") ?? kv.get("GPU Activity(%)");
    if (util === undefined) continue;
    const mem = kv.get("In use system memory") ?? kv.get("vramUsedBytes");
    res.push({ utilPct: util, ...(mem !== undefined ? { memUsedMB: Math.round(mem / 1048576) } : {}) });
  }
  return res;
}

export const readIoreg = (): Promise<string> =>
  new Promise((resolve) => execFile("ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (_e, out) => resolve(String(out ?? ""))));
