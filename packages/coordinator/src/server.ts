import { GatewayError, oaiError } from "./gateway.js";
import { agentOffers } from "./agents.js";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Readable, type Duplex } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { allows, AppInput, archiveExt, BisectInput, helperName, parseFrames, parseScopes, sanitizeRepoName, W2C, HEARTBEAT_INTERVAL_MS, PROTOCOL_VERSION, buildInfo, COORDINATOR_FEATURES, MAX_WAIT_SEC } from "@maison/shared";
import { artifactsView, groupView, jobView, type Coordinator } from "./core.js";
import { extractOne, uploadFile } from "./artifacts.js";
import { SHA256 } from "./assets.js";
import { createMcpServer } from "./mcp.js";
import { anthropicError, countTokens } from "./translate.js";
import { Settings, SettingsError, profilesProblems } from "./settings.js";
import { Secrets, SecretError } from "./secrets.js";
import { Releases, ReleaseError, RELEASE_ID } from "./releases.js";
import { dbProblem } from "./sqlite.js";
import { Schedules, ScheduleError } from "./schedules.js";
import { applyProfiles, applyToJob, Clients, offeredModel, ProfileError, type Applied } from "./profiles.js";
import { ApiError, SubmitInput, submitOrRefuse, withRepoItems } from "./api.js";
import { Views } from "./views.js";
import { sendTo, writeZip, type ZipSource } from "./zip.js";
import type { CoordinatorConfig } from "./config.js";
import { log } from "./log.js";
import { BackupError } from "./backup.js";
import { Backups } from "./backups.js";
import { UPKEEP } from "./store.js";
import { UpdateError, Updates, type UpdatesOptions } from "./updates.js";
import { Auth, SESSION_COOKIE, type Need, type Principal } from "./auth.js";
import { Access, browserName } from "./access.js";
import { Helpers } from "./helpers.js";
import { MSessions, type Actor } from "./msessions.js";
import { generateImages } from "./images.js";
import { EventHub } from "./events.js";
import type { TlsFiles } from "./tls.js";
import { shippedFile } from "@maison/shared";

/**
 * A Content-Disposition for any file name (RFC 6266): a plain ASCII fallback, and the real name as UTF-8
 * (filename*, RFC 5987). A name outside Latin-1 would otherwise make Node refuse the header; control characters and
 * quotes never reach it.
 */
export function dispositionFor(kind: "inline" | "attachment", name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
  const enc = encodeURIComponent(name.replace(/[\x00-\x1f\x7f]/g, "")).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${enc}`;
}

/** Who acts on a managed session: the key behind the request (a dashboard sign-in is its key's). */
function actorOf(who: Principal | undefined): Actor | undefined {
  if (!who) return undefined;
  return { id: who.keyId ?? `${who.kind}:${who.name}`, owner: isOwner(who), settings: Auth.ok(who, "settings"), name: who.name.replace(/ \(dashboard\)$/, "") };
}
/** Whose push it is, for the schedules that run the latest one. */
const pusherOf = (who: Principal | undefined) => (isOwner(who) ? "owner" : actorOf(who)!.id);
const isOwner = (who: Principal | undefined) => !!who?.scopes.includes("owner");

type Req = http.IncomingMessage;
const W2C_TYPES = new Set(W2C.options.map((o) => o.shape.type.value as string));
type Res = http.ServerResponse;

const STATIC_DIR = shippedFile("share/static", () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static"));
const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};
// Scripts, styles, fonts and API calls only from this origin. Inline styles are allowed (the page sets widths
// and colours on elements); inline scripts are not.
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function serveStatic(req: Req, res: Res, rel: string) {
  // Plain file names in static/ or static/fonts/ only: no "..", no encoded separators.
  if (!/^(fonts\/)?[a-z0-9][a-z0-9._-]*$/i.test(rel) || rel.includes("..")) return json(res, 404, { error: "not found" });
  const file = path.join(STATIC_DIR, rel);
  const type = STATIC_TYPES[path.extname(file)];
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(file);
  } catch {
    return json(res, 404, { error: "not found" });
  }
  if (!type || !st.isFile()) return json(res, 404, { error: "not found" });
  res.writeHead(200, {
    "content-type": type,
    "content-length": st.size,
    "content-security-policy": CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": rel.startsWith("fonts/") ? "public, max-age=604800" : "no-cache",
  });
  if (req.method === "HEAD") return res.end();
  await pipeline(fs.createReadStream(file), res);
}

/** Files a dumb-HTTP git client asks for; nothing else in the repository (config, hooks, ...) is served. */
const GIT_FILE = /^(HEAD|info\/refs|objects\/info\/(packs|alternates|http-alternates)|objects\/[0-9a-f]{2}\/[0-9a-f]{38,62}|objects\/pack\/pack-[0-9a-f]{40,64}\.(pack|idx))$/;
const serverInfoLocks = new Map<string, Promise<unknown>>();

async function serveGit(req: Req, res: Res, p: string, repos: Record<string, string>) {
  const m = p.match(/^\/git\/([A-Za-z0-9._-]+)\/(.+)$/);
  const root = m && Object.hasOwn(repos, m[1]) ? repos[m[1]] : undefined;
  if (!m || !root || !GIT_FILE.test(m[2]) || (req.method !== "GET" && req.method !== "HEAD")) return json(res, 404, { error: "not found" });
  if (m[2] === "info/refs" || m[2] === "objects/info/packs") {
    // Refresh the index files the dumb protocol reads, so a push to the bare repo needs no hook. One at a time per repo.
    const prev = serverInfoLocks.get(root) ?? Promise.resolve();
    const run = prev.then(
      () =>
        new Promise<void>((resolve) => {
          const g = spawn("git", ["--git-dir", root, "update-server-info"], { windowsHide: true, stdio: "ignore" });
          g.on("error", () => resolve());
          g.on("exit", () => resolve());
        }),
    );
    serverInfoLocks.set(root, run);
    await run;
  }
  const file = path.join(root, ...m[2].split("/"));
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(file);
  } catch {
    return json(res, 404, { error: "not found" });
  }
  if (!st.isFile()) return json(res, 404, { error: "not found" });
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": st.size, "cache-control": "no-cache" });
  if (req.method === "HEAD") return res.end();
  await pipeline(fs.createReadStream(file), res);
}

function json(res: Res, status: number, body: unknown) {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

async function readBody(req: Req, max = 10 * 1024 * 1024): Promise<string> {
  return (await readRaw(req, max)).toString("utf8");
}

async function readRaw(req: Req, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of arriving(req)) {
    n += (c as Buffer).length;
    if (n > max) throw new ApiError(413, "request body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Requests a web page could make must not reach the API (the API runs arbitrary commands on workers):
 *  - a foreign Origin header means a browser page from another site, or this pool's address without HTTPS, which anyone
 *    on the network can answer (Firefox sends the sign-in's cookie from there too);
 *  - a Host header that isn't an IP, localhost, *.local or this machine means DNS rebinding;
 *  - a body that isn't JSON means a CORS "simple" request (text/plain, form) that skipped the preflight.
 * Returns an error to send, or undefined if the request may proceed.
 */
export function requestGuard(
  req: Req,
  cfg: Pick<CoordinatorConfig, "publicUrl" | "allowedHosts" | "allowedOrigins">,
  body: "json" | "bundle" | "none",
): { status: number; error: string } | undefined {
  const hostHeader = req.headers.host ?? "";
  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return { status: 400, error: "bad Host header" };
  }
  if (hostHeader && !hostAllowed(hostname, cfg))
    return { status: 403, error: `Host '${hostname}' is not allowed; add it to allowedHosts in coordinator.json if this is how clients reach the coordinator` };
  const origin = req.headers.origin;
  if (origin && origin !== "null") {
    const allowed = cfg.allowedOrigins.includes(origin);
    let sameOrigin = false;
    try {
      const o = new URL(origin);
      // (Without TLS here, a proxy in front may have it.)
      sameOrigin = o.host.toLowerCase() === hostHeader.toLowerCase() && (o.protocol === "https:" || !("encrypted" in req.socket));
    } catch {}
    // Same-origin pages are only possible through a host that passed the check above (e.g. a page served by us).
    if (!allowed && !sameOrigin) return { status: 403, error: `cross-origin requests are not accepted (Origin ${origin}); add it to allowedOrigins in coordinator.json to permit it` };
  } else if (origin === "null") return { status: 403, error: "requests from opaque origins are not accepted" };
  const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined;
  if (hasBody && body !== "none") {
    const ct = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    const want = body === "bundle" ? "application/octet-stream" : "application/json";
    if (ct !== want) return { status: 415, error: `Content-Type must be ${want}` };
  }
  return undefined;
}

function hostAllowed(h: string, cfg: Pick<CoordinatorConfig, "publicUrl" | "allowedHosts">): boolean {
  if (!h || net.isIP(h) || h === "localhost" || h.endsWith(".local") || h.endsWith(".localhost")) return true;
  const me = os.hostname().toLowerCase().replace(/\.local$/, "");
  if (h === me || h === me.split(".")[0]) return true;
  try {
    if (h === new URL(cfg.publicUrl).hostname.toLowerCase()) return true;
  } catch {}
  return (cfg.allowedHosts ?? []).some((a) => a.toLowerCase() === h);
}

/**
 * Every route the coordinator serves and what it needs. A request no entry matches is answered 404
 * before any handler runs, so a handler added without an entry here is unreachable, and an entry always states its
 * need: there is no route that skips the check by accident. `example` is a path the route-enumeration test uses.
 */
/** A connection from this machine itself. */
export function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return a === "::1" || /^127\.\d+\.\d+\.\d+$/.test(a);
}

/** Why a client's profile keeps it from a route, or nothing. */
export function profileRefuses(tools: RouteTools, prof: Applied): string | undefined {
  if (!prof.tools || tools === "any") return undefined;
  const names = prof.names.join(", ");
  if (tools === "none") return `this client's profile (${names}) lists the tools it may use, and this isn't one of them`;
  if (!tools.some((t) => prof.tools!.has(t))) return `this client's profile (${names}) doesn't include ${tools.join(" or ")}`;
  return undefined;
}
/**
 * Why a profile that lists tools, but none that runs a command, keeps its client from this job: the route stands for
 * all three submitting tools, and run_plugin runs plugins only. The tools for agents submit there too.
 */
export function pluginsOnly(prof: Applied, job: { plugin?: unknown; agent?: unknown; flow?: unknown }): string | undefined {
  if (job.plugin || !prof.tools || prof.tools.has("run") || prof.tools.has("submit_job")) return undefined;
  if ((job.agent || job.flow) && ["delegate", "compete_fixes", "agent_pipeline"].some((t) => prof.tools!.has(t))) return undefined;
  return `this client's profile (${prof.names.join(", ")}) runs plugins only (run_plugin), not commands or agents`;
}
/** Whether a profile changes the jobs its client runs (sandbox, needs, timeout cap). */
export function jobsNarrowed(prof: Applied): boolean {
  return !!prof.names.length && (!!prof.sandbox || prof.maxTimeoutSec !== undefined || Object.keys(prof.needs ?? {}).length > 0);
}

/** MCP tools a route stands for. */
const JOBS_READ = ["list_jobs", "job", "get_logs"];
const SUBMITS = ["run", "submit_job", "run_plugin"];
/**
 * Every route says which MCP tools it stands for, so a profile that lists tools narrows REST like MCP: one of
 * them must be in the profile. "any": no tool narrows it (public pages, machines' own connections, MCP itself, which
 * offers only the profile's tools); "none": nothing a tool does, so a profile with a tool list doesn't reach it.
 */
