// Plugin jobs on the coordinator: checking a plugin's parameters, choosing on each worker the install and
// the parameter values its probes support (e.g. device GPU -> OPTIX where that passed, else CUDA), keeping a split
// job on installs with one build fingerprint, and sizing its pieces. Nothing here knows any particular plugin.
import { argPathProblem, compareVersions, defRegex, installMeets, lengthDef, parseNeed, type Loaded, type Need, type PluginDef, type SplitKind, type ToolDef, type ToolInstall } from "@maison/shared";

/** What the coordinator keeps of a plugin job (jobs.plugin_json). */
export type PluginSpec = {
  name: string;
  hash: string;
  /** Parameters as given (defaults filled in), before they are resolved per worker. */
  params: Record<string, string>;
  split: SplitKind | "none";
  gpu: boolean;
  /** Same work, same footprint: plugin, parameters, and the content of its input files. */
  key: string;
  /** All pieces of a split job run on installs with this fingerprint. */
  fingerprint?: string;
  /** All pieces run on installs of this version of the tool (split.sameVersion). */
  version?: string;
  unit: string;
  units: string;
  /** "blender-render scene.blend", for people. */
  title: string;
  /** The plugin says running a piece twice is harmless: late pieces may be copied onto an idle machine. */
  idempotent?: boolean;
  /** A plugin a repository brought (approved by the owner for it): which repository, and its folder's manifest. */
  from?: { repo: string; manifest: string };
  /** A stage of a split job, not a piece: length, join or check. It runs the stage's tool, not on the GPU. */
  stage?: "length" | "join" | "check";
  /** The check's seam scoring: the pieces' times and the input's frame rate. */
  seams?: { pieces: [number, number][]; fps?: number };
  /** The time limit asked for the pieces (a stage job keeps it for the pieces it starts). */
  timeoutSec?: number;
};

export class ParamError extends Error {}

/** The parameters checked against the plugin, as strings, with defaults; `files` are the paths of the files sent. */
export function checkParams(plugin: PluginDef, raw: Record<string, unknown>, files?: Set<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(raw)) if (!(k in plugin.params)) throw new ParamError(`${plugin.name} has no parameter "${k}" (it has: ${Object.keys(plugin.params).join(", ") || "none"})`);
  for (const [k, p] of Object.entries(plugin.params)) {
    let v = raw[k];
    if (v === undefined || v === null || v === "") v = p.default;
    if (v === undefined) {
      if (p.required) throw new ParamError(`${plugin.name} needs "${k}": ${p.description}`);
      continue;
    }
    const s = String(v).trim();
    const bad = (why: string) => new ParamError(`${plugin.name} ${k}=${JSON.stringify(s)}: ${why}`);
    switch (p.type) {
      case "int":
      case "number": {
        const n = Number(s);
        if (!Number.isFinite(n) || (p.type === "int" && !Number.isInteger(n))) throw bad(`not ${p.type === "int" ? "a whole number" : "a number"}`);
        if (p.min !== undefined && n < p.min) throw bad(`below ${p.min}`);
        if (p.max !== undefined && n > p.max) throw bad(`above ${p.max}`);
        break;
      }
      case "bool":
        if (!/^(true|false)$/i.test(s)) throw bad("not true or false");
        break;
      case "enum": {
        const hits = (p.list ? s.split(",").map((x) => x.trim()).filter(Boolean) : [s]).map((x) => p.values?.find((y) => y.toLowerCase() === x.toLowerCase()) ?? x);
        const wrong = hits.filter((x) => !p.values?.includes(x));
        if (!hits.length || wrong.length) throw bad(`${p.list ? "a list of" : "one of"} ${p.values?.join(", ")}${p.list && wrong.length ? ` (not: ${wrong.join(", ")})` : ""}`);
        out[k] = [...new Set(hits)].join(",");
        continue;
      }
      case "args": {
        // A JSON list of strings (what the CLI and MCP send); files sent are marked "maison-in:<path>", outputs "maison-out:<name>".
        let list: unknown = v;
        if (typeof v === "string") {
          try {
            list = s.startsWith("[") ? JSON.parse(s) : s.split(/\s+/).filter(Boolean);
          } catch {
            throw bad("not a list of arguments");
          }
        }
        if (!Array.isArray(list) || list.some((x) => typeof x !== "string") || list.length > 500) throw bad("not a list of at most 500 arguments");
        for (const a of list as string[]) {
          if (/[\0\r\n]/.test(a) || a.length > 4000) throw bad(`argument ${JSON.stringify(a.slice(0, 40))} has a line break or is too long`);
          const inp = a.match(/^maison-in:(.+)$/);
          if (inp && files && !files.has(inp[1])) throw bad(`${inp[1]} is not among the files sent`);
          const outp = a.match(/^maison-out:(.+)$/);
          if (outp && !/^[\w][\w .+=@,-]{0,199}$/.test(outp[1])) throw bad(`output name ${JSON.stringify(outp[1])}: a plain file name`);
          const why = argPathProblem(a);
          if (why) throw bad(why);
        }
        out[k] = JSON.stringify(list);
        continue;
      }
      case "file": {
        const rel = s.replace(/\\/g, "/").replace(/^\.\//, "");
        if (p.ext?.length && !p.ext.some((e) => rel.toLowerCase().endsWith(e.toLowerCase()))) throw bad(`not a ${p.ext.join(" or ")} file`);
        if (files && !files.has(rel)) throw bad("not among the files sent");
        out[k] = rel;
        continue;
      }
      default:
        if (s.length > 1000) throw bad("too long");
        if (p.pattern && !defRegex(p.pattern).test(s)) throw bad(`does not match ${p.pattern}`);
    }
    out[k] = s;
  }
  // Exactly one of each set (a page sent or an address).
  for (const set of plugin.oneOf) {
    const given = set.filter((k) => out[k] !== undefined);
    if (given.length !== 1) throw new ParamError(`${plugin.name} needs ${given.length ? "only " : ""}one of ${set.map((k) => `"${k}"`).join(", ")}${given.length ? ` (given: ${given.join(", ")})` : ""}: ${set.map((k) => `${k}: ${plugin.params[k].description}`).join("; ")}`);
  }
  return out;
}

