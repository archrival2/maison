// Worker facts and job `needs`. A fact is a flat name=value pair: built in (os, arch, cores, memoryMB,
// each toolchain's versions, labels, what the worker measures about itself) or produced by a probe in the worker's
// config. A `needs` entry is "name" (present and not "false"), "name=value" (equal; for versions, "16" also
// matches 16.2), or "name>=version".
// A tool with installs (tool definitions) is matched install by install: "blender>=5.3", "blender@nightly" (an
// install's name), "blender:optix" (a capability its probe proved), or together "blender@nightly:optix>=5.4".
import type { ToolInstall, WorkerInfo } from "./protocol.js";
import { chipLack, hardwareFacts, type GpuInfo, type GpuVendor, type Hardware } from "./hardware.js";

/**
 * What the worker's tool probes proved: a capability that ran on a GPU marks that GPU's interface "used".
 * Blender's cuda/optix -> NVIDIA CUDA; FFmpeg's *_nvenc, *_qsv, *_amf, *_videotoolbox -> that vendor's engine.
 */
const TOOL_PROOF: { tool: string; cap: RegExp; vendor: GpuVendor; kind: "apis" | "media"; key: string; label: (cap: string) => string }[] = [
  { tool: "blender", cap: /^(cuda|optix)$/, vendor: "nvidia", kind: "apis", key: "cuda", label: (c) => `Blender ${c === "optix" ? "OptiX" : "CUDA"}` },
  { tool: "blender", cap: /^hip$/, vendor: "amd", kind: "apis", key: "rocm", label: () => "Blender HIP" },
  { tool: "blender", cap: /^oneapi$/, vendor: "intel", kind: "apis", key: "oneapi", label: () => "Blender oneAPI" },
  { tool: "blender", cap: /^metal$/, vendor: "apple", kind: "apis", key: "metal", label: () => "Blender Metal" },
  { tool: "ffmpeg", cap: /_nvenc$/, vendor: "nvidia", kind: "media", key: "nvenc", label: (c) => `FFmpeg ${c}` },
  { tool: "ffmpeg", cap: /_qsv$/, vendor: "intel", kind: "media", key: "qsv", label: (c) => `FFmpeg ${c}` },
  { tool: "ffmpeg", cap: /_amf$/, vendor: "amd", kind: "media", key: "amf", label: (c) => `FFmpeg ${c}` },
  { tool: "ffmpeg", cap: /_videotoolbox$/, vendor: "apple", kind: "media", key: "videotoolbox", label: (c) => `FFmpeg ${c}` },
];

/** GPUs with what the tools proved marked "used" (the first proof per interface names itself in `by`). */
export function gpusProved(gpus: GpuInfo[] | undefined, tools: ToolInstall[] | undefined): GpuInfo[] | undefined {
  if (!gpus || !tools?.length) return gpus;
  return gpus.map((g) => {
    const out: GpuInfo = { ...g, apis: { ...g.apis }, media: { ...g.media } };
    // A tool that tried every way it has to use an engine and failed (FFmpeg's encoders for NVENC on a card without
    // one, say): unusable, unless another proves it.
    for (const p of TOOL_PROOF) {
      if (p.vendor !== g.vendor || p.kind !== "media") continue;
      const tried = tools.filter((t) => t.tool.toLowerCase() === p.tool).flatMap((t) => Object.entries(t.caps ?? {}).filter(([c]) => p.cap.test(c)));
      if (chipLack(out.media[p.key]?.why)) continue; // known from the chip: stays so
      if (tried.length && tried.every(([, r]) => !r.ok) && out.media[p.key]?.state !== "used")
        out.media[p.key] = { ...(out.media[p.key] ?? {}), state: "unusable", why: `${p.tool}: ${tried.map(([c]) => c).join(", ")} failed` };
    }
    for (const t of tools)
      for (const [cap, r] of Object.entries(t.caps ?? {})) {
        if (!r.ok) continue;
        for (const p of TOOL_PROOF) {
          if (p.tool !== t.tool.toLowerCase() || p.vendor !== g.vendor || !p.cap.test(cap)) continue;
          const cur = out[p.kind][p.key];
          // Used already; or the chip has none (a working encoder is another GPU's).
          if (cur?.state === "used" || chipLack(cur?.why)) continue;
          out[p.kind][p.key] = { ...(cur ?? {}), state: "used", by: p.label(cap) };
        }
      }
    return out;
  });
}

export type Need = { raw: string; name: string; op: "has" | "=" | ">="; value?: string; install?: string; cap?: string };