export type RouteTools = string[] | "any" | "none";
export const ROUTES: { methods: string[]; path: RegExp; need: Need; tools: RouteTools; example: string }[] = [
  // The dashboard's pages and files carry no data; the data comes from /api with the session cookie.
  { methods: ["GET", "HEAD"], path: /^\/$/, need: "public", tools: "any", example: "/" },
  { methods: ["GET", "HEAD"], path: /^\/assets\/(fonts\/)?[^/]+$/, need: "public", tools: "any", example: "/assets/dashboard.css" },
  { methods: ["GET", "HEAD"], path: /^\/(jobs|groups)\/[\w-]+$/, need: "public", tools: "any", example: "/jobs/j-0000000000" },
  { methods: ["GET", "HEAD"], path: /^\/jobs$/, need: "public", tools: "any", example: "/jobs" },
  { methods: ["GET", "HEAD"], path: /^\/machines\/[^/]+$/, need: "public", tools: "any", example: "/machines/m" },
  { methods: ["GET", "HEAD"], path: /^\/(signin|setup|access|settings|sessions|session|live)$/, need: "public", tools: "any", example: "/signin" },
  { methods: ["GET", "HEAD"], path: /^\/healthz$/, need: "public", tools: "any", example: "/healthz" },
  { methods: ["GET"], path: /^\/api\/ca$/, need: "public", tools: "any", example: "/api/ca" },
  // Signing in presents the key (or a one-time link) in the body; signing out only ends the caller's own session.
  { methods: ["POST", "DELETE"], path: /^\/api\/session$/, need: "public", tools: "any", example: "/api/session" },
  // Getting a key without copying one: the setup link, a join code, pairing, maison login. Each presents
  // its own one-time secret in the body, and each is rate-limited per address.
  { methods: ["POST"], path: /^\/api\/(setup|join|pair|pair\/poll|login|login\/poll|signin|signin\/poll)$/, need: "public", tools: "any", example: "/api/join" },
  { methods: ["GET"], path: /^\/api\/(pairing|logins|signins|join-codes|browsers)$/, need: "owner", tools: "none", example: "/api/pairing" },
  { methods: ["POST"], path: /^\/api\/join-codes$/, need: "owner", tools: "none", example: "/api/join-codes" },
  { methods: ["POST"], path: /^\/api\/(pairing|logins|signins)\/[^/]+\/approve$/, need: "owner", tools: "none", example: "/api/pairing/pr-00000000/approve" },
  { methods: ["DELETE"], path: /^\/api\/(pairing|logins|signins|join-codes|browsers)\/[^/]+$/, need: "owner", tools: "none", example: "/api/join-codes/jc-00000000" },
  { methods: ["GET"], path: /^\/api\/whoami$/, need: "any", tools: "any", example: "/api/whoami" },
  { methods: ["POST"], path: /^\/api\/signin-links$/, need: "any", tools: "any", example: "/api/signin-links" },
  { methods: ["GET", "POST"], path: /^\/api\/keys$/, need: "owner", tools: "none", example: "/api/keys" },
  { methods: ["DELETE"], path: /^\/api\/keys\/[^/]+$/, need: "owner", tools: "none", example: "/api/keys/k-0000000000" },
  { methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"], path: /^\/v1(\/.*)?$/, need: "models", tools: ["list_models", "ask_local_model", "get_answer"], example: "/v1/models" },
  { methods: ["GET", "POST", "DELETE"], path: /^\/mcp$/, need: "any", tools: "any", example: "/mcp" },
  { methods: ["GET"], path: /^\/ws$/, need: "worker", tools: "any", example: "/ws" },
  { methods: ["GET"], path: /^\/helper$/, need: "helper", tools: "any", example: "/helper" },
  { methods: ["GET"], path: /^\/api\/helpers$/, need: "read", tools: ["workers"], example: "/api/helpers" },
  { methods: ["GET"], path: /^\/api\/sessions$/, need: "read", tools: ["list_sessions"], example: "/api/sessions" },
  { methods: ["GET"], path: /^\/api\/msessions(\/options)?$/, need: "read", tools: ["list_sessions"], example: "/api/msessions" },
  { methods: ["GET"], path: /^\/api\/msessions\/ms-[0-9a-f]{10}$/, need: "read", tools: ["list_sessions"], example: "/api/msessions/ms-0123456789" },
  { methods: ["GET"], path: /^\/api\/msessions\/ms-[0-9a-f]{10}\/diff$/, need: "read", tools: ["list_sessions"], example: "/api/msessions/ms-0123456789/diff" },
  { methods: ["POST"], path: /^\/api\/msessions\/check$/, need: "submit", tools: ["start_session"], example: "/api/msessions/check" },
  { methods: ["POST"], path: /^\/api\/msessions$/, need: "submit", tools: ["start_session"], example: "/api/msessions" },
  { methods: ["POST"], path: /^\/api\/msessions\/ms-[0-9a-f]{10}\/(send|approve|stop|interrupt)$/, need: "submit", tools: ["session_send", "session_control"], example: "/api/msessions/ms-0123456789/stop" },
  { methods: ["POST"], path: /^\/api\/msessions\/ms-[0-9a-f]{10}\/continue$/, need: "submit", tools: ["start_session"], example: "/api/msessions/ms-0123456789/continue" },
  // Continuing a person's own session can make it repeat what is in it: the same scope as reading it.
  { methods: ["POST"], path: /^\/api\/sessions\/[^/]+\/[^/]+\/[^/]+\/continue$/, need: "settings", tools: ["start_session"], example: "/api/sessions/m/claude/id/continue" },
  // A session's messages: the owner's (what people typed to their agents).
  { methods: ["GET"], path: /^\/api\/sessions\/[^/]+\/[^/]+\/[^/]+$/, need: "settings", tools: ["list_sessions"], example: "/api/sessions/m/claude/id" },
  { methods: ["GET"], path: /^\/api\/settings(\/history)?$/, need: "settings", tools: "none", example: "/api/settings" },
  { methods: ["GET"], path: /^\/api\/clients$/, need: "settings", tools: "none", example: "/api/clients" },
  { methods: ["GET"], path: /^\/api\/secrets$/, need: "settings", tools: "none", example: "/api/secrets" },
  // Releases: any machine of the pool reads them to update itself; only the owner adds or removes one, since
  // every machine runs what is here.
  { methods: ["GET"], path: /^\/api\/releases$/, need: "worker|read", tools: "none", example: "/api/releases" },
  { methods: ["GET", "HEAD"], path: /^\/api\/releases\/[^/]+\/[^/]+$/, need: "worker|read", tools: "none", example: "/api/releases/0.2.0-0000000/release.json" },
  { methods: ["PUT"], path: /^\/api\/releases\/[^/]+\/[^/]+$/, need: "owner", tools: "none", example: "/api/releases/0.2.0-0000000/release.json" },
  { methods: ["DELETE"], path: /^\/api\/releases\/[^/]+$/, need: "owner", tools: "none", example: "/api/releases/0.2.0-0000000" },
  // Scheduled and triggered jobs: anyone who may read sees them; the owner's settings scope adds and removes
  // them (a schedule runs jobs later, unattended); a key that may submit jobs runs one now or calls its webhook.
  { methods: ["GET"], path: /^\/api\/schedules(\/digest)?$/, need: "read", tools: "none", example: "/api/schedules" },
  { methods: ["GET"], path: /^\/api\/schedules\/[a-z0-9][a-z0-9._-]{0,63}(\/runs)?$/, need: "read", tools: "none", example: "/api/schedules/nightly" },
  { methods: ["PUT", "DELETE"], path: /^\/api\/schedules\/[a-z0-9][a-z0-9._-]{0,63}$/, need: "settings", tools: "none", example: "/api/schedules/nightly" },
  { methods: ["POST"], path: /^\/api\/schedules\/[a-z0-9][a-z0-9._-]{0,63}\/(run|hook)$/, need: "submit", tools: "none", example: "/api/schedules/nightly/run" },
  { methods: ["GET", "PUT"], path: /^\/api\/backups$/, need: "settings", tools: "none", example: "/api/backups" },
  { methods: ["GET", "POST"], path: /^\/api\/updates$/, need: "settings", tools: "none", example: "/api/updates" },
  { methods: ["POST"], path: /^\/api\/backups\/run$/, need: "settings", tools: "none", example: "/api/backups/run" },
  { methods: ["PUT", "DELETE"], path: /^\/api\/secrets\/[^/]+$/, need: "settings", tools: "none", example: "/api/secrets/NPM_TOKEN" },
  { methods: ["PUT"], path: /^\/api\/settings\/(coordinator|workers\/[^/]+)$/, need: "settings", tools: "none", example: "/api/settings/coordinator" },
  { methods: ["POST"], path: /^\/api\/settings\/history\/\d+\/undo$/, need: "settings", tools: "none", example: "/api/settings/history/1/undo" },
  { methods: ["POST"], path: /^\/api\/helpers\/[^/]+\/services\/[^/]+\/(start|stop|status)$/, need: "settings", tools: "none", example: "/api/helpers/m/services/s/status" },
  { methods: ["POST"], path: /^\/api\/machines\/[^/]+\/mode$/, need: "submit", tools: "none", example: "/api/machines/m/mode" },
  { methods: ["GET"], path: /^\/events$/, need: "read", tools: JOBS_READ, example: "/events" },
  { methods: ["GET", "HEAD"], path: /^\/git\/[^/]+\/.+$/, need: "worker|read", tools: SUBMITS, example: "/git/maison.git/info/refs" },
  { methods: ["POST"], path: /^\/api\/bundles\/[0-9a-f]{8,64}\/fetch$/, need: "worker|read|helper", tools: SUBMITS, example: "/api/bundles/0123456789ab/fetch" },
  { methods: ["POST"], path: /^\/api\/bundles$/, need: "submit", tools: SUBMITS, example: "/api/bundles" },
  { methods: ["GET"], path: /^\/api\/repos\/[^/]+\/heads$/, need: "read", tools: SUBMITS, example: "/api/repos/r/heads" },
  { methods: ["POST"], path: /^\/api\/repos\/[^/]+\/refs$/, need: "submit", tools: SUBMITS, example: "/api/repos/r/refs" },
  { methods: ["GET"], path: /^\/api\/status$/, need: "read", tools: ["workers", "list_models", ...JOBS_READ], example: "/api/status" },
  { methods: ["GET"], path: /^\/api\/workers$/, need: "read", tools: ["workers"], example: "/api/workers" },
  { methods: ["GET"], path: /^\/api\/workers\/[^/]+$/, need: "worker|read", tools: ["workers"], example: "/api/workers/w" },
  { methods: ["GET"], path: /^\/api\/home$/, need: "read", tools: JOBS_READ, example: "/api/home" },
  { methods: ["GET"], path: /^\/api\/entries$/, need: "read", tools: JOBS_READ, example: "/api/entries" },
  { methods: ["GET"], path: /^\/api\/machines\/[^/]+$/, need: "read", tools: ["workers"], example: "/api/machines/w" },
  { methods: ["GET"], path: /^\/api\/plugins$/, need: "read", tools: ["list_plugins", "run_plugin"], example: "/api/plugins" },
  // What a terminal or an AI app from before the rename asks first.
  { methods: ["GET"], path: /^\/api\/recipes$/, need: "read", tools: ["list_plugins", "run_plugin"], example: "/api/recipes" },
  { methods: ["GET"], path: /^\/api\/agents$/, need: "read", tools: ["list_agents"], example: "/api/agents" },
  { methods: ["POST"], path: /^\/api\/workers\/[^/]+\/rebench$/, need: "settings", tools: ["rebench_worker"], example: "/api/workers/w/rebench" },
  // The tools only. No MCP tool of its own: a profile that may rebench may rescan.
  { methods: ["POST"], path: /^\/api\/workers\/[^/]+\/rescan$/, need: "settings", tools: ["rebench_worker"], example: "/api/workers/w/rescan" },
  { methods: ["DELETE"], path: /^\/api\/workers\/[^/]+$/, need: "settings", tools: ["workers"], example: "/api/workers/w" },
  { methods: ["GET"], path: /^\/api\/jobs$/, need: "read", tools: JOBS_READ, example: "/api/jobs" },
  { methods: ["POST"], path: /^\/api\/jobs$/, need: "submit", tools: SUBMITS, example: "/api/jobs" },
  { methods: ["POST"], path: /^\/api\/bisects$/, need: "submit", tools: ["bisect"], example: "/api/bisects" },
  { methods: ["POST"], path: /^\/api\/apps$/, need: "submit", tools: ["use_app"], example: "/api/apps" },
  { methods: ["GET"], path: /^\/api\/apps\/g-[0-9a-f]+(\/pictures\/[^/]+)?$/, need: "read", tools: ["use_app"], example: "/api/apps/g-0000000000" },
  { methods: ["POST"], path: /^\/api\/apps\/g-[0-9a-f]+\/(do|close)$/, need: "submit", tools: ["use_app"], example: "/api/apps/g-0000000000/do" },
  { methods: ["POST"], path: /^\/api\/jobs\/j-[0-9a-f]+\/app$/, need: "worker", tools: "any", example: "/api/jobs/j-0000000000/app" },
  { methods: ["POST"], path: /^\/api\/jobs\/j-[0-9a-f]+\/picture$/, need: "helper", tools: "any", example: "/api/jobs/j-0000000000/picture" },
  { methods: ["GET"], path: /^\/api\/groups\/g-[0-9a-f]+$/, need: "read", tools: JOBS_READ, example: "/api/groups/g-0000000000" },
  { methods: ["POST"], path: /^\/api\/groups\/g-[0-9a-f]+\/again$/, need: "submit", tools: SUBMITS, example: "/api/groups/g-0000000000/again" },
  { methods: ["GET"], path: /^\/api\/groups\/g-[0-9a-f]+\/zip$/, need: "read", tools: ["list_artifacts", "fetch_artifacts"], example: "/api/groups/g-0000000000/zip" },
  { methods: ["GET"], path: /^\/api\/jobs\/j-[0-9a-f]+\/zip$/, need: "read", tools: ["list_artifacts", "fetch_artifacts"], example: "/api/jobs/j-0000000000/zip" },
  { methods: ["POST"], path: /^\/api\/groups\/g-[0-9a-f]+\/cancel$/, need: "submit", tools: ["cancel"], example: "/api/groups/g-0000000000/cancel" },
  { methods: ["POST"], path: /^\/api\/assets\/missing$/, need: "submit", tools: SUBMITS, example: "/api/assets/missing" },
  { methods: ["PUT"], path: /^\/api\/assets\/blobs\/[0-9a-f]{64}$/, need: "submit", tools: SUBMITS, example: `/api/assets/blobs/${"0".repeat(64)}` },
  { methods: ["GET", "HEAD"], path: /^\/api\/assets\/blobs\/[0-9a-f]{64}$/, need: "worker|read|helper", tools: SUBMITS, example: `/api/assets/blobs/${"0".repeat(64)}` },
  { methods: ["POST"], path: /^\/api\/assets\/manifests$/, need: "submit", tools: SUBMITS, example: "/api/assets/manifests" },
  { methods: ["GET"], path: /^\/api\/assets\/manifests\/[0-9a-f]{64}$/, need: "worker|read|helper", tools: SUBMITS, example: `/api/assets/manifests/${"0".repeat(64)}` },
  { methods: ["GET"], path: /^\/api\/jobs\/j-[0-9a-f]+\/artifacts(\/archive|\/file)?$/, need: "read", tools: ["list_artifacts", "fetch_artifacts"], example: "/api/jobs/j-0000000000/artifacts" },
  { methods: ["DELETE"], path: /^\/api\/jobs\/j-[0-9a-f]+\/artifacts$/, need: "submit", tools: ["fetch_artifacts"], example: "/api/jobs/j-0000000000/artifacts" },
  { methods: ["POST"], path: /^\/api\/jobs\/j-[0-9a-f]+\/artifacts$/, need: "worker", tools: "any", example: "/api/jobs/j-0000000000/artifacts" },
  { methods: ["POST"], path: /^\/api\/jobs\/j-[0-9a-f]+\/screenshot$/, need: "worker", tools: "any", example: "/api/jobs/j-0000000000/screenshot" },
  { methods: ["GET"], path: /^\/api\/jobs\/[\w-]+(\/logs)?$/, need: "read", tools: JOBS_READ, example: "/api/jobs/j-0000000000" },
  { methods: ["POST"], path: /^\/api\/jobs\/[\w-]+\/cancel$/, need: "submit", tools: ["cancel"], example: "/api/jobs/j-0000000000/cancel" },
  { methods: ["POST"], path: /^\/api\/jobs\/[\w-]+\/again$/, need: "submit", tools: SUBMITS, example: "/api/jobs/j-0000000000/again" },
];

export function routeFor(method: string, p: string) {
  return ROUTES.find((r) => r.methods.includes(method) && r.path.test(p));
}

/** Response headers for anything that isn't a dashboard page: never rendered as a page, never sniffed. */
/**
 * Where a request comes from, for "jobs submitted from this machine": the host name the CLI sends
 * (x-maison-origin) and the address it came from, "<host>@<address>" (either may be empty).
 */
export function originOf(req: { headers: Record<string, string | string[] | undefined>; socket: { remoteAddress?: string } }): string {
  const h = String(req.headers["x-maison-origin"] ?? "").toLowerCase().replace(/\.local$/, "");
  const host = /^[a-z0-9][a-z0-9.-]{0,62}$/.test(h) ? h : "";
  return `${host}@${(req.socket.remoteAddress ?? "").replace(/^::ffff:/, "")}`;
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
/** How long a request may wait for its answer: ?wait=SECONDS. */
const waitMs = (url: URL) => Math.max(0, Math.min(MAX_WAIT_SEC, Number(url.searchParams.get("wait")) || 0)) * 1000;
const API_HEADERS = { "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'", "referrer-policy": "no-referrer" };

/** Over plain HTTP once HTTPS is on (outside the grace window), only these answer: to find the https address. */
const PLAIN_OK = /^\/(healthz|api\/ca)$/;

export function startServer(c: Coordinator, cfg: CoordinatorConfig, opts: { tls?: TlsFiles; configFile?: string; /** The data folder, for the nightly backup and the updates. */ home?: string; /** Tests: stand-ins for the updates. */ updates?: Partial<UpdatesOptions> } = {}) {
  let tlsFiles = opts.tls;
  // Settings: coordinator.json through the dashboard, and each worker's worker.json over its connection.
  const clients = new Clients();
  const workerSettings = new Map<string, { values: Record<string, unknown>; live: string[]; folders?: { data: string; work: string; dataFreeMB: number; workFreeMB: number } }>();
  const settings = opts.configFile
    ? new Settings({
        db: c.db,
        file: opts.configFile,
        ctx: { c, cfg },
        sendWorker: (id, ch) => {
          const w = c.workers.get(id);
          return !!w && c.send(w, { type: "settings_set", id: ch.id, key: ch.key, value: ch.value });
        },
        workerReport: (id) => workerSettings.get(id),
      })
    : undefined;
  settings?.watch();
  // Named secrets, beside coordinator.json.
  if (opts.configFile) c.secrets = new Secrets(path.join(path.dirname(opts.configFile), "secrets.json"));
  // Releases the machines update from, beside the bundles.
  const releases = new Releases(path.join(path.dirname(c.bundlesDir), "releases"));
  // Scheduled and triggered jobs, with the coordinator's own rules from the live config.
  c.schedules = new Schedules(c, c.db, () => cfg.scheduling ?? {});
  // A push's sender must be able to run the schedule's job itself, as it would be run: no narrower profile, and its secrets.
  c.schedules.refusesPusher = (sender, def) => {
    if (sender === "owner") return undefined;
    const secrets = def.job.requirements?.secrets;
    if (!sender) return secrets?.length ? "it isn't known who pushed it, and this schedule uses a secret" : undefined;
    const who = auth.keyById(sender);
    if (!who) return "the key that pushed it was revoked";
    if (!allows(who.scopes, "submit")) return `${who.name} may push, but not run jobs`;
    try {
      const prof = applyProfiles(cfg.profiles, { who });
      const why = profileRefuses(SUBMITS, prof) ?? pluginsOnly(prof, def.job) ?? (jobsNarrowed(prof) ? `the profile of ${who.name} narrows the jobs it runs` : undefined);
      if (why) return why;
    } catch (e) {
      return (e as Error).message;
    }
    return secrets?.length && c.secrets ? c.secrets.refuse(secrets, { repo: c.schedules!.repoOf(def), plugin: def.job.plugin, by: { id: sender, owner: isOwner(who), name: who.name } }) : undefined;
  };
  c.schedules.start();
  startDigest(c, () => cfg.scheduling?.digestAt);
  /** The coordinator's https address and key pin, handed to a worker or CLI with its key (it pins them). */
  const coordinatorInfo = () => (tlsFiles ? { url: cfg.publicUrl, pin: tlsFiles.pin, ca: tlsFiles.ca } : undefined);
  const httpsUrl = (req: http.IncomingMessage) => `https://${req.headers.host ?? new URL(cfg.publicUrl).host}`;
  const bundlesDir = c.bundlesDir;
  cfg.allowedHosts ??= [];
  cfg.allowedOrigins ??= [];
  const auth = new Auth(c.db, cfg);
  c.auth = auth;
  const access = new Access(c.db, auth);
  c.access = access;
  const helpers = (c.helpers ??= new Helpers());
  // (What the icon on its machine may do is part of what the icons are told.)
  helpers.onChange = () => c.changes.emit("workers");
  const views = new Views(c, () => cfg.retentionDays);
  const backups = opts.home ? new Backups(opts.home, undefined, (fn) => c.store.withLock(UPKEEP, fn)) : undefined;
  const updates = opts.home
    ? new Updates(c, releases, {
        home: opts.home,
        ...opts.updates,
        dataOf: (id) => workerSettings.get(id)?.folders?.data,
        doing: (id, made) => views.doing(id, made),
        looks: () => cfg.checkForUpdates !== false,
        backup: async () => (backups!.view().on ? backups!.run() : undefined),
      })
    : undefined;
  helpers.requireAuth = cfg.requireAuth;
  helpers.onApp = (machine, helperId, m) => c.apps.closed(machine, helperId, m);
  helpers.onGone = (machine, helperId, why) => c.apps.helperGone(machine, helperId, why);
  // A profile edited by hand is used as it is; what's wrong with its tool list is said once, at start.
  for (const p of profilesProblems(cfg.profiles)) log.warn(`coordinator.json: ${p}`);
  const msessions = (c.msessions ??= new MSessions(c, helpers));

  // Requests still being handled: closing waits for them (a bundle being made, a database write) before the caller
  // closes the database and removes temp files under them.
  let inflight = 0;
  let idle: (() => void)[] = [];
  // keepAlive: a machine that went away without a word (asleep, another network) is noticed, and its request ends. No limit
  // for a whole request: an upload may take hours. One that stops coming ends in arriving(); the headers have a minute (over
  // HTTPS, no limit). An idle connection stays for a while: with Node's 5 seconds, a client that packs a project between
  // two requests sent the second one on a connection that was just being closed.
  const keepAliveTimeout = 65_000;
  const server = http.createServer({ keepAlive: true, keepAliveInitialDelay: 30_000, keepAliveTimeout, requestTimeout: 0, headersTimeout: 60_000 }, async (req, res) => {
    inflight++;
    try {
      await handle(req, res);
    } finally {
      if (--inflight === 0) for (const f of idle.splice(0)) f();
    }
  });
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    // "GET //" and the like aren't addresses.
    const url = URL.parse(req.url ?? "/", "http://x");
    if (!url) return json(res, 400, { error: "bad address" });
    // A profile address: /mcp/p/<profile> and /v1/p/<profile>/... are /mcp and /v1 with that profile.
    const pa = url.pathname.match(/^\/(mcp|v1)\/p\/([A-Za-z0-9._-]{1,64})(\/.*)?$/);
    const p = pa ? `/${pa[1]}${pa[3] ?? ""}` : url.pathname;
    try {
      if (tlsFiles && !(req.socket as any).encrypted && !auth.inGrace() && !cfg.plainHttp && !PLAIN_OK.test(p)) {
        // HTTPS only: a browser asking for a page is sent there; anything else is told where to go.
        if ((req.method === "GET" || req.method === "HEAD") && (req.headers.accept ?? "").includes("text/html")) {
          res.writeHead(308, { location: httpsUrl(req) + (req.url ?? "/") });
          return res.end();
        }
        return json(res, 400, { error: `this coordinator only accepts HTTPS: use ${httpsUrl(req)}` });
      }
      const binary =
        p === "/api/bundles" ||
        (/^\/api\/releases\/[^/]+\/[^/]+$/.test(p) && req.method === "PUT") ||
        /^\/api\/assets\/blobs\/[0-9a-f]{64}$/.test(p) ||
        (/^\/api\/jobs\/[\w-]+\/(artifacts|picture)$/.test(p) && (req.headers["content-type"] ?? "").startsWith("application/octet-stream"));
      const guard = requestGuard(req, cfg, req.method === "GET" || req.method === "HEAD" || req.method === "DELETE" ? "none" : binary ? "bundle" : "json");
      if (guard) {
        log.warn(`refused ${req.method} ${p} from ${req.socket.remoteAddress}: ${guard.error}`);
        return json(res, guard.status, { error: guard.error });
      }
      const route = routeFor(req.method ?? "GET", p);
      if (!route) return json(res, 404, { error: "not found" });
      const who = auth.resolve(req);
      if (!Auth.ok(who, route.need)) return refuse(res, p, who);
      // With auth off or in the switch-over's grace window, a request without a key counts as the owner. Making keys
      // and join codes and letting machines in then needs the coordinator's own machine: someone else on the
      // network mustn't be the first to take the owner's key. From elsewhere: the owner's key, or the setup link.
      if (route.need === "owner" && who?.kind === "open" && !isLoopback(req.socket.remoteAddress))
        return json(res, 403, { error: `${who.name}: keys, join codes and letting machines in need the owner's key from another machine; use them on the coordinator's own machine (localhost), or sign in with the setup link maison-coordinator prints` });
      // Profiles: what this client gets, from its key, the address it used and its own name. They only narrow.
      const addr = req.socket.remoteAddress ?? "?";
      const ua = String(req.headers["user-agent"] ?? "").slice(0, 200);
      const agentStart = req.method === "POST" && (p === "/api/msessions" || /^\/api\/msessions\/[\w-]+\/continue$/.test(p) || /^\/api\/sessions\/[^/]+\/[^/]+\/[^/]+\/continue$/.test(p));
      // Every request with a key or session gets its profile: a scoped client is scoped on every route.
      const profiled = route.need !== "public";
      const counted = p === "/mcp" || p === "/v1" || p.startsWith("/v1/") || p === "/api/jobs";
      const address = pa?.[2] ?? (p === "/api/jobs" || p === "/api/whoami" ? (url.searchParams.get("profile") ?? undefined) : undefined);
      const profileFor = (client?: string) => applyProfiles(cfg.profiles, { who, address, client, clientProfiles: cfg.clientProfiles });
      let prof: Applied = { names: [], needs: {} };
      if (profiled) {
        try {
          prof = profileFor(clients.nameOf(addr, ua)?.name);
        } catch (e) {
          if (e instanceof ProfileError) return json(res, 404, { error: e.message });
          throw e;
        }
        if (counted && p !== "/mcp" && req.method !== "GET") clients.see({ addr, ua, via: p === "/api/jobs" ? "api" : "v1", who, profile: prof.names });
        // An agent session runs unsandboxed on a person's machine, as them: a profile that keeps its client to
        // sandboxed work, or leaves agents out of its tools, keeps it from starting one.
        if (agentStart && prof.sandbox) return json(res, 403, { error: `this client's profile (${prof.names.join(", ")}) runs everything sandboxed, and agent sessions run unsandboxed on a person's machine` });
        if (agentStart && prof.tools && !prof.tools.has("start_session")) return json(res, 403, { error: `this client's profile (${prof.names.join(", ")}) doesn't include agent sessions (start_session)` });
        const why = profileRefuses(route.tools, prof);
        if (why) return json(res, 403, { error: why });
        // Work that runs as something else defined it can't take the profile's sandbox and timeout: refused instead.
        if (jobsNarrowed(prof) && ((req.method === "POST" && /^\/api\/schedules\/[^/]+\/(run|hook)$/.test(p)) || (req.method === "PUT" && p.startsWith("/api/schedules/"))))
          return json(res, 403, { error: `this client's profile (${prof.names.join(", ")}) narrows the jobs it runs, and a schedule runs its jobs as its definition says` });
      }
      // A long request (waiting for a job, a streamed answer) ends when its key is revoked or its session ends.
      if (who && route.need !== "public") res.on("close", auth.track(who, () => res.destroy()));
      // The two pages that Sessions replaced (links in notes and bookmarks).
      if ((p === "/live" || p === "/session") && (req.method === "GET" || req.method === "HEAD")) return void res.writeHead(302, { location: `/sessions${url.search}` }).end();
      const page = (req.method === "GET" || req.method === "HEAD") && (p === "/" || /^\/(signin|setup|access|settings|sessions)$/.test(p) || p.startsWith("/assets/") || /^\/(jobs|(jobs|groups)\/[\w-]+|machines\/[^/]+)$/.test(p));
      if (!page) for (const [k, v] of Object.entries(API_HEADERS)) res.setHeader(k, v);
      // The dashboard (read-only page) and its assets; same origin, so the API's browser protections still hold.
      if (page) {
        return await serveStatic(req, res, p === "/" ? "index.html" : p === "/access" ? "settings.html" : /^\/(signin|setup|settings|sessions)$/.test(p) ? `${p.slice(1)}.html` : p.startsWith("/assets/") ? p.slice("/assets/".length) : "index.html");
      }

      // ---------- sign-in, keys ----------
      if (p === "/api/session") {
        if (req.method === "POST" && !access.allow("session", req.socket.remoteAddress ?? "?", 20)) return tooMany(res);
        return await sessionRoute(req, res, who);
      }
      if (/^\/api\/(setup|join|pair|login|signin|pairing|logins|signins|join-codes|browsers)(\/|$)/.test(p)) return await accessRoute(req, res, p, who);
      if (p === "/api/whoami")
        return json(res, 200, { name: who!.name, kind: who!.kind, scopes: who!.scopes, requireAuth: cfg.requireAuth, ...(prof.names.length ? { profile: prof.names, ...(prof.tools ? { tools: [...prof.tools] } : {}) } : {}) });
      if (p === "/api/signin-links") {
        const l = auth.createSigninLink(who!);
        return json(res, 201, { url: `${cfg.publicUrl.replace(/\/+$/, "")}/signin#link=${l.secret}`, expiresInSec: l.expiresInSec });
      }
      if (p === "/api/keys" && req.method === "GET") return json(res, 200, { keys: auth.listKeys() });
      if (p === "/api/keys" && req.method === "POST") {
        const b = JSON.parse(await readBody(req, 64 * 1024));
        try {
          const { key, row } = auth.createKey(String(b.name ?? ""), parseScopes(b.scopes ?? ""), typeof b.profile === "string" ? b.profile : undefined);
          return json(res, 201, { ...row, key });
        } catch (e: any) {
          throw new ApiError(400, e.message);
        }
      }
      if (p.startsWith("/api/keys/")) {
        const r = auth.revokeKey(decodeURIComponent(p.slice("/api/keys/".length)));
        return r ? json(res, 200, r) : json(res, 404, { error: "no such key" });
      }
      if (p === "/ws") return json(res, 426, { error: "the worker socket needs a WebSocket upgrade" });
      if (p === "/helper") return json(res, 426, { error: "the helper socket needs a WebSocket upgrade" });
      if (p === "/api/helpers") return json(res, 200, helpers.view());
      // Agent sessions: the list, and one session's messages read on request by its machine's helper.
      if (p === "/api/sessions" && req.method === "GET") {
        const q = (k: string) => url.searchParams.get(k) ?? undefined;
        return json(res, 200, { sessions: helpers.sessions({ agent: q("agent"), machine: q("machine"), state: q("state") }, actorOf(who)), helpers: helpers.view().helpers.map((h) => ({ machine: h.machine, user: h.user, agentSessions: h.features.find((f) => f.name === "agentSessions") ?? null })) });
      }
      // Managed sessions: started here, run by a machine's helper.
      if (p.startsWith("/api/msessions") || /^\/api\/sessions\/[^/]+\/[^/]+\/[^/]+\/continue$/.test(p)) {
        const q = (k: string) => url.searchParams.get(k) ?? undefined;
        const body = async () => JSON.parse((await readBody(req, 1 << 20)) || "{}");
        if (p === "/api/msessions/options") return json(res, 200, msessions.options());
        if (p === "/api/msessions/check") return json(res, 200, await msessions.check());
        const rm = p.match(/^\/api\/msessions\/(ms-[0-9a-f]{10})\/continue$/);
        if (rm) {
          const b = await body();
          if (!String(b.prompt ?? "").trim()) throw new ApiError(400, "a prompt is needed");
          const r = await msessions.resume(rm[1], String(b.prompt), b.budget, actorOf(who));
          return json(res, 201, { session: r.state, machine: r.machine });
        }
        if (p === "/api/msessions" && req.method === "GET") return json(res, 200, { sessions: msessions.list({ machine: q("machine"), agent: q("agent"), live: q("live") === "1" }, actorOf(who)), ...msessions.options() });
        if (p === "/api/msessions" && req.method === "POST") {
          const b = await body();
          const r = await msessions.start({ agent: b.agent, prompt: String(b.prompt ?? ""), path: b.path, bundleId: b.bundleId, machine: b.machine || undefined, model: b.model, budget: b.budget, chain: b.chain }, actorOf(who));
          return json(res, 201, { session: r.state, machine: r.machine });
        }
        const cm = p.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/([^/]+)\/continue$/);
        if (cm) {
          const b = await body();
          const r = await msessions.continue(decodeURIComponent(cm[1]), decodeURIComponent(cm[2]) as "claude", decodeURIComponent(cm[3]), String(b.prompt ?? ""), { budget: b.budget, path: b.path }, actorOf(who));
          return json(res, 201, { session: r.state, machine: r.machine });
        }
        const mm = p.match(/^\/api\/msessions\/(ms-[0-9a-f]{10})(?:\/(send|approve|stop|interrupt|diff))?$/);
        if (mm && !mm[2]) {
          const after = Number(q("after") ?? -1);
          const v = await msessions.events(mm[1], Number.isFinite(after) ? after : -1, Math.min(30_000, Number(q("wait") ?? 0) * 1000 || 0), actorOf(who));
          return json(res, 200, v);
        }
        if (mm && mm[2] === "diff") return json(res, 200, await msessions.act(mm[1], "msession.diff", undefined, actorOf(who)));
        if (mm && req.method === "POST") {
          const b = await body();
          const by = `${who!.name} (${who!.kind})`;
          if (mm[2] === "send" && !String(b.text ?? "").trim()) throw new ApiError(400, "text is needed");
          const r = await msessions.act(mm[1], `msession.${mm[2]}` as "msession.send", mm[2] === "send" ? { text: String(b.text) } : mm[2] === "approve" ? { approvalId: String(b.approvalId ?? ""), allow: !!b.allow } : undefined, actorOf(who));
          if (mm[2] === "approve") log.info(`managed session ${mm[1]}: approval ${b.approvalId} ${b.allow ? "allowed" : "denied"} by ${by}`);
          return json(res, 200, r);
        }
      }
      const sm = p.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/([^/]+)$/);
      if (sm && req.method === "GET") {
        const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
        const r = await helpers.readSession(decodeURIComponent(sm[1]), decodeURIComponent(sm[2]), decodeURIComponent(sm[3]), after);
        return r.ok ? json(res, 200, { session: r.session, messages: r.messages ?? [], next: r.next ?? after }) : json(res, 404, { error: r.error });
      }
      if (p === "/api/schedules" || p.startsWith("/api/schedules/")) {
        const sch = c.schedules!;
        if (p === "/api/schedules") return json(res, 200, { schedules: sch.list().map((s) => scheduleView(sch, s)) });
        if (p === "/api/schedules/digest") return json(res, 200, { digest: sch.digest(Number(url.searchParams.get("hours") ?? 24) || 24) });
        const [, name, sub] = p.match(/^\/api\/schedules\/([^/]+)(?:\/(runs|run|hook))?$/)!;
        try {
          if (sub === "runs") {
            if (!sch.get(name)) return json(res, 404, { error: `no schedule ${name}` });
            return json(res, 200, { runs: sch.runs(name, Math.min(500, Number(url.searchParams.get("limit") ?? 50) || 50)).map((r) => sch.runView(r)) });
          }
          if (sub === "run" || sub === "hook") return json(res, 200, await sch.fire(name, sub === "hook" ? "webhook" : `run by ${who!.name}`));
          if (req.method === "GET") {
            const s = sch.get(name);
            return s ? json(res, 200, { ...scheduleView(sch, s), runs: sch.runs(name, 20).map((r) => sch.runView(r)) }) : json(res, 404, { error: `no schedule ${name}` });
          }
          if (req.method === "DELETE") return sch.remove(name) ? json(res, 200, { removed: name }) : json(res, 404, { error: `no schedule ${name}` });
          const b = JSON.parse((await readBody(req, 256 * 1024)) || "{}");
          const def = sch.put({ ...b, name }, `${who!.name} (${who!.kind})`, isOwner(who));
          return json(res, 200, scheduleView(sch, sch.get(def.name)!));
        } catch (e) {
          if (e instanceof ScheduleError) return json(res, e.status, { error: e.message });
          throw e;
        }
      }
      if (p === "/api/releases" || p.startsWith("/api/releases/")) {
        try {
          if (p === "/api/releases") {
            const own = buildInfo().commit;
            return json(res, 200, { releases: releases.list(), coordinator: { version: buildInfo().version, commit: own } });
          }
          const [id, file] = p.slice("/api/releases/".length).split("/").map(decodeURIComponent);
          if (!RELEASE_ID.test(id!)) return json(res, 404, { error: `no release ${id}. Run maison update list to see them.` });
          if (req.method === "DELETE") {
            if (!releases.remove(id!)) return json(res, 404, { error: `no release ${id}. Run maison update list to see them.` });
            log.info(`release ${id} removed by ${who?.name ?? "?"}`);
            return json(res, 200, { removed: id });
          }
          if (req.method === "PUT") {
            const r = releases.put(id!, file!, await readRaw(req, 200 * 1024 * 1024));
            log.info(`release ${id}: ${file} stored by ${who?.name ?? "?"}${r.complete ? " (complete)" : ""}`);
            return json(res, 200, r);
          }
          const f = releases.file(id!, file!);
          if (!f) return json(res, 404, { error: `release ${id} has no ${file}` });
          const size = fs.statSync(f).size;
          res.writeHead(200, { "content-type": file!.endsWith(".json") ? "application/json" : file!.endsWith(".sha256") ? "text/plain; charset=utf-8" : "application/octet-stream", "content-length": size, "cache-control": "no-store" });
          if (req.method === "HEAD") return res.end();
          await pipeline(fs.createReadStream(f), res);
          return;
        } catch (e) {
          if (e instanceof ReleaseError) return json(res, e.status, { error: e.message });
          throw e;
        }
      }

      if (p === "/api/secrets" || p.startsWith("/api/secrets/")) {
        const sec = c.secrets;
        if (!sec) return json(res, 404, { error: "this coordinator was started without its config folder, so it keeps no secrets" });
        const keys = auth.listKeys();
        const named = (s: ReturnType<typeof sec.list>[number]) => ({ ...s, keys: s.keys.map((id) => keys.find((k) => k.id === id && !k.revokedAt)?.name ?? `${id} (revoked)`) });
        if (p === "/api/secrets") return json(res, 200, { secrets: sec.list().map(named) });
        const name = decodeURIComponent(p.slice("/api/secrets/".length));
        const by = `${who!.name} (${who!.kind})`;
        const find = () => sec.list().map(named).find((s) => s.name === name);
        const before = find();
        const bindings = (s: typeof before) => (s ? { repos: s.repos, plugins: s.plugins, workers: s.workers, keys: s.keys } : undefined);
        try {
          if (req.method === "DELETE") {
            if (!sec.remove(name)) return json(res, 404, { error: `no secret ${name}. Run maison secrets list to see them.` });
            settings?.recordSecret(name, bindings(before), undefined, by);
            return json(res, 200, { removed: name });
          }
          const b = JSON.parse((await readBody(req, 128 * 1024)) || "{}");
          // Kept by id: a key made later under the same name isn't the one the owner meant.
          const ids = Array.isArray(b.keys)
            ? b.keys.map((n: unknown) => {
                const k = keys.find((k) => (k.name === n || k.id === n) && !k.revokedAt);
                if (!k) throw new SecretError(400, `no key named ${n}: maison keys list shows them`);
                return k.id;
              })
            : b.keys;
          sec.set(name, { value: b.value, repos: b.repos, plugins: b.plugins, workers: b.workers, keys: ids }, by, isOwner(who));
          const after = find();
          settings?.recordSecret(name, bindings(before), { ...bindings(after), ...(typeof b.value === "string" ? { value: "(changed)" } : {}) }, by);
          return json(res, 200, after);
        } catch (e) {
          if (e instanceof SecretError) return json(res, e.status, { error: e.message });
          throw e;
        }
      }
      if (p === "/api/updates") {
        if (!updates) return json(res, 404, { error: "this coordinator was started without its data folder, so it can't update the machines" });
        try {
          if (req.method === "POST") {
            const b = JSON.parse((await readBody(req, 4096)) || "{}");
            const by = `${who!.name} (${who!.kind})`;
            if (b.do === "start") await updates.start(by);
            else if (b.do === "check") await updates.look();
            else if (b.do === "back") updates.back(by);
            else if (b.do === "stop") updates.stop();
            else if (b.do === "resume") updates.resume();
            else if (b.do === "retry") updates.retry();
            else if (b.do === "skip" && typeof b.machine === "string") updates.skip(b.machine);
            else if (b.do === "restart-extras" && typeof b.machine === "string") await updates.restartExtras(b.machine);
            else return json(res, 400, { error: "do is check, start, stop, resume, retry, back, or skip or restart-extras with a machine" });
            if (b.do !== "check") log.info(`update: ${b.do}${b.machine ? ` ${b.machine}` : ""} by ${by}`);
          }
          return json(res, 200, updates.view());
        } catch (e) {
          if (e instanceof UpdateError) return json(res, e.status, { error: e.message });
          throw e;
        }
      }
      if (p === "/api/backups" || p === "/api/backups/run") {
        if (!backups) return json(res, 404, { error: "this coordinator was started without its data folder, so it can't back itself up" });
        try {
          if (p === "/api/backups/run") {
            if (!backups.view().ready) return json(res, 409, { error: "Set up the nightly backup first." });
            void backups.run();
          } else if (req.method === "PUT") {
            backups.set(JSON.parse((await readBody(req, 64 * 1024)) || "{}"), isOwner(who));
            log.info(`nightly backup changed by ${who!.name} (${who!.kind})`);
          }
          return json(res, 200, backups.view());
        } catch (e) {
          if (e instanceof BackupError) return json(res, e.status, { error: e.message });
          throw e;
        }
      }
      if (p === "/api/clients") return json(res, 200, { clients: clients.list(), profiles: cfg.profiles ?? {}, clientProfiles: cfg.clientProfiles ?? {} });
      if (p.startsWith("/api/settings")) {
        if (!settings) return json(res, 404, { error: "this coordinator was started without its config file, so settings can't be changed here" });
        const by = `${who!.name} (${who!.kind})`;
        const origin = String(req.headers["user-agent"] ?? "").slice(0, 120);
        try {
          if (p === "/api/settings" && req.method === "GET")
            return json(res, 200, { coordinator: settings.coordinator(), pluginRequests: [...c.pluginRequests.values()].filter((r) => !(c.options.approvedPlugins ?? []).some((a) => a.repo === r.repo && a.plugin === r.plugin && a.hash === r.hash)).reverse(), workers: [...c.workers.keys()].sort().map((id) => ({ workerId: id, online: c.workers.get(id)?.status === "online" && !!c.workers.get(id)?.ws, ...settings.worker(id) })) });
          if (p === "/api/settings/history" && req.method === "GET") return json(res, 200, { history: settings.history({ limit: Math.min(500, Number(url.searchParams.get("limit")) || 100) }) });
          const um = p.match(/^\/api\/settings\/history\/(\d+)\/undo$/);
          if (um && req.method === "POST") return json(res, 200, settings.undo(Number(um[1]), by, origin, isOwner(who)));
          if (req.method === "PUT") {
            const b = JSON.parse((await readBody(req, 1024 * 1024)) || "{}");
            if (typeof b.key !== "string" || !("value" in b)) return json(res, 400, { error: 'send {"key": ..., "value": ...} (value null puts the default back)' });
            if (p === "/api/settings/coordinator") return json(res, 200, settings.setCoordinator(b.key, b.value, by, origin, isOwner(who), b.was));
            const wm = p.match(/^\/api\/settings\/workers\/([^/]+)$/);
            if (wm) {
              const id = decodeURIComponent(wm[1]);
              if (!c.workers.has(id)) return json(res, 404, { error: `no worker ${id}` });
              return json(res, 200, settings.setWorker(id, b.key, b.value, by, origin, isOwner(who), b.was));
            }
          }
          return json(res, 404, { error: "no such settings route" });
        } catch (e) {
          if (e instanceof SettingsError) return json(res, e.status, { error: e.message });
          throw e;
        }
      }
      {
        // A machine's own worker set to normal, on request only or paused (from its desktop indicator). Only when
        // that machine's helper allows it (features.workerMode): the signed-in user there agreed; the change goes
        // through the settings history like one made on the dashboard.
        const mm = p.match(/^\/api\/machines\/([^/]+)\/mode$/);
        if (mm) {
          const machine = decodeURIComponent(mm[1]);
          const b = JSON.parse((await readBody(req, 4096)) || "{}");
          const placement = ({ normal: null, "on-request": "on-request", paused: "paused" } as Record<string, string | null>)[b.mode];
          if (placement === undefined) return json(res, 400, { error: 'send {"mode": "normal" | "on-request" | "paused"}' });
          if (!c.workers.has(machine)) return json(res, 404, { error: `no worker ${machine}` });
          if (helpers.whyUnavailable(machine, "workerMode")) return json(res, 409, { error: `${machine} wasn't changed: its icon isn't allowed to. Change it on the dashboard, under Settings, or turn on "Pause from the icon" in Maison on that computer, under Extras.` });
          if (!settings) return json(res, 409, { error: "this coordinator was started without its config file, so settings can't be changed here" });
          const r = settings.setWorker(machine, "placement", placement, `${who?.name ?? "anyone"} (indicator)`, `helper on ${machine}`);
          // Placement is decided here, so it takes effect now; the worker registers with the same value once no job
          // runs on it (someone who needs their machine shouldn't wait for a long job to end).
          const lw = c.workers.get(machine)!;
          lw.info.placement = (placement ?? undefined) as typeof lw.info.placement;
          c.changes.emit("workers");
          c.schedule();
          return json(res, 200, { ok: true, machine, mode: b.mode, ...r });
        }
        const hm = p.match(/^\/api\/helpers\/([^/]+)\/services\/([^/]+)\/(start|stop|status)$/);
        if (hm) {
          const r = await helpers.request(decodeURIComponent(hm[1]), `service.${hm[3]}` as "service.start", decodeURIComponent(hm[2]));
          return json(res, r.ok ? 200 : 409, r);
        }
      }

      if (p === "/api/ca") return tlsFiles ? json(res, 200, { ca: tlsFiles.ca, pin: tlsFiles.pin, names: tlsFiles.names }) : json(res, 404, { error: "this coordinator has no certificate of its own (tls is off)" });
      if (p === "/healthz") {
        // With keys required, anonymous callers learn only that it answers; any valid key (or the grace window,
        // or auth off) sees the rest. The pin is public anyway (/api/ca).
        // Over plain http a TLS-only coordinator also says so, so mDNS discovery uses https: the rest of its
        // API refuses plain http (the same test as the refusal's), and the pin is public anyway.
        const httpsOnly = tlsFiles && !(req.socket as any).encrypted && !auth.inGrace() && !cfg.plainHttp ? { https: true } : {};
        if (!who) return json(res, 200, { ok: true, ...httpsOnly });
        return json(res, 200, {
          ok: true,
          ...httpsOnly,
          name: "maison",
          version: buildInfo().version,
          requireAuth: cfg.requireAuth,
          commit: buildInfo().commit,
          tls: !!tlsFiles,
          ...(tlsFiles ? { pin: tlsFiles.pin } : {}),
          ...(auth.graceUntil ? { graceUntil: new Date(auth.graceUntil).toISOString() } : {}),
          publicUrl: cfg.publicUrl,
          workersOnline: [...c.workers.values()].filter((w) => w.status === "online").length,
          // A full disk or a locked or damaged database that its background tasks keep running into.
          ...(c.storageProblem() ? { problem: c.storageProblem() } : {}),
        });
      }

      // ---------- OpenAI-compatible gateway to the workers' local model servers ----------
      if (p === "/v1" || p.startsWith("/v1/")) {
        const oai = (status: number, body: unknown, headers: Record<string, string> = {}) => {
          res.writeHead(status, { "content-type": "application/json", ...headers });
          res.end(JSON.stringify(body));
        };
        try {
          // Anthropic's API (Claude Code) answers errors in its own shape.
          const anthropic = p === "/v1/messages" || p.startsWith("/v1/messages/");
          const jsonBody = async (): Promise<any> => {
            try {
              return JSON.parse(await readBody(req, 16 * 1024 * 1024));
            } catch {
              throw new GatewayError(400, "The request body is not valid JSON.", "invalid_json");
            }
          };
          const offered = (id: string) => offeredModel(prof, id, [...c.models.targets(), ...c.models.targets("embeddings")]);
          // A profile that names models: a request for another is "not found"; one without a model gets the first offered.
          const forProfile = async (embeddings = false): Promise<any> => {
            const b = await jsonBody();
            if (!prof.models || !b || typeof b !== "object") return b;
            const all = embeddings ? c.gateway.embeddingModels() : c.gateway.models();
            if (b.model === undefined) {
              const first = all.find((m) => offered(m.id));
              if (!first) throw new GatewayError(404, "None of the models offered to this client is loaded.", "model_not_found");
              b.model = first.id;
              return b;
            }
            const m = all.find((x) => x.id === b.model || x.name === b.model);
            // Only a name is a model to the gateway; anything else is no model named.
            if (typeof b.model !== "string" || !offered(m?.id ?? b.model)) throw new GatewayError(404, `The model '${b.model}' does not exist or is not offered to this client.`, "model_not_found");
            return b;
          };
          try {
            if (p === "/v1/models" && req.method === "GET") return oai(200, { object: "list", data: [...c.gateway.models(), ...c.gateway.embeddingModels()].filter((m) => offered(m.id)) });
            if ((p === "/v1/chat/completions" || p === "/v1/completions") && req.method === "POST") return await c.gateway.proxy(p.slice(3) as "/chat/completions", await forProfile(), req, res);
            if (p === "/v1/embeddings" && req.method === "POST") return await c.gateway.embeddings(await forProfile(true), req, res);
            if (p === "/v1/responses" && req.method === "POST") return await c.gateway.responsesApi(await forProfile(), req, res);
            const rm = p.match(/^\/v1\/responses\/([\w-]{1,100})$/);
            if (rm && (req.method === "GET" || req.method === "DELETE")) {
              const s = c.gateway.responses.get(rm[1]);
              if (!s) return oai(404, oaiError(`Response with id '${rm[1]}' not found.`, "invalid_request_error", "not_found"));
              if (req.method === "DELETE") {
                c.gateway.responses.delete(rm[1]);
                return oai(200, { id: rm[1], object: "response", deleted: true });
              }
              return oai(200, s.response);
            }
            if (p === "/v1/messages" && req.method === "POST") return await c.gateway.messagesApi(await forProfile(), req, res);
            if (p === "/v1/messages/count_tokens" && req.method === "POST") return oai(200, { input_tokens: countTokens(await jsonBody()) });
            if (p === "/v1/images/generations" && req.method === "POST") {
              // An image job: the profile must be allowed to run jobs too, not only to ask models.
              if (!Auth.ok(who, "submit")) throw new GatewayError(403, "this client may ask models but not run jobs (scope submit), which image generation is", "forbidden");
              const why = profileRefuses([...SUBMITS, "generate_image"], prof);
              if (why) throw new GatewayError(403, why, "forbidden");
              const ac = new AbortController();
              res.on("close", () => !res.writableFinished && ac.abort());
              return oai(200, await generateImages(c, await jsonBody(), { publicUrl: cfg.publicUrl, signal: ac.signal, origin: originOf(req), by: actorOf(who), shape: (input) => applyToJob(prof, input, c.options.defaultTimeoutSec) }));
            }
            throw new GatewayError(404, `Maison's gateway serves GET /v1/models and POST /v1/chat/completions, /v1/completions, /v1/embeddings, /v1/responses, /v1/messages and /v1/images/generations, not ${req.method} ${p}.`, "unknown_url");
          } catch (e) {
            if (e instanceof GatewayError && anthropic) {
              if (res.headersSent) return res.end();
              return oai(e.status, anthropicError(e.status, e.message), e.retryAfterSec ? { "retry-after": String(e.retryAfterSec) } : {});
            }
            throw e;
          }
        } catch (e) {
          if (e instanceof GatewayError) {
            if (res.headersSent) return res.end();
            return oai(e.status, e.body(), e.retryAfterSec ? { "retry-after": String(e.retryAfterSec) } : {});
          }
          throw e;
        }
      }

      // ---------- MCP (Streamable HTTP, stateless) ----------
      if (p === "/mcp") {
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST", "content-type": "application/json" });
          return res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)" }, id: null }));
        }
        const body = JSON.parse(await readBody(req));
        // The client says its name when it starts; the HTTP transport is stateless, so remember it for its next calls.
        if (body?.method === "initialize" && body.params?.clientInfo) {
          clients.remember(addr, ua, body.params.clientInfo);
          try {
            prof = profileFor(clients.nameOf(addr, ua)?.name);
          } catch (e) {
            if (e instanceof ProfileError) return json(res, 404, { error: e.message });
            throw e;
          }
        }
        clients.see({ addr, ua, via: "mcp", who, profile: prof.names });
        const mcp = createMcpServer(c, cfg.publicUrl, who!.scopes, prof, originOf(req), actorOf(who));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => {
          transport.close().catch(() => {});
          mcp.close().catch(() => {});
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      // ---------- bundle download (workers) ----------
      // A worker's POST /fetch {haves}: one bundle with just the commits it lacks.
      let m = p.match(/^\/api\/bundles\/([0-9a-f]{8,64})\/fetch$/);
      if (m && req.method === "POST") {
        const b = c.getBundle(m[1]);
        if (!b) return json(res, 404, { error: "no such bundle" });
        const haves: string[] = JSON.parse((await readBody(req, 1 << 20)) || "{}").haves ?? [];
        if (!Array.isArray(haves) || haves.some((h) => typeof h !== "string" || !/^[0-9a-f]{40,64}$/.test(h))) throw new ApiError(400, "haves must be commit shas");
        const out = path.join(bundlesDir, `.out-${crypto.randomBytes(6).toString("hex")}`);
        try {
          const made = await c.store.makeBundle(b.repo_name, b.head_sha, haves, out);
          if (!made) {
            res.writeHead(204, { "x-maison-ref": "" });
            return res.end();
          }
          // Opened here, not lazily by createReadStream: when the worker hangs up first, pipeline rejects before a
          // lazy open has run, the finally below deletes the file, and the open then fails with nobody listening
          // (an uncaught ENOENT, seen on Windows when a job is cancelled during its download).
          const fh = await fs.promises.open(out, "r");
          try {
            const st = await fh.stat();
            // The worker hung up while the bundle was being made: nobody to send it to.
            if (res.destroyed) return;
            res.writeHead(200, { "content-type": "application/octet-stream", "content-length": st.size, "x-maison-ref": made.ref, "x-maison-excluded": String(made.excluded) });
            await pipeline(fh.createReadStream({ autoClose: false }), res).catch((e) => {
              // A hang-up during the download is the worker's business (it retries), not an internal error.
              if (!res.destroyed) throw e;
            });
          } finally {
            await fh.close();
          }
        } finally {
          fs.rmSync(out, { force: true });
        }
        return;
      }


      if (p === "/api/bundles" && req.method === "POST") return await uploadBundle(req, res, url, who);

      m = p.match(/^\/api\/repos\/([^/]+)\/heads$/);
      if (m && req.method === "GET") return json(res, 200, { heads: await c.repoHeads(sanitizeRepoName(decodeURIComponent(m[1]))) });

      // "I'm about to push X": if the coordinator already has the commit (e.g. an ancestor of an earlier push), no upload.
      m = p.match(/^\/api\/repos\/([^/]+)\/refs$/);
      if (m && req.method === "POST") {
        const repo = sanitizeRepoName(decodeURIComponent(m[1]));
        const head = String(JSON.parse(await readBody(req)).head ?? "").toLowerCase();
        if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) throw new ApiError(400, "head must be a full commit sha");
        const row = await c.registerHead(repo, head, pusherOf(who));
        if (!row) return json(res, 404, { error: "commit not on coordinator; upload a bundle" });
        return json(res, 200, { bundleId: row.id, repoName: repo, headSha: head, size: 0 });
      }

      if (p === "/api/status" && req.method === "GET") {
        const s = c.status();
        return json(res, 200, { ...s, helpers: helpers.view(), coordinator: { ...s.coordinator, url: cfg.publicUrl, host: os.hostname().replace(/\.local$/, "").split(".")[0] } });
      }

      if (p.startsWith("/git/")) return await serveGit(req, res, p, cfg.gitRepos ?? {});

      if (p === "/api/workers" && req.method === "GET")
        return json(res, 200, c.listWorkers({ onlineOnly: url.searchParams.get("all") !== "1" }));

      // What the dashboard's pages show (views.ts).
      if (p === "/api/home" && req.method === "GET") return json(res, 200, { ...views.home(), host: os.hostname().split(".")[0], ...(backups ? { backup: backups.brief() } : {}), ...(updates?.brief() ? { update: updates.brief() } : {}), ...(updates?.extrasBehind().length ? { extras: updates.extrasBehind() } : {}) });
      if (p === "/api/entries" && req.method === "GET") return json(res, 200, views.jobs(url.searchParams));
      m = p.match(/^\/api\/machines\/([^/]+)$/);
      if (m && req.method === "GET") {
        const v = views.machine(decodeURIComponent(m[1]));
        return v ? json(res, 200, v) : json(res, 404, { error: "no such machine" });
      }

      if (p === "/api/plugins" && req.method === "GET") return json(res, 200, c.pluginsView());
      if (p === "/api/recipes" && req.method === "GET") return json(res, 410, { error: "The pool has a newer Maison, in which recipes are called plugins. Update Maison on this computer, then restart the AI app or terminal." });
      if (p === "/api/agents" && req.method === "GET") return json(res, 200, agentOffers(c));

      m = p.match(/^\/api\/workers\/([^/]+)\/rescan$/);
      if (m && req.method === "POST") {
        const r = await c.rescan(decodeURIComponent(m[1]));
        return json(res, r.ok ? 200 : 409, r);
      }

      m = p.match(/^\/api\/workers\/([^/]+)\/rebench$/);
      if (m && req.method === "POST") {
        const r = await c.rebench(decodeURIComponent(m[1]));
        return json(res, r.ok ? 200 : 409, r);
      }

      m = p.match(/^\/api\/workers\/([^/]+)$/);
      if (m && req.method === "GET") {
        // One worker's state (a worker's own key may read it: container-update.sh checks the version came up).
        const w = c.listWorkers().find((x: any) => x.workerId === decodeURIComponent(m![1]));
        return w ? json(res, 200, w) : json(res, 404, { error: "no such worker" });
      }
      if (m && req.method === "DELETE") {
        const r = c.forgetWorker(decodeURIComponent(m[1]));
        return json(res, r.ok ? 200 : 409, r);
      }

      if (p === "/api/jobs" && req.method === "GET") return json(res, 200, c.listJobs(Math.max(1, Math.min(1000, Number(url.searchParams.get("limit")) || 20))));

      if (p === "/api/jobs" && req.method === "POST") {
        let input = SubmitInput.parse(JSON.parse(await readBody(req)));
        const no = pluginsOnly(prof, input);
        if (no) return json(res, 403, { error: no });
        try {
          input = applyToJob(prof, input, c.options.defaultTimeoutSec);
        } catch (e) {
          if (e instanceof ProfileError) throw new ApiError(400, e.message);
          throw e;
        }
        input = await withRepoItems(c, input);
        return json(res, input.dryRun ? 200 : 201, submitOrRefuse(c, input, originOf(req), actorOf(who)));
      }

      if (p === "/api/bisects" && req.method === "POST") {
        const input = BisectInput.parse(JSON.parse(await readBody(req)));
        const no = pluginsOnly(prof, {});
        if (no) return json(res, 403, { error: no });
        const narrow = (i: SubmitInput) => {
          try {
            return applyToJob(prof, i, c.options.defaultTimeoutSec);
          } catch (e) {
            throw e instanceof ProfileError ? new ApiError(400, e.message) : e;
          }
        };
        return json(res, 201, groupView(c, await c.bisects.start(input, { by: actorOf(who), origin: originOf(req), narrow })));
      }

      if (p === "/api/apps" && req.method === "POST") {
        const no = pluginsOnly(prof, {}) ?? (jobsNarrowed(prof) ? `this client's profile (${prof.names.join(", ")}) limits what jobs may do, and an app runs as the machine's user` : undefined);
        if (no) return json(res, 403, { error: no });
        const id = await c.apps.open(AppInput.parse(JSON.parse(await readBody(req))), { by: actorOf(who), origin: originOf(req) });
        await c.apps.wait(id, waitMs(url));
        return json(res, 201, groupView(c, id));
      }
      m = p.match(/^\/api\/apps\/(g-[0-9a-f]+)(?:\/(do|close|pictures\/([^/]+)))?$/);
      if (m) {
        const id = m[1];
        if (m[3]) {
          const f = c.apps.pictureFile(id, decodeURIComponent(m[3]));
          if (!f) return json(res, 404, { error: "no such picture (they're kept as long as other results)" });
          res.writeHead(200, { ...API_HEADERS, "content-type": "image/png", "content-length": fs.statSync(f).size, "cache-control": "private, max-age=3600" });
          return void (await pipeline(fs.createReadStream(f), res));
        }
        if (m[2] === "do") {
          const b = z.object({ steps: z.array(z.string().max(5000)), on: z.array(z.string().max(64)).optional() }).strict().parse(JSON.parse(await readBody(req)));
          c.apps.steps(id, b.steps, b.on);
        } else if (m[2] === "close") await c.apps.close(id);
        await c.apps.wait(id, waitMs(url));
        const g = groupView(c, id);
        return g && (g as { kind?: string }).kind === "app" ? json(res, 200, g) : json(res, 404, { error: `${id} isn't an app that was opened` });
      }
      // The machine's worker holds the job of an open app; the machine's helper, and no one else, sends its pictures.
      m = p.match(/^\/api\/jobs\/(j-[0-9a-f]+)\/(app|picture)$/);
      if (m) {
        const j = c.getJob(m[1]);
        if (!j?.app) return json(res, 404, { error: `${m[1]} isn't an open app` });
        if (m[2] === "app") {
          const notMine = auth.claim(who, "worker", j.workerId ?? "", false);
          if (notMine) return json(res, 403, { error: notMine });
          return json(res, 200, j.status === "running" ? await c.apps.hold(j.id, 25_000) : { status: "cancelled", why: "the job is over" });
        }
        const helper = c.apps.helperOf(j.id);
        if (!helper) return json(res, 409, { error: "the app isn't open any more" });
        const notMine = auth.claim(who, "helper", helper, false);
        if (notMine) return json(res, 403, { error: notMine });
        const n = Number(url.searchParams.get("n"));
        if (!Number.isInteger(n) || n < 1) return json(res, 400, { error: "n: the picture's number" });
        await c.apps.picture(j.id, n, url.searchParams.get("full") === "1", await readRaw(req, c.apps.maxPictureBytes));
        return json(res, 200, { ok: true });
      }

      m = p.match(/^\/api\/groups\/(g-[0-9a-f]+)\/cancel$/);
      if (m && req.method === "POST") {
        const r = c.cancelGroup(m[1]);
        return json(res, r.ok ? 200 : 404, r);
      }

      if (p.startsWith("/api/assets/")) return await assetsRoute(req, res, p, who, prof);

      m = p.match(/^\/api\/groups\/(g-[0-9a-f]+)$/);
      if (m && req.method === "GET") {
        const sec = Math.max(0, Math.min(MAX_WAIT_SEC, Number(url.searchParams.get("wait") ?? 0) || 0));
        // A flow gets new steps as it goes: wait for its next change instead.
        if (c.flows.isFlow(m[1])) await c.flows.wait(m[1], sec * 1000);
        else await c.waitForGroup(m[1], sec * 1000);
        const g = groupView(c, m[1]) as { jobs: any[]; text?: string } | undefined;
        if (!g) return json(res, 404, { error: "no such group" });
        if (url.searchParams.get("page") !== "1") return json(res, 200, g);
        // The page asks every 2 seconds: of each piece only what it draws (static/split.js).
        const jobs = g.jobs.map((j) => ({ jobId: j.jobId, status: j.status, os: j.os, worker: j.worker, durationSec: j.durationSec, runningForSec: j.runningForSec, frames: j.frames, shard: j.shard && { index: j.shard.index, label: j.shard.label }, artifacts: j.artifacts && { status: j.artifacts.status } }));
        return json(res, 200, { ...g, jobs, text: (g as { kind?: string }).kind === "bisect" ? g.text : undefined, page: views.group(m[1]) });
      }

      // The whole split job again, as it was asked for.
      m = p.match(/^\/api\/groups\/(g-[0-9a-f]+)\/again$/);
      if (m && req.method === "POST") {
        const was = c.splitOf(m[1]);
        if (!c.groupJobs(m[1]).length) return json(res, 404, { error: "no such group" });
        if (!was) return json(res, 409, { error: "this one can't be started again from here: start it where you started it before" });
        if (jobsNarrowed(prof)) return json(res, 403, { error: `this client's profile (${prof.names.join(", ")}) limits what jobs may do, so submit it again instead` });
        const no = pluginsOnly(prof, was.params);
        if (no) return json(res, 403, { error: no });
        const r = c.submitWork({ ...was.params, origin: originOf(req), by: actorOf(who) }, was.what, { keepGoing: was.keepGoing, ...(was.valueName ? { valueName: was.valueName } : {}) });
        return json(res, 201, { groupId: r.groupId });
      }

      m = p.match(/^\/api\/(?:jobs|groups)\/([jg]-[0-9a-f]+)\/zip$/);
      if (m && req.method === "GET") return await zipRoute(res, m[1]);

      m = p.match(/^\/api\/jobs\/(j-[0-9a-f]+)\/artifacts(\/archive|\/file)?$/);
      if (m) return await artifactsRoute(req, res, url, m[1], m[2], who);

      // A running piece on a tool the machine's helper provides asks that helper for a picture of a program.
      m = p.match(/^\/api\/jobs\/(j-[0-9a-f]+)\/screenshot$/);
      if (m && req.method === "POST") {
        const j = c.getJob(m[1]);
        if (!j) return json(res, 404, { error: `no job ${m[1]}` });
        const tool = j.plugin ? c.defs.tools.get(c.pluginOf(j.plugin)?.tool ?? "") : undefined;
        if (j.status !== "running" || !j.workerId || !tool?.helper) return json(res, 409, { error: `${m[1]} is not a running job on a tool its machine's helper provides` });
        if (!helpers) return json(res, 409, { error: "no per-user helpers on this coordinator" });
        // Only the job's own worker asks for it: another's key would have that machine's helper run a program.
        const notMine = auth.claim(who, "worker", j.workerId, false);
        if (notMine) return json(res, 403, { error: notMine });
        const b = JSON.parse((await readBody(req, 64 * 1024)) || "{}");
        const manifest = j.source.kind === "assets" ? j.source.manifest : undefined;
        const r = await helpers.screenshot(j.workerId, { program: String(b.program ?? ""), args: Array.isArray(b.args) ? b.args.map(String).slice(0, 64) : [], ...(manifest ? { manifest } : {}), settleMs: Number(b.settleMs) || 0 }, Math.max(30, j.timeoutSec ?? 600) * 1000);
        return json(res, 200, r.ok ? { ok: true, png: r.text } : { ok: false, error: r.error });
      }

      m = p.match(/^\/api\/jobs\/([\w-]+)(\/logs|\/cancel|\/again)?$/);
      if (m) {
        const id = m[1];
        if (!m[2] && req.method === "GET") {
          await c.waitForJob(id, Math.max(0, Math.min(MAX_WAIT_SEC, Number(url.searchParams.get("wait") ?? 0) || 0)) * 1000);
          const j = c.getJob(id);
          return j ? json(res, 200, { ...jobView(c, j), ...(url.searchParams.get("page") === "1" ? { page: views.job(id) } : {}) }) : json(res, 404, { error: "no such job" });
        }
        if (m[2] === "/logs" && req.method === "GET") {
          const j = c.getJob(id);
          if (!j) return json(res, 404, { error: "no such job" });
          // The whole log as a text file (the job page's "Download log").
          if (url.searchParams.get("download") === "1") {
            res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-disposition": `attachment; filename="${id}.log"`, "cache-control": "no-store" });
            for (let off = 0; ; ) {
              const page = c.getLogs(id, off, 5000);
              if (!page) return void res.destroy(); // (deleted meanwhile: not a whole log)
              if (page.lines.length) await sendTo(res)(Buffer.from(page.lines.join("\n") + "\n"));
              if (!page.lines.length || page.nextOffset >= page.totalLines) break;
              off = page.nextOffset;
            }
            return void res.end();
          }
          let off = Number(url.searchParams.get("offset") ?? 0);
          if (off < 0) off = Math.max(0, j.logLines + off);
          return json(res, 200, c.getLogs(id, off, Math.max(0, Math.min(5000, Number(url.searchParams.get("limit") ?? 500) || 0))));
        }
        if (m[2] === "/cancel" && req.method === "POST") return json(res, 200, c.cancelJob(id));
        if (m[2] === "/again" && req.method === "POST") {
          const was = c.getJob(id);
          const no = was && pluginsOnly(prof, was);
          if (no) return json(res, 403, { error: no });
          if (was && jobsNarrowed(prof)) {
            let same = false;
            try {
              const shaped = applyToJob(prof, { requirements: was.requirements, timeoutSec: was.timeoutSec }, c.options.defaultTimeoutSec);
              same = JSON.stringify(shaped.requirements ?? {}) === JSON.stringify(was.requirements ?? {}) && shaped.timeoutSec === was.timeoutSec;
            } catch {}
            if (!same) return json(res, 403, { error: `${id} ran outside what this client's profile (${prof.names.join(", ")}) allows (its sandbox, needs or timeout): submit it again instead` });
          }
          const r = c.againJob(id, originOf(req), actorOf(who));
          return r.ok ? json(res, 201, jobView(c, r.job)) : json(res, r.status, { error: r.message });
        }
      }

      json(res, 404, { error: "not found" });
    } catch (e: any) {
      if (e instanceof ApiError) return json(res, e.status, { error: e.message, ...e.extra });
      if (e?.code === "ECANCELED") return; // the reader left (sendTo)
      if (e?.name === "ZodError" || e instanceof SyntaxError) return json(res, 400, { error: e.message });
      // A full disk, a locked or damaged database: said plainly, with what to do.
      const storage = dbProblem(e, c.db.name);
      if (storage) {
        c.noteStorage(storage.message);
        log.error(`${req.method} ${p}: ${storage.message}`);
        if (!res.headersSent) return json(res, storage.status, { error: storage.message });
        return void res.end();
      }
      log.error(`${req.method} ${p}`, e);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.end();
    }
  };

  /** 401 with no or a bad key, 403 with a key that lacks the scope; in the format the endpoint's clients expect. */
  function refuse(res: Res, p: string, who: Principal | undefined) {
    const status = who ? 403 : 401;
    const msg = who ? `this key (${who.name}) may not do this; it has: ${who.scopes.join(", ")}` : "a key is needed (Authorization: Bearer <key>, or sign in to the dashboard)";
    if (p.startsWith("/v1")) {
      res.writeHead(status, { "content-type": "application/json", ...(who ? {} : { "www-authenticate": 'Bearer realm="maison"' }) });
      return res.end(JSON.stringify(oaiError(who ? msg : "Missing or bad bearer token.", "invalid_request_error", who ? "insufficient_scope" : "invalid_api_key")));
    }
    if (p === "/mcp") {
      res.writeHead(status, { "content-type": "application/json", ...(who ? {} : { "www-authenticate": 'Bearer realm="maison"' }) });
      return res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: `Unauthorized: ${msg}` }, id: null }));
    }
    res.setHeader("x-content-type-options", "nosniff");
    if (!who) res.setHeader("www-authenticate", 'Bearer realm="maison"');
    return json(res, status, { error: msg });
  }

  function tooMany(res: Res) {
    res.setHeader("retry-after", "60");
    return json(res, 429, { error: "too many requests from this address; wait a minute" });
  }

  /** Sign this browser in as `as`: its cookie goes with the answer. Returns how many seconds it lasts. */
  function startSession(req: Req, res: Res, as: Principal): number {
    const s = auth.createSession(as, { browser: browserName(String(req.headers["user-agent"] ?? "")), address: req.socket.remoteAddress ?? "" });
    res.setHeader("set-cookie", `${SESSION_COOKIE}=${s.secret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${s.maxAgeSec}${(req.socket as any).encrypted ? "; Secure" : ""}`);
    log.info(`dashboard signed in as ${as.name} from ${req.socket.remoteAddress}`);
    return s.maxAgeSec;
  }

  /** Setup link, join codes, pairing, maison login (see access.ts). */
  async function accessRoute(req: Req, res: Res, p: string, who: Principal | undefined) {
    const addr = req.socket.remoteAddress ?? "?";
    const body = async () => (req.method === "POST" ? JSON.parse((await readBody(req, 16 * 1024)) || "{}") : {});
    const str = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");
    const machineOf = (b: any): string | undefined => (typeof b.machine === "string" && helperName(b.machine) ? b.machine : undefined);
    const base = cfg.publicUrl.replace(/\/+$/, "");
    if (p === "/api/setup") {
      if (!access.allow("setup", addr)) return tooMany(res);
      const b = await body();
      const row = access.redeemSetup(str(b.token), str(b.name, 48));
      if (!row) {
        log.warn(`owner setup refused from ${addr} (link unknown, used or expired)`);
        return json(res, 401, { error: "this setup link is unknown, used or expired; on the coordinator, maison coordinator reset-owner makes a new one" });
      }
      startSession(req, res, { kind: "key", keyId: row.id, name: row.name, scopes: row.scopes });
      return json(res, 200, { name: row.name, scopes: row.scopes });
    }
    if (p === "/api/join") {
      if (!access.allow("join", addr)) return tooMany(res);
      const b = await body();
      const key = access.redeemJoinCode(str(b.code, 40), str(b.workerId, 64) || "worker", b.kind === "helper" ? "helper" : "worker", machineOf(b));
      if (typeof key === "object") return json(res, 409, key);
      if (!key) {
        log.warn(`join refused from ${addr} (code unknown, used up, expired or revoked)`);
        return json(res, 403, { error: "this join code is unknown, used up, expired or revoked" });
      }
      return json(res, 201, { key, coordinator: coordinatorInfo() });
    }
    if (p === "/api/pair") {
      if (!access.allow("pair", addr)) return tooMany(res);
      const b = await body();
      const byHash = /^[0-9a-f]{64}$/.test(str(b.secretHash));
      if (!byHash && str(b.secret).length < 32) throw new ApiError(400, "a pairing secret of at least 32 characters is needed");
      const r = access.requestPairing({ workerId: str(b.workerId, 64) || "worker", machine: machineOf(b), hostname: str(b.hostname, 64), os: str(b.os, 64), address: addr, kind: b.kind === "helper" ? "helper" : "worker", cli: b.cli === true, ...(byHash ? { secretHash: str(b.secretHash) } : { secret: str(b.secret) }) });
      if ("error" in r) return json(res, 503, r);
      return json(res, 202, { id: r.id, fingerprint: r.fingerprint, state: r.state, ...(r.nonce ? { nonce: r.nonce } : {}), approveAt: `${base}/access` });
    }
    if (p === "/api/pair/poll") {
      if (!access.allow("pair-poll", addr, 30)) return tooMany(res);
      const b = await body();
      const r = access.pollPairing(str(b.id, 40), str(b.secret), { pin: coordinatorInfo()?.pin, peek: b.peek === true });
      return json(res, 200, r.key ? { ...r, coordinator: coordinatorInfo() } : r);
    }
    if (p === "/api/login") {
      if (!access.allow("login", addr)) return tooMany(res);
      const b = await body();
      const r = access.requestLogin(str(b.name, 48), addr, /^[0-9a-f]{64}$/.test(str(b.secretHash)) ? str(b.secretHash) : undefined);
      if ("error" in r) return json(res, 503, r);
      return json(res, 202, { ...r, verifyUrl: `${base}/access${r.code ? `#login=${r.code}` : ""}`, intervalSec: 3 });
    }
    if (p === "/api/login/poll") {
      if (!access.allow("login-poll", addr, 30)) return tooMany(res);
      const b = await body();
      const r = access.pollLogin(str(b.id, 40), str(b.secret), tlsFiles?.pin);
      return json(res, 200, r.key ? { ...r, coordinator: coordinatorInfo() } : r);
    }
    if (p === "/api/signin") {
      if (!access.allow("signin", addr)) return tooMany(res);
      await body();
      const r = access.requestSignin(String(req.headers["user-agent"] ?? ""), addr);
      return "error" in r ? json(res, 503, r) : json(res, 202, { ...r, intervalSec: 3 });
    }
    if (p === "/api/signin/poll") {
      // Several pages may wait at one address (a household behind one router, a browser's restored tabs).
      if (!access.allow("signin-poll", addr, 120)) return tooMany(res);
      const b = await body();
      const { state, as } = access.pollSignin(str(b.id, 40), str(b.secret));
      if (as) startSession(req, res, as);
      return json(res, 200, { state });
    }
    // Owner only from here (the route table checked it).
    if (p === "/api/pairing" && req.method === "GET") return json(res, 200, { requests: access.pairingView().map((r) => ({ ...r, online: r.kind === "worker" && c.workers.get(r.workerId)?.status === "online" })) });
    if (p === "/api/logins" && req.method === "GET") return json(res, 200, { requests: access.loginsView() });
    if (p === "/api/signins" && req.method === "GET") return json(res, 200, { requests: access.signinsView() });
    if (p === "/api/browsers" && req.method === "GET") return json(res, 200, { browsers: auth.signedIn(who) });
    if (p === "/api/join-codes" && req.method === "GET") return json(res, 200, { codes: access.listJoinCodes() });
    if (p === "/api/join-codes" && req.method === "POST") {
      const b = await body();
      return json(res, 201, access.createJoinCode({ name: str(b.name, 64), expiresMin: Number(b.expiresMin) || undefined, uses: Number(b.uses) || undefined }));
    }
    let m = p.match(/^\/api\/(pairing|logins|signins)\/([^/]+)\/approve$/);
    if (m) {
      const id = decodeURIComponent(m[2]);
      if (m[1] === "pairing") {
        const r = access.approvePairing(id);
        return r ? json(res, 200, { id: r.id, kind: r.kind, workerId: r.workerId, state: r.state }) : json(res, 404, { error: "no such waiting machine" });
      }
      const b = await body();
      if (m[1] === "signins") {
        if (!who?.keyId) return json(res, 409, { error: "sign in to this dashboard first: a browser gets the sign-in of whoever approves it, and this one has none" });
        const r = access.approveSignin(id, who);
        return r ? json(res, 200, { id: r.id, code: r.code, browser: r.browser, state: r.state }) : json(res, 404, { error: "no such waiting browser" });
      }
      let scopes;
      try {
        scopes = parseScopes(b.scopes ?? "submit,read");
      } catch (e: any) {
        throw new ApiError(400, e.message);
      }
      const r = access.approveLogin(id, scopes);
      return r ? json(res, 200, { id: r.id, code: r.code, name: r.name, scopes: r.scopes, state: r.state }) : json(res, 404, { error: "no such waiting login" });
    }
    m = p.match(/^\/api\/(pairing|logins|signins|join-codes|browsers)\/([^/]+)$/);
    if (m && req.method === "DELETE") {
      const id = decodeURIComponent(m[2]);
      const ok = m[1] === "pairing" ? access.denyPairing(id) : m[1] === "logins" ? access.denyLogin(id) : m[1] === "signins" ? access.denySignin(id) : m[1] === "browsers" ? auth.signOut(id) : access.revokeJoinCode(id);
      return ok ? json(res, 200, { ok: true }) : json(res, 404, { error: "not found" });
    }
    return json(res, 404, { error: "not found" });
  }

  /**
   * Dashboard sign-in. POST {key} or {link}: sets an HttpOnly, SameSite=Strict session cookie (the browser can't
   * read it, and other sites can't send it). DELETE: signs out. The request guard already refused foreign origins
   * and non-JSON bodies, so another site can't sign a browser in or out.
   */
  async function sessionRoute(req: Req, res: Res, who: Principal | undefined) {
    const secure = (req.socket as any).encrypted ? "; Secure" : "";
    if (req.method === "DELETE") {
      auth.endSession(req.headers.cookie);
      res.setHeader("set-cookie", `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
      return json(res, 200, { ok: true });
    }
    const b = JSON.parse((await readBody(req, 8 * 1024)) || "{}");
    const as = typeof b.link === "string" ? auth.redeemLink(b.link) : typeof b.key === "string" ? auth.principalForKey(b.key.trim()) : undefined;
    if (!as) {
      log.warn(`dashboard sign-in refused from ${req.socket.remoteAddress} (${typeof b.link === "string" ? "link unknown, used or expired" : "bad key"})`);
      return json(res, 401, { error: typeof b.link === "string" ? "this sign-in link is unknown, used or expired: make a new one (maison dashboard link)" : "that key is not valid" });
    }
    // An icon's "Open dashboard" brings its machine's link each time. The owner's browser stays the owner's.
    if (b.link && who?.sessionHash && Auth.ok(who, "owner") && !Auth.ok(as, "owner")) return json(res, 200, { name: who.name, scopes: who.scopes });
    return json(res, 200, { name: as.name, scopes: as.scopes, expiresInSec: startSession(req, res, as) });
  }

  /** Job artifacts: the worker POSTs the archive (or why there is none); clients list, download, delete. */
  /**
   * Render inputs, content-addressed:
   *   POST /api/assets/missing {hashes} -> {missing, partial}  which files the coordinator still needs, and how far
   *                                                        an interrupted send of each got
   *   PUT  /api/assets/blobs/<sha256>  (octet-stream)     a piece of one file: x-maison-bytes the whole size,
   *        x-maison-offset where this piece starts (409 + {written} when not where the coordinator got to); the whole
   *        file is checked against its hash when its last byte is in. No size cap beyond the coordinator's free space.
   *   GET  /api/assets/blobs/<sha256>  (Range allowed)    workers fetch what they lack, or a slice; a file still
   *        being sent is read as it comes in (HEAD: x-maison-written)
   *   POST /api/assets/manifests {files:[{path, sha256, size, mode}]} -> {manifestId} (409 + missing when incomplete)
   *   POST /api/assets/manifests {from: "j-..." or "g-..."} -> {manifestId, files: [path]}  what a run kept
   *   GET  /api/assets/manifests/<id>
   */
  async function assetsRoute(req: Req, res: Res, p: string, who: Principal | undefined, prof: Applied) {
    if (p === "/api/assets/missing" && req.method === "POST") {
      const b = JSON.parse(await readBody(req, 8 * 1024 * 1024));
      const hashes: string[] = Array.isArray(b.hashes) ? b.hashes.filter((h: unknown) => typeof h === "string" && SHA256.test(h)) : [];
      return json(res, 200, { missing: c.assets.missing(hashes), partial: c.assets.partial(hashes) });
    }
    let m = p.match(/^\/api\/assets\/blobs\/([0-9a-f]{64})$/);
    if (m && req.method === "PUT") {
      // The whole file's size (x-maison-bytes; a one-piece send may give only content-length) and where this piece
      // starts. The space check counts what is still to come of the whole file.
      const total = Number(req.headers["x-maison-bytes"] ?? req.headers["content-length"]);
      const offset = Number(req.headers["x-maison-offset"] ?? 0);
      if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(offset) || offset < 0 || offset > total)
        return json(res, 400, { error: "say the file's size in x-maison-bytes (and where this piece starts in x-maison-offset)" });
      const free = c.artifacts.freeBytes();
      const sofar = c.assets.size(m[1])?.written ?? 0;
      if (free !== undefined && free - (total - sofar) < c.artifactMinFreeMB * 1024 * 1024)
        return json(res, 507, { error: `the coordinator has ${Math.round(free / 1048576)} MB free and keeps ${c.artifactMinFreeMB} MB spare; this file needs ${Math.round((total - sofar) / 1048576)} MB more` });
      try {
        const r = await c.assets.putPiece(m[1], total, offset, arriving(req));
        return json(res, r.done ? (r.existed ? 200 : 201) : 202, { sha256: m[1], size: total, written: r.written, done: r.done });
      } catch (e: any) {
        req.resume(); // what's left of the body, so the reply reaches the sender
        return json(res, e.status ?? 400, { error: e.message, ...(e.written !== undefined ? { written: e.written } : {}) });
      }
    }
    if (m && (req.method === "GET" || req.method === "HEAD")) {
      const sz = c.assets.size(m[1]);
      if (!sz) {
        const failed = c.assets.failure(m[1]);
        return json(res, failed ? 410 : 404, { error: failed ? `the send of this file failed: ${failed}` : `no asset ${m[1]}` });
      }
      // One range (bytes=a-b, a-, -n) or the whole file; a file still being sent is read as it comes in.
      let start = 0;
      let end = sz.total - 1;
      const range = String(req.headers.range ?? "").match(/^bytes=(\d*)-(\d*)$/);
      if (range && (range[1] || range[2])) {
        if (range[1]) (start = Number(range[1])), (end = range[2] ? Math.min(Number(range[2]), sz.total - 1) : sz.total - 1);
        else start = Math.max(0, sz.total - Number(range[2]));
        if (start > end || start >= sz.total) {
          res.writeHead(416, { "content-range": `bytes */${sz.total}` });
          return void res.end();
        }
      }
      const head: Record<string, string | number> = { "content-type": "application/octet-stream", "accept-ranges": "bytes", "content-length": Math.max(0, end - start + 1), "x-maison-written": sz.written };
      if (range) head["content-range"] = `bytes ${start}-${end}/${sz.total}`;
      res.writeHead(range ? 206 : 200, head);
      if (req.method === "HEAD" || end < start) return void res.end();
      // The headers now, not with the first byte: a range of a file still being sent may wait for its bytes.
      res.flushHeaders();
      try {
        await pipeline(Readable.from(c.assets.read(m[1], start, end)), res);
      } catch (e: any) {
        // The length was promised: cutting the connection short tells the reader it is incomplete.
        log.warn(`asset ${m[1].slice(0, 12)} read: ${e.message}`);
        res.destroy();
      }
      return;
    }
    if (p === "/api/assets/manifests" && req.method === "POST") {
      const b = JSON.parse(await readBody(req, 16 * 1024 * 1024));
      try {
        if (typeof b.from === "string") {
          // The answer names a run's files, and with them the job may do anything: what reading them needs.
          if (cfg.requireAuth && !Auth.ok(who, "read")) return json(res, 403, { error: `this key (${who?.name}) may not read what a run kept; it has: ${who?.scopes.join(", ")}` });
          const why = profileRefuses(["list_artifacts", "fetch_artifacts"], prof);
          if (why) return json(res, 403, { error: why });
          const files = await c.stages.keptFiles(b.from);
          const r = c.assets.putManifest(files, true);
          if (!r.id) return json(res, 409, { error: `the files that ${b.from} kept were just deleted; run it again` });
          return json(res, 201, { manifestId: r.id, files: files.map((f) => f.path), bytes: r.bytes });
        }
        const r = c.assets.putManifest(b.files);
        if (!r.id) return json(res, 409, { error: `${r.missing.length} file(s) not sent yet`, missing: r.missing });
        return json(res, 201, { manifestId: r.id, files: b.files.length, bytes: r.bytes });
      } catch (e: any) {
        return json(res, e.status ?? 400, { error: e.message });
      }
    }
    m = p.match(/^\/api\/assets\/manifests\/([0-9a-f]{64})$/);
    if (m && req.method === "GET") {
      const files = c.assets.manifest(m[1]);
      return files ? json(res, 200, { manifestId: m[1], files }) : json(res, 404, { error: `no manifest ${m[1]}` });
    }
    return json(res, 404, { error: "not found" });
  }

  /** The files one job made, or a split job's pieces together, as a zip that opens anywhere. */
  async function zipRoute(res: Res, id: string) {
    const jobs = c.stages.resultJobs(id);
    if (!jobs.length) return json(res, 404, { error: "no such job" });
    const sources = jobs.flatMap((j): ZipSource[] => {
      const a = c.artifacts.archive(j.id);
      return a ? [{ file: a.file, encoding: a.encoding, prefix: j.shard ? `piece-${j.shard.index + 1}` : (j.requirements?.os ?? j.id) }] : [];
    });
    if (!sources.length) return json(res, 404, { error: `no files are kept for ${id}` });
    res.writeHead(200, { "content-type": "application/zip", "content-disposition": `attachment; filename="${sanitizeRepoName(jobs[0].repoName)}-${id}.zip"`, "cache-control": "no-store" });
    await writeZip(sources, res);
    res.end();
  }

  async function artifactsRoute(req: Req, res: Res, url: URL, id: string, sub: string | undefined, who?: Principal) {
    const j = c.getJob(id);
    if (!j) return json(res, 404, { error: "no such job" });
    const base = `${cfg.publicUrl.replace(/\/+$/, "")}/api/jobs/${id}/artifacts`;
    if (!sub && req.method === "GET") {
      const v = artifactsView(c, j);
      if (!v) return json(res, 200, { jobId: id, status: "none asked", message: "the job didn't ask for artifacts (run --artifacts GLOB)" });
      const files = v.status === "stored" ? c.artifacts.manifest(id) : [];
      const limit = Math.max(0, Number(url.searchParams.get("limit") ?? 1000) || 1000);
      const a = c.artifacts.archive(id);
      return json(res, 200, {
        jobId: id,
        ...v,
        ...(v.status === "stored"
          ? { files: files.slice(0, limit), ...(files.length > limit ? { moreFiles: files.length - limit } : {}), archiveUrl: `${base}/archive`, fileUrl: `${base}/file?path=`, ...(a ? { archiveBytes: a.size } : {}) }
          : {}),
      });
    }
    if (sub && req.method === "GET") {
      const a = c.artifacts.archive(id);
      if (!a) return json(res, 404, { error: `no stored artifacts for ${id} (${artifactsView(c, j)?.status ?? "none asked"})` });
      if (sub === "/archive") {
        res.writeHead(200, {
          "content-type": a.encoding === "zstd" ? "application/zstd" : "application/gzip",
          "content-length": a.size,
          "content-disposition": `attachment; filename="${id}-${sanitizeRepoName(j.repoName)}.${archiveExt(a.encoding)}"`,
          "x-maison-encoding": a.encoding,
        });
        return void (await pipeline(fs.createReadStream(a.file), res));
      }
      const want = url.searchParams.get("path") ?? "";
      if (!c.artifacts.manifest(id).some((f) => f.path === want)) return json(res, 404, { error: `no file ${JSON.stringify(want)} in the artifacts of ${id}` });
      // ?inline=1: an image shown on the dashboard (by its extension; anything else is still a download).
      const img = url.searchParams.get("inline") === "1" ? IMAGE_TYPES[path.extname(want).toLowerCase()] : undefined;
      res.writeHead(200, { "content-type": img ?? "application/octet-stream", "content-disposition": dispositionFor(img ? "inline" : "attachment", path.basename(want)), ...(img ? { "cache-control": "private, max-age=3600" } : {}) });
      await extractOne(a.file, a.encoding, want, sendTo(res));
      return void res.end();
    }
    if (!sub && req.method === "DELETE") {
      const r = c.forgetArtifacts(id);
      return json(res, r.ok ? 200 : 404, r);
    }
    if (!sub && req.method === "POST") {
      if (!j.artifacts?.length) return json(res, 409, { error: "the job didn't ask for artifacts" });
      if (j.artifactRecord?.status === "stored") return json(res, 409, { error: "artifacts already stored" });
      // From an attempt that was moved to another worker (GPU failure, shutdown): the job runs again elsewhere. The
      // current attempt's own upload can overtake its result (another connection), also when its worker was taken for
      // gone and the job waits to be given out again: that one is kept.
      // A worker says which it is: its id and the attempt (older workers don't, and are refused as before).
      const fromWorker = String(req.headers["x-maison-worker"] ?? "");
      const attempt = Number(req.headers["x-maison-attempt"] ?? NaN);
      const ranBy = j.workerId ?? c.lastWorkerOf(id);
      const moved = () => {
        const now = c.getJob(id) ?? j;
        const current = !!fromWorker && fromWorker === (now.workerId ?? c.lastWorkerOf(id)) && attempt === now.attempts;
        return (now.status === "queued" || now.status === "running") && !current;
      };
      const refused = `the job was moved to another worker; these artifacts are not kept`;
      // Only the worker that ran it: another's key could put its own files in their place.
      const notMine = ranBy ? auth.claim(who, "worker", ranBy, false) : undefined;
      if (notMine) return json(res, 403, { error: notMine });
      if (moved()) return json(res, 409, { error: refused });
      const ct = (req.headers["content-type"] ?? "").split(";")[0].trim();
      if (ct === "application/json") {
        const b = JSON.parse(await readBody(req, 64 * 1024));
        if (moved()) return json(res, 409, { error: refused });
        const status = ["none", "over cap", "failed"].includes(b.status) ? b.status : "failed";
        c.setArtifacts(id, { status, message: String(b.message ?? "").slice(0, 2000), ...(typeof b.bytes === "number" ? { bytes: b.bytes } : {}), ...(typeof b.files === "number" ? { files: b.files } : {}), ...(Array.isArray(b.largest) ? { largest: b.largest.slice(0, 5) } : {}) });
        return json(res, 200, { ok: true });
      }
      const leftOut = plainHeader(req.headers["x-maison-left-out"]);
      const encoding = req.headers["x-maison-encoding"] === "gzip" ? "gzip" : "zstd";
      const declared = Number(req.headers["x-maison-bytes"] ?? 0);
      const capMB = c.artifactCapMB(j);
      const cap = capMB * 1024 * 1024;
      const mb = (b: number) => `${Math.round(b / 1048576)} MB`;
      if (declared > cap) {
        c.setArtifacts(id, { status: "over cap", bytes: declared, message: `artifacts over cap: ${mb(declared)} (cap ${capMB} MB), nothing uploaded` });
        return json(res, 413, { error: "over cap" });
      }
      const free = c.artifacts.freeBytes();
      if (free !== undefined && free - declared < c.artifactMinFreeMB * 1024 * 1024) {
        c.setArtifacts(id, { status: "refused", bytes: declared, message: `the coordinator has ${mb(free)} free and keeps ${c.artifactMinFreeMB} MB spare; ${mb(declared)} of artifacts not stored` });
        return json(res, 507, { error: "coordinator disk low" });
      }
      try {
        const r = await c.artifacts.receive(id, arriving(req), { encoding, maxBytes: cap, maxArchiveBytes: Math.round(cap * 1.05) + 16 * 1048576, stillWanted: () => {
          // Given out again while they came: the other worker's files are the job's.
          if (moved()) throw Object.assign(new Error(refused), { status: 409 });
        } });
        c.setArtifacts(id, { status: "stored", files: r.files.length, bytes: r.bytes, archiveBytes: r.archiveBytes, encoding, storedAt: Date.now(), ...(leftOut ? { leftOut } : {}), message: `${r.files.length} files, ${(r.bytes / 1048576).toFixed(1)} MB` });
        if (leftOut) c.appendSystemLog(id, `artifacts: ${leftOut}`);
        return json(res, 201, { files: r.files.length, bytes: r.bytes, archiveBytes: r.archiveBytes });
      } catch (e: any) {
        const status = e.status ?? 400;
        if (status === 409) return json(res, 409, { error: e.message });
        // Cut off: the worker sends them again (or says that it gave up). Not recorded as failed, which is final: a
        // join or a pipeline's next step would end on it. A worker that is gone gives them up (core.ts, artifactsLost).
        if (!req.complete && !e.status) {
          c.appendSystemLog(id, `artifacts: the upload from ${j.workerId ?? "the worker"} was cut off before it ended`);
          return json(res, 400, { error: e.message });
        }
        c.setArtifacts(id, { status: status === 413 ? "over cap" : "failed", message: `upload refused: ${e.message}` });
        return json(res, status, { error: e.message });
      }
    }
    return json(res, 405, { error: "method not allowed" });
  }

  async function uploadBundle(req: Req, res: Res, url: URL, who: Principal | undefined) {
    let repo: string;
    try {
      repo = sanitizeRepoName(url.searchParams.get("repo") ?? "");
    } catch (e: any) {
      return json(res, 400, { error: e.message });
    }
    const head = (url.searchParams.get("head") ?? "").toLowerCase();
    const basis = (url.searchParams.get("basis") ?? "").split(",").filter(Boolean).map((s) => s.toLowerCase());
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head) || basis.some((b) => !/^[0-9a-f]{40,64}$/.test(b)))
      return json(res, 400, { error: "head and basis must be full commit shas" });
    const tmp = path.join(bundlesDir, `.upload-${crypto.randomBytes(6).toString("hex")}`);
    // The id covers the repo name too: identical content pushed under two names must give two entries, otherwise
    // the second repo's push is recorded under the first repo and its dedupe and gc go wrong.
    const hash = crypto.createHash("sha256").update(`${repo}\0`);
    const out = uploadFile(tmp);
    let size = 0;
    let first: Buffer | undefined;
    const max = cfg.maxBundleMB * 1024 * 1024;
    try {
      for await (const b of arriving(req)) {
        size += b.length;
        if (size > max) throw new ApiError(413, `bundle larger than ${cfg.maxBundleMB} MB`);
        first ??= b;
        hash.update(b);
        await out.write(b);
      }
      await out.end();
      if (!first || !/^# v[23] git bundle\n/.test(first.subarray(0, 20).toString("latin1"))) throw new ApiError(400, "not a git bundle");
      const id = hash.digest("hex").slice(0, 24);
      // Fetch into the repo store: validates the bundle (head present, prerequisites known) and makes the file disposable.
      await c.store.ingest(repo, tmp, head);
      fs.rmSync(tmp, { force: true });
      c.addBundle({ id, repo_name: repo, head_sha: head, prereqs_json: JSON.stringify(basis), size, created_at: Date.now() });
      c.notePush(repo, head, pusherOf(who));
      log.info(`bundle ${id} ingested: ${repo} ${head.slice(0, 10)} (${size} bytes, basis ${basis.length})`);
      json(res, 201, { bundleId: id, repoName: repo, headSha: head, size });
    } catch (e) {
      await out.abandon();
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }

  // ---------- worker WebSocket ----------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  // Live views: their own socket server, so closing the workers' doesn't touch them and back.
  const events = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const hub = new EventHub(c);
  server.on("upgrade", (req, socket, head) => {
    // Whatever goes wrong with one connection ends that one only. (Node no longer listens for its errors.)
    socket.on("error", () => {});
    try {
      upgrade(req, socket, head);
    } catch (e: any) {
      const storage = dbProblem(e, c.db.name);
      if (storage) c.noteStorage(storage.message);
      log.warn(`connection from ${req.socket.remoteAddress} refused: ${storage?.message ?? e.message}`);
      socket.end("HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n", () => socket.destroy());
    }
  });
  const upgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = URL.parse(req.url ?? "/", "http://x");
    if (!url) return socket.destroy();
    if (url.pathname !== "/ws" && url.pathname !== "/helper" && url.pathname !== "/events") return socket.destroy();
    const asHelper = url.pathname === "/helper";
    const asEvents = url.pathname === "/events";
    if (tlsFiles && !(socket as any).encrypted && !auth.inGrace() && !cfg.plainHttp) {
      socket.write(`HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-type: text/plain\r\n\r\nthis coordinator only accepts HTTPS: use ${httpsUrl(req).replace(/^https/, "wss")}/ws\n`);
      return socket.destroy();
    }
    // Workers never send Origin; browsers always do on WebSocket handshakes. So only browser handshakes are
    // checked (Origin and, against DNS rebinding, Host); a worker using any host name keeps working.
    const guard = req.headers.origin !== undefined ? requestGuard(req, cfg, "none") : undefined;
    if (guard) {
      log.warn(`refused worker socket from ${req.socket.remoteAddress}: ${guard.error}`);
      socket.write(`HTTP/1.1 ${guard.status} Forbidden\r\nconnection: close\r\n\r\n`);
      return socket.destroy();
    }
    const who = auth.resolve(req);
    if (!Auth.ok(who, asHelper ? "helper" : asEvents ? "read" : "worker")) {
      socket.write(`HTTP/1.1 ${who ? "403 Forbidden" : "401 Unauthorized"}\r\nconnection: close\r\n\r\n`);
      return socket.destroy();
    }
    if (asEvents) {
      // The same limits as over plain HTTP: its key's profile, and its client's.
      let why: string | undefined;
      try {
        const client = clients.nameOf(req.socket.remoteAddress ?? "?", String(req.headers["user-agent"] ?? "").slice(0, 200))?.name;
        why = profileRefuses(JOBS_READ, applyProfiles(cfg.profiles, { who, client, clientProfiles: cfg.clientProfiles }));
      } catch (e) {
        why = (e as Error).message;
      }
      if (why) {
        socket.write("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
        return socket.destroy();
      }
      return events.handleUpgrade(req, socket, head, (ws) => {
        ws.on("close", auth.track(who!, () => ws.close(4003, "key revoked")));
        hub.add(ws, req, who ?? undefined);
      });
    }
    if (asHelper)
      return wss.handleUpgrade(req, socket, head, (ws) => {
        // A revoked helper key drops the socket at once (or within the 2 s sweep when revoked by another process).
        ws.on("close", auth.track(who!, () => ws.close(4003, "key revoked")));
        helpers.attach(ws, req.socket.remoteAddress ?? "?", who!.name, (helperId, machine) => auth.claim(who, "helper", `${helperId}@${machine}`));
      });
    wss.handleUpgrade(req, socket, head, (ws) => {
      // A revoked worker key drops the socket (within seconds, also when revoked by another process).
      ws.on("close", auth.track(who!, () => ws.close(4003, "key revoked")));
      onWorker(ws, req.socket.remoteAddress ?? "?", who);
    });
  };

  /** When each kind of storage problem was last logged for worker messages. */
  const storageSaid = new Map<string, number>();
  function onWorker(ws: WebSocket, addr: string, who?: Principal) {
    let workerId: string | undefined;
    let alive = true;
    ws.on("pong", () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 20_000).unref();
    ws.on("message", (raw) => {
      alive = true; // (its answer to a ping can wait behind a long log)
      if (workerId) c.heard(workerId, ws);
      let msg: W2C;
      let data: any;
      try {
        data = JSON.parse(raw.toString());
        msg = W2C.parse(data);
      } catch (e: any) {
        // A newer worker may send message types this coordinator doesn't know yet: count them, don't warn each time.
        if (typeof data?.type === "string" && !W2C_TYPES.has(data.type)) {
          const n = (c.unknownMessages.get(data.type) ?? 0) + 1;
          c.unknownMessages.set(data.type, n);
          if (n === 1) log.info(`ignoring unknown message type '${data.type}' from ${workerId ?? addr} (newer worker?)`);
          return;
        }
        log.warn(`bad message from ${workerId ?? addr}: ${e.message?.slice(0, 200)}`);
        return;
      }
      try {
        dispatch(msg);
      } catch (e: any) {
        // One bad message (or a bug it triggers) must not take the coordinator down for everyone. A full disk or a
        // locked database fails every message: said once a minute, not once a log line.
        const storage = dbProblem(e, c.db.name);
        if (!storage) return log.error(`error handling ${msg.type} from ${workerId ?? addr}; message dropped`, e);
        c.noteStorage(storage.message);
        if (Date.now() - (storageSaid.get(storage.kind) ?? 0) > 60_000) {
          storageSaid.set(storage.kind, Date.now());
          log.error(`${storage.message} (${msg.type} from ${workerId ?? addr} not stored; results are sent again)`);
        }
      }
    });
    const dispatch = (msg: W2C) => {
      if (msg.type === "register") {
        if (msg.info.protocolVersion !== PROTOCOL_VERSION) {
          ws.send(JSON.stringify({ type: "error", message: `protocol ${msg.info.protocolVersion} unsupported; coordinator speaks ${PROTOCOL_VERSION}` }));
          return ws.close(4001, "protocol mismatch");
        }
        // A worker id is a plain name: it is shown in terminals and pages, and names folders and keys.
        if (!/^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/.test(msg.info.workerId)) {
          ws.send(JSON.stringify({ type: "error", message: `worker id ${JSON.stringify(msg.info.workerId.slice(0, 64))} isn't a plain name: letters, digits and . _ - @, starting with a letter or digit` }));
          return ws.close(4006, "bad worker id");
        }
        // A worker's key serves one machine: another worker's id would get its jobs and secrets.
        const why = auth.claim(who, "worker", msg.info.workerId);
        if (why) {
          log.warn(`worker registration as ${msg.info.workerId} from ${addr} refused: ${why}`);
          ws.send(JSON.stringify({ type: "error", message: why }));
          return ws.close(4005, "not this key's worker");
        }
        workerId = msg.info.workerId;
        ws.send(
          JSON.stringify({
            type: "registered",
            workerId,
            heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
            features: [...COORDINATOR_FEATURES],
            coordinatorVersion: `${buildInfo().version}+${buildInfo().commit}`,
            // Keys are coming (switch-over grace window) or required, and where HTTPS is: a worker without its own
            // key asks to join now, while it keeps working.
            ...(cfg.requireAuth ? { auth: { keysRequired: true, ...(auth.graceUntil ? { graceUntil: auth.graceUntil } : {}), ...(tlsFiles ? { tls: { url: cfg.publicUrl, pin: tlsFiles.pin } } : {}) } } : {}),
            assets: { dir: c.assets.dir, id: c.assets.id },
          }),
        );
        c.registerWorker(msg.info, ws, msg.runningJobs, msg.finishedJobs, msg.features, addr, msg.uploadingJobs);
        return;
      }
      if (!workerId) return void ws.close(4002, "register first");
      switch (msg.type) {
        case "heartbeat":
          return c.heartbeat(workerId, msg);
        case "job_rejected":
          return c.jobRejected(workerId, msg.jobId, msg.reason);
        case "job_started":
          return c.jobStarted(workerId, msg.jobId);
        case "log":
          c.jobLog(workerId, msg.jobId, msg.stream, msg.data, msg.n);
          if (msg.n) ws.send(JSON.stringify({ type: "log_ack", n: msg.n }));
          return;
        case "job_done":
          return c.jobDone(workerId, msg);
        case "job_progress":
          return c.jobProgress(workerId, msg.jobId, msg.step, msg.done, msg.total);
        case "relay_head":
        case "relay_data":
        case "relay_end":
          return c.relay.onMessage(workerId, msg);
        case "settings_report": {
          workerSettings.set(workerId, { values: msg.values, live: msg.live, ...(msg.folders ? { folders: msg.folders } : {}) });
          if (msg.before) {
            settings?.workerFileChanged(workerId, msg.before, msg.values);
            // Paused on the machine itself: no more jobs from now on, also while one still runs there and keeps it
            // from registering again.
            const lw = c.workers.get(workerId);
            const placementIn = (x: Record<string, unknown>) => (["on-request", "paused"] as const).find((m) => m === x.placement);
            const placement = placementIn(msg.values);
            if (lw && placementIn(msg.before) !== placement) {
              lw.info.placement = placement;
              c.changes.emit("workers");
              c.schedule();
            }
          }
          // A worker that just registered: send the changes made while it was offline.
          else settings?.resendPending(workerId);
          return;
        }
        case "update_result":
          return updates?.result(workerId, msg);
        case "settings_result":
          return settings?.workerResult(workerId, msg);
      }
    };
    ws.on("close", () => {
      clearInterval(ping);
      if (workerId) c.disconnected(workerId, ws);
    });
    ws.on("error", (e) => log.warn(`ws error ${workerId ?? addr}: ${e.message}`));
  }

  // HTTPS on the same port: each connection's first byte says which it is (0x16 opens a TLS handshake). Plain
  // HTTP still arrives at the same handlers, which refuse it outside the switch-over's grace window.
  let tlsServer: https.Server | undefined;
  let named: { context: tls.SecureContext; dns: string[] } | undefined;
  const useNamed = (t: TlsFiles) => (named = t.named && { context: tls.createSecureContext({ key: t.key, cert: t.named.cert }), dns: t.named.dns });
  const sockets = new Set<net.Socket>(); // TLS connections are handed over, so the http server doesn't track them
  if (tlsFiles) {
    useNamed(tlsFiles);
    // A client that asks for one of the pool's names gets the certificate with the names only (tls.ts); one that asks
    // by address sends no name and gets the one with the addresses.
    tlsServer = https.createServer({ keepAliveTimeout, key: tlsFiles.key, cert: tlsFiles.cert, SNICallback: (name, cb) => cb(null, named?.dns.includes(name.toLowerCase()) ? named.context : undefined) });
    for (const ev of ["request", "upgrade"] as const) for (const l of server.listeners(ev)) tlsServer.on(ev, l as any);
    tlsServer.on("tlsClientError", (_e, s) => s.destroy()); // e.g. a client that doesn't trust the certificate yet
    const plain = server.listeners("connection");
    server.removeAllListeners("connection");
    server.on("connection", (sock: net.Socket) => {
      sockets.add(sock);
      // A reset before the first byte (a port scan) has no other listener, and would end the coordinator.
      sock.on("error", () => sock.destroy());
      const silent = setTimeout(() => sock.destroy(), 60_000);
      sock.once("close", () => (clearTimeout(silent), sockets.delete(sock)));
      sock.once("data", (buf) => {
        clearTimeout(silent);
        sock.pause();
        sock.unshift(buf);
        if (buf[0] === 0x16) tlsServer!.emit("connection", sock);
        else for (const l of plain) (l as (s: net.Socket) => void).call(server, sock);
        process.nextTick(() => sock.resume());
      });
    });
  }

  // http.Server.close() waits for upgraded sockets too; drop worker connections when the server closes.
  const close = server.close.bind(server);
  server.close = ((cb?: (err?: Error) => void) => {
    server.keepAliveTimeout = 1; // a request that ends from now on doesn't keep its connection, and the stop, waiting
    updates?.close();
    void backups?.close();
    auth.close();
    hub.close();
    for (const ws of [...wss.clients, ...events.clients]) ws.terminate();
    for (const s of sockets) s.destroy();
    return close((err) => {
      if (inflight === 0) return cb?.(err);
      // At most 5 s: a long wait (a job's --wait) ends with its socket, but not every handler checks.
      const t = setTimeout(() => {
        log.warn(`closing with ${inflight} request(s) still running`);
        idle = [];
        cb?.(err);
      }, 5000);
      t.unref?.();
      idle.push(() => (clearTimeout(t), cb?.(err)));
    });
  }) as typeof server.close;
  (server as any).reloadTls = (t: TlsFiles) => {
    tlsFiles = t; // what /api/ca and a new machine get, too
    useNamed(t);
    tlsServer?.setSecureContext({ key: t.key, cert: t.cert });
  };
  const closeAll = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => {
    for (const s of sockets) s.destroy();
    closeAll();
  };

  return new Promise<http.Server>((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => resolve(server));
  });
}

