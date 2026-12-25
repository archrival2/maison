// Sharded jobs: a range ("1-400") or list of items is cut into pieces that run in parallel on every
// eligible worker. Pieces are handed out in order to whichever worker is free next (so faster machines take more),
// biggest first and shrinking towards the end so the last pieces finish together (guided self-scheduling).

/** One piece of a sharded job, as the worker gets it. */
export type Shard = {
  /** 0-based position of the piece, and how many there are. */
  index: number;
  count: number;
  /** A contiguous run of numbers (frames) ... */
  start?: number;
  end?: number;
  /** ... or explicit items (test names, files) ... */
  items?: string[];
  /** ... or a segment of a file's time, in seconds: from start, up to (not including) end. */
  time?: { start: number; end: number };
  /** A failing piece doesn't stop the others (sweeps and command splits, unless failFast). */
  keepGoing?: boolean;
  /** The sweep's name for a value ("seed"), for results: "failed for seed=166,190". */
  valueName?: string;
  /** A test split: this job lists the units (no tests run); or the pieces' units are test units. */
  list?: boolean;
  tests?: boolean;
  /** A test split's pieces: how many run at once (the N of --shards N; there are more pieces than that). */
  ways?: number;
};

export const MAX_SHARD_ITEMS = 100_000;

/**
 * "1-400" -> {start: 1, end: 400}; "7" -> {start: 7, end: 7}; "1,5,10-12" -> items ["1","5","10","11","12"].
 * Throws with a plain message on anything else.
 */
/**
 * Placeholders of a piece that only workers with the "shardVars" feature fill: {shard} (1-based piece number),
 * {shards} (how many), {from} {to} (a range piece's bounds), {values} (the piece's values, space-separated and quoted).
 */
export const SHARD_VARS_RE = /\{(shard|shards|from|to|values|value)\}/;
/** {value}: one value; the piece runs the command once per value and reports which failed. */
export const usesEach = (j: { command?: string; args?: string[] }) => /\{value\}/.test(j.command ?? "") || (j.args ?? []).some((a) => a.includes("{value}"));
export const usesShardVars = (j: { command?: string; args?: string[] }) => SHARD_VARS_RE.test(j.command ?? "") || (j.args ?? []).some((a) => SHARD_VARS_RE.test(a));
const RESERVED = ["start", "end", "items", "index", "count", "shard", "shards", "from", "to", "values", "value"];

const LEADING_ZERO = /(?:^|\D)0\d/;
/** The values of a range, as wide as its first number (08..11 is 08, 09, 10, 11); anything else (2024-01) as it is. */
function widths(x: string): string[] {
  const m = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(x);
  if (!m || Number(m[2]) < Number(m[1])) return [x];
  const n = Number(m[2]) - Number(m[1]) + 1;
  if (n > MAX_SHARD_ITEMS) throw new Error(`over: ${x} is more than ${MAX_SHARD_ITEMS} values`);
  return Array.from({ length: n }, (_, i) => String(Number(m[1]) + i).padStart(m[1].length, "0"));
}

/**
 * A sweep to split: "NAME=1..200" (or 1-200), "NAME=a,b,c", or the same without "NAME=". The name, when given,
 * is a placeholder of its own ({NAME} = {values}). Numbers and ranges stay numbers (frames); anything else is items,
 * as written. Numbers with leading zeros are items too: 001..010 is 001, 002, ... 010, as in a shell.
 */