const NEED_RE = /^\s*([A-Za-z0-9][\w.+-]*)(?:@([\w.+-]+))?(?::([A-Za-z0-9][\w.-]*))?\s*(?:(>=|=)\s*(\S.*?))?\s*$/;

/** Parse one needs entry; throws with a readable message when it isn't one. */
export function parseNeed(raw: string): Need {
  const m = raw.match(NEED_RE);
  if (!m) throw new Error(`needs entry "${raw}" is not "name", "name=value", "name>=version" or "tool@install:capability>=version"`);
  const name = m[1].toLowerCase();
  const extra = { ...(m[2] ? { install: m[2].toLowerCase() } : {}), ...(m[3] ? { cap: m[3].toLowerCase() } : {}) };
  if (!m[4]) return { raw: raw.trim(), name, op: "has", ...extra };
  return { raw: raw.trim(), name, op: m[4] as "=" | ">=", value: m[5], ...extra };
}

/** Does this install meet the entry (which names its tool)? */
export function installMeets(i: ToolInstall, n: Need): boolean {
  if (i.tool.toLowerCase() !== n.name) return false;
  if (n.install) {
    const nm = i.name.toLowerCase();
    if (nm !== n.install && nm !== `${n.name}@${n.install}`) return false;
  }
  if (n.cap && !i.caps?.[n.cap]?.ok) return false;
  if (n.op === "=") return equalsValue(i.version, n.value!);
  if (n.op === ">=") return (compareVersions(i.version, n.value!) ?? -1) >= 0;
  return true;
}

/** "blender@5.3.1 (optix, cuda)" for messages. */
export const describeInstall = (i: ToolInstall) => {
  const ok = Object.entries(i.caps ?? {}).filter(([, c]) => c.ok).map(([k]) => k);
  return `${i.name}${ok.length ? ` (${ok.join(", ")})` : ""}`;
};

const OS_FAMILIES = ["macos", "linux", "windows"];

/** All facts of a worker: built-in ones derived from its info, then its own (measured or probed) facts. */
export function factsOf(i: Pick<WorkerInfo, "os" | "cpuCores" | "memTotalMB" | "capabilities" | "labels"> & { facts?: Record<string, string>; tools?: ToolInstall[]; hardware?: Hardware }): Record<string, string> {
  const f: Record<string, string> = {
    os: i.os.family,
    arch: i.os.arch,
    cores: String(i.cpuCores),
    memorymb: String(i.memTotalMB),
  };
  // Installed only outside PATH: no fact, since a job that asks for nothing doesn't get it.
  for (const c of i.capabilities) if (c.versions.length || !c.installs) f[c.type.toLowerCase()] = c.versions.length ? c.versions.join(" ") : "true";
  for (const c of i.capabilities) for (const [t, v] of Object.entries(c.tools ?? {})) f[t.toLowerCase()] ??= v;
  for (const l of i.labels ?? []) f[l.toLowerCase()] ??= "true";
  // Hardware: cpu.*, virt.*, disk.* (a probe in the worker's config may still say otherwise).
  Object.assign(f, hardwareFacts(i.hardware));
  for (const [k, v] of Object.entries(i.facts ?? {})) f[k.toLowerCase()] = v;
  // Tool installs: the tool's versions, as a fact (e.g. blender = "5.3.1 5.4.0").
  for (const t of i.tools ?? []) f[t.tool.toLowerCase()] = [...new Set([...(f[t.tool.toLowerCase()] ?? "").split(" ").filter(Boolean), t.version])].join(" ");
  // What installs' capabilities stand for (an encoder built into ffmpeg: x265 = "3.6"), unless a tool of that name says.
  const own = new Set((i.tools ?? []).map((t) => t.tool.toLowerCase()));
  for (const t of i.tools ?? [])
    for (const [k, v] of Object.entries(t.provides ?? {})) if (!own.has(k.toLowerCase())) f[k.toLowerCase()] = [...new Set([...(f[k.toLowerCase()] ?? "").split(" ").filter(Boolean), v])].join(" ");
  return f;
}

/** "8" / "8.0" / "8.0.*" match "8.0.404"; leading "v" ignored. */
export function versionMatches(version: string, wanted: string): boolean {
  const v = version.replace(/^v/, "");
  const p = wanted.replace(/^v/, "").replace(/\.?\*$/, "").replace(/\.$/, "");
  return !p || v === p || v.startsWith(p + ".") || v.startsWith(p + "-");
}

