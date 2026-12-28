// What `maison run` / `job` / `workers` / `cancel` do, without the command line: shared by the CLI and the stdio
// MCP server (`maison mcp`). Nothing here writes to stdout (it is the MCP channel) or exits the process; failures
// are thrown as MaisonError with plain-English text and the exit code the CLI uses.
import crypto from "node:crypto";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import {
  configDir, readJsonFile, resolveCoordinatorUrl, ensureTrusted, verifiableUrl, PinMismatch, spkiPin, writeSecretJson, type CoordinatorTrust, push as pushSnapshot, PushError, type PushResult, type Api, type ApiResult,
  decompressor, protectedDir, readTar, safeRelative, whileAway, fourAtOnce, type Encoding, type TarEntry,
  formatVerdict, formatGroup, formatShards, exitCodeFor, inferTask, workerLine, MAX_WAIT_SEC, DEFAULT_WAIT_SEC, TERMINAL_STATUSES, parseOver, agentsListText, uncommittedDiff as snapshotDiff, type AgentOfferLike, type AgentName, type AgentChoice, type BisectHint } from "@maison/shared";


/** An error the CLI reports: what happened and what to do. `detail` (the HTTP request) is shown with --verbose. */
export class MaisonError extends Error {
  constructor(message: string, readonly code = 2, readonly detail?: string) {
    super(message);
  }
}

/** The coordinator gave no answer at all. */
export class Unreachable extends MaisonError {}

/** The coordinator said no: in words, with the HTTP status kept for --verbose. */
export function httpError(what: string, status: number, error: unknown): MaisonError {
  const said = String(error ?? "").trim().replace(/\.$/, "");
  const detail = `${what}: HTTP ${status}${said ? `: ${said}` : ""}`;
  // A TLS-only coordinator reached over http: say how to use its https address, not only which it is.
  const https = status === 400 ? /^this coordinator only accepts HTTPS: use (https:\/\/[^\s/]+)/.exec(said)?.[1] : undefined;
  if (https) return new MaisonError(`this coordinator only accepts HTTPS. To use ${https}, run maison config --url ${https}, or pass it in MAISON_URL.`, 2, detail);
  if (status === 401) return new MaisonError("the coordinator needs a key for this, and this machine has none it accepts. Run maison login to get one.", 2, detail);
  if (status === 403) {
    const scope = clientConfig().token && !/scope|profile|owner's key/i.test(said) ? " This key may not do that. Run maison whoami to see what it may do." : "";
    return new MaisonError(`the coordinator refused: ${said || "not allowed"}.${scope}`, 2, detail);
  }
  if (status >= 500) return new MaisonError(`the coordinator failed with an internal error${said && said !== "internal error" ? ` (${said})` : ""}. The coordinator's log has the details.`, 2, detail);
  // Said on its own, the coordinator's words are kept as they are, full stop and all; it's dropped only above, where
  // they go inside another sentence.
  const own = String(error ?? "").trim();
  return new MaisonError(said && !/^HTTP \d+$/.test(said) ? own : `the coordinator answered HTTP ${status} to ${what}. Run with -v for the details.`, 2, detail);
}

// ---------------- config and API ----------------
/**
 * Where the CLI keeps its settings (cli.json): $XDG_CONFIG_HOME/maison, else ~/.config/maison, or %APPDATA%\maison
 * on Windows. With MAISON_HOME set, its config folder, as before, so a data folder keeps its own settings.
 */
export function cliDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), platform = process.platform): string {
  if (env.MAISON_HOME) return configDir();
  if (platform === "win32") return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "maison");
  return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "maison");
}

/**
 * The data folder `maison setup` was given, when it isn't the default: kept as `data` in cli.json, so the CLI
 * on that machine finds its own coordinator or worker there as it would in the default folder. MAISON_HOME wins.
 */
export function chosenData(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), platform = process.platform): string | undefined {
  if (env.MAISON_HOME) return undefined;
  const d = readJsonFile<{ data?: unknown }>(path.join(cliDir(env, home, platform), "cli.json"))?.data;
  return typeof d === "string" && d ? d : undefined;
}
export const cliFile = () => path.join(cliDir(), "cli.json");
/** The saved settings. A cli.json in the old place (the data folder's config) is read until the next release. */
export function readCliConfig<T = Record<string, any>>(): T | undefined {
  const now = readJsonFile<T>(cliFile());
  if (now) return now;
  const old = path.join(configDir(), "cli.json");
  return old !== cliFile() ? readJsonFile<T>(old) : undefined;
}

let tokenWarned = false;
/**
 * A key from the environment: MAISON_TOKEN_FILE names a file holding it. MAISON_TOKEN, the key itself, works until the
 * next release, with a warning: a key in a variable ends up in shell history and process listings.
 */
export function envToken(): string | undefined {
  const file = process.env.MAISON_TOKEN_FILE;
  if (file) {
    try {
      return fs.readFileSync(file, "utf8").trim() || undefined;
    } catch (e: any) {
      throw new MaisonError(`MAISON_TOKEN_FILE is ${file}, which can't be read (${e.code ?? e.message}). Check the path, or unset it to use the saved key.`);
    }
  }
  if (process.env.MAISON_TOKEN) {
    if (!tokenWarned) process.stderr.write("maison: MAISON_TOKEN stops working in the next release. Put the key in a file, and set MAISON_TOKEN_FILE to its path.\n");
    tokenWarned = true;
    return process.env.MAISON_TOKEN;
  }
  return undefined;
}

/**
 * Where the coordinator is, and the key to use: MAISON_URL / MAISON_TOKEN_FILE, else the saved cli.json, else (on the
 * coordinator's own machine) its config. With no address anywhere, the coordinator is found by mDNS when needed.
 */
export function clientConfig(): { url?: string; token?: string } & CoordinatorTrust {
  const c = readCliConfig<{ url: string; token: string } & CoordinatorTrust>();
  // An empty variable counts as unset.
  let url = process.env.MAISON_URL || c?.url;
  let token = envToken() || c?.token;
  // For a script with an address and a key only: the pool's fingerprint, so its key isn't the first one that answers.
  const envPin = process.env.MAISON_FINGERPRINT;
  // This machine's own data folder: the default one, or the one setup was given.
  const own = [configDir(), ...(chosenData() ? [path.join(chosenData()!, "config")] : [])];
  const cfgDir = own.find((d) => fs.existsSync(path.join(d, "coordinator.json"))) ?? own[0];
  if (!url || !token) {
    // On the coordinator host itself, fall back to its config.
    const co = readJsonFile<{ port: number; clientToken: string; tls?: unknown; publicUrl?: string }>(path.join(cfgDir, "coordinator.json"));
    if (co) {
      // Its own CA certificate is right here: pin it (https).
      const ca = path.join(cfgDir, "tls", "ca.crt");
      const own = co.tls === "auto" && fs.existsSync(ca) ? fs.readFileSync(ca, "utf8") : undefined;
      if (!url && own) {
        url = `https://127.0.0.1:${co.port}`;
        token ??= co.clientToken;
        return { url, token, coordinatorCa: own, coordinatorPin: spkiPin(own) };
      }
      // Its own token is for itself: cli.json or MAISON_URL may name another pool.
      if (!url || isHere(url, co)) token ??= co.clientToken;
      url ??= `http://127.0.0.1:${co.port}`;
    } else if (!url) {
      // A worker's machine: its worker's coordinator, with the key pin it joined with (not its key, a worker's).
      const w = own.map((d) => readJsonFile<{ coordinatorUrl?: string } & CoordinatorTrust>(path.join(d, "worker.json"))).find((x) => x?.coordinatorUrl);
      if (w) return { url: w.coordinatorUrl!.replace(/\/+$/, ""), token, coordinatorPin: c?.coordinatorPin ?? w.coordinatorPin, coordinatorCa: c?.coordinatorCa ?? w.coordinatorCa };
    }
  }
  // Token is only needed when the coordinator runs with requireAuth: true.
  return { url: url?.replace(/\/+$/, ""), token, ...(envPin ? { coordinatorPin: envPin } : { coordinatorPin: c?.coordinatorPin, coordinatorCa: c?.coordinatorCa }) };
}

