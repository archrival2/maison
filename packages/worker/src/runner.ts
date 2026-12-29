import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import os from "node:os";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { exitCodeText, shippedFile, unsafeEnvNames, type JobSpec, type JobStatus, type JobSummary, type TplVars } from "@maison/shared";
import { LineCutter } from "./lines.js";
import type { summarize } from "./summarize.js";
import { GIT_SAFE_ENV } from "./git.js";
import { killTree, ownGroup } from "./own-programs.js";
import { adapterEnv, builtinAdapters, durationMs as parseDuration, planAdapter, q, type Adapters, type Step, winText } from "./adapters.js";

const isWin = process.platform === "win32";
/**
 * Linux: when memory runs out, the system ends a job's programs first, not Maison or the owner's. The shell says so for
 * itself before it runs the command ($0), so that everything the command starts has it.
 */
const END_FIRST = '{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null; exec /bin/sh -c "$0"';

export { q, nodeInstall, INSTALL_MARKER, type Step } from "./adapters.js";

/**
 * Steps to run for a job in `dir`, inside the checkout `root` (from the job type's adapter file). The last step
 * receives the job's extra args.
 */
export function planSteps(job: JobSpec, dir: string, resultsDir: string, root: string = dir, opts: { nodeReuse?: boolean; adapters?: Adapters; tools?: Record<string, string>; vars?: TplVars } = {}): Step[] {
  if (job.shard) job = { ...job, args: shardArgs(job.args, job) };
  // {value}: the command once per value of the piece, each value's failure recorded.
  if (job.shard && (/\{value\}/.test(job.command ?? "") || job.args.some((a) => a.includes("{value}")))) {
    const TOKEN = "MAISONVALUE7F3Q";
    const steps = planSteps({ ...job, shard: undefined, command: job.command ? shardCommand(job.command, job).split("{value}").join(TOKEN) : undefined, args: job.args.map((a) => a.split("{value}").join(TOKEN)) }, dir, resultsDir, root, opts);
    const last = steps.pop()!;
    const name = job.shard.valueName ?? "value";
    const each = shardValues(job.shard).map((v) => ({ ...last, name: `${name}=${v}`, cmd: fillValue(last.cmd, TOKEN, v), each: v }));
    return [...steps, ...each];
  }
  const custom = job.command ? shardCommand(job.command, job) : undefined;
  const a = (opts.adapters ?? builtinAdapters()).get(job.type);
  // The type's tools this worker detected (pnpm, uv ...) are variables too: tool.uv is its version when present.
  const tools = Object.fromEntries(Object.entries(opts.tools ?? {}).map(([k, v]) => [`tool.${k}`, v]));
  if (a) return planAdapter(a, job, dir, root, { resultsDir, nodeReuse: !!opts.nodeReuse, windows: isWin, ...tools, ...opts.vars }, custom);
  if (custom) {
    const extra = job.args.map(q).join(" ");
    return [{ name: "command", cmd: extra ? `${custom} ${extra}` : custom }];
  }
  throw new Error(`don't know how to run ${job.type}/${job.action} without a command`);
}

