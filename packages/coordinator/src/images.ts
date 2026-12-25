// POST /v1/images/generations: OpenAI's image API in front of the pool's image plugins (those with
// `serves: "images"`, e.g. image-generate on a ComfyUI). The request becomes a plugin job like any other (placed by
// GPU memory, logged, its images kept as artifacts); the answer waits for the images and returns them as base64 or
// as URLs of the stored files. Nothing here knows ComfyUI.
import { artifactsView, type Coordinator } from "./core.js";
import type { Sender } from "./secrets.js";
import { extractOne } from "./artifacts.js";
import { GatewayError } from "./gateway.js";
import { ApiError, resolveSubmit } from "./api.js";

const TERMINAL = new Set(["passed", "failed", "error", "timeout", "cancelled"]);

export interface ImagesRequest {
  prompt?: unknown;
  n?: unknown;
  size?: unknown;
  response_format?: unknown;
  /** Not OpenAI's: what the image should not show, the first seed, sampling steps (extra_body in the clients). */
  negative_prompt?: unknown;
  seed?: unknown;
  steps?: unknown;
  model?: unknown;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), rej(new GatewayError(499, "the client went away", "cancelled"))), { once: true });
  });

export async function generateImages(c: Coordinator, b: ImagesRequest, o: { publicUrl: string; signal: AbortSignal; waitMs?: number; origin?: string; by?: Sender; shape?: <T extends object>(input: T) => T }) {
  if (typeof b?.prompt !== "string" || !b.prompt.trim()) throw new GatewayError(400, "prompt is required (a string).", "invalid_prompt");
  const n = b.n === undefined ? 1 : Number(b.n);
  if (!Number.isInteger(n) || n < 1 || n > 64) throw new GatewayError(400, "n must be a whole number from 1 to 64.", "invalid_n");
  const size = b.size === undefined || b.size === "auto" ? undefined : String(b.size);
  if (size !== undefined && !/^\d{2,4}x\d{2,4}$/.test(size)) throw new GatewayError(400, `size must be WIDTHxHEIGHT (e.g. 1024x1024), not ${JSON.stringify(b.size)}.`, "invalid_size");
  const format = b.response_format === undefined ? "b64_json" : String(b.response_format);
  if (format !== "b64_json" && format !== "url") throw new GatewayError(400, "response_format is b64_json or url.", "invalid_response_format");
  const plugins = [...c.defs.plugins.values()].filter((r) => r.serves === "images");
  if (!plugins.length) throw new GatewayError(503, "no image generator available: no plugin serves images", "no_image_generator");
  const params: Record<string, string> = { prompt: b.prompt, count: String(n) };
  if (size) params.size = size;
  if (typeof b.negative_prompt === "string") params.negative = b.negative_prompt;
  if (b.seed !== undefined) params.seed = String(b.seed);
  if (b.steps !== undefined) params.steps = String(b.steps);
  // The first image plugin some machine can run now (each says why not otherwise).
  const why: string[] = [];
  let jobId: string | undefined;
  for (const r of plugins) {
    try {
      const input = { plugin: r.name, params: Object.fromEntries(Object.entries(params).filter(([k]) => k in r.params)) } as any;
      // The client's profile: its sandbox, needs and timeout cap, as for any job it submits.
      const p = resolveSubmit(c, o.shape ? o.shape(input) : input);
      jobId = c.submitWork({ ...p, origin: o.origin, by: o.by }).jobs[0].id;
      break;
    } catch (e: any) {
      if (!(e instanceof ApiError)) throw e;
      if (e.status !== 409) throw new GatewayError(400, e.message, "invalid_request");
      why.push(e.message);
    }
  }
  if (!jobId) throw new GatewayError(503, why.join("; "), "no_image_generator", 30);
  const deadline = Date.now() + (o.waitMs ?? 30 * 60_000);
  try {
    for (;;) {
      const j = c.getJob(jobId)!;
      if (TERMINAL.has(j.status)) {
        if (j.status !== "passed") throw new GatewayError(502, `the image job ${jobId} ${j.status}: ${j.summary?.note ?? j.summary?.errors[0] ?? j.error ?? "no reason given"}`, "image_job_failed");
        const st = artifactsView(c, j)?.status as string | undefined;
        if (st === "stored" && c.artifacts.archive(jobId)) break;
        if (st !== "uploading" && st !== "pending") throw new GatewayError(502, `the images of ${jobId} were not stored (${st ?? "none asked"})`, "image_job_failed");
      }
      if (Date.now() > deadline) throw new GatewayError(504, `the image job ${jobId} is still running; see maison job ${jobId}`, "timeout");
      await sleep(250, o.signal);
    }
  } catch (e) {
    if (o.signal.aborted) c.cancelJob(jobId, "the client went away");
    throw e;
  }
  const j = c.getJob(jobId)!;
  const made = j.summary?.made ?? [];
  const a = c.artifacts.archive(jobId)!;
  const base = `${o.publicUrl.replace(/\/+$/, "")}/api/jobs/${jobId}/artifacts/file?path=`;
  const data = [];
  for (const m of made) {
    const item: Record<string, unknown> = { revised_prompt: b.prompt, ...(m.seed !== undefined ? { seed: m.seed } : {}) };
    if (format === "url") item.url = base + encodeURIComponent(m.file);
    else {
      const parts: Buffer[] = [];
      if (!(await extractOne(a.file, a.encoding, m.file, (c) => parts.push(Buffer.from(c))))) throw new GatewayError(502, `${m.file} is missing from the stored images of ${jobId}`, "image_job_failed");
      item.b64_json = Buffer.concat(parts).toString("base64");
    }
    data.push(item);
  }
  return { created: Math.floor(Date.now() / 1000), data, maison: { job: jobId, worker: j.workerId, seeds: made.map((m) => m.seed) } };
}
