// A fake headless Chromium for the 7e tests: names a brand and version on --dump-dom, and on --screenshot draws a
// flat picture of the window's size. What it draws comes from the page: a comment <!-- fake {...} --> keyed by
// FAKE_BROWSER_ID (the worker), e.g. {"b": {"color": [34,170,107], "patch": [10,10,20,5,[255,0,0]]}}.
// FAKE_BROWSER_NO_SHOT=1: it starts but saves no screenshot (a browser that can't draw as the job's account).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { encodePng } = await import(pathToFileURL(path.join(here, "../../../packages/worker/dist/imgdiff.js")).href);
const args = process.argv.slice(2);
const opt = (k) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const target = args.filter((a) => !a.startsWith("--")).pop();

if (args.includes("--dump-dom")) {
  console.log(`<html><body><pre id="v">MAISON_BROWSER ${process.env.FAKE_BROWSER_BRAND ?? "Google Chrome"}/${process.env.FAKE_BROWSER_VERSION ?? "159.0.1.2"}</pre></body></html>`);
  process.exit(0);
}
const shot = opt("screenshot");
if (shot) {
  if (process.env.FAKE_BROWSER_NO_SHOT) {
    console.error("[0101/000000.000:ERROR:headless] could not start a renderer");
    process.exit(1);
  }
  // An address that doesn't resolve: Chrome says so, saves its error page and exits 0.
  if (target && /^https?:\/\/[^/]*\.invalid\b/.test(target)) console.error("[1:2:1217/092458.758407:ERROR:components/headless/command_handler/headless_command_handler.cc:403] Page load failed: net::ERR_NAME_NOT_RESOLVED");
  let page = "";
  if (target && !/^https?:/.test(target)) {
    if (!fs.existsSync(target)) {
      console.error("[1:2:1217/092500.498505:ERROR:components/headless/command_handler/headless_command_handler.cc:403] Page load failed: net::ERR_FILE_NOT_FOUND");
      process.exit(0);
    }
    page = fs.readFileSync(target, "utf8");
  }
  const m = page.match(/<!-- fake (\{.*?\}) -->/s);
  const mine = (m ? JSON.parse(m[1]) : {})[process.env.FAKE_BROWSER_ID ?? ""] ?? {};
  const [w, h] = (opt("window-size") ?? "800,600").split(",").map(Number);
  const W = mine.width ?? w;
  const rgba = Buffer.alloc(W * h * 4);
  const color = mine.color ?? [34, 170, 102];
  for (let i = 0; i < W * h; i++) rgba.set([...color, 255], i * 4);
  if (mine.patch) {
    const [x0, y0, pw, ph, c] = mine.patch;
    for (let y = y0; y < y0 + ph; y++) for (let x = x0; x < x0 + pw; x++) rgba.set([...c, 255], (y * W + x) * 4);
  }
  const png = encodePng({ width: W, height: h, rgba });
  fs.writeFileSync(shot, png);
  console.error(`${png.length} bytes written to file ${shot}`);
  process.exit(0);
}
console.error("fake browser: nothing to do");
process.exit(1);