/** Before a quoted text: what comes is a command line that another shell reads (sh -c "...", ssh HOST "...", cmd /c "..."). */
const READ_AGAIN = isWin
  ? /\bcmd(\.exe)?["']?\s[^&|]*\/c\s*$/i
  : /(^|[\s;&|(/])((sh|bash|zsh|dash|ksh)(\s+-[\w-]+)*\s+-\w*c|(su|flock|script)\s[^;&|\n]*\s-\w*c|eval|ssh\s[^;&|\n]*)\s*$/;

/** `text` for inside sh's quotes `c`. */
const shText = (text: string, c: string) => (c === "'" ? text.replace(/'/g, `'\\''`) : text.replace(/[\\"$`]/g, "\\$&"));

/**
 * `cmd` with `value` where `token` stands, so that the program gets exactly that value: quoted, or written for the
 * quotes that the command already has.
 */
function fillValue(cmd: string, token: string, value: string): string {
  const fills = valueTexts(cmd, token, value);
  return cmd.split(token).reduce((a, b, i) => a + fills[i - 1] + b);
}

/**
 * What to write for each `token` in `cmd`. In sh, "$(...)" and `...` are commands of their own again, and so is the
 * text of sh -c "...".
 * shortcut: no here-documents, and no case inside "$(...)"; read them too if somebody needs it.
 */
function valueTexts(cmd: string, token: string, value: string): string[] {
  // What is open around this place: a quote, or "(" and "`" for a command inside one. `again`: see READ_AGAIN.
  const open: { c: string; again?: boolean }[] = [];
  const out: string[] = [];
  const put = (text: string) => {
    // Backticks take one more backslash away, also before a " when they stand in double quotes.
    const tick = open.findIndex((o) => o.c === "`");
    out.push(tick < 0 ? text : text.replace(open[tick - 1]?.c === '"' ? /[\\"$`]/g : /[\\$`]/g, "\\$&"));
  };
  let escaped = -1;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    const top = open.at(-1);
    const quoted = top?.c === '"' || top?.c === "'";
    if (cmd.startsWith(token, i)) {
      i += token.length - 1;
      if (!quoted) put(q(value));
      else if (isWin) put(top.again ? q(value) : winText(value, cmd[i + 1] === '"'));
      else put(shText(top.again ? q(value) : value, top.c));
      continue;
    }
    if (c === (isWin ? "^" : "\\") && (isWin ? !quoted : top?.c !== "'") && !cmd.startsWith(token, i + 1)) {
      escaped = ++i;
      continue;
    }
    if (!isWin && c === "#" && !quoted && /^[\s;&|(]?$/.test(cmd.slice(Math.max(0, i - 1), i))) {
      // A comment: its quotes are no quotes, and the value stays on its line.
      const end = cmd.indexOf("\n", i) < 0 ? cmd.length : cmd.indexOf("\n", i);
      for (const _ of cmd.slice(i, end).split(token).slice(1)) out.push(q(value).replace(/\s+/g, " "));
      i = end - 1;
      continue;
    }
    if (quoted ? c === top.c : (c === ")" && top?.c === "(") || (c === "`" && top?.c === "`")) open.pop();
    else if (!quoted && (c === '"' || (c === "'" && !isWin))) {
      const again = READ_AGAIN.test(cmd.slice(0, i));
      const inner = again && !isWin ? (c === '"' ? /^"((?:[^"\\]|\\[\s\S])*)"/ : /^'([^']*)'/).exec(cmd.slice(i))?.[1] : undefined;
      if (inner !== undefined && (c === "'" || !/\$\(|`/.test(inner))) {
        // The other shell's command, with quotes of its own.
        for (const t of valueTexts(c === '"' ? inner.replace(/\\([\\"$`])/g, "$1") : inner, token, value)) put(shText(t, c));
        i += inner.length + 1;
      } else open.push({ c, again });
    } else if (!isWin && top?.c !== "'" && (c === "`" || (c === "(" && (!quoted || (cmd[i - 1] === "$" && escaped !== i - 1))))) open.push({ c });
  }
  // A quote that never ends, as in a here-document ("don't"): then what looks quoted may not be.
  return open.some((o) => o.c === '"' || o.c === "'") ? cmd.split(token).slice(1).map(() => q(value)) : out;
}

/** A piece's values: its items, or every number of its range. */
function shardValues(s: NonNullable<JobSpec["shard"]>): string[] {
  if (s.items) return s.items;
  if (s.start === undefined) return [];
  const out: string[] = [];
  for (let i = s.start; i <= (s.end ?? s.start); i++) out.push(String(i));
  return out;
}

/**
 * A piece of a sharded job: {start} {end} {items} {index} {count} in its command become the piece's values
 * (items space-separated, each quoted for the shell; index 1-based). There are also {shard} (= {index}), {shards}
 * (= {count}), {from} {to} (= {start} {end}) and {values} (the items, or every number of the range).
 */