/** Does the job use a GPU (its parameters pick values the plugin marks as GPU)? */
export function usesGpu(plugin: PluginDef, params: Record<string, string>): boolean {
  return Object.entries(plugin.params).some(([k, p]) => {
    const v = params[k];
    if (v === undefined || !p.gpu?.length) return false;
    const vals = p.list ? v.split(",") : [v];
    return vals.some((x) => (p.choose?.[x] ?? [x]).every((c) => p.gpu!.includes(c)));
  });
}

/** The tool capabilities a job's parameters use: enum values' needs (codec libx264 -> libx264) and caps patterns. */
export function usedCaps(plugin: PluginDef, tool: ToolDef | undefined, params: Record<string, string>): string[] {
  const out = new Set(askedCaps(plugin, params).map((c) => c.cap));
  for (const [k, p] of Object.entries(plugin.params)) {
    const v = params[k];
    if (v === undefined || !p.needs) continue;
    for (const x of p.list ? v.split(",") : [v]) for (const c of p.choose?.[x] ?? [x]) if (p.needs[c]) out.add(parseNeed(p.needs[c]).cap ?? p.needs[c]);
  }
  return [...out].filter((c) => tool?.capabilities[c]);
}

/**
 * What every piece of one split must share (one encoder per job). When each encoder the job uses reported its own
 * version in its test encode (x264's core and revision, x265's version), those versions: two FFmpeg builds with the
 * same encoder make interchangeable pieces. Otherwise the whole build (its fingerprint). A GPU encoder adds the GPU
 * model, so GPU generations never mix. `gpuModel`: the worker's GPU(s), for that.
 */
