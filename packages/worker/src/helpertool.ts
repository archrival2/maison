// A plugin piece on a tool the machine's per-user helper provides (screenshots of desktop programs). The worker
// runs nothing itself: it asks the coordinator, which asks this machine's helper (running as the signed-in user) to
// start the program, take a picture of its window and stop it. The plugin's command, filled in, reads
//   --out FILE --program PATH [--settle MS] [-- ARGS...]
// PATH is relative to the files sent with the job, or a full path on the machine (inside the helper's folders).
// Sent files may hold one build per platform in folders named like .NET's runtime ids (win-x64, osx-arm64,
// linux-x64): the one for this machine is used.
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { JobSpec, JobSummary } from "@maison/shared";
import type { RunHandle } from "./runner.js";

export type HelperShotArgs = { out: string; program: string; settleMs: number; args: string[] };

export function parseShotArgs(argv: string[]): HelperShotArgs | { why: string } {
  const o: HelperShotArgs = { out: "", program: "", settleMs: 0, args: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      o.args = argv.slice(i + 1);
      break;
    }
    const v = argv[i + 1];
    if (a === "--out") o.out = v ?? "";
    else if (a === "--program") o.program = v ?? "";
    else if (a === "--settle") o.settleMs = Math.max(0, Number(v) || 0);
    else return { why: `the plugin's command has ${JSON.stringify(a)}; a helper tool reads --out, --program, --settle and -- ARGS` };
    i++;
  }
  if (!o.out || !o.program) return { why: "the plugin's command needs --out FILE and --program PATH" };
  return o;
}

/** This machine's folder name in .NET's runtime ids. */
export function runtimeId(platform = process.platform, arch = process.arch): string {
  const os = platform === "win32" ? "win" : platform === "darwin" ? "osx" : platform;
  return `${os}-${arch}`;
}

