import crypto from "node:crypto";
import type { Db } from "./sqlite.js";
import { CODE_ALPHABET, pairingCode, secretHash, type Scope } from "@maison/shared";
import type { Auth, KeyRow, Principal } from "./auth.js";
import { log } from "./log.js";

/**
 * How people and machines get keys without copying secrets:
 *  - the first-run setup link makes its opener the owner (and `maison-coordinator reset-owner` issues a new one);
 *  - join codes ("K7QF-29XD-M4PL"), exchanged once by a worker installer for that worker's own key;
 *  - pairing: a worker without a valid key asks, the owner approves it on the dashboard, the worker picks up its key;
 *  - `maison login`: a CLI shows a code, the owner approves it with chosen scopes, the CLI picks up its key;
 *  - signing in: a new browser shows a code, the owner approves it on the dashboard, the browser gets a session.
 * Pairing, login and sign-in requests and keys waiting for pickup live in memory only (a restart drops them; ask again).
 */

const SETUP_TTL_MS = 30 * 60_000;
const PENDING_TTL_MS = 24 * 3600_000;
const LOGIN_TTL_MS = 10 * 60_000;
/** A sign-in page asks every few seconds how it stands. One that stopped was closed: nobody can compare its code. */
const SIGNIN_GONE_MS = 2 * 60_000;
const MAX_PENDING = 50;
/** Waiting requests one address may have: one machine can't fill the owner's list and crowd out the others. */
const MAX_PENDING_PER_ADDRESS = 3;
const addrOf = (a: string) => (a.startsWith("::ffff:") ? a.slice(7) : a);
/**
 * New requests with a code, an hour, from everyone together. A code has 810,000 values, and a program in the middle
 * may ask again and again until one matches the code on some machine's screen: this keeps its chance under 1 in 10,000
 * for each hour it tries.
 */
const MAX_CODES_PER_HOUR = 60;

