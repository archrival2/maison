// Tools that are local HTTP services (ComfyUI, an OpenAI-compatible image server), as their definitions say:
// found by asking the service, reported like any install (its URL as the path, its version, a fingerprint of build
// and device, the capabilities its replies show), and driven by a request: submit it, poll until done, fetch the
// files it made. Absence is normal and quiet. Nothing here knows any particular service.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defRegex, type JobSpec, type JobSummary, type Loaded, type PluginDef, type ServiceDef, type ToolDef, type ToolInstall } from "@maison/shared";
import type { RunHandle } from "./runner.js";

type Json = unknown;

/** The values at a dotted path; "*" is every entry of an object or list, {name} a value from vars. */
export function jsonAt(root: Json, p: string, vars: Record<string, string> = {}): Json[] {
  let cur: Json[] = [root];
  for (const raw of p.split(".")) {
    const key = raw.replace(/^\{(\w+)\}$/, (_, k) => vars[k] ?? "");
    const next: Json[] = [];
    for (const v of cur) {
      if (v === null || typeof v !== "object") continue;
      if (key === "*") next.push(...(Array.isArray(v) ? v : Object.values(v as object)));
      else if (key in (v as object)) next.push((v as Record<string, Json>)[key]);
    }
    cur = next;
  }
  return cur;
}

const fillStr = (t: string, vars: Record<string, string>) => t.replace(/\{(\w+(?::\w+)?)\}/g, (m, k) => (vars[k] !== undefined ? vars[k] : m));

/**
 * The request a plugin sends, with its values: a string that is exactly "{name}" becomes the value with its type
 * (a number stays a number), other strings get {name} filled in; a WxH value also gives {name:w} and {name:h}.
 */
export function fillRequest(tpl: Json, vars: Record<string, string | number | boolean | undefined>): Json {
  const all: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) continue;
    all[k] = v;
    const m = /^(\d+)x(\d+)$/.exec(String(v));
    if (m) (all[`${k}:w`] = Number(m[1])), (all[`${k}:h`] = Number(m[2]));
  }
  const strs = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, String(v)]));
  const walk = (v: Json): Json => {
    if (typeof v === "string") {
      const whole = /^\{(\w+(?::\w+)?)\}$/.exec(v);
      if (whole && whole[1] in all) return all[whole[1]];
      return fillStr(v, strs);
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(tpl);
}

async function get(url: string, timeoutMs: number, signal?: AbortSignal): Promise<{ status: number; text: string; bytes?: Buffer }> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(new Error(`no answer from ${url} in ${timeoutMs} ms`)), timeoutMs);
  const off = () => ac.abort(signal?.reason);
  signal?.addEventListener("abort", off);
  try {
    const r = await fetch(url, { signal: ac.signal });
    const bytes = Buffer.from(await r.arrayBuffer());
    return { status: r.status, text: bytes.toString("utf8"), bytes };
  } finally {
    clearTimeout(t);
    signal?.removeEventListener("abort", off);
  }
}

const short = (v: string) => (v.length > 40 ? crypto.createHash("sha256").update(v).digest("hex").slice(0, 12) : v);

/** One service at one URL: there (as an install, with its capabilities) or not (undefined, quietly). */
export async function probeService(def: Loaded<ToolDef>, url: string, o: { name?: string; preferred?: boolean; custom?: boolean; log: (l: string) => void }): Promise<ToolInstall | undefined> {
  const s = def.service!;
  let reply: Json;
  try {
    const r = await get(url + s.probe.path, s.probe.timeoutMs);
    if (r.status !== 200) return undefined;
    reply = JSON.parse(r.text);
  } catch {
    return undefined;
  }
  const version = String((s.probe.version ? jsonAt(reply, s.probe.version)[0] : undefined) ?? "unknown").slice(0, 64);
  const fp = s.probe.fingerprint.map((f) => jsonAt(reply, f)[0]).filter((v) => v !== undefined).map((v) => short(String(v)));
  const inst: ToolInstall = {
    tool: def.name,
    name: o.name ?? `${def.name}@${version}`,
    path: url,
    version,
    fingerprint: [version, ...fp].join("+").slice(0, 300),
    caps: {},
    ...(o.preferred ? { preferred: true } : {}),
    ...(o.custom ? { custom: true } : {}),
  };
  for (const [cap, c] of Object.entries(s.capabilities)) {
    let text = "";
    try {
      text = (await get(url + c.path, Math.max(s.probe.timeoutMs, 10_000))).text;
    } catch (e: any) {
      text = String(e.message);
    }
    const m = text.match(defRegex(c.expect, "m"));
    const detail = m ? Object.values(m.groups ?? {}).filter(Boolean).join(", ").slice(0, 300) : "its reply did not show it";
    inst.caps[cap] = { ok: !!m, ...(detail ? { detail } : {}) };
  }
  o.log(`${def.name}: ${inst.name} at ${url} (fingerprint ${inst.fingerprint}); ${Object.entries(inst.caps).map(([k, v]) => `${k} ${v.ok ? "ok" : "no"}${v.detail ? ` (${v.detail})` : ""}`).join(", ") || "no capabilities defined"}`);
  return inst;
}

