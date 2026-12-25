// Running a plugin job on a worker: the command from the plugin's template, and what its output says:
// items finished (progress), and failures the plugin classifies as the machine's (try elsewhere) or the input's.
import { argPathProblem, safeRelative, workerPathInside, workerPathOf, readInside } from "@maison/shared";
import fs from "node:fs";
import path from "node:path";
import { defRegex, expand, fill, lengthDef, shardLength, skippedDir, skippedFile, type JobSpec, type JobSummary, type Loaded, type PluginDef, type Tpl, type TplVars } from "@maison/shared";
import { LineCutter } from "./lines.js";
import { jsonAt } from "./service.js";

/** Seconds as a template value: at most 6 decimals, no exponent. */
const secs = (n: number) => String(Math.round(n * 1e6) / 1e6);

/** Every file under a folder, as paths from it with "/", sorted. */
function filesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of names) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!skippedDir(e.name)) walk(path.join(dir, e.name), r);
      } else if (e.isFile() && !skippedFile(e.name)) out.push(r);
    }
  };
  walk(root, "");
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * A file read in place on this machine (worker:PATH): only inside a folder worker.json sharedFolders lists
 * (checked again here, after the coordinator), and it must exist.
 */
export function sharedFile(p: string, folders: string[]): string {
  const fam = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
  if (!workerPathInside(p, folders, fam)) throw new Error(`worker:${p} is not inside a folder this worker shares (sharedFolders: ${folders.join(", ") || "none listed"})`);
  const real = path.resolve(p);
  if (!fs.existsSync(real) || !fs.statSync(real).isFile()) throw new Error(`worker:${p}: no such file on this machine`);
  // A link inside the folder that points out of it doesn't count. Compared as the disk spells both: native
  // realpath gives the case on disk, so on a case-sensitive Mac volume "shared" isn't the shared "Shared".
  const target = fs.realpathSync.native(real);
  const realFolders = folders.filter((f) => fs.existsSync(f)).map((f) => fs.realpathSync.native(f));
  if (!workerPathInside(target, realFolders, fam === "windows" ? "windows" : "linux")) throw new Error(`worker:${p} leads outside the shared folders (${target})`);
  return real;
}

/** The template values for one job: the install, the plugin's folder, the output folder, its parameters and piece. */
/** Big inputs a job may stream: the files its "stream" parameters name, as paths among the files sent. */
export function streamedInputs(plugin: PluginDef, job: JobSpec): string[] {
  const out: string[] = [];
  for (const [k, p] of Object.entries(plugin.params)) {
    const v = job.plugin?.params[k];
    if (!p.stream || v === undefined) continue;
    if (p.type === "file") out.push(safeRelative(v) ?? v);
    if (p.type === "args")
      for (const a of JSON.parse(v) as string[]) {
        const m = a.match(/^maison-in:(.+)$/);
        if (m) out.push(safeRelative(m[1]) ?? m[1]);
      }
  }
  return out;
}

/** Streamed below this size, a file is copied as before (the copy is cheap and cached for the next job). */
export const STREAM_MIN_BYTES = Number(process.env.MAISON_STREAM_MIN_BYTES) || 256 << 20;