export function buildKey(plugin: PluginDef, tool: ToolDef | undefined, params: Record<string, string>, t: ToolInstall, gpuModel?: string): string {
  const caps = usedCaps(plugin, tool, params);
  // Pieces joined into one stream (a time split) also keep to one GPU model: two NVENC generations make a seam.
  // Separate outputs (a render's frames) don't. An unknown GPU (not reported yet) is "?": the coordinator decides
  // at dispatch (Coordinator.resolveFor).
  const gpu = plugin.split?.by.includes("time") && caps.some((c) => tool!.capabilities[c].gpu) ? `|gpu:${gpuModel ?? "?"}` : "";
  const versions = caps.map((c) => {
    const prov = tool!.capabilities[c].provides;
    const v = prov ? t.provides?.[prov] : undefined;
    return v && v !== "true" ? `${c}=${v}` : undefined;
  });
  // An install worker.json gives its own name (often a patched or tuned build) is only ever its own build.
  const named = t.custom && t.name !== `${t.tool}@${t.version}`;
  if (caps.length && versions.every(Boolean) && !named) return `encoder:${versions.join(",")}${gpu}`;
  return `${t.fingerprint}${gpu}`;
}

/** The capabilities a parameter's value asks for by name (its caps pattern, e.g. the encoder after -c:v). */
export function askedCaps(plugin: PluginDef, params: Record<string, string>): { param: string; cap: string }[] {
  const out: { param: string; cap: string }[] = [];
  for (const [k, p] of Object.entries(plugin.params)) {
    const v = params[k];
    if (!p.caps || v === undefined) continue;
    const text = p.type === "args" ? (JSON.parse(v) as string[]).join(" ") : v;
    for (const m of text.matchAll(defRegex(p.caps, "g"))) {
      const cap = (m.groups?.cap ?? m[1] ?? "").toLowerCase();
      if (cap && !out.some((o) => o.cap === cap)) out.push({ param: k, cap });
    }
  }
  return out;
}

/** What a stage of a split job runs: the stage's tool, no parameter choices and no needs of the pieces' tool. */
export function stagePlugin(plugin: PluginDef, stage: NonNullable<PluginSpec["stage"]>, params: Record<string, string> = {}): PluginDef {
  const tool = (stage === "join" ? plugin.join?.tool : (stage === "length" ? lengthDef(plugin, params) : plugin.split?.length)?.tool) ?? plugin.tool;
  // The stage keeps the plugin's needs of its own tool when that is another tool (the join's images:compare).
  const own = tool !== plugin.tool ? plugin.needs.filter((n) => parseNeed(n).name === tool) : [];
  return { ...plugin, tool, needs: own, params: {}, ...(stage === "join" ? {} : { failures: [] }) };
}

/** compare: a seam check that encodes whole also gets the pieces' encoder resolved on its machine. */
export type Resolved = { install: ToolInstall; params: Record<string, string>; caps: string[]; compare?: Resolved };

/**
 * On a worker with these installs: the install to run (preferred first, then newest) and the parameters resolved
 * for it ("GPU" becomes the first of its choices that install's probes passed), or why none will do.
 */
