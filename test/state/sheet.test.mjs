// The frames of a render as one picture: which are taken, how they are laid out and labelled, an earlier run's above
// them, and what a run without pictures to show says.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { drawSheet, labels, pickShots } from "../../packages/cli/dist/sheet.js";
import { decodePng, encodePng } from "../../packages/shared/dist/png.js";

const plain = (width, height, [r, g, b]) => {
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let i = 0; i < rgba.length; i += 4) (rgba[i] = r), (rgba[i + 1] = g), (rgba[i + 2] = b);
  return { width, height, rgba };
};
const colour = (i) => [40 + i * 17, 250 - i * 17, (i * 71) % 200];
/** The box of all pixels of one colour: where a picture is. */
const find = (img, [r, g, b]) => {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, n = 0;
  for (let i = 0; i < img.rgba.length; i += 4)
    if (img.rgba[i] === r && img.rgba[i + 1] === g && img.rgba[i + 2] === b) {
      const p = i / 4, x = p % img.width, y = (p - x) / img.width;
      (x0 = Math.min(x0, x)), (x1 = Math.max(x1, x)), (y0 = Math.min(y0, y)), (y1 = Math.max(y1, y)), n++;
    }
  assert.ok(n, `nothing in ${r},${g},${b}`);
  assert.equal(n, (x1 - x0 + 1) * (y1 - y0 + 1), "a whole rectangle");
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
};

test("which frames are taken, in what order, and what they are called", () => {
  const frames = (n) => Array.from({ length: n }, (_, i) => `f_${i + 1}.png`);
  assert.deepEqual(pickShots(["f_10.png", "f_9.png", "f_1.png"], 12), ["f_1.png", "f_9.png", "f_10.png"]);
  for (const n of [1, 7, 12]) assert.equal(pickShots(frames(n), 12).length, n);
  for (const n of [13, 30, 5000]) {
    const got = pickShots(frames(n), 12);
    assert.equal(new Set(got).size, 12);
    assert.equal(got[0], "f_1.png");
    assert.equal(got.at(-1), `f_${n}.png`);
  }
  assert.deepEqual(labels(["o/frame_0001.png", "o/frame_0012.png"]), ["1", "12"]);
  assert.deepEqual(labels(["o/carry_front.png", "o/carry_20.png"]), ["carry_front", "carry_20"]);
  assert.deepEqual(labels(["pads_20.png"]), ["pads_20"]);
});

test("the sheet: every picture whole and in order, as large as fits, never enlarged", () => {
  for (const [n, w, h] of [[1, 3840, 2160], [2, 1920, 1080], [7, 1920, 1080], [12, 1080, 1920], [12, 64, 64], [3, 5000, 20]]) {
    const png = drawSheet(Array.from({ length: n }, (_, i) => [{ label: String(i), image: plain(w, h, colour(i)) }]));
    const s = decodePng(png);
    assert.ok(s.width <= 2000 && s.height <= 2000, `${n}: ${s.width}x${s.height}`);
    const at = Array.from({ length: n }, (_, i) => find(s, colour(i)));
    for (const [i, a] of at.entries()) {
      assert.ok(a.w <= w && a.h <= h);
      assert.ok(Math.abs(a.w / a.h - w / h) / (w / h) < 0.1, `${n}: ${a.w}x${a.h} keeps its shape`);
      if (i) assert.ok(a.y > at[i - 1].y || (a.y === at[i - 1].y && a.x > at[i - 1].x), "in reading order");
    }
    if (n === 1) assert.ok(at[0].w > 1900);
    if (w === 64) assert.equal(at[0].w, 64);
  }
});

test("an earlier picture stands above the new one, and a text where there is none; sizes may differ", () => {
  const png = drawSheet([
    [{ label: "1 before", image: plain(400, 300, colour(1)) }, { label: "1 now", image: plain(200, 300, colour(2)) }],
    [{ label: "2 before", image: "not in g-0123456789" }, { label: "2 now", image: plain(400, 300, colour(3)) }],
  ]);
  const s = decodePng(png);
  const [old, now, second] = [1, 2, 3].map((i) => find(s, colour(i)));
  assert.equal(old.x, now.x);
  assert.ok(old.y + old.h < now.y);
  assert.deepEqual([now.w, now.h], [200, 300]);
  assert.equal(second.y, now.y);
  // The text: light dots in the empty place, and nothing past the sheet's edge.
  let dots = 0;
  for (let y = old.y; y < old.y + old.h; y++) for (let x = second.x; x < second.x + second.w; x++) if (s.rgba[(y * s.width + x) * 4] === 0xe6) dots++;
  assert.ok(dots > 100);
});

test("a sheet of noise is made small enough for an AI app, and an opaque PNG reads back the same", () => {
  const noise = () => ({ width: 640, height: 400, rgba: crypto.randomBytes(640 * 400 * 4) });
  const png = drawSheet(Array.from({ length: 12 }, (_, i) => [{ label: String(i), image: noise() }]));
  assert.ok(png.length <= 3.5 * 1048576, `${png.length} bytes`);
  assert.ok(png.length > 1.5 * 1048576, "and not much smaller than it has to be");
  const one = noise();
  const back = decodePng(encodePng(one, { opaque: true }));
  for (let i = 0; i < one.rgba.length; i += 4) if (one.rgba.readUIntBE(i, 3) !== back.rgba.readUIntBE(i, 3) || back.rgba[i + 3] !== 255) assert.fail(`pixel ${i / 4}`);
});