/** Whether `url` is this machine's own coordinator. */
function isHere(url: string, co: { port: number; publicUrl?: string }): boolean {
  if (!URL.canParse(url) || Number(new URL(url).port) !== co.port) return false;
  const h = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase(), me = os.hostname().toLowerCase().replace(/\.local$/, "");
  const mine = Object.values(os.networkInterfaces()).flatMap((l) => (l ?? []).map((a) => a.address));
  return ["localhost", me, `${me}.local`, ...mine, ...(co.publicUrl && URL.canParse(co.publicUrl) ? [new URL(co.publicUrl).hostname.toLowerCase()] : [])].includes(h);
}

/**
 * The coordinator's base URL, a .local name resolved once. Never one found on the network: whatever answers there
 * would get this machine's key and the code of its jobs. `maison login` looks for one, and the owner approves it.
 */
export async function baseUrl(configured: string | undefined, pin?: string): Promise<string> {
  if (!configured) throw new MaisonError("no coordinator address is set: run maison login to find one on this network, or set it with maison config --url URL or MAISON_URL");
  return (await resolveCoordinatorUrl(configured, undefined, { pin })).replace(/\/+$/, "");
}

/** Whether this computer knows a pool: one it was set up for. */
export const knowsPool = (): boolean => !!clientConfig().url;

let resolvedUrl: string | undefined;
let trustChecked: Promise<void> | undefined;

/**
 * The coordinator's address, checked once per process against the key pinned in cli.json: with a pin, always
 * https; a coordinator presenting another key is refused. A renewed certificate with the same key is kept.
 */
export async function coordinatorUrl(): Promise<string> {
  const cc = clientConfig();
  const again = !resolvedUrl;
  let url = (resolvedUrl ??= await baseUrl(cc.url, cc.coordinatorPin));
  if (cc.coordinatorPin && (url.startsWith("http:") || again || !trustChecked)) url = resolvedUrl = await verifiableUrl(url.replace(/^http:/, "https:"), cc);
  trustChecked ??= (async () => {
    try {
      const changed = await ensureTrusted(url, cc, (m) => process.stderr.write(m + "\n"));
      // Kept in cli.json: a renewed certificate, or a first key for the address saved there (a cli.json from before
      // pinning); never for an address given only in MAISON_URL.
      const file = cliFile();
      const prev = changed ? readCliConfig<Record<string, unknown>>() : undefined;
      const fromFile = prev && (!process.env.MAISON_URL || String(prev.url ?? "").replace(/\/+$/, "") === process.env.MAISON_URL.replace(/\/+$/, ""));
      if (changed && prev && (prev.coordinatorPin === changed.coordinatorPin || fromFile)) writeSecretJson(file, { ...prev, ...changed });
    } catch (e: any) {
      trustChecked = undefined;
      if (e instanceof PinMismatch) throw new MaisonError(e.message);
    resolvedUrl = undefined; // a .local name may have moved
      throw new Unreachable(`cannot reach the Maison coordinator at ${url}: ${e.cause?.message ?? e.message}. Is it running? (MAISON_URL or \`maison config --url\` sets where it is)`);
    }
  })();
  await trustChecked;
  return url;
}

const ORIGIN = os.hostname().toLowerCase().replace(/\.local$/, "").replace(/[^a-z0-9.-]/g, "-").slice(0, 63);

let verbose = false;
/** -v: each request to the coordinator, its status and how long it took, on stderr. */
export function setVerbose(on: boolean) {
  verbose = on;
}

/** HTTP to the coordinator. HTTP errors come back as values; an unreachable coordinator throws MaisonError. */
export const apiTry: Api = async <T = any>(method: string, p: string, body?: unknown, raw?: Buffer): Promise<ApiResult<T>> => {
  const t0 = Date.now();
  const r = await apiCall<T>(method, p, body, raw);
  if (verbose) process.stderr.write(`maison: ${method} ${p}: HTTP ${r.status} in ${Date.now() - t0} ms\n`);
  return r;
};

const apiCall = async <T = any>(method: string, p: string, body?: unknown, raw?: Buffer): Promise<ApiResult<T>> => {
  const { token } = clientConfig();
  const url = await coordinatorUrl();
  // A profile (maison mcp --profile, MAISON_PROFILE): the coordinator applies it to jobs and says what it allows.
  const prof = process.env.MAISON_PROFILE;
  if (prof && (p === "/api/jobs" || p === "/api/whoami")) p += `?profile=${encodeURIComponent(prof)}`;
  let res: Response;
  let text: string;
  const send = () =>
    fetch(url + p, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        // The machine this is sent from: its desktop indicator says when the job ends.
        "x-maison-origin": ORIGIN,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(raw ? { "content-type": "application/octet-stream" } : {}),
      },
      body: raw ? new Uint8Array(raw) : body !== undefined ? JSON.stringify(body) : undefined,
    });
  try {
    try {
      res = await send();
    } catch (e: any) {
      // A kept-alive connection the coordinator had already closed (a program that waited a while between two
      // requests): a GET is sent once more, on a new connection.
      if (method !== "GET" || !/ECONNRESET|socket hang up|other side closed/i.test(String(e.cause?.code ?? e.cause?.message ?? e.message))) throw e;
      res = await send();
    }
    text = await res.text();
    answered = true;
  } catch (e: any) {
    resolvedUrl = undefined; // a .local name may have moved
    throw new Unreachable(`cannot reach the Maison coordinator at ${url}: ${e.cause?.message ?? e.message}. Is it running? (MAISON_URL or \`maison config --url\` sets where it is)`);
  }
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text };
  }
  // Routes answer { error } or, for a refusal in words (rebench, rescan), { ok: false, message }.
  if (!res.ok) return { ok: false, status: res.status, error: data?.error ?? (data?.ok === false && typeof data.message === "string" ? data.message : text), body: data };
  return { ok: true, status: res.status, data: data as T };
};