export function parseOver(spec: string): { name?: string; frames?: string; items?: string[]; count: number } {
  const m = /^\s*([A-Za-z_][\w-]*)\s*=(.*)$/s.exec(spec);
  const name = m?.[1];
  const rest = (m ? m[2] : spec).trim();
  if (name && RESERVED.includes(name)) throw new Error(`over: ${name} is a placeholder of its own ({${name}}); pick another name`);
  if (!rest) throw new Error(`over: no values in "${spec}" (e.g. n=1..200 or size=small,medium,large)`);
  const range = /^(-?\d+)\s*(?:\.\.|-)\s*(-?\d+)$/.exec(rest);
  if (range) {
    const [a, b] = [Number(range[1]), Number(range[2])];
    if (b < a) throw new Error(`over: ${a}..${b} runs backwards`);
    if (a >= 0 && LEADING_ZERO.test(rest)) {
      const items = widths(rest);
      return { ...(name ? { name } : {}), items, count: items.length };
    }
    return { ...(name ? { name } : {}), frames: `${a}-${b}`, count: b - a + 1 };
  }
  const parts = rest.split(",").map((x) => x.trim()).filter(Boolean);
  if (parts.every((x) => /^\d+(?:(?:-|\.\.)\d+)?$/.test(x))) {
    if (parts.some((x) => LEADING_ZERO.test(x))) {
      const items = parts.flatMap(widths);
      return { ...(name ? { name } : {}), items, count: items.length };
    }
    const frames = parts.join(",").replaceAll("..", "-");
    const f = parseFrames(frames);
    return { ...(name ? { name } : {}), frames, count: "items" in f ? f.items.length : f.end - f.start + 1 };
  }
  return { ...(name ? { name } : {}), items: parts, count: parts.length };
}

export function parseFrames(spec: string): { start: number; end: number } | { items: string[] } {
  const s = spec.trim().replace(/\s+/g, "");
  const range = s.match(/^(-?\d+)(?:-|\.\.)(-?\d+)$/);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (end < start) throw new Error(`frames ${spec}: the end comes before the start`);
    if (end - start + 1 > MAX_SHARD_ITEMS) throw new Error(`frames ${spec}: more than ${MAX_SHARD_ITEMS} frames`);
    return { start, end };
  }
  if (/^-?\d+$/.test(s)) return { start: Number(s), end: Number(s) };
  if (/^(-?\d+(-\d+)?)(,-?\d+(-\d+)?)*$/.test(s)) {
    const items: string[] = [];
    for (const part of s.split(",")) {
      const m = part.match(/^(-?\d+)-(\d+)$/);
      if (m) {
        if (Number(m[2]) < Number(m[1])) throw new Error(`frames ${spec}: ${part} ends before it starts`);
        for (let f = Number(m[1]); f <= Number(m[2]); f++) {
          items.push(String(f));
          if (items.length > MAX_SHARD_ITEMS) throw new Error(`frames ${spec}: more than ${MAX_SHARD_ITEMS} frames`);
        }
      } else items.push(String(Number(part)));
    }
    return { items: [...new Set(items)] };
  }
  throw new Error(`frames ${JSON.stringify(spec)}: expected a range like 1-400, a frame like 7, or a list like 1,5,10-20`);
}

/**
 * Piece sizes for `n` items over `workers` machines: each piece is what is left divided by twice the worker count,
 * but at least `min` (default: n / (6 * workers), so a worker gets around six pieces) - or exactly `size` each.
 */
export function shardSizes(n: number, workers: number, o: { size?: number; min?: number } = {}): number[] {
  if (n <= 0) return [];
  if (o.size && o.size > 0) {
    const out: number[] = [];
    for (let left = n; left > 0; left -= o.size) out.push(Math.min(o.size, left));
    return out;
  }
  const w = Math.max(1, workers);
  const min = Math.max(1, o.min ?? Math.ceil(n / (6 * w)));
  const out: number[] = [];
  let left = n;
  while (left > 0) {
    const s = Math.min(left, Math.max(min, Math.ceil(left / (2 * w))));
    out.push(s);
    left -= s;
  }
  // No runt at the end: a last piece under the minimum shares with the one before it.
  if (out.length >= 2 && out.at(-1)! < min) {
    const t = out.pop()! + out.pop()!;
    out.push(Math.ceil(t / 2), Math.floor(t / 2));
  }
  return out;
}