export class ServiceError extends Error {
  constructor(
    message: string,
    /** The service, not the job, failed (unreachable, gone): try another machine. */
    readonly machine = false,
  ) {
    super(message);
  }
}

export interface ServiceRun {
  def: ServiceDef;
  url: string;
  /** The request as the plugin's file has it, and the values to fill in. */
  template: Json;
  vars: Record<string, string | number | boolean | undefined>;
  /** How many results, and the parameter that gets a new seed each time (batches). */
  count: number;
  seedParam?: string;
  outDir: string;
  signal: AbortSignal;
  log: (l: string) => void;
  /** After each request: the service's id for it. */
  onSent?: (id: string) => void;
  /** After each result: its files and seed. */
  onResult?: (done: number, made: { file: string; seed?: number }[]) => void;
}

async function post(url: string, body: Json, signal: AbortSignal): Promise<{ status: number; json: Json; text: string }> {
  let r: Response;
  try {
    r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  } catch (e: any) {
    if (signal.aborted) throw e;
    throw new ServiceError(`the service at ${url} can't be reached: ${e.cause?.code ?? e.message}`, true);
  }
  const text = await r.text();
  let json: Json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: r.status, json, text };
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), rej(signal.reason)), { once: true });
  });

/** Send the request `count` times (each with the next seed) and save every file it makes; returns them all. */
export async function runService(o: ServiceRun): Promise<{ file: string; seed?: number }[]> {
  const s = o.def;
  const made: { file: string; seed?: number }[] = [];
  const given = o.seedParam ? o.vars[o.seedParam] : undefined;
  const first = given !== undefined && given !== "" ? Number(given) : crypto.randomInt(0, 2 ** 31);
  fs.mkdirSync(o.outDir, { recursive: true });
  for (let i = 0; i < o.count; i++) {
    const seed = o.seedParam ? first + i : undefined;
    const body = fillRequest(o.template, { ...o.vars, ...(o.seedParam ? { [o.seedParam]: seed } : {}) });
    const sent = s.submit.wrap ? { [s.submit.wrap]: body } : body;
    const r = await post(o.url + s.submit.path, sent, o.signal);
    if (r.status >= 400) throw new ServiceError(`the service refused the request (HTTP ${r.status}): ${r.text.slice(0, 500)}`, r.status >= 500);
    let result: Json = r.json;
    const id = s.submit.id ? String(jsonAt(r.json, s.submit.id)[0] ?? "") : "";
    if (s.submit.id && !id) throw new ServiceError(`the service's reply has no ${s.submit.id}: ${r.text.slice(0, 300)}`);
    o.onSent?.(id);
    if (s.poll) {
      const vars = { id };
      for (;;) {
        await sleep(s.poll.everyMs, o.signal);
        let p;
        try {
          p = await get(o.url + fillStr(s.poll.path, vars), 30_000, o.signal);
        } catch (e: any) {
          if (o.signal.aborted) throw e;
          throw new ServiceError(`the service stopped answering: ${e.cause?.code ?? e.message}`, true);
        }
        const j = JSON.parse(p.text || "null");
        if (s.poll.failed) {
          const f = jsonAt(j, s.poll.failed.path, vars).find((v) => v !== undefined && v !== null && v !== "");
          if (f !== undefined && (s.poll.failed.equals === undefined || String(f) === s.poll.failed.equals)) {
            const why = s.poll.reason ? jsonAt(j, s.poll.reason, vars).filter((v) => v !== undefined).map((v) => (typeof v === "string" ? v : JSON.stringify(v))) : [];
            throw new ServiceError(`the service failed the job${why.length ? `: ${why.join("; ").slice(0, 800)}` : ` (${String(f)})`}`);
          }
        }
        const done = jsonAt(j, s.poll.done, vars)[0];
        if (done !== undefined && done !== false && done !== null) {
          result = j;
          break;
        }
      }
    }
    const entries = jsonAt(result, fillStr(s.files.list, { id }), { id }).filter((e): e is Record<string, Json> => !!e && typeof e === "object");
    if (!entries.length) throw new ServiceError(`the service finished without a file (${s.files.list} is empty)`);
    const mine: { file: string; seed?: number }[] = [];
    for (const [k, e] of entries.entries()) {
      let bytes: Buffer;
      if (s.files.base64) bytes = Buffer.from(String(jsonAt(e, s.files.base64)[0] ?? ""), "base64");
      else {
        const fields = Object.fromEntries(Object.entries(e).map(([f, v]) => [f, encodeURIComponent(String(v))]));
        const g = await get(o.url + fillStr(s.files.path!, { ...fields, id }), 120_000, o.signal);
        if (g.status !== 200) throw new ServiceError(`fetching a result failed (HTTP ${g.status})`);
        bytes = g.bytes!;
      }
      const file = `${String(i + 1).padStart(3, "0")}${entries.length > 1 ? `-${k + 1}` : ""}${seed !== undefined ? `-seed${seed}` : ""}${s.files.ext}`;
      fs.writeFileSync(path.join(o.outDir, file), bytes);
      mine.push({ file, ...(seed !== undefined ? { seed } : {}) });
    }
    made.push(...mine);
    o.log(`result ${i + 1}/${o.count}: ${mine.map((m) => m.file).join(", ")}`);
    o.onResult?.(i + 1, mine);
  }
  return made;
}

