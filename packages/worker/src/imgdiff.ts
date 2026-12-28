// imgdiff: compares screenshots taken on several machines, pixel by pixel, within tolerances. It ships with the
// worker and runs with the worker's own runtime (a tool's find.maison), so nothing is installed or compiled for it.
// PNG in and out, plain Node (zlib): no image library.
//
//   imgdiff --version
//   imgdiff --self-test DIR          encode, decode and compare two test images (the tool's probe)
//   imgdiff --list FILE --out DIR [--tolerance N] [--max-diff PERCENT] [--baseline MACHINE]
//
// The list names every piece's file, <name>@<machine>.png: each machine's screenshots are
// compared with the baseline machine's (the one asked for, else the first by name). A pixel differs when one of its
// channels differs by more than the tolerance (0-255); a screenshot fails when more than max-diff percent of its
// pixels differ, when its size differs, or when a machine lacks it. The result: every machine's screenshots
// (<machine>/<name>.png), a picture of each difference (diff/<machine>/<name>.png, the baseline faded and the
// differing pixels red), compare.json, and a line per comparison. Exit 1 when any comparison fails.
import fs from "node:fs";
import path from "node:path";
import { decodePng, encodePng, type Image } from "@maison/shared/png";

export const IMGDIFF_VERSION = "1.0";

export { decodePng, encodePng, type Image };

export type Diff = {
  /** The images' sizes differ: nothing else was compared. */
  sizes?: [string, string];
  pixels: number;
  differ: number;
  /** The largest difference of any channel, 0-255. */
  worst: number;
  /** Where the differing pixels are: x, y, width, height. */
  box?: [number, number, number, number];
  /** The baseline faded, the differing pixels red (only when some differ). */
  picture?: Image;
};

/** Compare two images: a pixel differs when a channel of it differs by more than `tolerance`. */
export function compareImages(base: Image, other: Image, tolerance: number): Diff {
  if (base.width !== other.width || base.height !== other.height) return { sizes: [`${base.width}x${base.height}`, `${other.width}x${other.height}`], pixels: 0, differ: 0, worst: 0 };
  const n = base.width * base.height;
  let differ = 0;
  let worst = 0;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -1;
  let y1 = -1;
  const pic = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    let d = 0;
    for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(base.rgba[o + c] - other.rgba[o + c]));
    worst = Math.max(worst, d);
    if (d > tolerance) {
      differ++;
      const x = i % base.width;
      const y = (i - x) / base.width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      pic[o] = 255;
      pic[o + 1] = 0;
      pic[o + 2] = 0;
    } else {
      const l = (base.rgba[o] * 299 + base.rgba[o + 1] * 587 + base.rgba[o + 2] * 114) / 1000;
      pic[o] = pic[o + 1] = pic[o + 2] = Math.round(180 + l * 0.29);
    }
    pic[o + 3] = 255;
  }
  return { pixels: n, differ, worst, ...(differ ? { box: [x0, y0, x1 - x0 + 1, y1 - y0 + 1] as [number, number, number, number], picture: { width: base.width, height: base.height, rgba: pic } } : {}) };
}

export type Comparison = { image: string; machine: string; baseline: string; ok: boolean; why?: string; differ?: number; pixels?: number; percent?: number; worst?: number; box?: [number, number, number, number]; diff?: string };

