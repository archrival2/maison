// The helper's picture, faked (MAISON_HELPER_CAPTURE): node capture.mjs PID OUT SETTLE_MS, or check: whether one can be
// taken at all.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const [pid, out] = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const { encodePng } = await import(pathToFileURL(path.join(root, "packages/worker/dist/imgdiff.js")).href);
if (process.env.FAKE_DESKTOP_DENIED) {
  console.log("not allowed to take pictures of the screen");
  process.exit(1);
}
if (pid === "check") process.exit(0);
const file = path.join(process.env.FAKE_DESKTOP_DIR, `window-${pid}.json`);
const until = Date.now() + 20_000;
while (!fs.existsSync(file)) {
  if (Date.now() > until) {
    console.log(`no window from process ${pid}`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 50));
}
const w = JSON.parse(fs.readFileSync(file, "utf8"));
fs.rmSync(file, { force: true });
const px = Buffer.alloc(w.width * w.height * 4);
const patch = w.patch?.[process.env.FAKE_DESKTOP_ID ?? ""];
for (let y = 0; y < w.height; y++)
  for (let x = 0; x < w.width; x++) {
    const c = patch && x < 20 && y < 10 ? patch : w.color;
    px.set([...c, 255], (y * w.width + x) * 4);
  }
fs.writeFileSync(out, encodePng({ width: w.width, height: w.height, rgba: px }));
