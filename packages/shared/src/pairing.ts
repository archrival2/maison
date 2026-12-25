// Asking to join a pool, from the machine's side, and the short code both sides show.
//
// The code answers one question for the person approving: is the machine on my dashboard the one in front of me? So
// nothing between the two may be able to make two different requests show the same code. Each side works it out from
// the coordinator's key as that side sees it, the machine's secret and a number the coordinator picks. A program in
// the middle has a key of its own, so its codes differ, and it can't search for a pair that match: the machine sends
// only its secret's hash first, and the secret itself once the coordinator's number is there. A secret that was sent
// is never used with another number.
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { secretHash } from "./auth.js";
import { trustFrom, type CoordinatorTrust } from "./pinning.js";

/** Code letters: no 0/O, 1/I/L, U (Crockford-like), easy to read out and type. */
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

export function pairingCode(o: { pin?: string; secret: string; nonce: string }): string {
  let n = crypto.createHash("sha256").update(JSON.stringify(["maison-pairing", o.pin ?? "", o.secret, o.nonce])).digest().readBigUInt64BE();
  const size = BigInt(CODE_ALPHABET.length);
  let code = "";
  for (let i = 0; i < 4; i++, n /= size) code += CODE_ALPHABET[Number(n % size)];
  return code;
}

/** A coordinator to talk to: with `ca`, over https only that certificate is trusted, not the system's as well. */
export interface PoolAddress {
  base: string;
  ca?: string;
  pin?: string;
}

/** One JSON request. Redirects aren't followed. */
export function poolRequest(pool: PoolAddress, method: "GET" | "POST", path: string, o: { body?: unknown; key?: string; timeoutMs?: number } = {}): Promise<{ status: number; body: any }> {
  const u = new URL(path, pool.base);
  const secure = u.protocol === "https:";
  const data = o.body === undefined ? undefined : JSON.stringify(o.body);
  return new Promise((resolve, reject) => {
    const headers = { ...(data === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(data) }), ...(o.key ? { authorization: `Bearer ${o.key}` } : {}) };
    const req = (secure ? https : http).request(u, { method, headers, agent: false, timeout: o.timeoutMs ?? 10_000, ...(secure && pool.ca ? { ca: [pool.ca] } : {}) } as https.RequestOptions, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("error", reject);
      res.on("end", () => {
        let body: any = {};
        try {
          body = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`${u.origin} timed out`)));
    req.on("error", reject);
    req.end(data);
  });
}

export interface PairingAsk {
  workerId: string;
  /** The machine a helper is for. */
  machine?: string;
  hostname: string;
  os: string;
  kind?: "worker" | "helper";
  /** Also ask for a key this machine's user can send jobs with. */
  cli?: boolean;
}
export interface PairingKept {
  secret?: string;
  nonce?: string;
}
export type PairingAsked = { ok: true; id: string; code: string; secret: string; approveAt: string } | { ok: false; status: number; error: string };

/**
 * Ask to join. `kept` is what an earlier run saved, so a restarted worker carries on with its request; `keep` saves
 * the secret and the coordinator's number before the secret is sent.
 */
export async function askToPair(pool: PoolAddress, ask: PairingAsk, kept: PairingKept = {}, keep: (k: Required<PairingKept>) => void = () => {}): Promise<PairingAsked> {
  let { secret, nonce } = kept;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!secret || !nonce) (secret = crypto.randomBytes(32).toString("base64url")), (nonce = undefined);
    const r = await poolRequest(pool, "POST", "/api/pair", { body: { ...ask, secretHash: secretHash(secret) } });
    // A coordinator from before codes wants the secret itself.
    if (r.status === 400 && /pairing secret/.test(String(r.body.error))) return { ok: false, status: r.status, error: "it runs an older Maison" };
    if (r.status !== 202) return { ok: false, status: r.status, error: String(r.body.error ?? "") };
    if (typeof r.body.nonce !== "string" || r.body.nonce.length < 32) return { ok: false, status: r.status, error: "it runs an older Maison" };
    if (nonce && nonce !== r.body.nonce) {
      secret = undefined; // sent before, for another number
      continue;
    }
    keep({ secret, nonce: r.body.nonce });
    return { ok: true, id: String(r.body.id), code: pairingCode({ pin: pool.pin, secret, nonce: r.body.nonce }), secret, approveAt: String(r.body.approveAt ?? "") };
  }
  return { ok: false, status: 0, error: "the pool changed its answer" };
}