/** Every machine's screenshots against the baseline's; the pictures of the differences are written under out/diff. */
export function compareMachines(shots: Map<string, Map<string, string>>, o: { out: string; tolerance: number; maxDiff: number; baseline?: string }): { baseline: string; comparisons: Comparison[] } {
  const machines = [...shots.keys()].sort();
  const baseline = o.baseline ?? machines[0];
  if (!shots.has(baseline)) throw new Error(`the baseline machine ${baseline} took no screenshots (machines: ${machines.join(", ")})`);
  const names = [...new Set([...shots.values()].flatMap((m) => [...m.keys()]))].sort();
  const out: Comparison[] = [];
  const decoded = new Map<string, Image>();
  const load = (f: string) => {
    let img = decoded.get(f);
    if (!img) decoded.set(f, (img = decodePng(fs.readFileSync(f))));
    return img;
  };
  for (const image of names) {
    const bf = shots.get(baseline)!.get(image);
    for (const machine of machines) {
      if (machine === baseline) continue;
      const of = shots.get(machine)!.get(image);
      const c: Comparison = { image, machine, baseline, ok: false };
      out.push(c);
      if (!bf || !of) {
        c.why = `${!bf ? baseline : machine} has no ${image}`;
        continue;
      }
      let d: Diff;
      try {
        d = compareImages(load(bf), load(of), o.tolerance);
      } catch (e: any) {
        c.why = e.message;
        continue;
      }
      if (d.sizes) {
        c.why = `the sizes differ: ${d.sizes[0]} on ${baseline}, ${d.sizes[1]} on ${machine}`;
        continue;
      }
      const percent = (d.differ / d.pixels) * 100;
      Object.assign(c, { differ: d.differ, pixels: d.pixels, percent: Math.round(percent * 1000) / 1000, worst: d.worst, ...(d.box ? { box: d.box } : {}) });
      c.ok = percent <= o.maxDiff;
      if (!c.ok) c.why = `${fmtPct(percent)} of the pixels differ, more than ${o.maxDiff}%`;
      if (d.picture) {
        const rel = `diff/${machine}/${image}`;
        fs.mkdirSync(path.dirname(path.join(o.out, rel)), { recursive: true });
        fs.writeFileSync(path.join(o.out, rel), encodePng(d.picture));
        c.diff = rel;
      }
    }
  }
  return { baseline, comparisons: out };
}

function fmtPct(p: number): string {
  return p === 0 ? "0%" : p < 0.01 ? "<0.01%" : `${p.toFixed(2)}%`;
}

/** The machine and screenshot name of a piece's file, <name>@<machine>.png (a browser can't make folders). */
export function shotOf(file: string): { machine: string; image: string } | undefined {
  const m = path.basename(file.replace(/\\/g, "/")).match(/^(.+)@([A-Za-z0-9._-]+)\.png$/i);
  return m ? { machine: m[2], image: `${m[1]}.png` } : undefined;
}

function line(c: Comparison): string {
  const head = `${c.image}: ${c.machine} vs ${c.baseline}:`;
  if (c.differ === undefined) return `${head} FAILED: ${c.why}`;
  const box = c.box ? ` in ${c.box[2]}x${c.box[3]} at ${c.box[0]},${c.box[1]}` : "";
  return `${head} ${c.differ} of ${c.pixels} pixels differ (${fmtPct((c.differ! / c.pixels!) * 100)})${box}, worst difference ${c.worst} of 255${c.ok ? "" : ` FAILED: ${c.why}`}`;
}

/** Run imgdiff with these arguments: its exit code and what it printed (a probe runs it in the worker itself). */
export function run(argv: string[]): { code: number; out: string } {
  const lines: string[] = [];
  const code = main(argv, (l) => lines.push(l));
  return { code, out: lines.join("\n") + (lines.length ? "\n" : "") };
}

