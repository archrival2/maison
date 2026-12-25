// Screenshots of a web page on several machines, compared within tolerances. The browser counts only
// after a test screenshot; one piece per machine, pinned; machines without a working browser never get one; the
// comparison (Maison's own imgdiff, on any machine) fails past the limits and draws each difference.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli } from "../helpers.mjs";
import { compareImages, decodePng, encodePng, shotOf } from "../../packages/worker/dist/imgdiff.js";

const CMD = process.platform === "win32" ? ".cmd" : "";
const CHROME = path.join(ROOT, "test/fixtures/fake-browser/chrome" + CMD);

function cli(url, home, cwd, ...args) {
  // A stuck piece fails readably within --wait, not by the test's own timeout (track A saw one 300 s hang).
  if (/^screenshot/.test(args[0] ?? "") && !args.includes("--wait")) args = [...args, "--wait", "90"];
  return runCli(args, { url, home, cwd });
}

// A worker with the fake browser (or none: still has imgdiff, which ships with Maison).
const worker = (url, id, { browser = true, env = {}, config = {} } = {}) =>
  startRealWorker(url, { workerId: id, maxJobs: 2, env: { FAKE_BROWSER_ID: id, ...env }, config: { tools: browser ? { browser: [{ path: CHROME }] } : {}, findTools: false, jobEnv: { pass: ["FAKE_*"] }, ...config } });

test("imgdiff: PNGs of every colour type decode; differences are counted within the tolerance and boxed", () => {
  // A hand-made PNG (filter 0 rows): colour type, bit depth, the rows' bytes, and a palette / transparency.
  const png = (w, h, type, depth, rows, extra = []) => {
    const crcT = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    });
    const crc = (b) => {
      let c = 0xffffffff;
      for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (k, d) => {
      const l = Buffer.alloc(4);
      l.writeUInt32BE(d.length);
      const body = Buffer.concat([Buffer.from(k, "latin1"), d]);
      const c = Buffer.alloc(4);
      c.writeUInt32BE(crc(body));
      return Buffer.concat([l, body, c]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = depth;
    ihdr[9] = type;
    const raw = Buffer.concat(rows.map((r) => Buffer.concat([Buffer.from([0]), Buffer.from(r)])));
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), ...extra.map(([k, d]) => chunk(k, Buffer.from(d))), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  };
  const px = (img, x, y) => [...img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];
  // 4-bit palette, 2 pixels a byte; index 1 half transparent.
  const pal = decodePng(png(3, 1, 3, 4, [[0x01, 0x20]], [["PLTE", [10, 20, 30, 40, 50, 60, 70, 80, 90]], ["tRNS", [255, 128]]]));
  assert.deepEqual([px(pal, 0, 0), px(pal, 1, 0), px(pal, 2, 0)], [[10, 20, 30, 255], [40, 50, 60, 128], [70, 80, 90, 255]]);
  // 1-bit grey.
  const g1 = decodePng(png(3, 1, 0, 1, [[0b10100000]]));
  assert.deepEqual([px(g1, 0, 0), px(g1, 1, 0), px(g1, 2, 0)], [[255, 255, 255, 255], [0, 0, 0, 255], [255, 255, 255, 255]]);
  // 16-bit RGB: the high byte counts.
  const c16 = decodePng(png(1, 1, 2, 16, [[0x12, 0x34, 0xab, 0xcd, 0xff, 0x00]]));
  assert.deepEqual(px(c16, 0, 0), [0x12, 0xab, 0xff, 255]);
  // Grey with alpha.
  const ga = decodePng(png(1, 1, 4, 8, [[77, 9]]));
  assert.deepEqual(px(ga, 0, 0), [77, 77, 77, 9]);
  assert.throws(() => decodePng(Buffer.from("not a png")), /not a PNG/);

  // Our own encoder round-trips; a 2x3 patch differing by 40 counts at tolerance 16, not at 40.
  const w = 20;
  const h = 10;
  const a = Buffer.alloc(w * h * 4, 200);
  const b = Buffer.from(a);
  for (let y = 4; y < 7; y++) for (let x = 5; x < 7; x++) b[(y * w + x) * 4 + 1] = 160;
  const A = decodePng(encodePng({ width: w, height: h, rgba: a }));
  const B = decodePng(encodePng({ width: w, height: h, rgba: b }));
  assert.deepEqual(A.rgba, a);
  const d = compareImages(A, B, 16);
  assert.equal(d.differ, 6);
  assert.equal(d.worst, 40);
  assert.deepEqual(d.box, [5, 4, 2, 3]);
  assert.deepEqual([...d.picture.rgba.subarray((4 * w + 5) * 4, (4 * w + 5) * 4 + 3)], [255, 0, 0]);
  assert.equal(compareImages(A, B, 40).differ, 0);
  assert.deepEqual(compareImages(A, decodePng(encodePng({ width: 10, height: 20, rgba: a }))).sizes, ["20x10", "10x20"]);
  assert.deepEqual(shotOf("/x/.parts/00001/home@mac-mini.png"), { machine: "mac-mini", image: "home.png" });
  assert.equal(shotOf("/x/.parts/00001/home.png"), undefined);
});

