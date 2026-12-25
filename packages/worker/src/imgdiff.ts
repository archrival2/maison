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
import zlib from "node:zlib";

export const IMGDIFF_VERSION = "1.0";

/** An image as 8-bit RGBA. */
export type Image = { width: number; height: number; rgba: Buffer };

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 200_000_000;

/** Decode a PNG (any colour type, bit depths 1-16, not interlaced) to 8-bit RGBA. */
export function decodePng(buf: Buffer): Image {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIG)) throw new Error("not a PNG file");
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = 0;
  let interlace = 0;
  let palette: Buffer | undefined;
  let trns: Buffer | undefined;
  const idat: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const kind = buf.toString("latin1", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (data.length !== len) throw new Error(`the PNG is cut short (in its ${kind} chunk)`);
    pos += 12 + len;
    if (kind === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      type = data[9];
      interlace = data[12];
    } else if (kind === "PLTE") palette = data;
    else if (kind === "tRNS") trns = data;
    else if (kind === "IDAT") idat.push(data);
    else if (kind === "IEND") break;
  }
  if (!width || !height) throw new Error("the PNG has no size (no IHDR)");
  if (width * height > MAX_PIXELS) throw new Error(`the PNG is too big to compare (${width}x${height})`);
  if (interlace) throw new Error("interlaced PNGs are not supported");
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth)) throw new Error(`unsupported PNG (colour type ${type}, ${depth} bits)`);
  if (type === 3 && !palette) throw new Error("the PNG has a palette colour type but no palette");
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = Math.max(1, (channels * depth) >> 3);
  const stride = Math.ceil((width * channels * depth) / 8);
  if (raw.length < height * (stride + 1)) throw new Error("the PNG's image data is cut short");
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = px.subarray(y * stride, (y + 1) * stride);
    const up = y ? px.subarray((y - 1) * stride, y * stride) : undefined;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = up ? up[i] : 0;
      const c = up && i >= bpp ? up[i - bpp] : 0;
      let v = src[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (f !== 0) throw new Error(`the PNG has an unknown row filter (${f})`);
      row[i] = v & 0xff;
    }
  }
  // One sample (0-255) of pixel x's channel ch in row y.
  const max = (1 << depth) - 1;
  const sample = (y: number, x: number, ch: number): number => {
    if (depth === 8) return px[y * stride + x * channels + ch];
    if (depth === 16) return px[y * stride + (x * channels + ch) * 2];
    const bit = (x * channels + ch) * depth;
    const v = (px[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
    return type === 3 ? v : Math.round((v * 255) / max);
  };
  const raw16 = (y: number, x: number, ch: number): number => (depth === 16 ? px.readUInt16BE(y * stride + (x * channels + ch) * 2) : -1);
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let r: number, g: number, b: number;
      let a = 255;
      if (type === 3) {
        const i = sample(y, x, 0);
        r = palette![i * 3] ?? 0;
        g = palette![i * 3 + 1] ?? 0;
        b = palette![i * 3 + 2] ?? 0;
        a = trns && i < trns.length ? trns[i] : 255;
      } else if (type === 0 || type === 4) {
        r = g = b = sample(y, x, 0);
        if (type === 4) a = sample(y, x, 1);
        else if (trns && trns.length >= 2 && (depth === 16 ? raw16(y, x, 0) : Math.round((sample(y, x, 0) * max) / 255)) === trns.readUInt16BE(0)) a = 0;
      } else {
        r = sample(y, x, 0);
        g = sample(y, x, 1);
        b = sample(y, x, 2);
        if (type === 6) a = sample(y, x, 3);
        else if (trns && trns.length >= 6) {
          const t = [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)];
          const v = depth === 16 ? [raw16(y, x, 0), raw16(y, x, 1), raw16(y, x, 2)] : [r, g, b];
          if (v[0] === t[0] && v[1] === t[1] && v[2] === t[2]) a = 0;
        }
      }
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = a;
    }
  return { width, height, rgba };
}

function chunk(kind: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(kind, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** Encode 8-bit RGBA as a PNG. */
export function encodePng(img: Image): Buffer {
  const { width, height, rgba } = img;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    // Filter 1 (each byte less the one a pixel before): screenshots are mostly flat, so it packs well.
    const o = y * (stride + 1);
    raw[o] = 1;
    for (let i = 0; i < stride; i++) raw[o + 1 + i] = (rgba[y * stride + i] - (i >= 4 ? rgba[y * stride + i - 4] : 0)) & 0xff;
  }
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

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
