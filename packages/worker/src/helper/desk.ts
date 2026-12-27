// An open app on the desktop: which of its windows are in a picture, and the picture made of them. Each window is
// photographed by itself, so nothing of another program can be in it; where the app has no window (beside a menu that
// reaches past it), the picture is black.
import type { Image } from "../imgdiff.js";

export type Box = { x: number; y: number; w: number; h: number };
/** One of the app's windows. popup: a menu, a list or a tooltip, not a window with a frame. */
export type Win = Box & { id: string; title: string; popup: boolean };
export type Part = Box & { id: string };
/** parts: the windows in the picture, front to back. */
export type Aim = { box: Box; parts: Part[]; title: string; others: string[] } | { why: string };

const around = (all: Box[]): Box => {
  const x = Math.min(...all.map((b) => b.x));
  const y = Math.min(...all.map((b) => b.y));
  return { x, y, w: Math.max(...all.map((b) => b.x + b.w)) - x, h: Math.max(...all.map((b) => b.y + b.h)) - y };
};

/**
 * What to photograph, from the app's windows that can be seen, front to back: the front one, or the one titled `title`,
 * with its open menus; or why there's no picture.
 */
export function aim(windows: Win[], title?: string): Aim {
  const own = windows.filter((w) => w.w > 1 && w.h > 1);
  if (!own.length) return { why: "the app shows no window" };
  const framed = own.filter((w) => !w.popup);
  const want = title?.toLowerCase();
  const chosen = want
    ? (framed.find((w) => w.title.toLowerCase() === want) ?? framed.find((w) => w.title.toLowerCase().includes(want)))
    : // A splash screen, or a game that fills the screen, has no frame.
      (framed[0] ?? own.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a)));
  if (!chosen) return { why: `the app has no window titled "${title}"; it has ${framed.map((w) => `"${w.title}"`).join(", ") || "none with a title"}` };
  const parts = own.slice(0, own.indexOf(chosen) + 1).flatMap((w) => (w.popup || w === chosen ? [{ x: w.x, y: w.y, w: w.w, h: w.h, id: w.id }] : []));
  return { box: around(parts), parts, title: chosen.title, others: framed.flatMap((w) => (w !== chosen && w.title) || []) };
}

/** The longer side of the picture that an agent is shown. */
const ANSWER_SIDE = 1400;
export function answerSize(w: number, h: number): { w: number; h: number } {
  const by = Math.min(1, ANSWER_SIDE / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * by)), h: Math.max(1, Math.round(h * by)) };
}

/** Each pixel is the average of the ones it stands for. */
function shrink(img: Image, width: number, height: number): Image {
  if (width === img.width && height === img.height) return img;
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * img.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.height) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * img.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.width) / width));
      let r = 0, g = 0, b = 0;
      for (let v = y0; v < y1; v++)
        for (let i = (v * img.width + x0) * 4, end = (v * img.width + x1) * 4; i < end; i += 4) (r += img.rgba[i]!), (g += img.rgba[i + 1]!), (b += img.rgba[i + 2]!);
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * width + x) * 4;
      (rgba[o] = Math.round(r / n)), (rgba[o + 1] = Math.round(g / n)), (rgba[o + 2] = Math.round(b / n));
    }
  }
  return { width, height, rgba };
}

/** The parts' pictures (front to back) put together: in full, and as an agent is shown it. */
export function compose(box: Box, parts: { box: Box; image: Image }[]): { full: Image; small: Image } {
  // A display can have more than one pixel per point; with displays that differ, the finest counts.
  const scale = Math.max(...parts.map((p) => p.image.width / p.box.w));
  const width = Math.round(box.w * scale);
  const height = Math.round(box.h * scale);
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  for (const { box: b, image } of [...parts].reverse()) {
    const left = Math.round((b.x - box.x) * scale);
    const top = Math.round((b.y - box.y) * scale);
    const w = Math.min(width - left, Math.round(b.w * scale));
    const h = Math.min(height - top, Math.round(b.h * scale));
    for (let y = 0; y < h; y++) {
      const row = Math.floor((y * image.height) / h) * image.width;
      const to = ((top + y) * width + left) * 4;
      if (image.width === w) image.rgba.copy(rgba, to, row * 4, (row + w) * 4);
      else for (let x = 0; x < w; x++) image.rgba.copy(rgba, to + x * 4, (row + Math.floor((x * image.width) / w)) * 4, (row + Math.floor((x * image.width) / w) + 1) * 4);
    }
  }
  const full = { width, height, rgba };
  const size = answerSize(width, height);
  return { full, small: shrink(full, size.w, size.h) };
}