export function shardCommand(cmd: string, job: Pick<JobSpec, "shard">): string {
  const s = job.shard;
  if (!s) return cmd;
  return cmd.replace(/\{(start|end|items|index|count|shard|shards|from|to|values)\}/g, (_, k: string) =>
    k === "items" || k === "values"
      ? (k === "items" ? (s.items ?? []) : shardValues(s)).map(q).join(" ")
      : k === "index" || k === "shard"
        ? String(s.index + 1)
        : k === "count" || k === "shards"
          ? String(s.count)
          : String((k === "start" || k === "from" ? s.start : s.end) ?? ""),
  );
}

/** A piece's arguments: an argument that is exactly {values} or {items} becomes one argument per value. */
export function shardArgs(args: string[], job: Pick<JobSpec, "shard">): string[] {
  const s = job.shard;
  if (!s) return args;
  return args.flatMap((a) => (a === "{values}" ? shardValues(s) : a === "{items}" ? (s.items ?? []) : [a.replace(/\{(start|end|index|count|shard|shards|from|to)\}/g, (m) => shardCommand(m, job))]));
}

/**
 * The worker's environment variables that plugin jobs and tool probes get: what programs need to find their
 * files and the GPU, never the worker's own settings or secrets. A trailing * matches a prefix. More can be added in
 * worker.json (jobEnv.pass). Build jobs get the same list plus their caches. Maison's own variables
 * (MAISON_*, BUILDMESH_*) are never passed, whatever jobEnv.pass says.
 */
export const BASE_ENV = [
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "ALLUSERSPROFILE", "PUBLIC", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "OS",
  "USER", "USERNAME", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "LC_*", "TZ", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "LD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "CUDA_*", "NVIDIA_*", "__NV_*", "HIP_*", "ROCR_*", "GPU_*",
  // Toolchains find their own installs through these.
  "DOTNET_ROOT", "DOTNET_ROOT(X86)", "DOTNET_ROOT_*", "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_NDK_HOME", "GOROOT", "GOPATH",
  "CARGO_HOME", "RUSTUP_HOME", "VCPKG_ROOT", "VULKAN_SDK", "HOMEBREW_PREFIX", "HOMEBREW_CELLAR", "HOMEBREW_REPOSITORY", "SSL_CERT_FILE",
  "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  // podman finds its machine or service through these.
  "CONTAINER_HOST", "CONTAINER_CONNECTION", "CONTAINER_SSHKEY", "CONTAINERS_CONF", "CONTAINERS_REGISTRIES_CONF", "CONTAINERS_STORAGE_CONF",
];

/** Maison's own variables that name a program, not a secret: they reach tool probes and plugin runs, no other job (the podman oci drives; stand-ins for the Apple tools in tests). */
export const PROGRAM_ENV = ["MAISON_PODMAN", "MAISON_APPLE_TOOLS"];
export const programEnv = (src: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => Object.fromEntries(PROGRAM_ENV.filter((k) => src[k] !== undefined).map((k) => [k, src[k]]));

/**
 * The worker user's desktop session (display, runtime folder): fine for jobs that run as that user, but not for jobs
 * in a sandbox, which get them only if jobEnv.pass names them.
 */
const SESSION_ENV = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"];

/** Maison's own settings and secrets: never in a job's environment. */
export const NEVER_PASS = /^(MAISON|BUILDMESH)_/i;

/** The variables of `src` named in BASE_ENV or `pass` (names compared without case on Windows). */
export function allowedEnv(pass: string[] = [], src: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const win = process.platform === "win32";
  const norm = (s: string) => (win ? s.toUpperCase() : s);
  const pats = [...BASE_ENV, ...pass].map((p) => (p.endsWith("*") ? { prefix: norm(p.slice(0, -1)) } : { name: norm(p) }));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    const n = norm(k);
    if (NEVER_PASS.test(k)) continue;
    if (pats.some((p) => ("name" in p ? p.name === n : n.startsWith(p.prefix!)))) out[k] = v;
  }
  return out;
}

