// A stand-in for Blender in tests (step 5c), speaking the parts of its command line and output Maison uses:
//   --version                               "Blender 5.3.1 (fake)", build hash (FAKE_BLENDER_VERSION, FAKE_BLENDER_HASH)
//   --python <probe> --log ... -- DEVICE   the GPU probe: FAKE_BLENDER_GPU lists the devices that "work"
//                                           ("OPTIX,CUDA"; "CPU": falls back to the CPU silently; "FAIL": errors)
//   --python .../run.py -- SCRIPT ...       a script, run by this machine's Python
//   -b SCENE ... -o OUT/frame_#### (-s S -e E -a | -f LIST) -- DEVICE   a render
// A scene file is JSON: {"uses": ["textures/a.png"]} lists files it needs (relative to the scene's folder).
// FAKE_BLENDER_MS: time per frame (default 50). FAKE_BLENDER_OOM=1: the GPU runs out of memory on the first frame.
// Frame files hold "<scene sha256> frame N", so renders of the same scene are byte-identical wherever they ran.
// Render output lines look like Blender 5's ("00:00.050  render           | Saved: '...'"); FAKE_BLENDER_LOG=4
// prints them bare, as Blender 4 does.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const dashdash = argv.indexOf("--");
const after = dashdash >= 0 ? argv.slice(dashdash + 1) : [];
const args = dashdash >= 0 ? argv.slice(0, dashdash) : argv;
const val = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (args.includes("--version")) {
  console.log(`Blender ${process.env.FAKE_BLENDER_VERSION ?? "5.3.1"} (fake)\n\tbuild date: 2026-12-08\n\tbuild hash: ${process.env.FAKE_BLENDER_HASH ?? "fa4e00000001"}`);
  process.exit(0);
}

const script = val("--python");
const scriptText = script ? fs.readFileSync(script, "utf8") : "";
const device = (after[0] ?? "CPU").toUpperCase();

// A script (maison's blender-script plugin): this machine's Python runs the real wrapper, with sys.argv as Blender sets it.
if (script && path.basename(script) === "run.py") {
  const start = "import json, sys; sys.argv = json.loads(sys.argv[1]); p = sys.argv[sys.argv.index('--python') + 1]; exec(compile(open(p, encoding='utf-8').read(), p, 'exec'), {'__name__': '__main__', '__file__': p})";
  const r = spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-c", start, JSON.stringify(["blender", ...argv])], { stdio: "inherit" });
  if (r.status === 0) console.log("\nBlender quit");
  process.exit(r.status ?? 1);
}

if (scriptText.includes("maison-probe")) {
  const works = (process.env.FAKE_BLENDER_GPU ?? "OPTIX,CUDA").toUpperCase().split(",");
  if (works.includes("FAIL")) {
    console.log("Error: System is out of GPU memory");
    process.exit(1);
  }
  console.log("MAISON_DEVICES [('Fake GPU', '" + device + "')]");
  if (works.includes(device)) console.log(`   | Path tracing on: Fake GPU (${device === "OPTIX" ? "OptiX" : "CUDA"}) [CUDA_Fake GPU_0000:01:00${device === "OPTIX" ? "_OptiX" : ""}]`);
  else console.log("   | Path tracing on: Fake CPU (CPU) (8 threads) [CPU]");
  console.log("MAISON_RENDERED 0.1");
  process.exit(0);
}

const scene = args[args.indexOf("-b") + 1];
const spec = JSON.parse(fs.readFileSync(scene, "utf8") || "{}");
const missing = (spec.uses ?? []).filter((u) => !fs.existsSync(path.join(path.dirname(scene), u)));
if (missing.length) {
  for (const m of missing) console.log(`MAISON_MISSING ${path.join(path.dirname(scene), m)}`);
  process.exit(3);
}
console.log(`MAISON_DEVICE ${device}${device === "CPU" ? "" : " Fake GPU"}`);
const out = val("-o");
let frames = [];
if (args.includes("-f")) frames = val("-f").split(",").map(Number);
else {
  const s = Number(val("-s") ?? 1);
  const e = Number(val("-e") ?? s);
  for (let f = s; f <= e; f++) frames.push(f);
}
const sha = crypto.createHash("sha256").update(fs.readFileSync(scene)).digest("hex");
const ms = Number(process.env.FAKE_BLENDER_MS ?? 50);
for (const f of frames) {
  if (process.env.FAKE_BLENDER_OOM === "1") {
    console.log(`Fra:${f} Mem:12.00M | Time:00:00.01 | Mem:0.00M, Peak:0.00M | Scene, ViewLayer | Loading render kernels`);
    console.error("CUDA error: Out of memory in cuMemAlloc_v2(&device_pointer, size)");
    process.exit(1);
  }
  await sleep(ms);
  const file = out.replace(/#+/, (h) => String(f).padStart(h.length, "0")) + ".png";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // FAKE_BLENDER_PNG: real pictures, each frame of its own colour.
  if (process.env.FAKE_BLENDER_PNG === "1") fs.writeFileSync(file, (await import("../../../packages/shared/dist/png.js")).encodePng({ width: 320, height: 200, rgba: Buffer.alloc(320 * 200 * 4, Buffer.from([f * 20, 200 - f * 10, Number(spec.blue ?? 0), 255])) }));
  else fs.writeFileSync(file, `${sha} frame ${f}\n`);
  const line = (s) => console.log(process.env.FAKE_BLENDER_LOG === "4" ? s : `00:00.${String(f % 1000).padStart(3, "0")}  render           | ${s}`);
  line(`Fra: ${f} | Mem: 12M | Sample 4/4`);
  line(`Saved: '${file}'`);
  line(`Time: 00:00.05 (Saving: 00:00.00)`);
}
console.log("\nBlender quit");