/** Numeric comparison of dotted versions ("16.2" vs "16.10"); undefined when either has no leading number. */
export function compareVersions(a: string, b: string): number | undefined {
  const pa = a.match(/^v?(\d+(?:\.\d+)*)/)?.[1];
  const pb = b.match(/^v?(\d+(?:\.\d+)*)/)?.[1];
  if (!pa || !pb) return undefined;
  const xa = pa.split(".").map(Number);
  const xb = pb.split(".").map(Number);
  for (let k = 0; k < Math.max(xa.length, xb.length); k++) {
    const d = (xa[k] ?? 0) - (xb[k] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** "16" matches "16.2" and "16.2.1"; "16.2" doesn't match "16.20". Otherwise equality, ignoring case. */
function equalsValue(have: string, want: string): boolean {
  const h = have.toLowerCase();
  const w = want.toLowerCase();
  if (h === w) return true;
  return /^v?\d+(\.\d+)*$/.test(w) && (h.startsWith(w + ".") || h.startsWith(w + "-") || h.replace(/^v/, "").startsWith(w.replace(/^v/, "") + "."));
}

/** Does a worker with these facts meet the entry? A fact with several values ("8.0.404 10.0.100") meets it if any value does. */
export function meets(facts: Record<string, string>, n: Need, tools?: ToolInstall[]): boolean {
  if (tools?.some((t) => t.tool.toLowerCase() === n.name)) return tools.some((t) => installMeets(t, n));
  if (n.install || n.cap) return false;
  // A bare OS family ("linux") means os=linux.
  if (n.op === "has" && OS_FAMILIES.includes(n.name) && !(n.name in facts)) return facts.os === n.name;
  const have = facts[n.name];
  if (have === undefined) return false;
  const values = have.split(/[\s,]+/).filter(Boolean);
  if (n.op === "has") return have.toLowerCase() !== "false" && have !== "";
  if (n.op === "=") return have.toLowerCase() === n.value!.toLowerCase() || values.some((v) => equalsValue(v, n.value!));
  return values.some((v) => (compareVersions(v, n.value!) ?? -1) >= 0);
}

/** What a worker has for an entry, for messages: "xcode=15.4" or "no xcode". */
export function haveFor(facts: Record<string, string>, n: Need, tools?: ToolInstall[]): string {
  const ins = (tools ?? []).filter((t) => t.tool.toLowerCase() === n.name);
  if (ins.length) return ins.map(describeInstall).join(", ");
  if (n.op === "has" && OS_FAMILIES.includes(n.name) && !(n.name in facts)) return `os=${facts.os}`;
  const v = facts[n.name];
  return v === undefined ? `no ${n.name}` : `${n.name}=${v}`;
}

export type Candidate = { workerId: string; facts: Record<string, string>; tools?: ToolInstall[] };

/**
 * Why no worker meets all the entries, or undefined when one does: the entries no worker meets at all, else that
 * no single worker meets them together; then the closest workers (fewest unmet entries) and what they have.
 */
export function unmetNeeds(needs: Need[], workers: Candidate[]): string | undefined {
  if (!needs.length) return undefined;
  const misses = workers.map((w) => ({ w, miss: needs.filter((n) => !meets(w.facts, n, w.tools)) }));
  if (misses.some((m) => !m.miss.length)) return undefined;
  if (!workers.length) return `no worker that can run this job is registered`;
  const nobody = needs.filter((n) => misses.every((m) => m.miss.includes(n)));
  const head = nobody.length
    ? `no worker meets ${nobody.map((n) => `"${n.raw}"`).join(", ")}`
    : `no single worker meets all of ${needs.map((n) => `"${n.raw}"`).join(", ")}`;
  const fewest = Math.min(...misses.map((m) => m.miss.length));
  const closest = misses.filter((m) => m.miss.length === fewest).sort((a, b) => a.w.workerId.localeCompare(b.w.workerId));
  // Group workers that have the same thing for the entries they miss.
  const groups = new Map<string, string[]>();
  for (const m of closest) {
    const have = m.miss.map((n) => haveFor(m.w.facts, n, m.w.tools)).join(", ");
    groups.set(have, [...(groups.get(have) ?? []), m.w.workerId]);
  }
  // Workers that have something (an older version, another OS) first: that's usually the near miss.
  const lines = [...groups].sort((a, b) => Number(/^no /.test(a[0])) - Number(/^no /.test(b[0]))).map(([have, ids]) => `${ids.join(", ")} ${ids.length > 1 ? "have" : "has"} ${have}`);
  return `${head}. Closest: ${lines.join("; ")}`;
}