export function resolveOn(plugin: PluginDef, spec: Pick<PluginSpec, "params" | "fingerprint" | "version">, tools: ToolInstall[], jobNeeds: string[] = [], keyOf: (t: ToolInstall) => string = (t) => t.fingerprint): Resolved | { why: string } {
  const needs: Need[] = [...plugin.needs, ...jobNeeds].map((n) => parseNeed(n)).filter((n) => n.name === plugin.tool);
  const all = tools.filter((t) => t.tool === plugin.tool);
  if (!all.length) return { why: `no ${plugin.tool}` };
  const fit = all.filter((t) => needs.every((n) => installMeets(t, n)));
  if (!fit.length) {
    // A capability need its probe refused: say which and why ("has no checkpoint (its reply did not show it)").
    const why = (t: ToolInstall) => {
      const n = needs.find((x) => !installMeets(t, x))!;
      const c = n.cap && t.caps[n.cap];
      return c && !c.ok && n.op === "has" && !n.install ? `${t.name} has no ${n.cap}${c.detail ? ` (${c.detail})` : ""}` : `${t.name}: not ${n.raw}`;
    };
    return { why: all.map(why).join("; ") };
  }
  const built = spec.fingerprint ? fit.filter((t) => keyOf(t) === spec.fingerprint) : fit;
  if (!built.length) return { why: `${fit.map((t) => t.name).join(", ")}: ${spec.fingerprint!.startsWith("encoder:") ? `another encoder than the other pieces' (${spec.fingerprint!.slice(8)}; here ${fit.map((t) => [t, keyOf(t)] as const).map(([t, k]) => (k.startsWith("encoder:") ? k.slice(8) : t.custom && t.name !== `${t.tool}@${t.version}` ? "a build of its own name, compared whole" : "no version reported")).join(", ")})` : `another build than the other pieces' (${spec.fingerprint})`}` };
  const same = spec.version ? built.filter((t) => t.version === spec.version) : built;
  if (!same.length) return { why: `${built.map((t) => t.name).join(", ")}: not ${plugin.tool} ${spec.version}, the version the other pieces use` };
  const order = [...same].sort((a, b) => Number(!!b.preferred) - Number(!!a.preferred) || (compareVersions(b.version, a.version) ?? 0));
  let why = "";
  for (const inst of order) {
    const params = { ...spec.params };
    const caps: string[] = [];
    let ok = true;
    for (const [k, p] of Object.entries(plugin.params)) {
      const v = params[k];
      if (v === undefined || p.type !== "enum") continue;
      const picks: string[] = [];
      for (const one of p.list ? v.split(",") : [v]) {
        const choices = p.choose?.[one] ?? [one];
        const pick = choices.find((c) => !p.needs?.[c] || inst.caps?.[p.needs[c]]?.ok);
        if (!pick) {
          ok = false;
          why = `${inst.name} can't do ${k}=${one} (${choices.map((c) => `${p.needs?.[c] ?? c}: ${inst.caps?.[p.needs?.[c] ?? ""]?.detail ?? "not probed"}`).join("; ")})`;
          break;
        }
        picks.push(pick);
        if (p.needs?.[pick]) caps.push(p.needs[pick]);
      }
      if (!ok) break;
      params[k] = picks.join(",");
    }
    // Capabilities a value names (e.g. an encoder): one the tool's probes looked at must have passed here.
    for (const { param, cap } of ok ? askedCaps(plugin, params) : []) {
      const c = inst.caps?.[cap];
      if (!c || c.ok) {
        if (c) caps.push(cap);
        continue;
      }
      ok = false;
      why = `${inst.name} has no ${cap} (${c.detail ?? "refused"}), which ${param} asks for`;
      break;
    }
    if (ok) return { install: inst, params, caps };
  }
  return { why };
}

/**
 * Items per piece: about `perSlot` pieces for each slot that can run them; once the time per item is known, pieces
 * of about `pieceSec` (never under a quarter of that, so start-up costs stay small).
 */
export function pieceSize(n: number, slots: number, split: NonNullable<PluginDef["split"]>, itemMs?: number, fixed?: number): number {
  if (fixed) return Math.max(1, Math.min(n, fixed));
  let size = Math.ceil(n / (Math.max(1, slots) * split.perSlot));
  if (itemMs && itemMs > 0) {
    const target = (split.pieceSec * 1000) / itemMs;
    if (size > target) size = Math.round(target);
    if (size < target / 4) size = Math.ceil(target / 4);
  }
  if (split.maxPiece) size = Math.min(size, split.maxPiece);
  return Math.max(1, Math.min(n, size));
}

/** n items in pieces of `size`, the remainder spread over the first ones (so they differ by at most one). */
export function evenSizes(n: number, size: number): number[] {
  const count = Math.ceil(n / size);
  const base = Math.floor(n / count);
  const extra = n % count;
  return Array.from({ length: count }, (_, i) => base + (i < extra ? 1 : 0));
}

/** A plugin's title for people: its name and its file parameters. */
export function pluginTitle(plugin: Loaded<PluginDef>, params: Record<string, string>): string {
  const files = Object.entries(plugin.params).filter(([k, p]) => p.type === "file" && params[k]).map(([k]) => params[k].split("/").pop());
  return [plugin.name, ...files].join(" ");
}