export function pluginVars(plugin: Loaded<PluginDef>, job: JobSpec, o: { inputsDir?: string; outDir: string; tmp: string; sharedFolders?: string[]; streamed?: Map<string, string> }): TplVars {
  const r = job.plugin!;
  const vars: TplVars = { tool: r.install.path, def: plugin.dir, out: o.outDir, tmp: o.tmp, arch: process.arch };
  const inFiles = (rel: string) => {
    const s = o.streamed?.get(safeRelative(rel) ?? rel);
    if (s) return s;
    if (!o.inputsDir) throw new Error(`the plugin needs input files, and none were sent`);
    const p = path.join(o.inputsDir, ...rel.split("/"));
    // Inside the folder, not beside it: ".../1" must not reach ".../10".
    const base = path.resolve(o.inputsDir);
    if (!safeRelative(rel) || (path.resolve(p) !== base && !path.resolve(p).startsWith(base + path.sep))) throw new Error(`${rel} is outside the files sent`);
    return p;
  };
  for (const [k, p] of Object.entries(plugin.params)) {
    const v = r.params[k];
    if (v === undefined) continue;
    if (p.type === "args") {
      // Files sent and outputs are marked by the CLI: "maison-in:<path>" and "maison-out:<name>".
      vars[k] = (JSON.parse(v) as string[]).map((a) => {
        const onWorker = workerPathOf(a);
        if (onWorker) return sharedFile(onWorker, o.sharedFolders ?? []);
        const inp = a.match(/^maison-in:(.+)$/);
        if (inp) return inFiles(inp[1]);
        const outp = a.match(/^maison-out:(.+)$/);
        if (outp) {
          if (/[\\/]|^\.\.?$/.test(outp[1])) throw new Error(`output ${outp[1]} must be a plain file name`);
          return path.join(o.outDir, outp[1]);
        }
        // Checked here too: the worker doesn't take the coordinator's word for it.
        const why = argPathProblem(a);
        if (why) throw new Error(why);
        return a;
      });
    } else vars[k] = p.type === "file" ? inFiles(v) : v;
  }
  const stage = r.stage;
  if (stage === "length") vars.target = vars[plugin.split?.of ?? ""] as string;
  if (stage === "check") {
    // The joined result: the first file of what the join kept (under .result/ when the input came too).
    const all = o.inputsDir ? filesUnder(o.inputsDir) : [];
    const first = all.find((f) => f.startsWith(".result/")) ?? all[0];
    if (!first) throw new Error("the joined result was not sent");
    vars.target = path.join(o.inputsDir!, ...first.split("/"));
  }
  if (stage === "join") {
    // Every piece's outputs, in piece order (.parts/<piece>/...), and two lists of them for tools that read one.
    const root = path.join(o.inputsDir ?? "", ".parts");
    const parts = filesUnder(root).map((f) => path.join(root, ...f.split("/")));
    if (!parts.length) throw new Error("no outputs of the pieces were sent");
    vars.parts = parts;
    const plain = path.join(o.tmp, "parts.txt");
    const concat = path.join(o.tmp, "parts-concat.txt");
    fs.writeFileSync(plain, parts.join("\n") + "\n");
    // ffmpeg's concat demuxer: file '<path>', with ' written as '\''.
    fs.writeFileSync(concat, parts.map((f) => `file '${f.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n") + "\n");
    vars.list = plain;
    vars["list:concat"] = concat;
  }
  const s = stage ? undefined : job.shard;
  if (s?.time) {
    vars.shard = s.index;
    vars.count = s.count;
    vars.start = secs(s.time.start);
    vars.end = secs(s.time.end);
    // The last segment runs to the end: a little longer than the input, so nothing is cut off by rounding.
    vars.duration = secs(s.time.end - s.time.start + (s.index === s.count - 1 ? 1 : 0));
  } else if (s) {
    vars.shard = s.index;
    vars.count = s.count;
    if (s.start !== undefined) {
      vars.from = s.start;
      vars.to = s.end ?? s.start;
      vars.items = Array.from({ length: (s.end ?? s.start) - s.start + 1 }, (_, i) => String(s.start! + i));
    } else if (s.items) {
      vars.items = s.items;
      if (r.split === "files") vars.input = s.items.map(inFiles);
    }
  }
  return vars;
}

/** The template a job runs: the plugin's command, or its stage's. */
export function pluginTemplate(plugin: PluginDef, job: JobSpec, vars?: TplVars): Tpl[] {
  const st = job.plugin!.stage;
  if (st === "length" || st === "check") {
    if (!plugin.split?.length) throw new Error(`${plugin.name} has no length step`);
    // A streamed input read over the network (it may still be being sent): its header only, not all of it.
    const L = st === "length" ? lengthDef(plugin, job.plugin!.params) : plugin.split.length;
    if (st === "length" && L!.quick && /^https?:/.test(String(vars?.target ?? ""))) return L!.quick;
    return (st === "check" && plugin.split.length.check) || L!.args;
  }
  if (st === "join") {
    if (!plugin.join) throw new Error(`${plugin.name} has no join`);
    return plugin.join.command;
  }
  return plugin.command;
}

export function pluginArgs(plugin: Loaded<PluginDef>, job: JobSpec, vars: TplVars): string[] {
  return expand(pluginTemplate(plugin, job, vars), vars, job.plugin!.split);
}

/**
 * With split.each, the command runs once per item of the piece: each run's values ({item}; for files {input} as
 * one path and {stem}, its name without the extension).
 */
export function eachVars(vars: TplVars, job: JobSpec): TplVars[] {
  const items = job.shard?.items ?? [];
  const inputs = Array.isArray(vars.input) ? (vars.input as string[]) : undefined;
  return items.map((item, i) => {
    const file = inputs?.[i];
    const base = (file ?? item).split(/[\\/]/).pop() ?? item;
    return { ...vars, item, items: [item], ...(file ? { input: file } : {}), stem: base.replace(/\.[^.]*$/, "") };
  });
}

/** What a length (or check) step printed: seconds, a count, and the times a segment may start at. */
export function readLength(plugin: PluginDef, out: string, params?: Record<string, string>): JobSummary["length"] | undefined {
  const L = params ? lengthDef(plugin, params) : plugin.split?.length;
  if (!L) return undefined;
  const m = out.match(defRegex(L.match, "m"));
  // "seconds", or h:m:s (FFmpeg's "Duration: 00:01:02.50").
  const g = m?.groups ?? {};
  const seconds = g.h !== undefined ? Number(g.h) * 3600 + Number(g.m) * 60 + Number(g.s) : Number(g.seconds ?? m?.[1]);
  if (!m || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const c = L.count ? out.match(defRegex(L.count, "m")) : null;
  const count = c ? Number(c.groups?.count ?? c[1]) : undefined;
  let keyframes = L.keyframe ? [...out.matchAll(defRegex(L.keyframe, "gm"))].map((k) => Number(k.groups?.t ?? k[1])).filter((t) => Number.isFinite(t)) : undefined;
  // Every frame of ProRes is a keyframe: some of them are enough, spread over the whole length.
  const every = Math.ceil((keyframes?.length ?? 0) / 100_000);
  if (every > 1) keyframes = keyframes!.filter((_, i) => i % every === 0);
  return { seconds, ...(count !== undefined && Number.isFinite(count) ? { count } : {}), ...(keyframes?.length ? { keyframes } : {}) };
}

/** Marks where a length or check step's later steps start in its output: the description, each seam window. */
export const mark = (tag: string) => `\n@@maison: ${tag}@@\n`;

/** A length or check step's output by section: "" the step's own, "describe", "seam@<t>", "base@<i>". */
export function sections(output: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /\n@@maison: ([^\n]+?)@@\n/g;
  let tag = "";
  let at = 0;
  for (let m = re.exec(output); m; m = re.exec(output)) {
    out.set(tag, (out.get(tag) ?? "") + output.slice(at, m.index));
    tag = m[1];
    at = m.index + m[0].length;
  }
  out.set(tag, (out.get(tag) ?? "") + output.slice(at));
  return out;
}

/** The seams the check scores: each piece's start but the first (spread evenly over the result, at most `most`). */
export function seamWindows(s: NonNullable<NonNullable<JobSpec["plugin"]>["seams"]>, most: number): number[] {
  const n = s.pieces.length - 1;
  const pick = n <= most ? [...Array(n).keys()] : [...new Set([...Array(most).keys()].map((i) => Math.round((i * (n - 1)) / Math.max(1, most - 1))))];
  return pick.map((i) => s.pieces[i + 1][0]);
}

/**
 * One seam window's command arguments' variables (the input's window widened by 3 frames each side). `from` is the
 * window's start in the input; `targetFrom` its start in the file scored (another place in a whole encode of part).
 */
export function seamVars(vars: TplVars, from: number, window: number, fps = 25, targetFrom = from): TplVars {
  const pad = 3 / fps;
  const f = (x: number) => x.toFixed(4);
  return { ...vars, from: f(targetFrom), window: f(window), pad: f(pad), from_pad: f(Math.max(0, from - pad)), window_pad: f(window + 2 * pad) };
}

/**
 * compare: the whole encode around one seam, with the pieces' own command, encoder and parameters (a window
 * either side of the seam, so the seam sits mid-stream), and the variables that score that file's seam window.
 */
export function wholeAround(plugin: Loaded<PluginDef>, job: JobSpec, vars: TplVars, at: number, i: number, outDir: string): { args: string[]; file: string; score: TplVars } {
  const S = plugin.join!.seams!;
  const C = job.plugin!.seams!.compare!;
  const from = Math.max(0, at - S.window);
  const len = at - from + S.window;
  const v: TplVars = { ...vars, out: outDir, shard: 90000 + i, count: 90001 + i, start: secs(from), end: secs(from + len), duration: secs(len) };
  for (const [k, x] of Object.entries(C.params)) if (plugin.params[k] && plugin.params[k].type !== "file") v[k] = x;
  const piece: JobSpec = { ...job, plugin: { ...job.plugin!, stage: undefined, params: C.params, install: C.install }, shard: { index: 90000 + i, count: 90001 + i, time: { start: from, end: from + len } } };
  const args = pluginArgs(plugin, piece, v);
  if (S.compare?.ext) args[args.length - 1] = args[args.length - 1].replace(/\.[^.\\/]*$/, "") + S.compare.ext;
  const file = args[args.length - 1];
  const w0 = Math.max(0, at - S.window / 2);
  return { args, file, score: seamVars({ ...vars, target: file }, w0, S.window, job.plugin!.seams!.fps, w0 - from) };
}

/** Scores' average: as errors for decibels (PSNR), else as numbers. */
function avg(v: number[], db: boolean): number {
  return db ? -10 * Math.log10(v.reduce((a, b) => a + 10 ** (-b / 10), 0) / v.length) : v.reduce((a, b) => a + b, 0) / v.length;
}

/**
 * A seam window's verdict, frame by frame. Each side of the seam takes its best alignment (series `a`); when no one
 * alignment fits both within `worse`, a frame slipped. Then the frames at the seam against those around them.
 */
export function seamScore(text: string, S: NonNullable<PluginDef["join"]>["seams"] & object, seamAt: number): { worse: number; slip?: number; near: number; far: number; left: number; right: number } | undefined {
  const series = new Map<string, number[]>();
  for (const m of text.matchAll(defRegex(S.match, "gm"))) {
    const v = /^inf/i.test(m.groups?.v ?? "") ? 100 : Number(m.groups?.v);
    if (!Number.isFinite(v)) continue;
    const a = m.groups?.a ?? "";
    series.set(a, [...(series.get(a) ?? []), v]);
  }
  if (!series.size) return undefined;
  const db = S.scale === "db";
  const better = (x: number, y: number) => (S.higherIsBetter ? x - y : y - x);
  const n = Math.min(...[...series.values()].map((v) => v.length));
  const s = Math.min(n - 3, Math.max(3, Math.round(seamAt * n)));
  if (n < 8) return undefined;
  const best = (lo: number, hi: number) => [...series.entries()].map(([a, v]) => ({ a, score: avg(v.slice(lo, hi), db) })).reduce((x, y) => (better(y.score, x.score) > 0 ? y : x));
  const L = best(0, s);
  const R = best(s, n);
  const vl = series.get(L.a)!;
  const vr = series.get(R.a)!;
  // A slip: no one alignment fits both sides within the limit (a still shot fits every alignment: never a slip).
  const slip = Math.min(...[...series.values()].map((v) => Math.max(better(L.score, avg(v.slice(0, s), db)), better(R.score, avg(v.slice(s, n), db)))));
  // The 4 frames at the seam (2 each side, each side in its own alignment) against the frames around them, both
  // sides together: a shot change at the seam weighs the same in both (the window is centred on the seam).
  const near = avg([...vl.slice(s - 2, s), ...vr.slice(s, s + 2)], db);
  const far = avg([...vl.slice(0, s - 2), ...vr.slice(s + 2, n)], db);
  return { worse: better(far, near), ...(slip > S.worse ? { slip } : {}), near, far, left: L.score, right: R.score };
}

/** The seam check's verdict: the worst seam (a slipped frame, or frames worse than the picture around them). */
export function seamVerdict(plugin: PluginDef, job: JobSpec, secs: Map<string, string>): { fail?: string; note: string } | undefined {
  const S = plugin.join?.seams;
  const spec = job.plugin?.seams;
  if (!S || !spec) return undefined;
  const u = S.unit ? ` ${S.unit}` : "";
  const t = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
  let worst: { at: number; r: NonNullable<ReturnType<typeof seamScore>> } | undefined;
  let slipped: { at: number; by: number } | undefined;
  let scored = 0;
  let step = 0;
  const unscored: number[] = [];
  for (const at of seamWindows(spec, S.most)) {
    const from = Math.max(0, at - S.window / 2);
    const r = seamScore(secs.get(`seam@${at}`) ?? "", S, (at - from) / S.window);
    if (!r) {
      unscored.push(at);
      continue;
    }
    scored++;
    step = Math.max(step, Math.abs(r.left - r.right));
    if (r.slip !== undefined && (!slipped || r.slip > slipped.by)) slipped = { at, by: r.slip };
    if (!worst || r.worse > worst.r.worse) worst = { at, r };
  }
  const not = unscored.length ? `; ${unscored.length} not scored (${unscored.slice(0, 3).map(t).join(", ")}${unscored.length > 3 ? ", ..." : ""}: the score printed nothing)` : "";
  if (!worst) return { note: `seams: none scored${not}` };
  const of = spec.pieces.length - 1;
  const w = worst.r;
  // How far apart the two sides score (a shot change at the seam): only said when something failed, to read it by.
  const sides = `; the two sides of a seam score up to ${step.toFixed(2)}${u} apart (a shot change)`;
  if (spec.compare) return compared(S, spec, secs, slipped, not, sides);
  const said = `seams: ${scored}${scored < of ? ` of ${of}` : ""} scored frame by frame; the worst at ${t(worst.at)}: its frames ${w.near.toFixed(2)}${u} against ${w.far.toFixed(2)} around them (${w.worse > 0 ? `${w.worse.toFixed(2)} worse` : "no worse"}, at most ${S.worse}${u})${not}`;
  if (slipped) return { fail: `frames slip at the seam at ${t(slipped.at)} (the two sides line up with the input differently: ${slipped.by.toFixed(2)}${u} apart): ${said}${sides}`, note: said };
  return w.worse > S.worse ? { fail: `a seam is worse than the picture around it: ${said}${sides}`, note: said } : { note: said };
}

/**
 * compare: each seam's 4 frames in the split result against the same frames of a whole encode around it,
 * side by side; the verdict is the same limit, against the whole encode.
 */
function compared(S: NonNullable<NonNullable<PluginDef["join"]>["seams"]>, spec: NonNullable<NonNullable<JobSpec["plugin"]>["seams"]>, secs: Map<string, string>, slipped: { at: number; by: number } | undefined, not: string, sides: string): { fail?: string; note: string } {
  const u = S.unit ? ` ${S.unit}` : "";
  const t = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
  const better = (x: number, y: number) => (S.higherIsBetter ? x - y : y - x);
  const rows: { at: number; split: number; whole: number; below: number }[] = [];
  const missing: number[] = [];
  for (const at of seamWindows(spec, S.most)) {
    const from = Math.max(0, at - S.window / 2);
    const r = seamScore(secs.get(`seam@${at}`) ?? "", S, (at - from) / S.window);
    const rw = seamScore(secs.get(`whole-seam@${at}`) ?? "", S, (at - from) / S.window);
    if (!r || !rw) {
      missing.push(at);
      continue;
    }
    rows.push({ at, split: r.near, whole: rw.near, below: better(rw.near, r.near) });
  }
  const none = missing.length ? `; ${missing.length} not compared (${missing.slice(0, 3).map(t).join(", ")}${missing.length > 3 ? ", ..." : ""}: a score printed nothing)` : "";
  // Compare was asked for: a seam it couldn't compare is not vouched for.
  if (!rows.length) return { fail: `seams: none compared with a whole encode${none}${not}`, note: `seams: none compared with a whole encode${none}${not}` };
  const worst = rows.reduce((a, b) => (b.below > a.below ? b : a));
  const head = `seams: ${rows.length} compared with a whole encode around each; the worst at ${t(worst.at)}: ${worst.below > 0 ? `${worst.below.toFixed(2)} below the whole encode` : "no worse than the whole encode"} (at most ${S.worse}${u})`;
  const list = `; split / whole at each seam's 4 frames (${S.unit || "score"}): ${rows.map((r) => `${t(r.at)} ${r.split.toFixed(2)} / ${r.whole.toFixed(2)}`).join(", ")}${none}${not}`;
  const said = head + list;
  if (slipped) return { fail: `frames slip at the seam at ${t(slipped.at)} (the two sides line up with the input differently: ${slipped.by.toFixed(2)}${u} apart): ${head}${sides}${list}`, note: said };
  if (worst.below > S.worse) return { fail: `a seam is worse than a whole encode of it: ${head}${sides}${list}`, note: said };
  return missing.length ? { fail: `not every seam could be compared with a whole encode: ${head}${list}`, note: said } : { note: said };
}

/** What a file's description says it carries (split.length.keep): one entry per match, its groups filling `what`. */
export function readFeatures(plugin: PluginDef, out: string): NonNullable<NonNullable<JobSummary["length"]>["features"]> {
  const keep = plugin.split?.length?.keep ?? [];
  const found: NonNullable<NonNullable<JobSummary["length"]>["features"]> = [];
  for (const k of keep)
    for (const m of out.matchAll(defRegex(k.match, "gm"))) {
      const what = k.what.replace(/\{(\w+)\}/g, (_, n) => m.groups?.[n] ?? "").replace(/\s+/g, " ").trim();
      found.push({ what, must: k.must, ...(k.why ? { why: k.why } : {}) });
      if (found.length >= 500) return found;
    }
  return found;
}

/**
 * A plugin's tally: its JSON report (under the output folder), each distinct value at the path counted.
 * Undefined when the run wrote no report.
 */
export function readTally(plugin: PluginDef, outDir: string): Record<string, number> | undefined {
  const t = plugin.tally;
  if (!t) return undefined;
  const file = fill(t.json, { out: outDir });
  if (!path.resolve(file).startsWith(path.resolve(outDir)) || !fs.existsSync(file)) return undefined;
  let root: unknown;
  try {
    root = JSON.parse(readInside(path.dirname(outDir), file).toString("utf8"));
  } catch {
    return undefined;
  }
  const counts: Record<string, number> = {};
  for (const v of jsonAt(root, t.values)) if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") counts[String(v)] = (counts[String(v)] ?? 0) + 1;
  return counts;
}

/** "00:01:02.50", "62.5" -> seconds. */
function hmsSeconds(t: string): number {
  const p = t.split(":").map(Number);
  return p.reduce((a, x) => a * 60 + x, 0);
}

/** Follows a plugin job's output: items finished, and the failures the plugin recognises. */
export class OutputWatch {
  readonly items = new Set<string>();
  fraction?: { done: number; total: number };
  /** Seconds into its segment (progress.time). */
  seconds = 0;
  /** Runs finished (split.each). */
  runs = 0;
  readonly failures: { kind: "machine" | "gpu-memory" | "input" | "note"; message: string; item?: string }[] = [];
  private cutter = new LineCutter((l) => this.line(l));
  private readonly itemRe?: RegExp;
  private readonly fracRe?: RegExp;
  private readonly timeRe?: RegExp;
  private readonly failRes: { re: RegExp; kind: "machine" | "gpu-memory" | "input" | "note"; message: string }[];
  private readonly remarkRe?: RegExp;
  /** The plugin's remark, from the last line that matched it. */
  remark?: { state: string; why?: string };

  constructor(plugin: PluginDef) {
    this.itemRe = plugin.progress?.item ? defRegex(plugin.progress.item) : undefined;
    this.fracRe = plugin.progress?.fraction ? defRegex(plugin.progress.fraction) : undefined;
    this.timeRe = plugin.progress?.time ? defRegex(plugin.progress.time) : undefined;
    this.failRes = plugin.failures.map((f) => ({ re: defRegex(f.match), kind: f.kind, message: f.message }));
    this.remarkRe = plugin.remark ? defRegex(plugin.remark.match) : undefined;
  }

  feed(data: string, from: "stdout" | "stderr" = "stdout") {
    this.cutter.feed(data, from);
  }

  end() {
    this.cutter.end();
  }

  get done(): number {
    if (this.each) return this.runs;
    if (this.timeRe) return Math.floor(this.seconds);
    return this.itemRe ? this.items.size : (this.fraction?.done ?? 0);
  }

  /** Count runs (split.each) rather than items in the output. */
  each = false;
  /** With `each`: the item being worked on, which a note names. */
  item?: string;

  private line(l: string) {
    const rm = this.remarkRe && l.match(this.remarkRe);
    if (rm?.groups?.state) this.remark = { state: rm.groups.state.trim().slice(0, 60), ...(rm.groups.why ? { why: rm.groups.why.trim().slice(0, 300) } : {}) };
    const im = this.itemRe && l.match(this.itemRe);
    if (im) this.items.add(im[1] ?? String(this.items.size + 1));
    const fm = this.fracRe && l.match(this.fracRe);
    if (fm?.groups) this.fraction = { done: Number(fm.groups.done), total: Number(fm.groups.total) };
    const tm = this.timeRe && l.match(this.timeRe);
    if (tm) {
      const g = tm.groups ?? {};
      const t = g.us !== undefined ? Number(g.us) / 1e6 : g.ms !== undefined ? Number(g.ms) / 1e3 : g.hms !== undefined ? hmsSeconds(g.hms) : Number(g.seconds ?? tm[1]);
      if (Number.isFinite(t) && t >= 0) this.seconds = t;
    }
    for (const f of this.failRes) {
      const m = l.match(f.re);
      if (!m) continue;
      const message = f.message.replace(/\{(\w+)\}/g, (_, k) => (k === "0" ? l.trim() : (m.groups?.[k] ?? m[Number(k)] ?? "")).slice(0, 300));
      const item = f.kind === "note" ? this.item : undefined;
      const same = this.failures.filter((x) => x.kind === f.kind);
      if (same.length < 20 && !same.some((x) => x.message === message && x.item === item)) this.failures.push({ kind: f.kind, message, ...(item ? { item } : {}) });
    }
  }
}

/**
 * Settle a plugin job's verdict from its output: input failures fail it as the job's fault; machine failures fail
 * it and ask for another worker; a job whose items each make an output passes only with all of them.
 */
export function judge(plugin: PluginDef, job: JobSpec, w: OutputWatch, r: { status: string; summary: JobSummary }, output = "") {
  w.end();
  const stage = job.plugin?.stage;
  if (stage === "length" || stage === "check") {
    // The step's own output, then (after a mark each) the file's description and the seam windows' scores.
    const secs = sections(output);
    const main = secs.get("") ?? "";
    const m = r.status === "passed" ? readLength(plugin, main, stage === "length" ? job.plugin!.params : undefined) : undefined;
    const bad = stage === "check" && plugin.split?.length?.bad ? defRegex(plugin.split.length.bad, "m").exec(main) : null;
    if (m && plugin.split?.length?.keep) m.features = readFeatures(plugin, secs.get("describe") ?? main);
    if (m) r.summary.length = m;
    if (r.status !== "passed") return;
    const seam = stage === "check" ? seamVerdict(plugin, job, secs) : undefined;
    if (seam) r.summary.note = seam.note;
    const note = !m ? `could not read the length from the ${stage} step's output` : bad ? `the joined result doesn't decode cleanly: ${bad[0].trim().slice(0, 300)}` : seam?.fail;
    if (note) {
      r.status = "failed";
      r.summary.note = note;
      r.summary.errors = [note, ...r.summary.errors];
    }
    return;
  }
  if (stage === "join" && plugin.join?.note) {
    // The join's own account of its result (which screenshots differ), its last such line.
    const re = defRegex(plugin.join.note, "gm");
    let last: string | undefined;
    for (const m of output.matchAll(re)) last = m.groups?.note ?? m[1];
    if (last) {
      r.summary.note = last.trim().slice(0, 1000);
      if (r.status === "failed" && !r.summary.errors.includes(r.summary.note)) r.summary.errors = [r.summary.note, ...r.summary.errors];
    }
  }
  if (stage) return;
  if (plugin.note) {
    // The program's own account of its result (the loss before and after), its last such line; a failure's
    // own words stay first.
    let last: string | undefined;
    for (const m of output.matchAll(defRegex(plugin.note, "gm"))) last = m.groups?.note ?? m[1];
    if (last && (r.status === "passed" || !r.summary.note)) r.summary.note = last.trim().slice(0, 1000);
  }
  const notes = w.failures.filter((f) => f.kind === "note");
  const told = [...new Set(notes.map((f) => f.message))].map((m) => [m, notes.flatMap((f) => (f.message === m && f.item ? [f.item] : [])).join(", ")].filter(Boolean).join(": "));
  if (told.length && r.status === "passed") r.summary.note = [r.summary.note, ...told].filter(Boolean).join("; ").slice(0, 1000);
  if (w.remark) r.summary.remark = w.remark;
  if (w.each && r.status === "passed") w.runs = job.shard?.items?.length ?? w.runs;
  const total = job.shard ? shardLength(job.shard) : 0;
  // A segment that passed did all of its time (progress stops short of the end by a frame).
  if (job.shard?.time && r.status === "passed") w.seconds = Math.max(w.seconds, total);
  // A piece that passed with no progress to read did all of its items.
  const done = r.status === "passed" && total && !plugin.progress && !w.done ? total : w.done;
  const units = plugin.split?.units ?? "items";
  if (total || done) r.summary.frames = { done, total: total || done };
  const say = (msg: string) => {
    r.summary.note = msg;
    if (!r.summary.errors.includes(msg)) r.summary.errors = [msg, ...r.summary.errors];
  };
  const input = w.failures.filter((f) => f.kind === "input");
  const machine = w.failures.filter((f) => f.kind === "machine" || f.kind === "gpu-memory");
  if (input.length) {
    r.status = "failed";
    say(input.length === 1 ? input[0].message : `${input[0].message} (and ${input.length - 1} more: ${input.slice(1, 4).map((f) => f.message).join("; ")})`);
    return;
  }
  if (r.status !== "passed" && r.status !== "cancelled" && r.status !== "timeout" && machine.length) {
    r.status = "failed";
    say(machine[0].message);
    r.summary.retryElsewhere = machine[0].message;
    if (machine.some((f) => f.kind === "gpu-memory")) r.summary.outOfGpuMemory = true;
    return;
  }
  if (r.status === "passed" && plugin.outputs.perItem && total && w.done < total) {
    r.status = "failed";
    say(`${w.done} of ${total} ${units} finished`);
  }
}
