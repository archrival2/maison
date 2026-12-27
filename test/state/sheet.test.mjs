// The frames of a render as one picture: which are taken, how they are laid out and labelled, an earlier run's above
// them, and what a run without pictures to show says.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { drawSheet, labels, pickShots } from "../../packages/cli/dist/sheet.js";
import { decodePng, encodePng } from "../../packages/shared/dist/png.js";
import { ROOT, rmQuiet, runCli, startCoordinator, startRealWorker, stdioClient, tmpDir, waitFor } from "../helpers.mjs";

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
  assert.deepEqual(labels(["o/front/0001.png", "o/back/0001.png"]), ["o/front/0001", "o/back/0001"]);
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

test("a small file that says it is a small picture, or a huge one, can't fill the memory", () => {
  const png = encodePng({ width: 1, height: 1, rgba: Buffer.alloc(4) });
  const at = png.indexOf("IDAT") - 4;
  const data = zlib.deflateSync(Buffer.alloc(300 * 1048576));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write("IDAT", 4, "latin1");
  const bomb = Buffer.concat([png.subarray(0, at), head, data, Buffer.alloc(4)]);
  const before = process.memoryUsage().rss;
  assert.throws(() => decodePng(bomb), /larger than/);
  assert.ok(process.memoryUsage().rss - before < 100 * 1048576);
  const wide = Buffer.from(png);
  wide.writeUInt32BE(9000, 16);
  wide.writeUInt32BE(9000, 20);
  assert.throws(() => decodePng(wide, 64_000_000), /too big \(9000x9000\)/);
});

/** A pool with the stand-in Blender (real pictures, each frame of its own colour), and an agent's client. */
async function pool(t) {
  const dir = tmpDir("bm-sheet-");
  const blender = path.join(ROOT, "test/fixtures/fake-blender/blender" + (process.platform === "win32" ? ".cmd" : ""));
  for (const blue of [10, 20]) fs.writeFileSync(path.join(dir, `s${blue}.blend`), JSON.stringify({ blue }));
  fs.writeFileSync(path.join(dir, "exr.py"), 'import os; open(os.path.join(os.environ["MAISON_OUT"], "a.exr"), "w").write("x")\n');
  fs.writeFileSync(path.join(dir, "bad.py"), 'import os; open(os.path.join(os.environ["MAISON_OUT"], "a.png"), "w").write("x")\n');
  fs.writeFileSync(path.join(dir, "sides.py"), `import os, shutil
for side in ("front", "back"):
    os.makedirs(os.path.join(os.environ["MAISON_OUT"], side))
    shutil.copy("one.png", os.path.join(os.environ["MAISON_OUT"], side, "0001.png"))
`);
  fs.writeFileSync(path.join(dir, "one.png"), encodePng(plain(200, 100, colour(1))));
  fs.writeFileSync(path.join(dir, "fails.py"), "raise ValueError()\n");
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "w", maxJobs: 2, env: { FAKE_BLENDER_PNG: "1" }, config: { tools: { blender: [{ path: blender }] }, findTools: false, jobEnv: { pass: ["FAKE_*"] } } });
  t.after(async () => {
    await w.stop();
    await co.close();
    rmQuiet(dir);
  });
  await waitFor(() => co.c.workers.get("w")?.info.tools?.length, { timeoutMs: 60_000, what: "the worker and Blender" });
  const { call } = await stdioClient(t, co.url, dir);
  const image = (r) => {
    const all = r.content.filter((c) => c.type === "image");
    assert.ok(all.length <= 1);
    assert.equal(all[0]?.mimeType ?? "image/png", "image/png");
    return all[0] && decodePng(Buffer.from(all[0].data, "base64"));
  };
  const text = (r) => r.content[0].text;
  const id = (r) => /\bg-[0-9a-f]{10}\b/.exec(text(r))[0];
  return { co, dir, call, image, text, id, cli: (...a) => runCli(a, { url: co.url, home: path.join(dir, "home"), cwd: dir, merge: true }) };
}
const frame = (f, blue) => [f * 20, 200 - f * 10, blue];

test("a render answers with its frames as one picture, also through job, and beside an earlier run's", { timeout: 180_000 }, async (t) => {
  const p = await pool(t);
  const first = await p.call("render", { scene: "s10.blend", frames: "1-3", wait: 45 });
  assert.match(p.text(first), /^passed/);
  assert.match(p.text(first), /picture: 3 images \(frame_0001\.png, frame_0002\.png, frame_0003\.png\)/);
  for (const f of [1, 2, 3]) assert.equal(find(p.image(first), frame(f, 10)).w, 320);
  // A render that outlasted its call: job has the picture.
  const later = await p.call("render", { scene: "s20.blend", frames: "2-4", wait: 0 });
  assert.equal(p.image(later), undefined);
  const g = p.id(later);
  const done = await p.call("job", { jobId: g, wait: 45, compare: p.id(first) });
  assert.match(p.text(done), /each below the one from/);
  const pic = p.image(done);
  assert.ok(find(pic, frame(2, 10)).y < find(pic, frame(2, 20)).y);
  assert.throws(() => find(pic, frame(1, 10)), /nothing in/, "a frame that only the earlier run has isn't shown");
  find(pic, frame(4, 20));
  const wrong = await p.call("job", { jobId: g, compare: "g-0123456789" });
  assert.match(p.text(wrong), /not compared with g-0123456789: /);
  find(p.image(wrong), frame(4, 20));
  // At the command line, as a file.
  const file = path.join(p.dir, "look.png");
  const made = await p.cli("render", "s10.blend", "--frames", "1-2", "--sheet", "look.png", "--compare", g);
  assert.equal(made.code, 0, made.out);
  find(decodePng(fs.readFileSync(file)), frame(2, 20));
  assert.match((await p.cli("render", "s10.blend", "--frames", "1-2", "--sheet", "look.png")).out, /look\.png exists/);
  assert.match((await p.cli("render", "s10.blend", "--frames", "1-2", "--compare", g)).out, /--compare goes with --sheet/);
});

test("without pictures to show, the answer is the text it always was", { timeout: 180_000 }, async (t) => {
  const p = await pool(t);
  const exr = await p.call("blender", { script: "exr.py", wait: 45 });
  assert.match(p.text(exr), /^passed/);
  assert.equal(p.image(exr), undefined);
  assert.doesNotMatch(p.text(exr), /picture/);
  const sides = await p.call("blender", { script: "sides.py", inputs: ".", wait: 45 });
  assert.match(p.text(sides), /picture: 2 images \(back\/0001\.png, front\/0001\.png\)/);
  const bad = await p.call("blender", { script: "bad.py", wait: 45 });
  assert.match(p.text(bad), /^passed[^]*no picture; a\.png can't be shown: not a PNG file/);
  assert.equal(p.image(bad), undefined);
  const fails = await p.call("blender", { script: "fails.py", wait: 45 });
  assert.match(p.text(fails), /^failed/);
  assert.equal(p.image(fails), undefined);
  const none = await p.cli("blender", "exr.py", "--sheet", "none.png");
  assert.equal(none.code, 2, none.out);
  assert.match(none.out, /no picture: the run made no PNG files/);
});
