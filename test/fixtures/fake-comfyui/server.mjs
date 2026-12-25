// A stand-in for ComfyUI's HTTP API in tests (5e): the calls Maison makes, one job at a time like the real queue.
//   GET  /system_stats                       version and the device (FAKE_COMFY_DEVICE: cuda, the default, or cpu)
//   GET  /object_info/CheckpointLoaderSimple the checkpoints (FAKE_COMFY_CKPTS, comma-separated; empty: none)
//   POST /prompt {prompt}                    checks the workflow like ComfyUI (400 with node_errors), queues it
//   GET  /history/<id>                       {} until done, then outputs and status as ComfyUI writes them
//   GET  /view?filename=&subfolder=&type=    the PNG: the requested width x height, its colour from the seed
//   POST /queue {delete: [id]}               takes waiting jobs out of the queue
//   POST /interrupt {prompt_id}              fails that job if it is the running one, or any without an id ("Interrupted")
//   GET  /fake/stats                         for tests: the prompts seen (seed, size, steps) and the most at once
// FAKE_COMFY_MS_PER_STEP (default 2). Prints "listening <port>" once it listens (PORT, default 0: any free port).
import http from "node:http";
import zlib from "node:zlib";
import crypto from "node:crypto";

const env = process.env;
const ckpts = (env.FAKE_COMFY_CKPTS ?? "sd_xl_base_1.0.safetensors").split(",").filter(Boolean);
const device = env.FAKE_COMFY_DEVICE ?? "cuda";
const msPerStep = Number(env.FAKE_COMFY_MS_PER_STEP ?? 2);
const history = new Map();
const files = new Map();
const queue = [];
const stats = { prompts: [], maxRunning: 0, interrupted: 0, deleted: 0 };
let running;

/** A PNG: width x height, filled with one colour. */
function png(w, h, rgb) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function check(prompt) {
  const errors = {};
  const nodes = Object.entries(prompt ?? {});
  const of = (t) => nodes.find(([, n]) => n.class_type === t);
  const ck = of("CheckpointLoaderSimple");
  if (!ck || !ckpts.includes(ck[1].inputs.ckpt_name)) errors[ck?.[0] ?? "4"] = { errors: [{ type: "value_not_in_list", message: "Value not in list", details: `ckpt_name: '${ck?.[1].inputs.ckpt_name}' not in ${JSON.stringify(ckpts)}` }], class_type: "CheckpointLoaderSimple" };
  const lat = of("EmptyLatentImage");
  for (const k of ["width", "height"]) if (!Number.isInteger(lat?.[1].inputs[k]) || lat[1].inputs[k] % 8) errors[lat?.[0] ?? "5"] = { errors: [{ type: "invalid_input_type", message: `${k} must be an int, a multiple of 8`, details: `${k}: ${JSON.stringify(lat?.[1].inputs[k])}` }], class_type: "EmptyLatentImage" };
  const ks = of("KSampler");
  for (const k of ["seed", "steps"]) if (!Number.isInteger(ks?.[1].inputs[k])) errors[ks?.[0] ?? "3"] = { errors: [{ type: "invalid_input_type", message: `${k} must be an int`, details: `${k}: ${JSON.stringify(ks?.[1].inputs[k])}` }], class_type: "KSampler" };
  if (typeof ks?.[1].inputs.cfg !== "number") errors[ks?.[0] ?? "3"] = { errors: [{ type: "invalid_input_type", message: "cfg must be a number" }], class_type: "KSampler" };
  return { errors, lat: lat?.[1].inputs, ks: ks?.[1].inputs, save: of("SaveImage")?.[0] ?? "9" };
}

function next() {
  if (running || !queue.length) return;
  running = queue.shift();
  stats.maxRunning = Math.max(stats.maxRunning, 1);
  const { id, c } = running;
  running.timer = setTimeout(() => {
    const filename = `maison_${String(files.size + 1).padStart(5, "0")}_.png`;
    const seed = c.ks.seed;
    const rgb = [...crypto.createHash("sha256").update(String(seed)).digest().subarray(0, 3)];
    files.set(filename, png(c.lat.width, c.lat.height, rgb));
    history.set(id, { [id]: { prompt: [], outputs: { [c.save]: { images: [{ filename, subfolder: "", type: "output" }] } }, status: { status_str: "success", completed: true, messages: [] } } });
    running = undefined;
    next();
  }, msPerStep * c.ks.steps);
}

const json = (res, code, v) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(v));
};
const body = (req) => new Promise((r) => {
  let b = "";
  req.on("data", (d) => (b += d));
  req.on("end", () => r(b));
});

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (req.method === "GET" && u.pathname === "/system_stats")
    return json(res, 200, { system: { os: "nt", comfyui_version: "0.3.99", python_version: "3.12.9", pytorch_version: "2.9.0+cu128", embedded_python: true }, devices: [device === "cuda" ? { name: "cuda:0 NVIDIA GeForce RTX 3090 : cudaMallocAsync", type: "cuda", index: 0, vram_total: 25769279488, vram_free: 24000000000 } : { name: "cpu", type: "cpu", index: null, vram_total: 0, vram_free: 0 }] });
  if (req.method === "GET" && u.pathname === "/object_info/CheckpointLoaderSimple") return json(res, 200, { CheckpointLoaderSimple: { input: { required: { ckpt_name: [ckpts, { tooltip: "The name of the checkpoint (model) to load." }] } }, name: "CheckpointLoaderSimple" } });
  if (req.method === "POST" && u.pathname === "/prompt") {
    let p;
    try {
      p = JSON.parse(await body(req)).prompt;
    } catch {
      return json(res, 400, { error: { type: "invalid_prompt", message: "Invalid JSON" } });
    }
    const c = check(p);
    if (Object.keys(c.errors).length) return json(res, 400, { error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation", details: "" }, node_errors: c.errors });
    const id = crypto.randomUUID();
    stats.prompts.push({ seed: c.ks.seed, steps: c.ks.steps, width: c.lat.width, height: c.lat.height });
    queue.push({ id, c });
    next();
    return json(res, 200, { prompt_id: id, number: stats.prompts.length, node_errors: {} });
  }
  if (req.method === "GET" && u.pathname.startsWith("/history/")) return json(res, 200, history.get(u.pathname.slice(9)) ?? {});
  if (req.method === "GET" && u.pathname === "/view") {
    const f = files.get(u.searchParams.get("filename"));
    if (!f || u.searchParams.get("type") !== "output") return json(res, 404, {});
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(f);
  }
  if (req.method === "POST" && u.pathname === "/queue") {
    for (const id of JSON.parse(await body(req)).delete ?? []) {
      const i = queue.findIndex((q) => q.id === id);
      if (i >= 0) queue.splice(i, 1), stats.deleted++;
    }
    return json(res, 200, {});
  }
  if (req.method === "POST" && u.pathname === "/interrupt") {
    const { prompt_id } = JSON.parse((await body(req)) || "{}");
    if (running && (!prompt_id || prompt_id === running.id)) {
      clearTimeout(running.timer);
      stats.interrupted++;
      history.set(running.id, { [running.id]: { prompt: [], outputs: {}, status: { status_str: "error", completed: false, messages: [["execution_interrupted", { exception_message: "Interrupted" }]] } } });
      running = undefined;
      next();
    }
    return json(res, 200, {});
  }
  if (u.pathname === "/fake/stats") return json(res, 200, stats);
  json(res, 404, { error: "not found" });
});
server.listen(Number(env.PORT ?? 0), "127.0.0.1", () => console.log(`listening ${server.address().port}`));
