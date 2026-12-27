// The pictures that a run made, put together as one that an agent can look at: a render's frames side by side, each
// with its number, and an earlier run's above them to compare. Drawn here, in plain Node; the pictures stay on the pool.
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { decodePng, encodePng, shrink, type Image } from "@maison/shared/png";
import { api, download, resultsOf, waitArtifacts, MaisonError } from "./core.js";

/** What AI apps take: a longer side makes them shrink the picture, and more bytes make some refuse it. */
const SIDE = 2000;
const BYTES = 3.5 * 1048576;
/** One larger than this is only named (8K has 33 million): in memory it takes 12 bytes a pixel. */
const PIXELS = 64_000_000;
const GAP = 8;
/** The narrowest place, so that a label can be read under a tiny picture. */
const NARROW = 120;
const BACK = 0x1e;

/** One place on the sheet: its pictures from top to bottom, each with a label. A text stands where there is no picture. */
export type Shot = { label: string; image: Image | string }[];

// Letters of 5 x 7 dots: a digit in base 32 per row, its highest bit on the left. Small letters are drawn as capitals.
const FONT: Record<string, string> = Object.fromEntries(
  `Aehhvhhh Buhhuhhu Cehggghe Duhhhhhu Evgguggv Fvgguggg Gehgnhhf Hhhhvhhh Ie44444e J72222ic Khikokih Lggggggv Mhrllhhh Nhhpljhh
  Oehhhhhe Puhhuggg Qehhhlid Ruhhukih Sfgge11u Tv444444 Uhhhhhhe Vhhhhha4 Whhhllla Xhha4ahh Yhhha444 Zv1248gv 0ehjlphe 14c4444e
  2eh1248v 3v2421he 426aiv22 5vgu11he 668guhhe 7v124888 8ehhehhe 9ehhf12c -000v000 _000000v .00000cc /01248g0 :0cc0cc0 (2488842
  )8422248 #aavavaa +044v440 =00v0v00 ,0000c48 ?eh12404`
    .split(/\s+/)
    .map((g) => [g[0], g.slice(1)]),
);

function write(to: Image, text: string, x: number, y: number, size: number, width: number) {
  const fits = Math.max(1, Math.floor(width / (6 * size)));
  // The end of a name says more than its start: carry_front, carry_back.
  const shown = [...(text.length > fits ? text.slice(-fits) : text).toUpperCase()];
  for (const [n, c] of shown.entries()) {
    if (c === " ") continue;
    for (const [row, bits] of [...(FONT[c] ?? FONT["?"]!)].entries())
      for (let col = 0; col < 5; col++)
        if (parseInt(bits, 32) & (16 >> col))
          for (let v = 0; v < size; v++) {
            const at = ((y + row * size + v) * to.width + x + (n * 6 + col) * size) * 4;
            to.rgba.fill(0xe6, at, at + size * 4);
          }
  }
}

function paste(to: Image, from: Image, x: number, y: number) {
  for (let v = 0; v < from.height; v++) from.rgba.copy(to.rgba, ((y + v) * to.width + x) * 4, v * from.width * 4, (v + 1) * from.width * 4);
}

/** The sheet, at most `max` pixels on a side: with the number of columns that shows the pictures largest. */
export function drawSheet(shots: Shot[], max = SIDE): Buffer {
  const each = Math.max(...shots.map((s) => s.length));
  const images = shots.flat().flatMap((s) => (typeof s.image === "string" ? [] : [s.image]));
  const wide = Math.max(1, ...images.map((i) => i.width));
  const high = Math.max(1, ...images.map((i) => i.height));
  const size = max >= 1200 && wide >= 300 ? 3 : 2;
  const strip = 7 * size + 6;
  const plan = (cols: number) => {
    const rows = Math.ceil(shots.length / cols);
    const w = Math.floor((max - GAP * (cols + 1)) / cols);
    const h = Math.floor((max - GAP * (rows + 1)) / rows / each) - strip;
    const by = Math.min(1, w / wide, h / high);
    const cell = { w: Math.min(w, Math.max(NARROW, Math.round(wide * by))), h: Math.max(1, Math.round(high * by)) };
    return { cols, by, cell, width: GAP + cols * (cell.w + GAP), height: GAP + rows * (each * (cell.h + strip) + GAP) };
  };
  // Of those that show them equally large, the one closest to a square.
  const p = shots.map((_, i) => plan(i + 1)).reduce((a, b) => (b.by > a.by || (b.by === a.by && Math.max(b.width, b.height) < Math.max(a.width, a.height)) ? b : a));
  const sheet: Image = { width: p.width, height: p.height, rgba: Buffer.alloc(p.width * p.height * 4, BACK) };
  for (const [n, shot] of shots.entries())
    for (const [k, { label, image }] of shot.entries()) {
      const x = GAP + (n % p.cols) * (p.cell.w + GAP);
      const y = GAP + Math.floor(n / p.cols) * (each * (p.cell.h + strip) + GAP) + k * (p.cell.h + strip);
      write(sheet, label, x, y + 3, size, p.cell.w);
      if (typeof image === "string") {
        write(sheet, image, x, y + strip + Math.max(0, Math.floor((p.cell.h - 7 * size) / 2)), size, p.cell.w);
        continue;
      }
      const by = Math.min(1, p.cell.w / image.width, p.cell.h / image.height);
      paste(sheet, shrink(image, Math.max(1, Math.round(image.width * by)), Math.max(1, Math.round(image.height * by))), x, y + strip);
    }
  const png = encodePng(sheet, { opaque: true });
  return png.length <= BYTES || max < 200 ? png : drawSheet(shots, Math.floor(max * Math.min(0.9, Math.sqrt(BYTES / png.length) * 0.97)));
}