/** What a piece of a split job is told about itself. */
function shardEnv(job: JobSpec): NodeJS.ProcessEnv {
  const s = job.shard;
  if (!s) return {};
  return {
    MAISON_SHARD_INDEX: String(s.index + 1),
    MAISON_SHARD_COUNT: String(s.count),
    ...(s.start !== undefined ? { MAISON_SHARD_START: String(s.start), MAISON_SHARD_END: String(s.end ?? s.start) } : {}),
    ...(s.items ? { MAISON_SHARD_ITEMS: s.items.join("\n") } : {}),
  };
}

/** Environment for a plugin job: the allowed variables only (see BASE_ENV), plus the job's own. */
export function pluginEnv(job: JobSpec, outDir: string, pass: string[] = []): NodeJS.ProcessEnv {
  return { ...allowedEnv(pass), ...programEnv(), MAISON_JOB_ID: job.jobId, MAISON_OUT: outDir, ...shardEnv(job) };
}

/**
 * Environment for build jobs: the allowed variables (see BASE_ENV, never the worker's whole environment) and
 * warm caches under `cacheDir`.
 */
export function jobEnv(cacheDir: string, job: JobSpec, opts: { nodeReuse?: boolean; pass?: string[]; src?: NodeJS.ProcessEnv; adapters?: Adapters } = {}): NodeJS.ProcessEnv {
  return {
    ...allowedEnv(opts.pass, opts.src),
    ...GIT_SAFE_ENV,
    CI: "true",
    MAISON_JOB_ID: job.jobId,
    ...shardEnv(job),
    // Every adapter's caches and settings, whatever the job's type: a shell command calling dotnet or npm
    // gets the warm caches too.
    ...adapterEnv(opts.adapters ?? builtinAdapters(), cacheDir, job, { nodeReuse: !!opts.nodeReuse, windows: isWin, split: !!(job.shard?.list || job.shard?.tests || job.only) }),
    // The coordinator refuses these; an older one may not have.
    ...Object.fromEntries(Object.entries(job.env ?? {}).filter(([k]) => !unsafeEnvNames({ [k]: "" }).length)),
  };
}

export interface RunHandle {
  cancel(reason: string): void;
  done: Promise<{ status: Exclude<JobStatus, "queued" | "running">; exitCode: number | null; durationMs: number; summary: JobSummary }>;
}

/** A test list longer than this is refused: what was cut off would never run. */
const MAX_LIST_CHARS = 20_000_000;
const MAX_LISTED = 100_000;
/** What is kept of a job's output for its result: the last lines, each cut as the coordinator does. */
const MAX_KEEP_LINES = 100_000;
const MAX_KEEP_CHARS = 100_000_000;
const MAX_LINE = 4000;

/** summarize() in a thread of its own, for at most `limitMs`. */
function summarizeApart(o: Parameters<typeof summarize>[0], limitMs: number, started: (stop: () => void) => void): Promise<ReturnType<typeof summarize>> {
  return new Promise((resolve, reject) => {
    const t = new Worker(shippedFile("lib/worker/summary-thread.js", () => path.join(path.dirname(fileURLToPath(import.meta.url)), "summary-thread.js")), { workerData: o });
    const late = setTimeout(() => {
      reject(new Error(`they weren't read within ${Math.round(limitMs / 1000)} s`));
      void t.terminate();
    }, limitMs);
    started(() => (reject(new Error("cancelled")), void t.terminate()));
    t.once("message", resolve);
    t.once("error", reject);
    t.once("exit", (code) => (clearTimeout(late), reject(new Error(`reading them ended with ${code}`)))); // (after a message: no effect)
  });
}

/** Write a file in a folder a job can write: whatever the job left at that name goes first, a link included. */
export function writeFresh(file: string, data: string): void {
  fs.rmSync(file, { recursive: true, force: true });
  fs.writeFileSync(file, data, { flag: "wx" });
}