/** The program to start, relative to the sent files (a folder, or their names), or why there is none. */
export function pickProgram(sent: string | string[], program: string, platform = process.platform, arch = process.arch): string | { why: string } {
  const p = program.replace(/\\/g, "/").replace(/^\.\//, "");
  if (p.split("/").includes("..")) return { why: `${program} leaves the files sent` };
  const names = platform === "win32" && !/\.\w+$/.test(p) ? [`${p}.exe`, `${p}.cmd`, `${p}.bat`, p] : [p];
  const tries = [...names.map((n) => `${runtimeId(platform, arch)}/${n}`), ...names];
  const files = typeof sent === "string" ? fs.readdirSync(sent, { recursive: true, withFileTypes: true }).flatMap((f) => (f.isDirectory() ? [] : path.relative(sent, path.join(f.parentPath, f.name)).split(path.sep).join("/"))) : sent;
  /** A Mac app is a folder: its program is the one in Contents/MacOS with the app's name, or the only one. */
  const inApp = (t: string) => {
    if (platform !== "darwin") return undefined;
    const top = `${t.replace(/\.app$/, "")}.app/Contents/MacOS/`;
    const all = files.filter((f) => f.startsWith(top) && !f.slice(top.length).includes("/"));
    return all.find((f) => f === top + path.posix.basename(t, ".app")) ?? (all.length === 1 ? all[0] : undefined);
  };
  for (const t of tries) {
    const f = files.includes(t) ? t : inApp(t);
    if (f) return f;
  }
  // Kept files often have a folder in front, such as out/: any folder will do, if there's only one with that program.
  for (const t of tries) {
    const app = `/${t.replace(/\.app$/, "")}.app/`;
    const all = [...new Set(files.flatMap((f) => (platform === "darwin" && f.includes(`${app}Contents/MacOS/`) ? (inApp(f.slice(0, f.indexOf(app) + app.length - 1)) ?? []) : f.endsWith(`/${t}`) ? f : [])))];
    if (all.length > 1) return { why: `${program} is there more than once: ${all.slice(0, 5).join(", ")}; name one with its folder` };
    if (all[0]) return all[0];
  }
  return { why: `none of ${tries.join(", ")} is among the files sent` };
}

export function helperShotHandle(o: {
  job: JobSpec;
  argv: string[];
  inputsDir?: string;
  leftSec: number;
  emit: (s: "stdout" | "stderr" | "system", d: string) => void;
  outer: AbortSignal;
  /** POST /api/jobs/<id>/screenshot on the coordinator. */
  ask: (body: unknown, signal: AbortSignal) => Promise<{ ok: boolean; png?: string; error?: string }>;
}): RunHandle {
  const ac = new AbortController();
  let why: string | undefined;
  const stop = (r: string) => {
    if (why) return;
    why = r;
    ac.abort(new Error(r));
  };
  const timer = setTimeout(() => stop("timeout"), o.leftSec * 1000);
  o.outer.addEventListener("abort", () => stop("cancelled"), { once: true });
  const t0 = performance.now();
  const done = (async () => {
    const summary: JobSummary = { failures: [], errors: [], steps: [] };
    let status: "passed" | "failed" | "error" | "cancelled" | "timeout" = "passed";
    try {
      const a = parseShotArgs(o.argv);
      if ("why" in a) throw new Error(a.why);
      let program = a.program;
      if (o.inputsDir && !path.isAbsolute(program)) {
        const p = pickProgram(o.inputsDir, program);
        if (typeof p !== "string") throw new Error(p.why);
        program = p;
      } else if (!path.isAbsolute(program)) throw new Error(`${program}: no files were sent with the job, so the program needs a full path on the machine`);
      o.emit("system", `asking this machine's helper for a picture of ${program}${a.args.length ? ` ${a.args.join(" ")}` : ""}`);
      const r = await o.ask({ program, args: a.args, settleMs: a.settleMs }, ac.signal);
      if (!r.ok || !r.png) throw new Error(r.error ?? "the helper sent no picture");
      const png = Buffer.from(r.png, "base64");
      fs.mkdirSync(path.dirname(a.out), { recursive: true });
      fs.writeFileSync(a.out, png);
      o.emit("stdout", `MAISON_SHOT ${png.length} bytes written to ${path.basename(a.out)}\n`);
      summary.frames = { done: 1, total: 1 };
    } catch (e: any) {
      status = why === "timeout" ? "timeout" : why ? "cancelled" : "failed";
      const msg = why ?? String(e.message);
      if (!why) {
        summary.errors.push(msg.slice(0, 1000));
        summary.note = msg.slice(0, 500);
      }
      o.emit("system", `${status}: ${msg}`);
    } finally {
      clearTimeout(timer);
    }
    const durationMs = Math.round(performance.now() - t0);
    summary.steps = [{ name: "screenshot", exitCode: status === "passed" ? 0 : 1, durationMs }];
    return { status, exitCode: status === "passed" ? 0 : 1, durationMs, summary };
  })();
  return { cancel: stop, done };
}

/**
 * A job for an app that the machine's helper keeps open: the worker only holds the job, and so its slot, until the
 * coordinator says that the app is closed. `ask` waits there for a while and answers {} while it's open.
 */
export function appHandle(o: { leftSec: number; outer: AbortSignal; ask: (signal: AbortSignal) => Promise<{ status?: "passed" | "failed" | "cancelled"; why?: string }> }): RunHandle {
  const ac = new AbortController();
  let stopped: string | undefined;
  const stop = (r: string) => {
    stopped ??= r;
    ac.abort(new Error(r));
  };
  const timer = setTimeout(() => stop("timeout"), o.leftSec * 1000);
  o.outer.addEventListener("abort", () => stop("cancelled"), { once: true });
  const t0 = performance.now();
  const done = (async () => {
    let r: Awaited<ReturnType<typeof o.ask>> = {};
    while (!r.status && !stopped) {
      r = await o.ask(ac.signal).catch(() => ({})); // (the coordinator is away for a moment: it knows more when it's back)
      if (!r.status && !stopped) await new Promise((next) => setTimeout(next, 500));
    }
    clearTimeout(timer);
    const status = r.status ?? (stopped === "timeout" ? ("timeout" as const) : ("cancelled" as const));
    const why = r.why ?? stopped!;
    const summary: JobSummary = { failures: [], errors: status === "failed" ? [why] : [], steps: [], note: why };
    return { status, exitCode: null, durationMs: Math.round(performance.now() - t0), summary };
  })();
  return { cancel: stop, done };
}