const byName = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/** At most `most` of these, in order (frame_9 before frame_10) and spread evenly, always with the first and the last. */
export function pickShots(names: string[], most: number): string[] {
  const all = [...names].sort(byName);
  if (all.length <= most) return all;
  return Array.from({ length: most }, (_, i) => all[Math.round((i * (all.length - 1)) / (most - 1))]!);
}

/** Their names, with their folders when two are called the same: front/0001.png, back/0001.png. */
function shortNames(names: string[]): string[] {
  const short = names.map((n) => path.posix.basename(n));
  return new Set(short).size === names.length ? short : names;
}

/** What each is called on the sheet: its frame number when that is all they differ in, else its name. */
export function labels(names: string[]): string[] {
  const parts = names.map((n) => /^(.*?)(\d+)\.png$/i.exec(n));
  const frames = names.length > 1 && parts.every((m) => m && m[1] === parts[0]![1]);
  return shortNames(names).map((n, i) => (frames ? String(Number(parts[i]![2])) : n.replace(/\.png$/i, "")));
}

/** Transparent pixels over mid grey, and no larger than a sheet can show. */
function ready(img: Image): Image {
  const { rgba } = img;
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3]!;
    if (a === 255) continue;
    for (let c = i; c < i + 3; c++) rgba[c] = Math.round((rgba[c]! * a + 128 * (255 - a)) / 255);
    rgba[i + 3] = 255;
  }
  const by = Math.min(1, SIDE / Math.max(img.width, img.height));
  return shrink(img, Math.max(1, Math.round(img.width * by)), Math.max(1, Math.round(img.height * by)));
}

/** The PNG files that a run kept: path, and the job that has it. Undefined while they are still being stored. */
async function pngsOf(id: string, until: number): Promise<Map<string, string> | undefined> {
  const out = new Map<string, string>();
  for (const { id: job } of (await resultsOf(id, "")).jobs) {
    const a = await waitArtifacts(job, Math.max(0, (until - Date.now()) / 1000), true);
    if (["pending", "uploading"].includes(a.status)) return undefined;
    for (const f of a.files ?? []) if (/\.png$/i.test(f.path)) out.set(f.path, job);
  }
  return out;
}

/**
 * The pictures of a run that has passed, as one, with a line about it; no png when it made none. It is an extra: what
 * goes wrong is said in the text and never thrown.
 */
export async function sheetOf(id: string, o: { compare?: string; until: number }): Promise<{ png?: Buffer; text: string }> {
  try {
    const now = await pngsOf(id, o.until);
    if (!now) return { text: `the picture isn't ready yet: call job with ${id}` };
    if (!now.size) return { text: o.compare ? `no picture: ${id} made no PNG files` : "" };
    const notes: string[] = [];
    let before: Map<string, string> | undefined;
    if (o.compare) {
      before = await pngsOf(o.compare, o.until).catch((e) => void notes.push(`not compared with ${o.compare}: ${e.message}`));
      if (before && !before.size) (before = undefined), notes.push(`not compared with ${o.compare}: it kept no PNG files`);
      else if (!before && !notes.length) notes.push(`not compared with ${o.compare}: its files are still being stored`);
    }
    const read = async (job: string, file: string): Promise<Image | string> => {
      if (Date.now() > o.until) throw new MaisonError(`not enough time for the picture: call job with ${id}`);
      const body = await buffer((await download(`/api/jobs/${job}/artifacts/file?path=${encodeURIComponent(file)}`)).body);
      try {
        return ready(decodePng(body, PIXELS));
      } catch (e: any) {
        notes.push(`${file} can't be shown: ${e.message}`);
        return "can't be shown";
      }
    };
    const names = pickShots([...now.keys()], before ? 6 : 12);
    const called = labels(names);
    const shots: Shot[] = [];
    for (const [i, name] of names.entries()) {
      const image = await read(now.get(name)!, name);
      if (!before) {
        if (typeof image !== "string") shots.push([{ label: called[i]!, image }]);
        continue;
      }
      const old = before.get(name);
      shots.push([{ label: `${called[i]} before`, image: old ? await read(old, name) : `not in ${o.compare}` }, { label: `${called[i]} now`, image }]);
    }
    const shown = `picture: ${names.length < now.size ? `${names.length} of ` : ""}${now.size} image${now.size === 1 ? "" : "s"} (${shortNames(names).join(", ")})${before ? `, each below the one from ${o.compare}` : ""}`;
    if (!shots.length) return { text: ["no picture", ...notes].join("; ") };
    return { png: drawSheet(shots), text: [shown, ...notes].join("; ") };
  } catch (e: any) {
    return { text: `no picture: ${e.message}` };
  }
}