/** Run the steps; streams output through `emit`. */
export function runSteps(opts: {
  job: JobSpec;
  steps: Step[];
  cwd: string;
  /** The checkout (default cwd): a step's marker is written only in it. */
  root?: string;
  env: NodeJS.ProcessEnv;
  resultsDir: string;
  /** Test report formats to read from resultsDir (the type's adapter's; TRX when not given). */
  results?: ("trx" | "junit")[];
  /** More report folders (the adapter's reportDirs): looked up after the steps, since the tools create them. */
  reportDirs?: () => string[];
  emit: (stream: "stdout" | "stderr" | "system", data: string) => void;
  /** Called as each step starts (for live progress on the dashboard). */
  onStep?: (name: string) => void;
  /** Every chunk of output (stdout and stderr), e.g. to count rendered frames. */
  onOutput?: (data: string, from: "stdout" | "stderr") => void;
  /** How long reading the output and reports may take (default a minute). */
  summaryMs?: number;
}): RunHandle {
  const { job, steps, cwd, env, emit } = opts;
  const started = performance.now();
  // For the reports' file times, which some systems keep a few milliseconds behind the clock.
  const startedAt = Date.now() - 100;
  let current: ChildProcess | undefined;
  let stopped: "cancelled" | "timeout" | undefined;
  let stopReading: (() => void) | undefined;
  let lines: string[] = [];
  let chars = 0;
  let lastOut = "";
  // A test split's list steps: their whole stdout, matched line by line when the step ends.
  let listOut = "";
  const listed = new Set<string>();
  const unitMs = new Map<string, number>();
  const kept = new LineCutter((l) => {
    if (l.trim()) lastOut = l.trim();
    if (l.length > MAX_LINE) l = Buffer.from(l.slice(0, MAX_LINE)).toString(); // (a copy: a slice would keep the whole line in memory)
    lines.push(l);
    chars += l.length;
    // Many at once: moving the whole list for each new line would stop the worker.
    if (lines.length > 2 * MAX_KEEP_LINES || chars > 2 * MAX_KEEP_CHARS) {
      lines = lastLines();
      chars = lines.reduce((n, x) => n + x.length, 0);
    }
  });
  const lastLines = () => {
    let from = lines.length;
    for (let n = 0; from > 0 && lines.length - from < MAX_KEEP_LINES && (n += lines[from - 1].length) <= MAX_KEEP_CHARS; ) from--;
    return lines.slice(from);
  };
  const timer = setTimeout(() => {
    stopped = "timeout";
    emit("system", `timeout after ${job.timeoutSec}s; killing`);
    if (current) killTree(current);
  }, job.timeoutSec * 1000);

  const runOne = (step: Step) =>
    new Promise<number | null>((resolve) => {
      opts.onStep?.(step.name);
      emit("system", `$ ${step.cmd}`);
      let p: ChildProcess;
      const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
      const stepEnv = step.path ? { ...env, [key]: [...step.path, env[key]].filter(Boolean).join(path.delimiter) } : env;
      try {
        const how = { cwd: step.cwd ?? cwd, env: stepEnv, detached: !isWin, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
        p = process.platform === "linux" ? spawn("/bin/sh", ["-c", END_FIRST, step.cmd], how) : spawn(step.cmd, { ...how, shell: true });
      } catch (e: any) {
        emit("system", `failed to start: ${e.message}`);
        return resolve(127);
      }
      ownGroup(p, job.jobId);
      current = p;
      p.stdout!.setEncoding("utf8");
      p.stderr!.setEncoding("utf8");
      p.stdout!.on("data", (d: string) => {
        if ((step.list !== undefined || step.times !== undefined) && listOut.length < MAX_LIST_CHARS) listOut += d;
        kept.feed(d, "stdout");
        emit("stdout", d);
        opts.onOutput?.(d, "stdout");
      });
      p.stderr!.on("data", (d: string) => {
        kept.feed(d, "stderr");
        emit("stderr", d);
        opts.onOutput?.(d, "stderr");
      });
      let settled = false;
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        kept.end();
        resolve(code);
      };
      p.on("error", (e: Error) => {
        emit("system", `failed to start: ${e.message}`);
        finish(127);
      });
      // 'exit' fires even when a grandchild (e.g. a build server) still holds the pipes; give output 2 s to drain.
      // A signal Maison didn't send (the system's out-of-memory killer, someone's kill): say so, with its name.
      let told = false;
      const ended = (code: number | null, signal: string | null) => {
        const sig = signal ?? (!isWin && code !== null && code > 128 && code < 160 ? Object.entries(os.constants.signals).find(([, n]) => n === code - 128)?.[0] : undefined);
        if (sig && !stopped && !told) {
          told = true;
          emit("system", `killed by ${sig}${signal ? "" : ` (exit ${code})`}, not by Maison${sig === "SIGKILL" ? ": often the system's out-of-memory killer" : ""}`);
        }
        return code ?? (signal ? 128 + (os.constants.signals[signal as keyof typeof os.constants.signals] ?? 0) : null);
      };
      p.on("exit", (code: number | null, signal: string | null) => {
        const c = ended(code, signal);
        setTimeout(() => finish(c), 2000).unref();
      });
      p.on("close", (code: number | null, signal: string | null) => finish(ended(code, signal)));
    });

  const done = (async () => {
    // Where the checkout really is, before a step can put a link there: markers are only for files in it.
    const root = steps.some((s) => s.marker) ? fs.realpathSync(opts.root ?? cwd) : "";
    const inRoot = (file: string) => {
      let dir = path.dirname(file);
      while (!fs.existsSync(dir)) dir = path.dirname(dir);
      const to = path.relative(root, fs.realpathSync(dir));
      return to !== ".." && !to.startsWith(`..${path.sep}`) && !path.isAbsolute(to);
    };
    const stepResults: JobSummary["steps"] = [];
    let listNote: string | undefined;
    let exitCode: number | null = 0;
    const eachFailed: { value: string; name: string; message?: string }[] = [];
    let eachPassed = 0;
    let last: Step | undefined;
    for (const s of steps) {
      if (stopped) break;
      if (s.skip) {
        emit("system", `skipped ${s.name}: ${s.skip}`);
        continue;
      }
      if (s.marker && inRoot(s.marker.file)) fs.rmSync(s.marker.file, { force: true });
      const t0 = performance.now();
      lastOut = "";
      listOut = "";
      // An agent's own words can hold a test summary: only its test step's output counts.
      if (job.type === "agent" && s.name === "test") (lines = []), (chars = 0);
      last = s;
      exitCode = await runOne(s);
      if (s.okExit?.includes(exitCode ?? -1)) exitCode = 0;
      if (s.times !== undefined) {
        const re = new RegExp(s.times);
        for (const l of listOut.split(/\r?\n/)) {
          const m = l.match(re);
          if (m?.groups?.unit && m.groups.dur) unitMs.set(m.groups.unit, (unitMs.get(m.groups.unit) ?? 0) + parseDuration(m.groups.dur));
        }
      }
      if (s.list !== undefined && exitCode === 0) {
        const re = new RegExp(s.list);
        const lost: string[] = [];
        for (const l of listOut.split(/\r?\n/)) {
          const m = l.match(re);
          if (m && m.length > 1 && m[1] === undefined) lost.push(l.trim());
          else if (m) listed.add((m[1] ?? m[0]).trim());
        }
        if (listOut.length >= MAX_LIST_CHARS || listed.size > MAX_LISTED) lost.push("the list is too long");
        if (lost.length) {
          // Left out, these tests would never run and the split would still pass.
          listNote = `can't split this suite: ${lost.length} listed test(s) belong to no unit a piece can name (${lost.slice(0, 3).join(", ")}${lost.length > 3 ? ", ..." : ""}); run it whole, without --shards`;
          emit("system", listNote);
          exitCode = 1;
        }
      }
      stepResults.push({ name: s.name, exitCode, durationMs: Math.round(performance.now() - t0) });
      if (s.each !== undefined && !stopped) {
        if (exitCode === 0) eachPassed++;
        else eachFailed.push({ value: s.each, name: s.name, ...(lastOut ? { message: lastOut.slice(0, 300) } : {}) });
        exitCode = 0;
        continue;
      }
      if (exitCode !== 0) break;
      if (s.marker) {
        try {
          if (inRoot(s.marker.file)) {
            fs.mkdirSync(path.dirname(s.marker.file), { recursive: true });
            writeFresh(s.marker.file, s.marker.value + "\n");
          }
        } catch {}
      }
    }
    clearTimeout(timer);
    current = undefined; // (ended: its process id may be another program's by now)
    const durationMs = Math.round(performance.now() - started);
    if (eachFailed.length && exitCode === 0) exitCode = 1;
    const ended = () => stopped ?? (exitCode === 0 ? "passed" : "failed");
    let status: Exclude<JobStatus, "queued" | "running">;
    let summary: ReturnType<typeof summarize>;
    // Done before the coordinator gives up on the job (20 s after its time limit), and at once for a cancelled one.
    const limitMs = opts.summaryMs ?? (stopped === "cancelled" ? 2000 : Math.max(5000, Math.min(60_000, job.timeoutSec * 1000 - durationMs + 15_000)));
    try {
      summary = await summarizeApart({ type: job.type, action: job.action, lines: lastLines(), resultsDir: opts.resultsDir, results: opts.results, reportDirs: opts.reportDirs?.(), cwd, ...(opts.root ? { root: opts.root } : {}), since: startedAt, steps: stepResults, expected: steps.at(-1)?.expected, noTests: job.type === "agent" && stepResults.at(-1)?.name !== "test", ok: ended() === "passed" }, limitMs, (stop) => (stopReading = stop));
      status = ended();
    } catch (e: any) {
      // Not known whether tests failed: never "passed".
      const why = `the job's output and test reports couldn't be read: ${e.message}`;
      if (stopped !== "cancelled") emit("system", why);
      summary = { failures: [], errors: stopped === "cancelled" ? [] : [why], steps: stepResults };
      status = ended() === "passed" ? "error" : ended();
    }
    if (status === "failed" && !eachFailed.length && last?.okExitWithTests?.includes(exitCode ?? -1)) {
      const t = summary.tests;
      if (t?.passed && !t.failed && !summary.failures.length) {
        status = "passed";
        exitCode = summary.steps.at(-1)!.exitCode = 0;
        summary = { ...summary, errors: [], tail: undefined, note: "some of the test projects had no tests to run" };
      } else if (t && !t.passed && !t.failed) summary.note = "no tests ran";
    }
    if (status === "passed" && summary.tests && summary.tests.failed > 0) {
      status = "failed";
      summary.note ??= "the command ended with 0, but its output shows failed tests";
    }
    const never = summary.never ?? [];
    delete summary.never;
    if (never.length && status === "passed") {
      status = "failed";
      summary.note = `listed, but none of their tests ran: ${never.slice(0, 5).join(", ")}${never.length > 5 ? ", ..." : ""} (a test shown under another name can't be split); run them whole, without --shards`;
      summary.errors = [summary.note, ...summary.errors];
    }
    if (unitMs.size) summary.unitMs = Object.fromEntries([...unitMs].slice(0, 100_000));
    if (steps.some((s) => s.list !== undefined)) {
      summary.listed = [...listed].slice(0, MAX_LISTED);
      summary.tests = undefined;
      if (listNote) summary.note = listNote;
      if (status === "passed") {
        summary.note = listed.size ? `${listed.size} test unit(s) found` : "the list step named no test units";
        if (!listed.size) status = "failed";
      }
    }
    if (eachFailed.length || eachPassed) {
      summary.values = { failed: eachFailed.map((f) => f.value), passed: eachPassed };
      if (eachFailed.length) {
        summary.failures = eachFailed.map((f) => ({ name: f.name, ...(f.message ? { message: f.message } : {}) }));
        summary.note = `failed for ${eachFailed.map((f) => f.name).join(", ")}`;
      }
    }
    if (status === "passed" && job.action === "test" && summary.tests?.total === 0) summary.note = "no tests were found";
    if (status !== "passed" && stepResults.length && stepResults.at(-1)!.exitCode !== 0 && !summary.note)
      summary.note = `step '${stepResults.at(-1)!.name}' exited with ${exitCodeText(stepResults.at(-1)!.exitCode)}`;
    return { status, exitCode, durationMs, summary };
  })();

  return {
    cancel(reason: string) {
      if (stopped) return;
      stopped = "cancelled";
      emit("system", `cancelling: ${reason}`);
      if (current) killTree(current);
      stopReading?.();
    },
    done,
  };
}