/** How long an upload may stand still before its connection is ended: the sender asks how far it came and goes on. */
const UPLOAD_IDLE_MS = Number(process.env.MAISON_UPLOAD_IDLE_MS) || 60_000; // (the variable: tests only)

/** A request's body. One that stops coming ends (only the wait for the sender counts, not our own writing). */
async function* arriving(req: http.IncomingMessage): AsyncGenerator<Buffer> {
  const it = req[Symbol.asyncIterator]();
  for (;;) {
    const t = setTimeout(() => req.destroy(new Error(`nothing came for ${Math.round(UPLOAD_IDLE_MS / 1000)} s`)), UPLOAD_IDLE_MS);
    const r = await it.next().finally(() => clearTimeout(t));
    if (r.done) return;
    yield r.value;
  }
}

/** A header that carries words (URL-encoded), at most 1,000 characters of them. */
function plainHeader(v: string | string[] | undefined): string | undefined {
  try {
    return decodeURIComponent(String(v ?? "")).slice(0, 1000) || undefined;
  } catch {
    return undefined;
  }
}

/** A schedule as the API shows it: its definition, when it next runs, and what it waits for. */
function scheduleView(sch: Schedules, s: NonNullable<ReturnType<Schedules["get"]>>) {
  const last = sch.runs(s.def.name, 1)[0];
  const wait = s.def.enabled ? sch.whyWait(s.def) : undefined;
  return {
    ...s.def,
    createdBy: s.createdBy,
    createdAt: new Date(s.createdAt).toISOString(),
    ...(s.nextAt ? { nextAt: new Date(s.nextAt).toISOString() } : {}),
    ...(s.pending ? { pending: { dueAt: new Date(s.pending.dueAt).toISOString(), cause: s.pending.cause, ...(s.pending.reason ? { waiting: s.pending.reason } : {}) } } : {}),
    ...(wait ? { wouldWait: wait } : {}),
    ...(s.lastSha ? { lastSha: s.lastSha } : {}),
    ...(last ? { lastRun: sch.runView(last) } : {}),
  };
}

/** Log the digest of the last day's scheduled runs once a day at scheduling.digestAt (checked each minute). */
function startDigest(c: Coordinator, at: () => string | undefined) {
  let done = "";
  const t = setInterval(() => {
    const want = at();
    if (!want) return;
    const d = new Date();
    const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const day = d.toDateString();
    if (hhmm !== want || done === day) return;
    done = day;
    // A failed or skipped run is a warning, so it stands out in the log.
    c.guarded("the digest", () => {
      for (const line of c.schedules!.digest().split("\n")) (line.startsWith("! ") ? log.warn : log.info)(`digest: ${line}`);
    });
  }, 60_000);
  t.unref();
}