/** Cut a range or item list into pieces of the given sizes. */
export function cutShards(what: { start: number; end: number } | { items: string[] }, sizes: number[]): Shard[] {
  const out: Shard[] = [];
  let at = 0;
  for (const [i, s] of sizes.entries()) {
    if ("items" in what) out.push({ index: i, count: sizes.length, items: what.items.slice(at, at + s) });
    else out.push({ index: i, count: sizes.length, start: what.start + at, end: what.start + at + s - 1 });
    at += s;
  }
  return out;
}

/**
 * Most characters a list piece's items may take together (each plus a separator). Windows limits a command line to
 * 32,767 characters, and the items are only part of it, so a piece over this is split further.
 */
export const ITEMS_MAX_CHARS = 8000;

/** Piece sizes for a list, with any piece whose items are longer than `maxChars` together split further. */
export function capItemChars(items: string[], sizes: number[], maxChars = ITEMS_MAX_CHARS): number[] {
  const out: number[] = [];
  let at = 0;
  for (const s of sizes) {
    let n = 0;
    let chars = 0;
    for (const it of items.slice(at, at + s)) {
      if (n && chars + it.length + 1 > maxChars) {
        out.push(n);
        n = 0;
        chars = 0;
      }
      n++;
      chars += it.length + 1;
    }
    if (n) out.push(n);
    at += s;
  }
  return out;
}

export const shardLength = (s: Shard) => (s.time ? Math.max(1, Math.round(s.time.end - s.time.start)) : s.items ? s.items.length : (s.end ?? 0) - (s.start ?? 0) + 1);

/** 75.5 -> "1:15.5", 3700 -> "1:01:40". */
export function clock(sec: number): string {
  const t = Math.round(sec * 10) / 10;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = (Number.isInteger(s) ? String(s) : s.toFixed(1)).padStart(s < 10 ? (Number.isInteger(s) ? 2 : 4) : 0, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * Cut `seconds` of a file into segments of about the given sizes (seconds), each starting on a keyframe when the
 * times segments may start at are known (the nearest one to each planned cut; cuts that land on the same keyframe
 * merge). The last segment runs to the end.
 */
export function timeShards(seconds: number, sizes: number[], keyframes: number[] = []): Shard[] {
  const keys = [...new Set(keyframes.filter((k) => Number.isFinite(k) && k > 0 && k < seconds))].sort((a, b) => a - b);
  const cuts: number[] = [];
  let at = 0;
  for (const size of sizes.slice(0, -1)) {
    at += size;
    let c = at;
    if (keys.length) {
      // Nearest keyframe (binary search).
      let lo = 0;
      let hi = keys.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (keys[mid] < at) lo = mid + 1;
        else hi = mid;
      }
      c = lo > 0 && Math.abs(keys[lo - 1] - at) <= Math.abs(keys[lo] - at) ? keys[lo - 1] : keys[lo];
    }
    // A keyframe that would leave a sliver at the end (under half a second, or half the last piece) is no cut.
    if (c > (cuts.at(-1) ?? 0) && c < seconds - Math.min(0.5, sizes.at(-1)! / 2)) cuts.push(c);
  }
  const starts = [0, ...cuts];
  return starts.map((start, i) => ({ index: i, count: starts.length, time: { start, end: starts[i + 1] ?? seconds } }));
}

/** "frames 41-60" / "items 3" for messages. */
export function shardLabel(s: Shard, noun = "frames"): string {
  if (s.time) return `${clock(s.time.start)}-${clock(s.time.end)}`;
  if (s.items) return s.items.length <= 4 ? `${noun} ${s.items.join(",")}` : `${noun} ${s.items[0]}..${s.items.at(-1)} (${s.items.length})`;
  return s.start === s.end ? `${noun.replace(/s$/, "")} ${s.start}` : `${noun} ${s.start}-${s.end}`;
}

/** "class" -> "classes", "file" -> "files": a unit's plural. */
export const plural = (unit: string, n = 2) => (n === 1 ? unit : /(s|x|ch|sh)$/.test(unit) ? `${unit}es` : `${unit}s`);
