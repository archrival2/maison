// An open app on the desktop: which part of the screen is the app, and the picture made of it. A picture holds only the
// app's own windows. When another program's window is in front of one of them, there is no picture; and where the app has
// no window (beside a menu that reaches past it), the picture is black.
import type { Image } from "../imgdiff.js";

export type Box = { x: number; y: number; w: number; h: number };
/** own: the app's. popup: a menu, a list or a tooltip, not a window with a frame. */
export type Win = Box & { id: string; title: string; own: boolean; popup: boolean };
/** The windows that can be seen, front to back. */
export type Screen = { windows: Win[]; screens: Box[] };
export type Part = Box & { id: string };
/**
 * parts: the app's windows inside the box, front to back; only they are photographed. raise: this window is behind
 * another one, so it has to come to the front first.
 */
export type Aim = { box: Box; parts: Part[]; title: string; others: string[]; raise?: string } | { why: string; raise?: string };

const cut = (a: Box, b: Box): Box | undefined => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : undefined;
};
const around = (all: Box[]): Box => {
  const x = Math.min(...all.map((b) => b.x));
  const y = Math.min(...all.map((b) => b.y));
  return { x, y, w: Math.max(...all.map((b) => b.x + b.w)) - x, h: Math.max(...all.map((b) => b.y + b.h)) - y };
};

/** What to photograph: the app's front window, or the one titled `title`, with its open menus; or why there's no picture. */
export function aim(s: Screen, title?: string): Aim {
  const own = s.windows.filter((w) => w.own && w.w > 1 && w.h > 1);
  if (!own.length) return { why: "the app shows no window" };
  const framed = own.filter((w) => !w.popup);
  const want = title?.toLowerCase();
  const chosen = want
    ? (framed.find((w) => w.title.toLowerCase() === want) ?? framed.find((w) => w.title.toLowerCase().includes(want)))
    : // A splash screen, or a game that fills the screen, has no frame.
      (framed[0] ?? own.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a)));
  if (!chosen) return { why: `the app has no window titled "${title}"; it has ${framed.map((w) => `"${w.title}"`).join(", ") || "none with a title"}` };
  const desk = around(s.screens);
  const last = s.windows.indexOf(chosen);
  const shown = s.windows.slice(0, last + 1).flatMap((w, at) => (own.includes(w) && (w.popup || w === chosen) ? [{ at, w, part: cut(w, desk) }] : []));
  if (!shown.find((x) => x.w === chosen)!.part) return { why: "the app's window is outside the screen, or minimized" };
  const parts = shown.flatMap((x) => (x.part ? [{ at: x.at, part: { ...x.part, id: x.w.id } }] : []));
  if (s.windows.some((w, at) => !w.own && parts.some((p) => at < p.at && cut(w, p.part)))) return { why: "another program's window is in front of the app", raise: chosen.id };
  const others = framed.filter((w) => w !== chosen);
  const behind = others.some((w) => s.windows.indexOf(w) < last && cut(w, chosen));
  return { box: around(parts.map((p) => p.part)), parts: parts.map((p) => p.part), title: chosen.title, others: others.flatMap((w) => w.title || []), ...(behind ? { raise: chosen.id } : {}) };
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