/**
 * Ask for this user's own key (maison login): the code is made the same way. A pool from before that picks the code
 * itself, which a program in between can pass on, so only one whose pin was known already may.
 */
export async function askToLogin(pool: PoolAddress, name: string, known: boolean): Promise<{ id: string; secret: string; code: string; approveAt: string; minutes: number }> {
  const secret = crypto.randomBytes(32).toString("base64url");
  const { status, body } = await poolRequest(pool, "POST", "/api/login", { body: { name, secretHash: secretHash(secret) } });
  if (status !== 202) throw Object.assign(new Error(`login: HTTP ${status} ${body.error ?? ""}`), { status, reason: String(body.error ?? "") });
  const minutes = Math.round(body.expiresInSec / 60), id = String(body.id);
  if (typeof body.nonce === "string" && body.nonce.length >= 32) {
    const code = pairingCode({ pin: pool.pin, secret, nonce: body.nonce });
    await poolRequest(pool, "POST", "/api/login/poll", { body: { id, secret } }); // the dashboard has the code from here on
    return { id, secret, code, approveAt: `${body.verifyUrl}#login=${code}`, minutes };
  }
  if (!known) throw new Error("the pool runs an older Maison, and nothing here knows its certificate yet: update the pool, or log in with --fingerprint and the fingerprint its Access page shows");
  return { id, secret: String(body.secret), code: String(body.code), approveAt: String(body.verifyUrl), minutes };
}

export interface PairingAnswer {
  state: "waiting" | "approved" | "denied" | "unknown" | "busy";
  key?: string;
  /** For this machine's user, when the request asked for one. */
  cliKey?: string;
  /** The pool's certificate, checked: what to keep with the key. */
  trust?: Required<CoordinatorTrust>;
}
/** How the request stands. The keys come once, unless `peek`, which leaves them there. */
export async function pollPairing(pool: PoolAddress, id: string, secret: string, peek = false): Promise<PairingAnswer> {
  const r = await poolRequest(pool, "POST", "/api/pair/poll", { body: { id, secret, ...(peek ? { peek } : {}) } });
  if (r.status === 429) return { state: "busy" };
  if (r.status !== 200) throw new Error(`the pool answered ${r.status}${r.body.error ? `: ${r.body.error}` : ""}`);
  return r.body.key ? { ...r.body, trust: trustFrom(pool.base, r.body.coordinator, pool.pin) } : r.body;
}

/** How a request for this user's own key stands. The key comes once. */
export async function pollLogin(pool: PoolAddress, id: string, secret: string): Promise<PairingAnswer & { scopes?: string[] }> {
  const r = await poolRequest(pool, "POST", "/api/login/poll", { body: { id, secret } });
  if (r.status === 429) return { state: "busy" };
  if (r.status !== 200) throw new Error(`the pool answered ${r.status}${r.body.error ? `: ${r.body.error}` : ""}`);
  return r.body.key ? { ...r.body, trust: trustFrom(pool.base, r.body.coordinator, pool.pin) } : r.body;
}

/** Exchange a join code for this machine's own key. */
export async function redeemCode(pool: PoolAddress, ask: { code: string; workerId: string; kind?: "helper"; machine?: string }): Promise<PairingAnswer & { key: string }> {
  const r = await poolRequest(pool, "POST", "/api/join", { body: ask });
  if (r.status !== 201 || !r.body.key) throw new Error(`joining with that code failed: HTTP ${r.status} ${r.body.error ?? ""}`);
  return { state: "approved", key: r.body.key, trust: trustFrom(pool.base, r.body.coordinator, pool.pin) };
}