/** Ask the service to stop request `id` (on cancel), if its definition says how. Best effort. */
async function cancelService(def: ServiceDef, url: string, id: string): Promise<void> {
  for (const c of [def.cancel ?? []].flat()) {
    if (!id && JSON.stringify(c.body ?? "").includes("{id}")) continue; // nothing of ours is there yet
    try {
      await fetch(url + c.path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(fillRequest(c.body ?? {}, { id })), signal: AbortSignal.timeout(5000) });
    } catch {
      /* gone already */
    }
  }
}

/**
 * A plugin job on a service tool: the request filled with the job's values, sent `repeat` times (each with the next
 * seed), every file saved to the job's output; cancel and timeout stop the service's current job too.
 */
export function serviceHandle(o: {
  job: JobSpec;
  plugin: Loaded<PluginDef>;
  svc: ServiceDef;
  outDir: string;
  leftSec: number;
  emit: (s: "stdout" | "stderr" | "system", d: string) => void;
  outer: AbortSignal;
  progress: (done: number, total: number) => unknown;
}): RunHandle {
  const { job, plugin, svc } = o;
  const ac = new AbortController();
  let why: string | undefined;
  let sent = "";
  const url = job.plugin!.install.path;
  const stop = (r: string) => {
    if (why) return;
    why = r;
    ac.abort(new Error(r));
    void cancelService(svc, url, sent);
  };
  const timer = setTimeout(() => stop("timeout"), o.leftSec * 1000);
  o.outer.addEventListener("abort", () => stop("cancelled"), { once: true });
  const t0 = performance.now();
  const done = (async () => {
    const summary: JobSummary = { failures: [], errors: [], steps: [] };
    const vars: Record<string, string | number | boolean | undefined> = {};
    for (const [k, p] of Object.entries(plugin.params)) {
      const v = job.plugin!.params[k];
      vars[k] = v === undefined ? (p.type === "string" ? "" : undefined) : p.type === "int" || p.type === "number" ? Number(v) : p.type === "bool" ? v === "true" : v;
    }
    const count = plugin.repeat ? Math.max(1, Number(vars[plugin.repeat.count] ?? 1)) : 1;
    let status: "passed" | "failed" | "error" | "cancelled" | "timeout" = "passed";
    try {
      const template = JSON.parse(fs.readFileSync(path.join(plugin.dir, plugin.request!), "utf8"));
      o.progress(0, count);
      const made = await runService({ def: svc, url, template, vars, count, seedParam: plugin.repeat?.seed, outDir: o.outDir, signal: ac.signal, log: (l) => o.emit("system", l), onSent: (id) => (sent = id), onResult: (d) => o.progress(d, count) });
      summary.made = made;
      summary.frames = { done: count, total: count };
    } catch (e: any) {
      status = why === "timeout" ? "timeout" : why ? "cancelled" : "failed";
      const msg = why ?? String(e.message);
      if (!why) {
        summary.errors.push(msg.slice(0, 1000));
        summary.note = msg.slice(0, 500);
        if (e instanceof ServiceError && e.machine) summary.retryElsewhere = msg.slice(0, 500);
      }
      o.emit("system", `${status}: ${msg}`);
    } finally {
      clearTimeout(timer);
    }
    const durationMs = Math.round(performance.now() - t0);
    summary.steps = [{ name: plugin.name, exitCode: status === "passed" ? 0 : 1, durationMs }];
    return { status, exitCode: status === "passed" ? 0 : 1, durationMs, summary };
  })();
  return { cancel: stop, done };
}
