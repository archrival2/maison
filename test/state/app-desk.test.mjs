// Which part of the screen belongs to an open app (packages/worker/src/helper/desk.ts). A picture must never show
// another program's window.
import { test } from "node:test";
import assert from "node:assert/strict";
import { aim, answerSize, compose } from "../../packages/worker/dist/helper/desk.js";

const SCREEN = { x: 0, y: 0, w: 1920, h: 1080 };
const win = (title, x, y, w, h, o = {}) => ({ id: title, title, x, y, w, h, own: true, popup: false, ...o });
const other = (title, x, y, w, h) => win(title, x, y, w, h, { own: false });
const popup = (x, y, w, h) => win("", x, y, w, h, { popup: true });
const at = (windows, title, screens = [SCREEN]) => aim({ windows, screens }, title);
const box = (x, y, w, h) => ({ x, y, w, h });

test("the app's front window is the picture, and its other windows are named", () => {
  assert.deepEqual(at([win("Save as", 300, 200, 400, 300), win("Game", 100, 100, 800, 600)]), { box: box(300, 200, 400, 300), parts: [{ id: "Save as", ...box(300, 200, 400, 300) }], title: "Save as", others: ["Game"] });
});

test("an open menu that reaches past the window belongs to the picture, front to back", () => {
  const a = at([popup(850, 120, 200, 300), win("Game", 100, 100, 800, 600)]);
  assert.deepEqual(a.box, box(100, 100, 950, 600));
  assert.deepEqual(a.parts, [{ id: "", ...box(850, 120, 200, 300) }, { id: "Game", ...box(100, 100, 800, 600) }]);
});

test("a window is chosen by its title: the whole title first, then a part of it", () => {
  const windows = [win("Save as copy", 0, 0, 100, 100), win("Save as", 200, 0, 100, 100), win("Game", 400, 0, 100, 100)];
  assert.equal(at(windows, "save AS").title, "Save as");
  assert.equal(at(windows, "copy").title, "Save as copy");
  assert.deepEqual(at(windows, "Options"), { why: 'the app has no window titled "Options"; it has "Save as copy", "Save as", "Game"' });
});

test("a chosen window behind another one of the app's has to come to the front", () => {
  const windows = [win("Save as", 300, 200, 400, 300), win("Game", 100, 100, 800, 600)];
  assert.equal(at(windows, "Game").raise, "Game");
  assert.equal(at(windows).raise, undefined);
  assert.equal(at([win("Tools", 1000, 100, 200, 600), windows[1]], "Game").raise, undefined, "beside it");
});

test("no picture while another program covers any part of it, and its title isn't given away", () => {
  const covered = { why: "another program's window is in front of the app", raise: "Game" };
  const game = win("Game", 100, 100, 800, 600);
  assert.deepEqual(at([other("Chat with Sam", 850, 650, 300, 200), game]), covered);
  assert.deepEqual(at([other("Chat with Sam", 950, 150, 50, 50), popup(850, 120, 200, 300), game]), covered, "over the menu, outside the window");
  assert.deepEqual(at([popup(200, 120, 200, 300), other("Chat with Sam", 700, 150, 50, 50), game]), covered, "between the menu and the window");
  for (const [windows, what] of [
    [[game, other("Mail", 0, 0, 1920, 1080)], "behind"],
    [[other("Mail", 900, 100, 300, 300), game], "touching"],
    [[popup(850, 120, 200, 300), game, other("Mail", 900, 500, 300, 300)], "in the box, behind, where the app has no window: it stays black"],
  ])
    assert.equal(at(windows).title, "Game", what);
});

test("what is outside the screens is cut off, on a second screen to the left too", () => {
  const screens = [SCREEN, { x: -1280, y: 0, w: 1280, h: 1024 }];
  assert.deepEqual(at([win("Game", -1400, 100, 800, 600)], undefined, screens).box, box(-1280, 100, 680, 600));
  assert.deepEqual(at([win("Game", -32000, -32000, 160, 30)]), { why: "the app's window is outside the screen, or minimized" });
  assert.equal(at([other("Chat", -100, 0, 50, 50), win("Game", -200, 0, 400, 300)]).title, "Game", "a cover where nothing is photographed");
});

test("an app without a framed window gives its largest one; one without any says so", () => {
  assert.deepEqual(at([popup(5, 5, 20, 20), popup(0, 0, 1920, 1080)]).box, box(0, 0, 1920, 1080));
  assert.deepEqual(at([win("", 0, 0, 1, 1), other("Mail", 0, 0, 500, 500)]), { why: "the app shows no window" });
});

test("the picture in the answer is at most 1400 pixels on its longer side, and never enlarged", () => {
  for (const [w, h, sw, sh] of [[1400, 900, 1400, 900], [2800, 1800, 1400, 900], [900, 2800, 450, 1400], [3000, 2, 1400, 1], [64, 48, 64, 48]]) assert.deepEqual(answerSize(w, h), { w: sw, h: sh });
});

const flat = (width, height, rgb) => ({ width, height, rgba: Buffer.concat(Array.from({ length: width * height }, () => Buffer.from([...rgb, 255]))) });
const pixel = (img, x, y) => [...img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

test("the parts are put together at the display's own scale, and the rest is black", () => {
  // Points, on a display with two pixels per point.
  const { full, small } = compose(box(10, 10, 30, 20), [{ box: box(30, 10, 10, 10), image: flat(20, 20, [250, 0, 0]) }, { box: box(10, 10, 25, 20), image: flat(50, 40, [0, 0, 250]) }]);
  assert.deepEqual([full.width, full.height, small.width], [60, 40, 60]);
  assert.deepEqual(pixel(full, 0, 0), [0, 0, 250, 255]);
  assert.deepEqual(pixel(full, 45, 5), [250, 0, 0, 255], "the front one on top");
  assert.deepEqual(pixel(full, 59, 39), [0, 0, 0, 255], "nothing of the app's there");
});

test("the smaller picture averages, so thin lines don't vanish", () => {
  const image = flat(2800, 2, [0, 0, 0]);
  for (let i = 0; i < image.rgba.length; i += 8) image.rgba.fill(200, i, i + 3);
  const { small } = compose(box(0, 0, 2800, 2), [{ box: box(0, 0, 2800, 2), image }]);
  assert.deepEqual([small.width, small.height], [1400, 1]);
  assert.deepEqual(pixel(small, 700, 0), [100, 100, 100, 255]);
});