function main(argv: string[], say: (l: string) => void = (l) => console.log(l)): number {
  const arg = (k: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (argv.includes("--version")) {
    say(`maison-imgdiff ${IMGDIFF_VERSION}`);
    return 0;
  }
  const self = arg("--self-test");
  if (self) {
    // Two 64x48 images that differ in an 8x4 patch, through the encoder and decoder, then compared.
    const w = 64;
    const h = 48;
    const a = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++) a.set([(i * 7) & 255, (i >> 3) & 255, 200, 255], i * 4);
    const b = Buffer.from(a);
    for (let y = 10; y < 14; y++) for (let x = 20; x < 28; x++) b[(y * w + x) * 4] ^= 0x80;
    fs.mkdirSync(self, { recursive: true });
    const fa = path.join(self, "imgdiff-a.png");
    const fb = path.join(self, "imgdiff-b.png");
    fs.writeFileSync(fa, encodePng({ width: w, height: h, rgba: a }));
    fs.writeFileSync(fb, encodePng({ width: w, height: h, rgba: b }));
    const d = compareImages(decodePng(fs.readFileSync(fa)), decodePng(fs.readFileSync(fb)), 2);
    fs.rmSync(fa, { force: true });
    fs.rmSync(fb, { force: true });
    if (d.differ !== 32 || d.box?.join(",") !== "20,10,8,4") {
      say(`imgdiff self-test FAILED: ${d.differ} pixels differ (expected 32)`);
      return 1;
    }
    say(`imgdiff ok: ${d.differ} of ${d.pixels} pixels differ, as drawn`);
    return 0;
  }
  const list = arg("--list");
  const out = arg("--out");
  if (!list || !out) {
    say("usage: imgdiff --list FILE --out DIR [--tolerance N] [--max-diff PERCENT] [--baseline MACHINE] | --self-test DIR | --version");
    return 2;
  }
  const tolerance = Number(arg("--tolerance") ?? 0);
  const maxDiff = Number(arg("--max-diff") ?? 0);
  if (!(tolerance >= 0 && tolerance <= 255) || !(maxDiff >= 0 && maxDiff <= 100)) {
    say("--tolerance is 0-255, --max-diff a percentage (0-100)");
    return 2;
  }
  const shots = new Map<string, Map<string, string>>();
  for (const f of fs.readFileSync(list, "utf8").split(/\r?\n/).filter(Boolean)) {
    const s = shotOf(f);
    if (!s || !/\.png$/i.test(s.image)) continue;
    const dest = path.join(out, s.machine, s.image);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f, dest);
    const m = shots.get(s.machine) ?? new Map<string, string>();
    m.set(s.image, f);
    shots.set(s.machine, m);
  }
  if (!shots.size) {
    say("MAISON_NOTE no screenshots came back");
    return 1;
  }
  const machines = [...shots.keys()].sort();
  const baseline = arg("--baseline") || undefined;
  const r = compareMachines(shots, { out, tolerance, maxDiff, ...(baseline ? { baseline } : {}) });
  fs.writeFileSync(path.join(out, "compare.json"), JSON.stringify({ tolerance, maxDiff, machines, ...r }, null, 2) + "\n");
  for (const c of r.comparisons) say(line(c));
  const bad = r.comparisons.filter((c) => !c.ok);
  const shotsN = [...shots.values()].reduce((a, m) => a + m.size, 0);
  const worst = r.comparisons.filter((c) => c.percent !== undefined).sort((a, b) => b.percent! - a.percent!)[0];
  const note =
    machines.length < 2
      ? `${shotsN} screenshot(s) from ${machines[0]} only: nothing to compare`
      : bad.length
        ? `${bad.length} of ${r.comparisons.length} comparisons failed against ${r.baseline}: ${bad
            .slice(0, 4)
            .map((c) => `${c.image} on ${c.machine} (${c.differ !== undefined && !c.why?.startsWith("the sizes") ? `${fmtPct((c.differ! / c.pixels!) * 100)} differ` : c.why})`)
            .join("; ")}${bad.length > 4 ? "; ..." : ""}`
        : `${machines.length - 1} machine${machines.length === 2 ? "" : "s"} match${machines.length === 2 ? "es" : ""} ${r.baseline} within tolerance ${tolerance} and ${maxDiff}%${worst ? `; most different: ${worst.image} on ${worst.machine}, ${fmtPct((worst.differ! / worst.pixels!) * 100)}` : ""}`;
  say(`MAISON_NOTE ${note}`);
  return bad.length ? 1 : 0;
}

// Run as a program (not when imported by the worker or a test).
if (process.argv[1] && /imgdiff\.(js|mjs|ts)$/.test(process.argv[1])) process.exitCode = main(process.argv.slice(2));