test("screenshots on every machine with a working browser, compared: within tolerance passes; a difference fails, drawn", async () => {
  const co = await startCoordinator();
  // a, b: browsers. c: no browser (imgdiff only). d: a browser that can't save a screenshot (its probe fails).
  const ws = [worker(co.url, "a"), worker(co.url, "b", { env: { FAKE_BROWSER_VERSION: "159.0.9.9" } }), worker(co.url, "c", { browser: false }), worker(co.url, "d", { env: { FAKE_BROWSER_NO_SHOT: "1" } })];
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-src-");
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 4 && [...co.c.workers.values()].every((w) => w.info.tools?.some((t) => t.tool === "images")), { timeoutMs: 60_000, what: "4 workers with imgdiff" });
    const tool = (id, name) => co.c.workers.get(id).info.tools.find((t) => t.tool === name);
    assert.equal(tool("a", "browser").version, "159.0.1.2");
    assert.match(tool("a", "browser").fingerprint, /Google Chrome/);
    assert.equal(tool("a", "browser").caps.screenshot.ok, true);
    assert.equal(tool("d", "browser").caps.screenshot.ok, false, "d's browser saved no test screenshot");
    assert.equal(tool("c", "browser"), undefined);
    for (const id of ["a", "b", "c", "d"]) assert.equal(tool(id, "images").caps.compare.ok, true, `${id}: imgdiff ships with the worker`);

    // b draws its green 5 off: within the default tolerance (16).
    fs.writeFileSync(path.join(src, "home.html"), `<!doctype html><!-- fake {"b": {"color": [34, 175, 102]}} --><p>hi</p>`);
    fs.writeFileSync(path.join(src, "style.css"), "p{color:red}");
    const r = await cli(co.url, home, src, "screenshot", "home.html", "--width", "64", "--height", "48", "--name", "home", "--out", path.join(home, "o1"));
    assert.equal(r.code, 0, r.out + r.err);
    const g = co.c.listJobs(50).find((j) => j.groupId)?.groupId;
    const all = co.c.groupJobs(g);
    const pieces = all.filter((j) => !j.plugin?.stage);
    assert.deepEqual(pieces.map((j) => j.workerId).sort(), ["a", "b"], "c (no browser) and d (no screenshot) never get a piece");
    assert.deepEqual(pieces.map((j) => j.requirements.workerId).sort(), ["a", "b"], "each piece is pinned");
    const join = all.find((j) => j.plugin?.stage === "join");
    assert.equal(join.status, "passed");
    assert.equal(join.requirements?.workerId, undefined, "the comparison goes anywhere");
    assert.match(join.summary.note, /^1 machine matches a within tolerance 16 and 0\.5%/);
    // b's browser is another version: the verdict says which ran where, and how to keep to one.
    assert.match(r.out + r.err, /not one version: browser@159\.0\.1\.2 on a; browser@159\.0\.9\.9 on b \(one only: --needs browser=VERSION\)/);
    // A tiny input: no ratio of fetched to sent.
    assert.doesNotMatch(r.out + r.err, /fetched over the network [\d.]+ MB \(/);
    const o1 = path.join(home, "o1");
    assert.ok(fs.existsSync(path.join(o1, "a/home.png")) && fs.existsSync(path.join(o1, "b/home.png")), fs.readdirSync(o1).join(","));
    const rep = JSON.parse(fs.readFileSync(path.join(o1, "compare.json"), "utf8"));
    assert.equal(rep.baseline, "a");
    assert.deepEqual(rep.comparisons.map((c) => [c.image, c.machine, c.ok, c.differ, c.worst]), [["home.png", "b", true, 0, 5]]);
    assert.equal(decodePng(fs.readFileSync(path.join(o1, "b/home.png"))).width, 64);

    // A tolerance below the difference: every pixel differs.
    const r2 = await cli(co.url, home, src, "screenshot", "home.html", "--width", "64", "--height", "48", "--name", "home", "--tolerance", "2", "--out", path.join(home, "o2"));
    assert.notEqual(r2.code, 0, r2.out + r2.err);
    assert.match(r2.out + r2.err, /1 of 1 comparisons failed against a: home\.png on b \(100\.00% differ\)/);

    // A patch on b (20x5 of 64x48 = 3.26%), compared on the machines asked for, with b the baseline.
    fs.writeFileSync(path.join(src, "patch.html"), `<!doctype html><!-- fake {"a": {"patch": [10, 10, 20, 5, [255, 0, 0]]}} -->`);
    const r3 = await cli(co.url, home, src, "screenshot", "patch.html", "--width", "64", "--height", "48", "--machines", "a,b", "--baseline", "b", "--out", path.join(home, "o3"));
    assert.notEqual(r3.code, 0);
    assert.match(r3.out + r3.err, /page\.png on a \(3\.26% differ\)/);
    const g3 = co.c.listJobs(50).find((j) => j.groupId && j.groupId !== g && co.c.groupJobs(j.groupId).some((x) => x.plugin?.params?.baseline === "b"))?.groupId;
    const join3 = co.c.groupJobs(g3).find((j) => j.plugin?.stage === "join");
    assert.equal(join3.status, "failed");
    // The failed comparison's outputs come back like a passed one's, the picture of the difference among them.
    const o3 = path.join(home, "o3");
    assert.ok(fs.existsSync(path.join(o3, "a/page.png")) && fs.existsSync(path.join(o3, "b/page.png")), fs.readdirSync(o3).join(","));
    assert.ok(!fs.readdirSync(o3).some((f) => f.includes("@")), "not the raw pieces");
    const pic = decodePng(fs.readFileSync(path.join(o3, "diff/a/page.png")));
    const at = (x, y) => [...pic.rgba.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 3)];
    assert.deepEqual(at(15, 12), [255, 0, 0], "a differing pixel is red");
    assert.notDeepEqual(at(2, 2), [255, 0, 0]);
    const rep3 = JSON.parse(fs.readFileSync(path.join(o3, "compare.json"), "utf8"));
    assert.deepEqual(rep3.comparisons[0].box, [10, 10, 20, 5]);

    // A size that differs fails as such.
    fs.writeFileSync(path.join(src, "wide.html"), `<!doctype html><!-- fake {"b": {"width": 70}} -->`);
    const r4 = await cli(co.url, home, src, "screenshot", "wide.html", "--width", "64", "--height", "48", "--out", path.join(home, "o4"));
    assert.notEqual(r4.code, 0);
    assert.match(r4.out + r4.err, /the sizes differ: 64x48 on a, 70x48 on b/);

    // One version only: --needs keeps it to the machines that have it.
    const r9 = await cli(co.url, home, src, "screenshot", "home.html", "--needs", "browser=159.0.9.9", "--out", path.join(home, "o9"));
    assert.equal(r9.code, 0, r9.out + r9.err);
    assert.match(r9.out, /1 machine in 1 piece|screenshot\(s\) from b only/);
    assert.doesNotMatch(r9.out, /not one version/);
    // The page's settle time is its own option (--wait is how long the CLI waits).
    const r10 = await cli(co.url, home, src, "screenshot", "home.html", "--settle", "50", "--machines", "a", "--out", path.join(home, "o10"));
    assert.equal(r10.code, 0, r10.out + r10.err);
    // Machines that can't: refused at once, saying why.
    const r5 = await cli(co.url, home, src, "screenshot", "home.html", "--machines", "a,c");
    assert.notEqual(r5.code, 0);
    assert.match(r5.out + r5.err, /machines=c: c: no browser/);
    const r6 = await cli(co.url, home, src, "screenshot", "home.html", "--machines", "a,zz");
    assert.match(r6.out + r6.err, /machines=zz: no such machine/);
    // An address that doesn't load fails the pieces, saying why (the browser still saves its error page).
    const r8 = await cli(co.url, home, src, "screenshot", "--url", "https://nothing.invalid/", "--machines", "a");
    assert.notEqual(r8.code, 0);
    assert.match(r8.out + r8.err, /the page did not load \(net::ERR_NAME_NOT_RESOLVED\)/);
    // A page or an address: one of them.
    const r7 = await cli(co.url, home, src, "screenshot", "home.html", "--url", "https://example.com/");
    assert.match(r7.out + r7.err, /needs only one of "page", "url"/);
  } finally {
    await Promise.all(ws.map((w) => w.stop()));
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});