/** Call one of the coordinator's MCP tools (its /mcp is stateless: one JSON-RPC request, one JSON answer). */
/** The coordinator's own tools/list (which tools return data). */
export async function coordinatorList(): Promise<any[]> {
  const { token } = clientConfig();
  const url = await coordinatorUrl();
  const prof = process.env.MAISON_PROFILE;
  const res = await fetch(url + (prof ? `/mcp/p/${encodeURIComponent(prof)}` : "/mcp"), {
    method: "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-maison-origin": ORIGIN, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  if (!res.ok) return [];
  return JSON.parse(await res.text()).result?.tools ?? [];
}

export async function coordinatorTool(name: string, args: unknown): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> }> {
  const { token } = clientConfig();
  const url = await coordinatorUrl();
  let res: Response;
  try {
    const prof = process.env.MAISON_PROFILE;
    res = await fetch(url + (prof ? `/mcp/p/${encodeURIComponent(prof)}` : "/mcp"), {
      method: "POST",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-maison-origin": ORIGIN, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args ?? {} } }),
    });
  } catch (e: any) {
    resolvedUrl = undefined; // a .local name may have moved
    throw new Unreachable(`cannot reach the Maison coordinator at ${url}: ${e.cause?.message ?? e.message}. Is it running?`);
  }
  const body = await res.text();
  if (!res.ok) throw httpError(`tool ${name}`, res.status, body.slice(0, 300));
  const m = JSON.parse(body);
  if (m.error) throw new MaisonError(`${name}: ${m.error.message}`);
  return m.result;
}

/** Like apiTry, but an HTTP error throws MaisonError too. */
export async function api<T = any>(method: string, p: string, body?: unknown, raw?: Buffer): Promise<T> {
  const r = await apiTry<T>(method, p, body, raw);
  if (!r.ok) {
    // The id from the path alone: never the query (?wait=22) after it.
    const m = p.split("?")[0].match(/^\/api\/(jobs|groups)\/([^/]+)$/);
    if (r.status === 404 && m) throw new MaisonError(`no such ${m[1] === "jobs" ? "job" : "group"} ${decodeURIComponent(m[2])}`);
    throw httpError(`${method} ${p.split("?")[0]}`, r.status, r.error);
  }
  return r.data;
}

// ---------------- push ----------------
export async function pushDir(dir: string, opts: { repo?: string; full?: boolean; note?: boolean } = {}): Promise<PushResult> {
  try {
    return await pushSnapshot(dir, apiTry, opts);
  } catch (e) {
    if (e instanceof PushError) throw new MaisonError(e.message, 2);
    throw e;
  }
}

// ---------------- waiting and verdicts ----------------
/**
 * When a wait of `sec` seconds (capped at MAX_WAIT_SEC) must stop asking: early enough for the last answer, the log
 * tail and the printing to fit, so the whole call returns within its --wait (and within the cap).
 */
const WAIT_RESERVE_MS = 2500;
export function waitDeadline(sec: number) {
  const ms = Math.min(sec, MAX_WAIT_SEC) * 1000;
  return Date.now() + Math.max(1000, ms - Math.min(WAIT_RESERVE_MS, ms / 10));
}
/** Seconds the coordinator may hold the next request: whole seconds, never past the deadline (0 when it has come). */
export function waitLeft(deadline: number) {
  return Math.max(0, Math.min(MAX_WAIT_SEC, Math.floor((deadline - Date.now()) / 1000)));
}

/** Whether the coordinator has answered this program before. */
let answered = false;
/** How long a wait goes on without its coordinator: it restarts when it is updated. */
const AWAY_MS = 60_000;

/** GET of a job or group being waited for. A coordinator that was there and is away is asked again for `ms`. */
export async function stillThere(id: string, p: string, ms = AWAY_MS): Promise<any> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await api("GET", p);
    } catch (e) {
      if (!(e instanceof Unreachable) || !answered) throw e;
      if (Date.now() + 2000 > until) throw new MaisonError(`${e.message} ${id} may still run or have finished: maison job ${id} says so once the coordinator answers.`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

/** Wait for a job: up to `sec` seconds (capped at MAX_WAIT_SEC), or with Infinity until it ends. */
export async function waitJob(id: string, sec: number): Promise<any> {
  if (sec !== Infinity) return waitJobOnce(id, sec);
  let j: any;
  do j = await waitJobOnce(id, MAX_WAIT_SEC, AWAY_MS);
  while (!(TERMINAL_STATUSES as string[]).includes(j.status) && !j.noMatchingWorker);
  return j;
}

async function waitJobOnce(id: string, sec: number, away?: number) {
  const deadline = waitDeadline(sec);
  let j: any;
  do {
    const left = waitLeft(deadline);
    j = await stillThere(id, `/api/jobs/${encodeURIComponent(id)}?wait=${left}`, away ?? deadline - Date.now());
    if (!left) break;
    // Nothing can ever run it: stop waiting.
    if (j.noMatchingWorker) break;
  } while (!(TERMINAL_STATUSES as string[]).includes(j.status) && Date.now() < deadline);
  return j;
}

/** Log lines for the verdict: the tail, and (with no structured failures) enough to find error-looking lines. */
async function tailFor(j: any): Promise<string[]> {
  if (j.status === "passed" || !(TERMINAL_STATUSES as string[]).includes(j.status)) return [];
  const n = j.failures?.length || j.errors?.length ? 12 : 200;
  const r = await apiTry<any>("GET", `/api/jobs/${j.jobId}/logs?offset=-${n}&limit=${n}`);
  return r.ok ? r.data.lines : (j.outputTail ?? []);
}

export type Outcome = { code: 0 | 1 | 2 | 3; verdict: string; job: any; text: string };
export type Hints = { bisectHint?: BisectHint; continueHint?: (jobId: string) => string; logHint?: (jobId: string) => string };

/** A job's verdict and exit code; a job no worker can ever take is cancelled (and is an error). */
export async function outcomeOf(j: any, hints: Hints = {}): Promise<Outcome> {
  let code = exitCodeFor(j.status);
  let text: string;
  if (j.noMatchingWorker) {
    // Leave nothing queued that can never run.
    await apiTry("POST", `/api/jobs/${j.jobId}/cancel`);
    code = 2;
    text = `error: ${j.repo} ${j.task}: ${j.waitingBecause}; cancelled it (the workers tool / \`maison workers\` lists what there is)\njob ${j.jobId}`;
  } else {
    text = formatVerdict(j, { tail: await tailFor(j), ...hints });
  }
  const verdict = code === 0 ? "passed" : code === 1 ? "failed" : code === 3 ? j.status : "error";
  return { code, verdict, job: j, text };
}

// ---------------- artifacts ----------------

/** The coordinator's URL, checked, and the client token. */
export async function resolveUrl(): Promise<{ url: string; token?: string }> {
  return { url: await coordinatorUrl(), token: clientConfig().token };
}

/** GET a binary resource from the coordinator as a stream. */
export async function download(p: string): Promise<{ body: Readable; headers: Headers }> {
  const { url, token } = await resolveUrl();
  const res = await fetch(url + p, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok || !res.body) throw Object.assign(httpError(`download ${p}`, res.status, (await res.text()).slice(0, 300)), { status: res.status });
  return { body: Readable.fromWeb(res.body as any), headers: res.headers };
}

const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;

/**
 * A finished group whose pieces' outputs are still arriving (a piece passes, then uploads): read it again for at most
 * `sec` seconds, so the result says what was stored rather than "uploading".
 */
export async function settledGroup(id: string, g: any, sec = 15): Promise<any> {
  const arriving = (x: any) => x?.done && (x.jobs ?? []).some((j: any) => ["pending", "uploading"].includes(j.artifacts?.status));
  const deadline = Date.now() + sec * 1000;
  while (arriving(g) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    g = await api("GET", `/api/groups/${encodeURIComponent(id)}`);
  }
  return g;
}

/** Wait (at most `sec`) until a job's artifacts are no longer pending or uploading. */
export async function waitArtifacts(id: string, sec: number, all = false): Promise<any> {
  const deadline = Date.now() + sec * 1000;
  for (;;) {
    const a = await api("GET", `/api/jobs/${encodeURIComponent(id)}/artifacts${all ? "?limit=1000000" : ""}`); // (1,000 files at most unless asked)
    if (!["pending", "uploading"].includes(a.status) || Date.now() >= deadline) return a;
    if (a.status === "pending") await api("GET", `/api/jobs/${encodeURIComponent(id)}?wait=${Math.min(MAX_WAIT_SEC, Math.max(1, Math.round((deadline - Date.now()) / 1000)))}`);
    else await new Promise((r) => setTimeout(r, 1000));
  }
}

/**
 * Unpack one job's stored artifacts into `dir`, keeping relative paths. A path that `shared` has, because other jobs
 * unpacked into this folder have it too, goes into the folder `own` there.
 */
async function unpackJob(id: string, dir: string, force = false, shared?: Set<string>, own = ""): Promise<{ files: number; bytes: number; refused: string[]; kept: string[] }> {
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  let files = 0;
  let bytes = 0;
  /** Written by this call: a second try, after a broken connection, goes past them. */
  const done = new Set<string>();
  // What a job may not write is skipped, and the rest still arrives; the caller lists both and exits 2.
  const refused: string[] = [];
  const kept: string[] = [];
  const skip = (list: string[], what: string) => (list.push(what), () => {});
  let part: { fd?: number; file: string } | undefined;
  /** The whole file under its own name; without force never over one that came there meanwhile. */
  const put = (file: string, target: string): boolean => {
    if (!force) {
      try {
        fs.linkSync(file, target);
        fs.rmSync(file, { force: true });
        return true;
      } catch {} // (it is there, or a disk without hard links)
      if (fs.lstatSync(target, { throwIfNoEntry: false })) return fs.rmSync(file, { force: true }), false;
    }
    fs.renameSync(file, target); // (a link there is replaced, never followed)
    return true;
  };
  const take = async (e: TarEntry) => {
    let rel = safeRelative(e.path);
    if (rel && shared?.has(rel.toLowerCase())) rel = `${own}/${rel}`;
    if (rel && done.has(rel)) return () => {};
    if (!rel) return skip(refused, `${JSON.stringify(e.path)} (not a relative path inside the folder)`);
    // A job's output is the repository's and the machine's that ran it: never into version control or the
    // configuration an agent, editor or CI runs from, wherever the folder is.
    const prot = protectedDir(rel);
    if (prot) return skip(refused, `${rel} (a job's files never ${rel.endsWith(prot) ? `replace ${prot}` : `go into ${prot}/`})`);
    const parts = rel.split("/");
    // Each folder on the way is a real folder inside the root, made here if missing: a symbolic link (or a junction)
    // already in the folder could lead outside it.
    let at = root;
    let bad: string | undefined;
    for (const part of parts.slice(0, -1)) {
      at = path.join(at, part);
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(at);
      } catch {
        fs.mkdirSync(at);
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        bad = `${rel} (${path.relative(root, at)} there is ${st.isSymbolicLink() ? "a link" : "not a folder"})`;
        break;
      }
    }
    if (bad) return skip(refused, bad);
    const target = path.join(at, parts.at(-1)!);
    if (!force && fs.lstatSync(target, { throwIfNoEntry: false })) return skip(kept, rel);
    // Under another name until it is whole: a file cut off half way would look like the job's.
    const p: { fd?: number; file: string } = (part = { file: path.join(at, `.maison-${crypto.randomBytes(6).toString("hex")}.part`) });
    const fd = (p.fd = fs.openSync(p.file, "wx"));
    let left = e.size;
    const write = (chunk: Buffer) => {
      fs.writeFileSync(fd, chunk); // (all of it: writeSync can stop short on a full disk)
      left -= chunk.length;
      if (left <= 0) {
        fs.closeSync(fd);
        p.fd = undefined;
        if (process.platform !== "win32" && e.mode & 0o111) fs.chmodSync(p.file, e.mode & 0o777);
        const mine = put(p.file, target);
        part = undefined;
        if (!mine) return void kept.push(rel);
        done.add(rel);
        files++;
        bytes += e.size;
      }
    };
    if (e.size === 0) write(Buffer.alloc(0));
    return write;
  };
  const get = async () => {
    for (const list of [refused, kept]) list.length = 0;
    const { body, headers } = await download(`/api/jobs/${encodeURIComponent(id)}/artifacts/archive`);
    const src = decompressor((headers.get("x-maison-encoding") === "gzip" ? "gzip" : "zstd") as Encoding);
    body.on("error", (e) => src.destroy(e)); // (pipe() alone leaves it to end the program)
    try {
      await readTar(body.pipe(src), take);
    } finally {
      src.destroy();
      body.destroy();
      if (part?.fd !== undefined) fs.closeSync(part.fd);
      if (part) fs.rmSync(part.file, { force: true });
      part = undefined;
    }
  };
  await whileAway(get, { forMs: 30_000, moved: () => done.size });
  return { files, bytes, refused, kept };
}

const listed = (xs: string[]) => `${xs.slice(0, 8).join(", ")}${xs.length > 8 ? `, and ${xs.length - 8} more` : ""}`;

/** The jobs that hold a run's results, and the folder each one's files go into; pieces: they make one output together. */
export async function resultsOf(id: string, dir: string) {
  const jobs: { id: string; dir: string; label: string; own?: string }[] = [];
  let pieces = false;
  if (id.startsWith("g-")) {
    const g = await api("GET", `/api/groups/${encodeURIComponent(id)}`);
    if (g.kind === "shards" && g.result) {
      // A joined result: the join's outputs are the job's output.
      jobs.push({ id: g.result, dir, label: `${g.result} (the joined result)` });
    } else if (g.kind === "shards") {
      // A sharded group's pieces make one output: all into the same folder, in piece order.
      pieces = true;
      for (const j of [...g.jobs].sort((a: any, b: any) => a.shard.index - b.shard.index))
        if (j.status !== "cancelled" || j.artifacts?.status === "stored") jobs.push({ id: j.jobId, dir, label: `${j.jobId} (piece ${j.shard.index + 1}, ${j.shard.label})`, own: pieceName(j, g.jobs) });
    } else for (const j of [...g.jobs].sort((a: any, b: any) => String(a.os).localeCompare(String(b.os)))) jobs.push({ id: j.jobId, dir: path.join(dir, j.os ?? j.jobId), label: `${j.jobId} (${j.os})` });
  } else jobs.push({ id, dir, label: id });
  return { jobs, pieces };
}

/** maison artifacts: download a job's (or every job of an all-OS group's) artifacts into `dir`. */
export type FetchedJob = { jobId: string; status: string; dir?: string; files?: number; bytes?: number; skipped?: string[]; kept?: string[] };
export async function getArtifacts(id: string, dir: string, waitSec: number, force = false): Promise<{ code: 0 | 2 | 3; text: string; jobs: FetchedJob[] }> {
  const { jobs, pieces } = await resultsOf(id, dir);
  const lines: string[] = [];
  const got: FetchedJob[] = [];
  let code: 0 | 2 | 3 = 0;
  const states = await fourAtOnce(jobs, (j) => waitArtifacts(j.id, waitSec, pieces));
  // A file that several pieces made: each piece's goes into a folder of its own.
  const made = new Set<string>();
  const shared = new Set<string>();
  if (pieces)
    for (const a of states)
      for (const rel of new Set<string>((a.files ?? []).map((f: any) => safeRelative(f.path)?.toLowerCase()).filter(Boolean))) (made.has(rel) ? shared : made).add(rel);
  // (After an error the others being unpacked finish first, so that no half file stays.)
  const failed: unknown[] = [];
  const unpacked = await fourAtOnce(jobs, async (j, i) => (states[i].status === "stored" && !failed.length ? unpackJob(j.id, j.dir, force, shared, j.own).catch((e) => void failed.push(e)) : undefined));
  if (failed.length) throw failed[0];
  for (const [i, j] of jobs.entries()) {
    const a = states[i], r = unpacked[i];
    if (r) {
      got.push({ jobId: j.id, status: "downloaded", dir: path.resolve(j.dir), files: r.files, bytes: r.bytes, ...(r.refused.length ? { skipped: r.refused } : {}), ...(r.kept.length ? { kept: r.kept } : {}) });
      lines.push(`${j.label}: ${r.files} file${r.files === 1 ? "" : "s"}, ${mb(r.bytes)} -> ${path.resolve(j.dir)}`);
      if (r.refused.length) lines.push(`  skipped ${r.refused.length} file${r.refused.length === 1 ? "" : "s"} a job may not write: ${listed(r.refused)}`);
      if (r.kept.length) lines.push(`  ${r.kept.length} already there, not overwritten (--force, MCP: force, replaces them): ${listed(r.kept)}`);
      if ((r.refused.length || r.kept.length) && code === 0) code = 2;
    } else {
      got.push({ jobId: j.id, status: String(a.status) });
      if (["pending", "uploading"].includes(a.status)) code = 3;
      else if (code === 0) code = 2;
      lines.push(`${j.label}: no artifacts to download: ${statusText(a)}${code === 3 ? `; try again: maison artifacts ${id} -o ${dir}` : ""}`);
    }
  }
  if (pieces && jobs.length > 1) {
    const total = unpacked.reduce((n, r) => n + (r ? r.files : 0), 0);
    lines.unshift(`${id}: ${total} file${total === 1 ? "" : "s"} from ${jobs.length} pieces -> ${path.resolve(dir)}${shared.size ? `; ${listed([...shared])}: made by several pieces, so each piece's is in ${jobs[0].own}/ and so on` : ""}`);
  }
  return { code, text: lines.join("\n"), jobs: got };
}

/**
 * A passed run's exit code once its outputs were fetched: not 0 when some didn't come, or a script would go on
 * without them. A piece that made no file is fine as long as another did, or when the program may make none.
 */
export function withOutputs<T extends Outcome>(o: T, got: { code: 0 | 2 | 3; text: string; jobs: FetchedJob[] }, mayBeNone = false): T & { download: string } {
  const all = (mayBeNone || got.jobs.some((j) => j.status === "downloaded")) && got.jobs.every((j) => j.status === "none" || (j.status === "downloaded" && !j.skipped && !j.kept));
  return { ...o, ...(o.code === 0 && !all ? { code: got.code } : {}), download: got.text };
}

/** "over cap: 600 MB ..." without repeating the status when the message already says it. */
const statusText = (a: { status: string; message?: string }) => (a.message ? (/^artifacts? /i.test(a.message) ? a.message : `${a.status}: ${a.message}`) : a.status);

/** Names and sizes of a job's artifacts, and where to download them (MCP list_artifacts); code 0 stored, 3 still coming, 2 none. */
export async function artifactsList(id: string, waitSec = 0): Promise<{ code: 0 | 2 | 3; text: string }> {
  const a = waitSec > 0 ? await waitArtifacts(id, waitSec) : await api("GET", `/api/jobs/${encodeURIComponent(id)}/artifacts`);
  if (a.status !== "stored") return { code: ["pending", "uploading"].includes(a.status) ? 3 : 2, text: `${id}: ${statusText(a)}` };
  return { code: 0, text: await storedText(id, a) };
}

async function storedText(id: string, a: any): Promise<string> {
  const files: { path: string; size: number }[] = a.files ?? [];
  const size = (b: number) => (b >= 1048576 ? mb(b) : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} bytes`);
  const shown = files.slice(0, 60).map((f) => `  ${f.path}  ${size(f.size)}`);
  return [
    `${id}: ${a.files ? files.length + (a.moreFiles ?? 0) : 0} files, ${mb(a.bytes ?? 0)}${a.expiresAt ? `, kept until ${a.expiresAt}` : ""}`,
    ...shown,
    ...(files.length > 60 || a.moreFiles ? [`  (+${files.length - 60 + (a.moreFiles ?? 0)} more)`] : []),
    `download all: ${a.archiveUrl} (tar.${a.encoding === "gzip" ? "gz" : "zst"}), or in a shell: maison artifacts ${id} -o DIR`,
    `one file: ${a.fileUrl}<path>`,
  ].join("\n");
}

export async function forgetArtifacts(id: string): Promise<string> {
  const ids = id.startsWith("g-") ? (await api("GET", `/api/groups/${encodeURIComponent(id)}`)).jobs.map((j: any) => j.jobId) : [id];
  const out: string[] = [];
  for (const j of ids) out.push((await api("DELETE", `/api/jobs/${encodeURIComponent(j)}/artifacts`)).message);
  return out.join("\n");
}

// ---------------- all-OS groups ----------------
/** Wait for a group: up to `sec` seconds (capped at MAX_WAIT_SEC), or with Infinity until it's done. */
export async function waitGroup(id: string, sec: number): Promise<any> {
  if (sec !== Infinity) return waitGroupOnce(id, sec);
  let g: any;
  do g = await waitGroupOnce(id, MAX_WAIT_SEC, AWAY_MS);
  while (!g.done);
  return g;
}

async function waitGroupOnce(id: string, sec: number, away?: number) {
  const deadline = waitDeadline(sec);
  let g: any;
  do {
    const left = waitLeft(deadline);
    g = await stillThere(id, `/api/groups/${encodeURIComponent(id)}?wait=${left}`, away ?? deadline - Date.now());
    if (!left) break;
  } while (!g.done && Date.now() < deadline);
  return g;
}

/** An all-OS group's combined result: 3 while any OS is still running, 0 all passed, 1 any failed, else 2. */
export function groupOutcome(g: any, hints: Hints = {}): Outcome {
  const st: string[] = [...g.jobs, ...(g.stages ?? [])].map((j: any) => j.status);
  const own = ({ running: 3, passed: 0, failed: 1, error: 2 } as Record<string, Outcome["code"]>)[g.verdict]; // (an older coordinator says it only for agents)
  const code = !g.done ? 3 : own ?? (st.length && st.every((s) => s === "passed") ? 0 : st.includes("failed") ? 1 : 2); // nothing ran is not a pass
  const verdict = code === 0 ? "passed" : code === 1 ? "failed" : code === 3 ? "running" : "error";
  const continueHint = (id: string) => hints.continueHint?.(id) ?? `still running: maison job ${id} --wait ${DEFAULT_WAIT_SEC}`;
  // A multi-agent flow: the coordinator writes its text (at most 2,000 characters) and verdict.
  // So it does for a search for a commit.
  if (g.kind === "app") return { code, verdict, job: g, text: g.text };
  if (g.kind === "agents" || g.kind === "bisect") return { code, verdict, job: g, text: g.done ? g.text : `${g.text}\n${continueHint(g.groupId)}` };
  const text = g.kind === "shards" ? formatShards(g, { ...hints, continueHint }) : formatGroup(g, { ...hints, continueHint });
  return { code, verdict, job: g, text };
}

// ---------------- run ----------------
export type RunParams = {
  dir: string;
  type?: string;
  action?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  os?: string;
  worker?: string;
  version?: string;
  labels?: string[];
  /** Secrets the job gets as environment variables. */
  secrets?: string[];
  /** Facts a worker must have: "linux", "docker", "xcode>=16", "node=24" (see facts.ts). */
  needs?: string[];
  /** One job per OS (the best worker of each); one combined result. */
  allOs?: boolean;
  /** Globs of files to keep after the job (download with maison artifacts). */
  artifacts?: string[];
  /** With allOs: globs of files that every system must write the same. */
  same?: string[];
  keepOnFailure?: boolean;
  /** Run sandboxed. */
  sandbox?: boolean;
  /** Stop the job (each piece of a split one) after this many seconds; default per action. */
  timeoutSec?: number;
  /** An agent job: type agent, action its mode. */
  /** A multi-agent flow around agent: compete or pipeline; the result is a group. */
  flow?: { kind: "compete" | "pipeline"; agents?: AgentName[]; count?: number; reviewer?: AgentChoice; rounds?: number };
  agent?: {
    name: AgentChoice;
    mode: "patch" | "ask" | "review";
    task: string;
    test?: string;
    maxTurns?: number;
    diff?: string;
    model?: string;
    budget?: { turns?: number; tokens?: number; minutes?: number; costUsd?: number; credits?: number };
    chain?: { id: string; depth: number };
  };
  repo?: string;
  full?: boolean;
  /** Start from a clean checkout on the worker, not its warm workspace. */
  clean?: boolean;
  /** Seconds to wait, capped at MAX_WAIT_SEC; Infinity waits until the job ends. */
  waitSec?: number;
  /** Asked once when the job can't run because nobody has trusted its repository yet (a person at a terminal): yes trusts it. */
  mayTrust?: (repo: string) => Promise<boolean>;
  /** Called with the job's or group's ID as soon as the coordinator has it. */
  onSubmitted?: (id: string) => void;
  hints?: Hints;
  /**
   * A sweep: "NAME=1..200" or "NAME=a,b,c". The job is split into pieces run in parallel across the pool; each
   * sees its values as {NAME} (or {values}), {from} {to}, {shard} {shards} in the command and args.
   */
  over?: string;
  /** Into how many pieces (default: many small ones, handed out as machines free up). */
  shards?: number;
  /** Or how many values per piece. */
  shardSize?: number;
  /** Gather the pieces' outputs here: each piece's output in logs/, the files kept (artifacts) all in one folder. */
  out?: string;
  /** Replace files already in `out` (default: refuse to overwrite them). */
  force?: boolean;
  /** Stop starting pieces once one fails (default: a sweep runs every value and reports which failed). */
  failFast?: boolean;
};

/** piece-01 of 12: a piece's own name among the outputs. */
const pieceName = (j: any, all: any[]) => `piece-${String(j.shard.index + 1).padStart(String(all.length).length, "0")}`;

/** Each piece's output (its stdout and [err] lines, not Maison's own) into DIR/logs/piece-NNN.log, in piece order; code 2 when one didn't come. */
async function gatherLogs(g: any, dir: string, force = false): Promise<{ code: 0 | 2; text: string }> {
  const jobs = [...g.jobs].sort((a: any, b: any) => a.shard.index - b.shard.index);
  const logs = path.join(dir, "logs");
  fs.mkdirSync(logs, { recursive: true });
  const kept: string[] = [];
  const lost: string[] = [];
  let n = 0;
  for (const j of jobs) {
    if (j.status === "cancelled" || j.status === "queued") continue;
    const name = `${pieceName(j, jobs)}.log`;
    const own: string[] = [];
    try {
      for (let off = 0; ; ) {
        const { lines = [] } = await stillThere(j.jobId, `/api/jobs/${j.jobId}/logs?offset=${off}&limit=5000`, 30_000);
        for (const l of lines) if (!l.startsWith("[maison]")) own.push(l);
        off += lines.length;
        if (lines.length < 5000) break;
      }
    } catch (e: any) {
      lost.push(`${name} (${e.message})`);
      continue;
    }
    try {
      fs.writeFileSync(path.join(logs, name), own.join("\n") + (own.length ? "\n" : ""), { flag: force ? "w" : "wx" });
      n++;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      kept.push(name);
    }
  }
  const text = [
    `${g.groupId ?? g.id}: ${n} piece output${n === 1 ? "" : "s"} -> ${logs} (piece-N.log, N = {shard})`,
    ...(kept.length ? [`  ${kept.length} already there, not overwritten (--force, MCP: force, replaces them): ${listed(kept)}`] : []),
    ...(lost.length ? [`  ${lost.length} could not be read whole and ${lost.length === 1 ? "is" : "are"} not there: ${listed(lost)}`] : []),
  ].join("\n");
  return { code: kept.length || lost.length ? 2 : 0, text };
}


/**
 * A new pool runs a repository's jobs in a sandbox until its owner trusts it, and not every pool has one (Windows has
 * none). The owner is asked here, once per repository; the answer goes into the coordinator's settings, where the
 * dashboard shows it. False when this key may not decide, or the person said no.
 */
async function trustRepo(repo: string, top: string, ask: (repo: string) => Promise<boolean>): Promise<boolean> {
  const me = await apiTry<{ scopes?: string[] }>("GET", "/api/whoami");
  if (!me.ok || !me.data.scopes?.some((s) => s === "owner" || s === "settings")) return false;
  // Trust is kept for the repository's first commit, so there has to be one.
  if (spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd: top, windowsHide: true }).status !== 0)
    throw new MaisonError(`${repo} has no commits yet. Commit your files once, then run this again.`);
  if (!(await ask(repo))) throw new MaisonError("nothing was run", 1);
  const now = await apiTry<any>("GET", "/api/settings");
  if (!now.ok) throw httpError("read the settings", now.status, now.error);
  const key = "sandbox.trustedRepos";
  const trusted = now.data.coordinator.items.find((x: any) => x.key === key)?.value ?? [];
  const set = await apiTry("PUT", "/api/settings/coordinator", { key, value: [...trusted, repo] });
  if (!set.ok) throw httpError(`trust ${repo}`, set.status, set.error);
  return true;
}

/** The type and action given, else inferred from the folder (or the repository's top); and that folder in the repository. */
function taskOf(dir: string, top: string, p: { type?: string; action?: string; command?: string; cwd?: string }): { type: string; action: string; from: string; cwd?: string } {
  const base = fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? dir : path.dirname(dir);
  const rel = path.relative(top, fs.realpathSync(base));
  const cwd = p.cwd ?? (rel && !rel.startsWith("..") ? rel.split(path.sep).join("/") : undefined);
  if (p.type) return { type: p.type, action: p.action ?? "test", from: "type given", cwd };
  if (p.command) return { type: "shell", action: p.action ?? "run", from: "command given", cwd };
  const t = inferTask(base) ?? (fs.realpathSync(base) !== top ? inferTask(top) : undefined);
  if (!t) throw new MaisonError(`cannot tell what to run in ${base}: give a type (dotnet, node, go, rust, python, shell) and an action, or a command (on the command line: --type, --action, --command)`);
  return { type: t.type, action: p.action ?? t.action, from: t.why, cwd };
}

type RunOutcome = Outcome & { download?: string; push: PushResult; task: { type: string; action: string; command?: string; from: string } };

/** Push `dir`, submit, wait (at most MAX_WAIT_SEC); the verdict. Refusals (bad path, unknown worker, ...) throw. */
export async function runTask(p: RunParams): Promise<RunOutcome> {
  const r = await pushAndRun(p);
  return r.push.note ? { ...r, text: `${r.text}\n${r.push.note}` } : r;
}

export const OLD_FOR_SAME = "the coordinator runs an older Maison that can't compare files: update it";

async function pushAndRun(p: RunParams): Promise<RunOutcome> {
  const dir = path.resolve(p.dir);
  const os = p.os;
  const labels = [...(p.labels ?? [])];
  const needs = (p.needs ?? []).map((n) => n.trim()).filter(Boolean);
  if (p.allOs && p.worker) throw new MaisonError("--all-os runs on the best worker of each OS; it can't be combined with --worker");
  if (p.same?.length && !p.allOs) throw new MaisonError("--same compares the systems of an all-OS run: add --all-os");
  let over: ReturnType<typeof parseOver> | undefined;
  if (p.over) {
    if (p.allOs) throw new MaisonError("a sweep (over) is split across the pool; it can't be combined with --all-os");
    try {
      over = parseOver(p.over);
    } catch (e: any) {
      throw new MaisonError(e.message);
    }
  } else if (p.shardSize || p.failFast) throw new MaisonError("shard size and fail-fast go with over (the values to split, e.g. n=1..200)");
  // Without over, shards splits a test action across machines by its test units.
  const testSplit = !over && p.shards !== undefined;
  if (testSplit && (p.command || p.allOs || p.worker)) throw new MaisonError("shards without over splits a test action across the pool; it doesn't go with a command, --all-os or --worker (use over to split a command)");
  if (!over && !testSplit && p.out) throw new MaisonError("out goes with over or shards (a split run)");
  if (p.shards !== undefined && p.shardSize !== undefined) throw new MaisonError("give shards (how many pieces) or a shard size (values per piece), not both");
  // {NAME} is one value: the piece runs the command once per value and reports which failed ({value} on workers).
  const named = (s: string) => (over?.name ? s.split(`{${over.name}}`).join("{value}") : s);
  if (over) p = { ...p, command: p.command === undefined ? undefined : named(p.command), args: (p.args ?? []).map(named) };
  // A worker id that was never registered is a typo: say so before pushing anything.
  if (p.worker) {
    const known = await apiTry<any[]>("GET", "/api/workers?all=1");
    if (known.ok && !known.data.some((w) => w.workerId === p.worker)) throw new MaisonError(`unknown worker ${p.worker}; known: ${known.data.map((w) => w.workerId).sort().join(", ") || "none"}`);
  }
  const pushed = await pushDir(dir, { repo: p.repo, full: p.full });
  // What to run: type/action given, else inferred from the folder given (or the repository top).
  const { type, action, cwd, from } = { ...taskOf(dir, pushed.top, p.agent ? { ...p, type: "agent" } : p), ...(p.agent ? { action: p.agent.mode as string, from: `agent ${p.agent.name}` } : {}) };
  const body: any = {
    bundleId: pushed.bundleId,
    type,
    action,
    command: p.command,
    args: p.args ?? [],
    cwd,
    ...(p.clean ? { clean: true } : {}),
    ...(p.timeoutSec !== undefined ? { timeoutSec: Math.round(p.timeoutSec) } : {}),
  };
  const req: any = {};
  if (os) req.os = os;
  if (p.worker) req.workerId = p.worker;
  if (p.version) req.version = p.version;
  if (labels.length) req.labels = labels;
  if (p.secrets?.length) req.secrets = p.secrets;
  if (needs.length) req.needs = needs;
  if (Object.keys(req).length) body.requirements = req;
  if (p.allOs) body.allOs = true;
  if (over) {
    const size = p.shardSize ?? (p.shards ? Math.ceil(over.count / p.shards) : undefined);
    body.shards = { ...(over.frames ? { frames: over.frames } : { items: over.items }), ...(size ? { size } : {}), ...(over.name ? { name: over.name } : {}), ...(p.failFast ? { failFast: true } : {}) };
  }
  if (testSplit) {
    if (action !== "test") throw new MaisonError(`shards splits the test action, not ${action}`);
    body.shards = { tests: p.shards };
  }
  if (p.artifacts?.length) body.artifacts = p.artifacts;
  if (p.same?.length) body.same = p.same;
  if (p.keepOnFailure) body.keepOnFailure = true;
  if (p.sandbox) body.sandbox = true;
  if (p.flow) body.flow = p.flow;
  if (p.agent) Object.assign(body, { agent: p.agent, type: undefined, action: undefined, command: undefined, artifacts: [...(p.agent.mode === "patch" ? ["maison-patch.diff"] : []), "maison-agent.json"] });
  let sub = await apiTry<any>("POST", "/api/jobs", body);
  if (!sub.ok && sub.body?.untrusted && p.mayTrust && (await trustRepo(sub.body.untrusted, pushed.top, p.mayTrust))) sub = await apiTry<any>("POST", "/api/jobs", body);
  if (!sub.ok) throw new MaisonError(`the coordinator refused the job: ${sub.error}`);
  // One from before --same leaves out what it doesn't know, and would say "passed".
  if (p.same?.length && !sub.data.jobs?.every((j: any) => p.same!.every((g) => j.artifacts?.globs?.includes(g)))) {
    await cancelJob(sub.data.groupId).catch(() => undefined);
    throw new MaisonError(OLD_FOR_SAME);
  }
  p.onSubmitted?.(sub.data.groupId ?? sub.data.jobId);
  if (p.flow) {
    const g = sub.data.done ? sub.data : await waitGroup(sub.data.groupId, p.waitSec ?? DEFAULT_WAIT_SEC);
    return { ...groupOutcome(g, p.hints), push: pushed, task: { type: "agent", action: p.agent!.mode, from } };
  }
  if (p.allOs) {
    const g = sub.data.done ? sub.data : await waitGroup(sub.data.groupId, p.waitSec ?? DEFAULT_WAIT_SEC);
    return { ...groupOutcome(g, p.hints), push: pushed, task: { type: type!, action, ...(p.command ? { command: p.command } : {}), from } };
  }
  if (over || testSplit) {
    const g = await waitGroup(sub.data.groupId, p.waitSec ?? DEFAULT_WAIT_SEC);
    let out: Outcome & { download?: string } = groupOutcome(g, p.hints);
    const extra: string[] = [];
    if (p.out && g.done) {
      const logs = await gatherLogs(g, p.out, p.force);
      extra.push(logs.text);
      if (out.code === 0) out = { ...out, code: logs.code };
      if (p.artifacts?.length) {
        out = withOutputs(out, await getArtifacts(sub.data.groupId, p.out, 30, p.force));
        extra.push(out.download!);
      }
    } else if (p.out) extra.push(`outputs: when it has finished, maison artifacts ${sub.data.groupId} -o ${p.out} (files kept) and maison logs JOB_ID (each piece's output)`);
    return { ...out, text: [out.text, ...extra].join("\n"), push: pushed, task: { type: type!, action, ...(p.command ? { command: p.command } : {}), from } };
  }
  const j = sub.data.noMatchingWorker ? sub.data : await waitJob(sub.data.jobId, p.waitSec ?? DEFAULT_WAIT_SEC);
  const out = await outcomeOf(j, p.hints);
  return { ...out, push: pushed, task: { type: type!, action, ...(p.command ? { command: p.command } : {}), from } };
}

// ---------------- bisect ----------------
export type BisectParams = Pick<RunParams, "dir" | "type" | "action" | "command" | "args" | "cwd" | "os" | "repo" | "timeoutSec" | "waitSec" | "onSubmitted" | "hints"> & { job?: string; good?: string; test?: string; runs?: number };

/** maison bisect and its MCP tool: a failed job, or this folder with a test or a command. */
export async function bisectTask(p: BisectParams): Promise<Outcome & { push?: PushResult }> {
  if (p.test && p.command) throw new MaisonError("give --test or --command, not both");
  if (p.job && !/^[jg]-[0-9a-f]+$/.test(p.job)) throw new MaisonError(`${p.job} is not a job or group ID (j-... or g-...)`);
  if (!p.job && !p.test && !p.command) throw new MaisonError("say what to test: a failed job's ID, or --good REF with --test NAME or --command CMD");
  const dir = path.resolve(p.dir);
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: fs.existsSync(dir) ? dir : undefined, windowsHide: true, encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : undefined;
  };
  // A name such as v1.2 may be known only here. (An ID that isn't is left to the coordinator: the folder may be another project's.)
  if (p.good?.startsWith("-")) throw new MaisonError(`--good ${p.good}: not a commit, tag or branch`);
  const good = p.good && (git("rev-parse", "--verify", "--quiet", `${p.good}^{commit}`) ?? p.good);
  const cut = () => (git("rev-parse", "--is-shallow-repository") === "true" ? `. This folder has only the end of the project's history: git fetch --unshallow gets the rest` : "");
  if (good && !/^[0-9a-f]{4,40}$/i.test(good)) throw new MaisonError(`--good ${p.good}: no such commit, tag or branch here${cut()}`);
  const pushed = p.job ? undefined : await pushDir(dir, { repo: p.repo });
  const { from: _, ...task } = pushed ? taskOf(dir, pushed.top, p) : { type: undefined, action: undefined, cwd: undefined, from: "" };
  const r = await apiTry<any>("POST", "/api/bisects", {
    ...(p.job ? { job: p.job } : { bundleId: pushed!.bundleId, ...task, ...(p.args?.length ? { args: p.args } : {}) }),
    good, test: p.test, command: p.command, os: p.os, runs: p.runs, timeoutSec: p.timeoutSec,
  });
  if (!r.ok) throw new MaisonError(r.status === 404 && !/^(no job|unknown bundleId)/.test(r.error) ? "the coordinator runs an older Maison that can't look for a commit: update it" : `${r.error}${/--good|have the commit/.test(r.error) ? cut() : ""}`);
  p.onSubmitted?.(r.data.groupId);
  const o = groupOutcome(await waitGroup(r.data.groupId, p.waitSec ?? DEFAULT_WAIT_SEC), p.hints);
  return { ...o, text: pushed?.note ? `${o.text}\n${pushed.note}` : o.text, ...(pushed ? { push: pushed } : {}) };
}

/** The pool's agents, as list_agents says it. */
export async function agentsText(): Promise<string> {
  const live = await api<any>("GET", "/api/msessions/options").catch(() => undefined);
  return agentsListText(await api<AgentOfferLike[]>("GET", "/api/agents"), live?.options);
}

/** The uncommitted changes of the repository at `dir`, new files included. */
export function uncommittedDiff(dir: string): string {
  try {
    return snapshotDiff(dir);
  } catch (e: any) {
    throw new MaisonError(`can't read the uncommitted changes in ${dir}: ${String(e.stderr || e.message).trim().split("\n")[0]}`);
  }
}

export async function workersText(all = false): Promise<string> {
  const ws = await api<any[]>("GET", `/api/workers${all ? "?all=1" : ""}`);
  if (!ws.length) return "no workers online";
  const pad = Math.max(...ws.map((w) => w.workerId.length));
  return ws.map((w) => workerLine(w, pad)).join("\n");
}

export async function cancelJob(id: string): Promise<{ ok: boolean; status?: string; message: string }> {
  // A group: every piece (or OS) at once.
  const r = await apiTry<any>("POST", id.startsWith("g-") ? `/api/groups/${encodeURIComponent(id)}/cancel` : `/api/jobs/${encodeURIComponent(id)}/cancel`);
  if (!r.ok) throw r.status === 404 ? new MaisonError(`no such job ${id}`) : httpError(`cancel ${id}`, r.status, r.error);
  return r.data;
}