export function readableCode(groups = 3): string {
  const b = crypto.randomBytes(groups * 4);
  const s = [...b].map((x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join("");
  return s.match(/.{4}/g)!.join("-");
}
const normCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, "");

export interface PairingRequest {
  id: string;
  /** A worker, or a per-user helper: each gets a key with only its own scope. */
  kind: "worker" | "helper";
  workerId: string;
  /** The machine a helper is for: its key serves only that one. Not from an older Maison (auth.ts, claim). */
  machine?: string;
  hostname: string;
  os: string;
  address: string;
  /** First 16 hex digits of SHA-256 of the worker's pairing secret: the worker logs it too, to compare. */
  fingerprint: string;
  at: number;
  secretHash: string;
  state: "waiting" | "approved" | "denied";
  /** This side's part of the code (shared/pairing.ts), and the code once the machine has sent its secret. */
  nonce?: string;
  code?: string;
  /** Whether it also asked for a key its user can send jobs with. */
  cli?: boolean;
  /** The keys, held until the worker picks them up (once). */
  key?: string;
  cliKey?: string;
}

export interface LoginRequest {
  id: string;
  /** Empty until the machine has sent its secret. */
  code: string;
  nonce?: string;
  name: string;
  address: string;
  at: number;
  secretHash: string;
  state: "waiting" | "approved" | "denied";
  key?: string;
  scopes?: Scope[];
}

/** A browser that asks to sign in. */
export interface SigninRequest {
  id: string;
  code: string;
  /** "Chrome on Windows": from a fixed list of names, whatever the browser calls itself. */
  browser: string;
  address: string;
  at: number;
  seen: number;
  secretHash: string;
  state: "waiting" | "approved" | "denied";
  /** Once approved: a one-time sign-in link's secret, made with the key of whoever approved it. */
  link?: string;
}

const BROWSERS: [RegExp, string][] = [[/Edg(e|A|iOS)?\//, "Edge"], [/OPR\//, "Opera"], [/Firefox\/|FxiOS\//, "Firefox"], [/Chrome\/|CriOS\//, "Chrome"], [/Safari\//, "Safari"]];
const SYSTEMS: [RegExp, string][] = [[/iPhone/, "an iPhone"], [/iPad/, "an iPad"], [/Android/, "Android"], [/Windows/, "Windows"], [/Mac OS X|Macintosh/, "a Mac"], [/CrOS/, "ChromeOS"], [/Linux/, "Linux"]];
export function browserName(userAgent: string): string {
  const of = (list: [RegExp, string][]) => list.find(([re]) => re.test(userAgent))?.[1];
  const [browser, system] = [of(BROWSERS), of(SYSTEMS)];
  return `${browser ?? "A browser"}${system ? ` on ${system}` : ""}`;
}

type JoinRow = { id: string; hash: string; name: string; expires_at: number; uses_left: number; created_at: number; revoked_at: number | null; used: number };

export class Access {
  readonly pairing = new Map<string, PairingRequest>();
  readonly signins = new Map<string, SigninRequest>();
  readonly logins = new Map<string, LoginRequest>();
  private hits = new Map<string, number[]>();
  private codesGiven: number[] = [];

  constructor(
    private db: Db,
    private auth: Auth,
  ) {}

  // ---------------- abuse limits ----------------
  /** Whether `address` may make another request in `bucket` (at most `max` a minute). */
  allow(bucket: string, address: string, max = 10): boolean {
    const k = `${bucket}|${address}`;
    const now = Date.now();
    const recent = (this.hits.get(k) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= max) {
      this.hits.set(k, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(k, recent);
    if (this.hits.size > 10_000) for (const [key, ts] of this.hits) if (!ts.some((t) => now - t < 60_000)) this.hits.delete(key);
    return true;
  }

  private expire() {
    const now = Date.now();
    for (const [id, r] of this.pairing) if (now - r.at > PENDING_TTL_MS) this.pairing.delete(id);
    for (const [id, r] of this.logins) if (now - r.at > LOGIN_TTL_MS) this.logins.delete(id);
    for (const [id, r] of this.signins) if (now - r.at > LOGIN_TTL_MS || (r.state === "waiting" && now - r.seen > SIGNIN_GONE_MS)) this.signins.delete(id);
  }

  // ---------------- owner setup ----------------
  hasOwner(): boolean {
    return this.auth.listKeys().some((k) => !k.revokedAt && k.scopes.includes("owner"));
  }

  /** A new one-time setup link secret (earlier unused ones stop working). */
  newSetupLink(ttlMs = SETUP_TTL_MS): { secret: string; expiresAt: number } {
    const secret = crypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    this.db.prepare("UPDATE setup_links SET used_at=? WHERE used_at IS NULL").run(now);
    this.db.prepare("INSERT INTO setup_links (hash, created_at, expires_at) VALUES (?,?,?)").run(secretHash(secret), now, now + ttlMs);
    return { secret, expiresAt: now + ttlMs };
  }

  /** Use the setup link: an owner key (its secret stays here) and the principal to sign the opener in as. */
  redeemSetup(secret: string, name: string): KeyRow | undefined {
    const now = Date.now();
    const r = this.db.prepare("UPDATE setup_links SET used_at=? WHERE hash=? AND used_at IS NULL AND expires_at > ?").run(now, secretHash(secret), now);
    if (!r.changes) return undefined;
    const { row } = this.auth.createKey(this.freeName(name || "owner"), ["owner"]);
    log.info(`owner setup: key ${row.id} (${row.name}) is the owner now`);
    return row;
  }

  /** Owner recovery (run locally): owner dashboard sessions end; a new setup link. */
  resetOwner(): { secret: string; expiresAt: number; sessionsEnded: number } {
    const owners = this.auth.listKeys().filter((k) => k.scopes.includes("owner")).map((k) => k.id);
    let ended = 0;
    for (const id of [...owners, "client-token"]) ended += this.db.prepare("UPDATE sessions SET revoked_at=? WHERE key_id=? AND revoked_at IS NULL").run(Date.now(), id).changes;
    return { ...this.newSetupLink(), sessionsEnded: ended };
  }

  private freeName(base: string): string {
    const taken = new Set(this.auth.listKeys().filter((k) => !k.revokedAt).map((k) => k.name));
    let n = base.replace(/[^\w.@ -]/g, "-").slice(0, 56) || "key";
    for (let i = 2; taken.has(n); i++) n = `${base.slice(0, 56)}-${i}`;
    return n;
  }

  // ---------------- join codes ----------------
  createJoinCode(o: { name?: string; expiresMin?: number; uses?: number } = {}): { id: string; code: string; expiresAt: number; uses: number } {
    const code = readableCode();
    const id = "jc-" + crypto.randomBytes(4).toString("hex");
    const now = Date.now();
    const expiresAt = now + Math.min(Math.max(o.expiresMin ?? 60, 1), 30 * 24 * 60) * 60_000;
    const uses = Math.min(Math.max(Math.floor(o.uses ?? 1), 1), 1000);
    this.db.prepare("INSERT INTO join_codes (id, hash, name, expires_at, uses_left, created_at) VALUES (?,?,?,?,?,?)").run(id, secretHash(normCode(code)), o.name ?? "", expiresAt, uses, now);
    log.info(`join code ${id} created (${uses} use(s), expires ${new Date(expiresAt).toISOString()})`);
    return { id, code, expiresAt, uses };
  }

  listJoinCodes() {
    return (this.db.prepare("SELECT * FROM join_codes ORDER BY created_at DESC LIMIT 200").all() as JoinRow[]).map((r) => ({
      id: r.id,
      name: r.name,
      expiresAt: r.expires_at,
      usesLeft: r.uses_left,
      used: r.used,
      state: r.revoked_at ? "revoked" : r.uses_left <= 0 ? "used up" : r.expires_at <= Date.now() ? "expired" : "active",
    }));
  }

  revokeJoinCode(id: string): boolean {
    return this.db.prepare("UPDATE join_codes SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(Date.now(), id).changes > 0;
  }

  /**
   * Exchange a join code for this worker's own key; undefined when the code is unknown, used up, expired or revoked.
   * Nobody sees which machine a helper joins for, so not one that has a helper already: approving shows it.
   */
  redeemJoinCode(code: string, workerId: string, kind: "worker" | "helper" = "worker", machine = ""): string | { error: string } | undefined {
    const now = Date.now();
    const hash = secretHash(normCode(code));
    if (kind === "helper" && this.db.prepare("SELECT 1 FROM join_codes WHERE hash=? AND uses_left > 0 AND expires_at > ? AND revoked_at IS NULL").get(hash, now)) {
      const taken = this.auth.otherHelperOn(workerId, machine);
      if (taken) return { error: `${taken} has a helper with a key of its own. Start this one without a join code: it then asks to join, and the owner approves it` };
    }
    const r = this.db.prepare("UPDATE join_codes SET uses_left=uses_left-1, used=used+1 WHERE hash=? AND uses_left > 0 AND expires_at > ? AND revoked_at IS NULL").run(hash, now);
    if (!r.changes) return undefined;
    // The key serves the machine that asked for it (a helper's machine is filled in when it first connects).
    const { key, row } = this.auth.createKey(this.freeName(`${kind} ${workerId}`), [kind], undefined, kind === "worker" ? workerId : `${workerId}@${machine}`);
    log.info(`${kind} ${workerId} joined with a join code: key ${row.id}`);
    return key;
  }

  // ---------------- worker pairing ----------------
  /** A worker without a key asks to join. Returns its request id (the same one while it keeps asking). */
  requestPairing(o: { workerId: string; machine?: string; hostname: string; os: string; address: string; kind?: "worker" | "helper"; cli?: boolean } & ({ secret: string } | { secretHash: string })): PairingRequest | { error: string } {
    this.expire();
    // By its secret's hash: the request gets a code. With the secret itself (an older worker): a fingerprint only.
    const sh = "secretHash" in o ? o.secretHash : secretHash(o.secret);
    const same = [...this.pairing.values()].find((r) => r.secretHash === sh);
    if (same) return same;
    const waiting = [...this.pairing.values()].filter((r) => r.state === "waiting");
    // The same machine asking again (a restart, a new secret): its newer request replaces the older.
    for (const r of waiting) if (addrOf(r.address) === addrOf(o.address) && r.workerId === o.workerId.slice(0, 64) && r.kind === (o.kind ?? "worker")) this.pairing.delete(r.id);
    const left = [...this.pairing.values()].filter((r) => r.state === "waiting");
    if (left.filter((r) => addrOf(r.address) === addrOf(o.address)).length >= MAX_PENDING_PER_ADDRESS)
      return { error: `${MAX_PENDING_PER_ADDRESS} machines from ${o.address} are already waiting for approval; approve or refuse those first` };
    if (left.length >= MAX_PENDING) return { error: "too many machines are waiting for approval; try later" };
    if ("secretHash" in o && !this.mayGiveCode()) return { error: "too many machines have asked to join in the last hour; try later, or use a join code" };
    const r: PairingRequest = {
      id: "pr-" + crypto.randomBytes(4).toString("hex"),
      kind: o.kind ?? "worker",
      workerId: o.workerId.slice(0, 64),
      ...(o.kind === "helper" && o.machine ? { machine: o.machine } : {}),
      hostname: o.hostname.slice(0, 64),
      os: o.os.slice(0, 64),
      address: o.address,
      fingerprint: sh.slice(0, 16),
      at: Date.now(),
      secretHash: sh,
      state: "waiting",
      ...("secretHash" in o ? { nonce: crypto.randomBytes(24).toString("base64url") } : {}),
      ...(o.cli && o.kind !== "helper" ? { cli: true } : {}),
    };
    this.pairing.set(r.id, r);
    log.info(`${r.kind} ${r.workerId} (${r.hostname}, ${r.address}) is waiting for approval, fingerprint ${r.fingerprint}`);
    return r;
  }

  /** The codes are short: whoever could ask for many would get one that matches another's. */
  private mayGiveCode(): boolean {
    const now = Date.now();
    this.codesGiven = this.codesGiven.filter((t) => now - t < 3600_000);
    return this.codesGiven.length < MAX_CODES_PER_HOUR && !!this.codesGiven.push(now);
  }

  approvePairing(id: string): PairingRequest | undefined {
    const r = this.pairing.get(id);
    // One that hasn't sent its secret has no code yet, so nobody can have compared it.
    if (!r || r.state !== "waiting" || (r.nonce && !r.code)) return undefined;
    if (r.cli) r.cliKey = this.auth.createKey(this.freeName(r.workerId), ["submit", "read"]).key;
    r.key = this.auth.createKey(this.freeName(`${r.kind} ${r.workerId}`), [r.kind], undefined, r.kind === "worker" ? r.workerId : `${r.workerId}@${r.machine ?? ""}`).key;
    r.state = "approved";
    log.info(`${r.kind} ${r.workerId} approved (${r.code ? `code ${r.code}` : `fingerprint ${r.fingerprint}`})`);
    return r;
  }

  denyPairing(id: string): boolean {
    const r = this.pairing.get(id);
    if (!r) return false;
    r.state = "denied";
    delete r.key;
    delete r.cliKey;
    return true;
  }

  /**
   * The worker polls with its secret: its keys once approved (handed over once), or the state. The first poll gives
   * the request its code. `peek` leaves the keys for later: setup asks its own user first. `pin` is this
   * coordinator's key pin.
   */
  pollPairing(id: string, secret: string, o: { pin?: string; peek?: boolean } = {}): { state: PairingRequest["state"] | "unknown"; key?: string; cliKey?: string } {
    this.expire();
    const r = this.pairing.get(id);
    if (!r || r.secretHash !== secretHash(secret)) return { state: "unknown" };
    if (r.nonce && !r.code) r.code = pairingCode({ pin: o.pin, secret, nonce: r.nonce });
    if (o.peek) return { state: r.state };
    if (r.state === "approved" && r.key) {
      const { key, cliKey } = r;
      this.pairing.delete(id);
      // The machine set up again under its name: its earlier key would keep the new one out.
      const own = secretHash(key);
      for (const old of this.auth.keysFor(r.kind, r.workerId)) if (old.hash !== own) this.auth.revokeKey(old.id);
      return { state: "approved", key, ...(cliKey ? { cliKey } : {}) };
    }
    if (r.state === "denied") this.pairing.delete(id);
    return { state: r.state };
  }

  pairingView() {
    this.expire();
    return [...this.pairing.values()]
      .filter((r) => !r.nonce || r.code)
      // known: a machine of this name is in the pool already, so this one takes its place.
      .map(({ secretHash: _s, key, cliKey: _c, nonce: _n, ...r }) => ({ ...r, known: this.auth.keysFor(r.kind, r.workerId).length > (key ? 1 : 0) }));
  }

  // ---------------- maison login (device flow) ----------------
  /** With its secret's hash, the request gets a code as pairing does (see pairing.ts); without, from an older CLI, one picked here. */
  requestLogin(name: string, address: string, hash?: string): { id: string; code?: string; secret?: string; nonce?: string; expiresInSec: number } | { error: string } {
    this.expire();
    const waiting = [...this.logins.values()].filter((r) => r.state === "waiting");
    if (waiting.filter((r) => addrOf(r.address) === addrOf(address)).length >= MAX_PENDING_PER_ADDRESS) return { error: `${MAX_PENDING_PER_ADDRESS} logins from ${address} are already waiting; approve or refuse those first` };
    if (waiting.length >= MAX_PENDING) return { error: "too many logins are waiting; try later" };
    const secret = crypto.randomBytes(32).toString("base64url");
    if (hash && !this.mayGiveCode()) return { error: "too many machines have asked for a key in the last hour; try later" };
    const r: LoginRequest = { id: "lr-" + crypto.randomBytes(4).toString("hex"), code: hash ? "" : readableCode(2), ...(hash ? { nonce: crypto.randomBytes(24).toString("base64url") } : {}), name: (name || "cli").replace(/[^\w.@ -]/g, "-").slice(0, 48), address, at: Date.now(), secretHash: hash ?? secretHash(secret), state: "waiting" };
    this.logins.set(r.id, r);
    log.info(`login ${r.code || r.id} requested by ${r.address} as "${r.name}"`);
    return { id: r.id, ...(hash ? { nonce: r.nonce } : { code: r.code, secret }), expiresInSec: LOGIN_TTL_MS / 1000 };
  }

  approveLogin(idOrCode: string, scopes: Scope[]): LoginRequest | undefined {
    this.expire();
    const r = this.logins.get(idOrCode) ?? [...this.logins.values()].find((x) => normCode(x.code) === normCode(idOrCode));
    if (!r || !r.code || r.state !== "waiting") return undefined;
    r.key = this.auth.createKey(this.freeName(r.name), scopes).key;
    r.scopes = scopes;
    r.state = "approved";
    log.info(`login ${r.code} approved with ${scopes.join(", ")}`);
    return r;
  }

  denyLogin(idOrCode: string): boolean {
    const r = this.logins.get(idOrCode) ?? [...this.logins.values()].find((x) => normCode(x.code) === normCode(idOrCode));
    if (!r) return false;
    r.state = "denied";
    delete r.key;
    return true;
  }

  /** Its first poll with the secret gives the request its code. `pin` is this coordinator's key pin. */
  pollLogin(id: string, secret: string, pin?: string): { state: LoginRequest["state"] | "unknown"; key?: string; scopes?: Scope[] } {
    this.expire();
    const r = this.logins.get(id);
    if (!r || r.secretHash !== secretHash(secret)) return { state: "unknown" };
    if (r.nonce && !r.code) r.code = pairingCode({ pin, secret, nonce: r.nonce });
    if (r.state === "approved" && r.key) {
      this.logins.delete(id);
      return { state: "approved", key: r.key, scopes: r.scopes };
    }
    if (r.state === "denied") this.logins.delete(id);
    return { state: r.state };
  }

  loginsView() {
    this.expire();
    return [...this.logins.values()].filter((r) => r.code).map(({ secretHash: _s, key: _k, nonce: _n, ...r }) => r);
  }

  // ---------------- a new browser signing in ----------------
  requestSignin(userAgent: string, address: string): { id: string; code: string; secret: string; expiresInSec: number } | { error: string } {
    this.expire();
    const waiting = [...this.signins.values()].filter((r) => r.state === "waiting");
    if (waiting.filter((r) => addrOf(r.address) === addrOf(address)).length >= MAX_PENDING_PER_ADDRESS) return { error: `${MAX_PENDING_PER_ADDRESS} browsers at this address are waiting already. Approve or deny those on the dashboard, or close their pages and wait two minutes.` };
    if (waiting.length >= MAX_PENDING) return { error: "Too many browsers are waiting to sign in. Try again in a few minutes." };
    // No two cards on the dashboard with the same code.
    let code = readableCode(1);
    while (waiting.some((r) => r.code === code)) code = readableCode(1);
    const secret = crypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    const r: SigninRequest = { id: "sr-" + crypto.randomBytes(4).toString("hex"), code, browser: browserName(userAgent), address, at: now, seen: now, secretHash: secretHash(secret), state: "waiting" };
    this.signins.set(r.id, r);
    log.info(`${r.browser} at ${r.address} asks to sign in (code ${r.code})`);
    return { id: r.id, code, secret, expiresInSec: LOGIN_TTL_MS / 1000 };
  }

  /** The browser gets what the approver's own key gives. An approver without a key (auth off) has none to pass on. */
  approveSignin(id: string, by: Principal): SigninRequest | undefined {
    this.expire();
    const r = this.signins.get(id);
    if (!r || r.state !== "waiting") return undefined;
    r.link = this.auth.createSigninLink(by).secret;
    r.state = "approved";
    log.info(`sign-in ${r.code} (${r.browser} at ${r.address}) approved by ${by.name}`);
    return r;
  }

  denySignin(id: string): boolean {
    const r = this.signins.get(id);
    if (!r || r.state !== "waiting") return false;
    r.state = "denied";
    return true;
  }

  /** How a sign-in stands; once approved, whom it signs in as (once). */
  pollSignin(id: string, secret: string): { state: SigninRequest["state"] | "unknown"; as?: Principal } {
    this.expire();
    const r = this.signins.get(id);
    if (!r || r.secretHash !== secretHash(secret)) return { state: "unknown" };
    r.seen = Date.now();
    if (r.state === "waiting") return { state: "waiting" };
    this.signins.delete(id);
    const as = r.link ? this.auth.redeemLink(r.link) : undefined;
    return r.state === "approved" && as ? { state: "approved", as } : { state: r.state === "denied" ? "denied" : "unknown" };
  }

  signinsView() {
    this.expire();
    return [...this.signins.values()].filter((r) => r.state === "waiting").map(({ id, code, browser, address, at, state }) => ({ id, code, browser, address, at, state }));
  }
}
