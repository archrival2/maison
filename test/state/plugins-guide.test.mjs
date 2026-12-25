// docs/plugins.md's worked example (samples/definitions): the files the guide shows are the files that load, probe
// and run. A stand-in magick answers as ImageMagick does.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { loadDefinitions } from "../../packages/shared/dist/index.js";
import { ROOT, rmQuiet, startCoordinator, startRealWorker, tmpDir, waitFor, runCli } from "../helpers.mjs";

const SAMPLES = path.join(ROOT, "samples/definitions");
const MAGICK = path.join(ROOT, "test/fixtures/fake-magick/magick" + (process.platform === "win32" ? ".cmd" : ""));
const TOOL = "samples/definitions/tools/magick/tool.jsonc";
const PLUGIN = "samples/definitions/plugins/image-thumbnails/plugin.jsonc";

const cli = (url, home, cwd, ...args) => runCli(args, { url, home, cwd });

test("the guide shows the sample files as they are, and they load with no problems", () => {
  const guide = fs.readFileSync(path.join(ROOT, "docs/plugins.md"), "utf8").replace(/\r\n/g, "\n");
  for (const f of [TOOL, PLUGIN]) {
    const body = fs.readFileSync(path.join(ROOT, f), "utf8").replace(/\r\n/g, "\n").trim();
    assert.ok(guide.includes("```jsonc\n" + body + "\n```"), `docs/plugins.md must show ${f} as it is`);
  }
  const d = loadDefinitions([SAMPLES]);
  assert.deepEqual(d.problems, []);
  assert.equal(d.plugins.get("image-thumbnails").expose.command, "thumbnails");
});

// On Windows the stand-in is a batch file, and the worker passes no "%" to a batch file (cmd would expand it); the
// real magick.exe is a program, so the probes' "%wx%h" reach it as they are. The end-to-end run is on macOS and Linux.
test("the worked example end to end: probed on two machines, a WebP job only where WebP passed, each image once", { skip: process.platform === "win32" && "the stand-in magick is a batch file on Windows" }, async () => {
  const co = await startCoordinator({ core: { definitions: [SAMPLES] } });
  const cfg = { definitions: [SAMPLES], tools: { magick: [{ path: MAGICK }] }, findTools: false, jobEnv: { pass: ["FAKE_*"] } };
  const a = startRealWorker(co.url, { workerId: "img-a", maxJobs: 2, config: cfg });
  const b = startRealWorker(co.url, { workerId: "img-b", maxJobs: 2, config: cfg, env: { FAKE_MAGICK_NO_WEBP: "1" } });
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-photos-");
  try {
    await waitFor(() => ["img-a", "img-b"].every((id) => co.c.workers.get(id)?.info.tools?.some((t) => t.tool === "magick")), { timeoutMs: 30_000, what: "both workers with magick" });
    const caps = (id) => co.c.workers.get(id).info.tools.find((t) => t.tool === "magick");
    assert.equal(caps("img-a").version, "7.1.1");
    assert.deepEqual([caps("img-a").caps.resize.ok, caps("img-a").caps.webp.ok], [true, true], JSON.stringify(caps("img-a").caps));
    assert.equal(caps("img-b").caps.webp.ok, false);
    assert.match(caps("img-b").caps.webp.detail, /no encode delegate/);
    fs.mkdirSync(path.join(src, "photos"));
    for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(src, "photos", `p${i}.png`), `image ${i}`);
    const out = path.join(home, "thumbs");
    const r = await cli(co.url, home, src, "thumbnails", "--files", "photos", "--format", "webp", "--size", "64x64", "--out", out);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^passed: image-thumbnails: 6 images in \d+ pieces/m);
    const gid = r.out.match(/group (g-[0-9a-f]+)/)[1];
    const g = await (await fetch(`${co.url}/api/groups/${gid}`)).json();
    assert.deepEqual([...new Set(g.jobs.map((j) => j.worker))], ["img-a"], "WebP only where the probe passed");
    assert.deepEqual(fs.readdirSync(out).sort(), ["p1.webp", "p2.webp", "p3.webp", "p4.webp", "p5.webp", "p6.webp"]);
    assert.equal(fs.readFileSync(path.join(out, "p3.webp"), "utf8"), "thumbnail 64x64\nimage 3");
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    rmQuiet(home);
    rmQuiet(src);
    await co.close();
  }
});
