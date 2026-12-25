import crypto from "node:crypto";
import type http from "node:http";
import type { Db } from "./sqlite.js";
import { allows, bearer, newKey, safeEqual, secretHash, type Scope } from "@maison/shared";
import { log } from "./log.js";

/** Who made a request, and what it may do. */
export interface Principal {
  /** key: an mk_ key; session: a dashboard cookie; token: the config file's clientToken/enrollmentToken; open: auth is off */
  kind: "key" | "session" | "token" | "open";
  /** The key behind it (sessions too): what revoking acts on. "client-token" for the config file's client token. */
  keyId?: string;
  name: string;
  scopes: Scope[];
  sessionHash?: string;
  /** The key's profile: which tools and models its client gets. */
  profile?: string;
  /** A worker's or helper's key: the machine it serves, "worker-id" or "helper-id@machine". */
  bound?: string;
}

export interface KeyRow {
  id: string;
  name: string;
  scopes: Scope[];
  profile?: string;
  /** The worker id (or "helper-id@machine") this key serves, once known; it can't register as another. */
  bound?: string;
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
}

export const SESSION_COOKIE = "maison_session";
/** The config file's client token works like an owner key until the switch-over retires it. */
const CLIENT_TOKEN_ID = "client-token";
const LINK_TTL_MS = 5 * 60_000;
/** How often open channels (sockets, long requests) are checked against revocations made elsewhere (the local CLI). */
const SWEEP_MS = 2000;

type Row = { id: string; name: string; hash: string; scopes: string; profile: string | null; bound?: string | null; created_at: number; last_used_at: number | null; revoked_at: number | null };

/** How long a browser stays signed in unless `sessionHours` says otherwise: 30 days. */
const SESSION_HOURS = 30 * 24;

export interface SignedIn {
  id: string;
  browser: string;
  address: string;
  /** The name of the key whose sign-in it has. */
  as: string;
  scopes: Scope[];
  at: number;
  seenAt: number;
  until: number;
  /** The browser that asks. */
  current: boolean;
}

/**
 * Keys, dashboard sessions and one-time sign-in links. Every secret is stored as its SHA-256 only.
 * Revoking a key ends its sessions and closes its open channels at once; a revocation written to the database by
 * another process is noticed within SWEEP_MS.
 */
/** A helper is named "machine-user" unless its user picks another name. */
const namedAfter = (helperId: string, machine: string) => helperId === machine || helperId.startsWith(`${machine}-`);

export class Auth {
  private channels = new Map<{ close: () => void }, Principal>();
  private lastUsed = new Map<string, number>();
  private sweeper: NodeJS.Timeout;

  constructor(
    private db: Db,
    private cfg: { requireAuth: boolean; clientToken?: string; enrollmentToken?: string; sessionHours?: number; graceUntil?: string; legacyTokens?: boolean },
  ) {
    this.sweeper = setInterval(() => this.sweep(), SWEEP_MS);
    this.sweeper.unref();
  }

  close() {
    clearInterval(this.sweeper);
  }

  get required() {
    return this.cfg.requireAuth;
  }

  /** In the switch-over's grace window: requests without keys (and plain HTTP) still work. */
  inGrace(now = Date.now()): boolean {
    return !!this.cfg.graceUntil && now < Date.parse(this.cfg.graceUntil);
  }

  get graceUntil(): number | undefined {
    return this.inGrace() ? Date.parse(this.cfg.graceUntil!) : undefined;
  }

  // ---------------- keys ----------------
  createKey(name: string, scopes: Scope[], profile?: string, bound?: string): { key: string; row: KeyRow } {
    if (!/^[\w.@ -]{1,64}$/.test(name)) throw new Error("a key's name is 1-64 letters, digits, spaces or . _ - @");
    if (this.listKeys().some((k) => k.name === name && !k.revokedAt)) throw new Error(`there is already a key named ${name}`);
    const key = newKey();
    const id = "k-" + crypto.randomBytes(5).toString("hex");
    const now = Date.now();
    this.db.prepare("INSERT INTO keys (id, name, hash, scopes, profile, bound, created_at) VALUES (?,?,?,?,?,?,?)").run(id, name, secretHash(key), scopes.join(","), profile ?? null, bound ?? null, now);
    log.info(`key ${id} (${name}) created with ${scopes.join(", ")}${bound ? ` for ${bound}` : ""}`);
    return { key, row: { id, name, scopes, ...(profile ? { profile } : {}), ...(bound ? { bound } : {}), createdAt: now } };
  }

  /**
   * May p connect as machine `id` (a worker id, or "helper-id@machine")? A worker's or helper's own key serves one
   * machine: the one it was issued for (a join code or pairing names it), else the first it connects as, after
   * which no other. A machine with a key of its own can't be taken by another key or the shared enrollment token.
   * The owner's keys (and auth off) may be anything. Returns why not, or undefined.
   */
  claim(p: Principal | undefined, kind: "worker" | "helper", id: string, bind = true): string | undefined {
    if (!p || p.kind === "open" || p.scopes.includes("owner")) return undefined;
    const rows = (this.db.prepare("SELECT * FROM keys WHERE revoked_at IS NULL AND bound IS NOT NULL").all() as Row[]).filter((r) => r.scopes.split(",").includes(kind));
    const sameMachine = (b: string) => (kind === "helper" ? b === id || (b.endsWith("@") && id.startsWith(b)) : b === id);
    const holder = rows.find((r) => sameMachine(r.bound!));
    // A dashboard session counts as the key it was opened with.
    if (p.keyId && p.keyId !== CLIENT_TOKEN_ID) {
      const mine = rows.find((r) => r.id === p.keyId)?.bound ?? (this.db.prepare("SELECT bound FROM keys WHERE id=?").get(p.keyId) as { bound: string | null } | undefined)?.bound ?? undefined;
      if (mine && !sameMachine(mine)) return `this key belongs to ${kind} ${mine}; it can't ${bind ? "connect" : "act"} as ${id}`;
      if (!bind && !mine) return `this key hasn't connected as a ${kind} yet; it can't act for ${id}`;
      // Approved by its name alone, as "id@": the machine is the one in that name, not another the owner never saw.
      if (kind === "helper" && mine?.endsWith("@") && !namedAfter(mine.slice(0, -1), id.slice(mine.length))) return `helper ${mine.slice(0, -1)} was approved without naming ${id.slice(mine.length)}; update Maison there, revoke this key and approve the helper again`;
      if (holder && holder.id !== p.keyId) return `${kind} ${id} has a key of its own; this key can't take its place`;
      // A key nobody approved for this machine doesn't become its second helper, nor take another helper's name.
      if (kind === "helper" && !mine) {
        const at = id.lastIndexOf("@"), [helperId, machine] = [id.slice(0, at), id.slice(at + 1)];
        if (this.keysFor("helper", helperId).length || this.otherHelperOn(helperId, machine)) return `${machine} or ${helperId} has a helper with a key of its own. Start this one without a key: it then asks to join, and the owner approves it`;
      }
      if (bind && (!mine || mine.endsWith("@"))) {
        this.db.prepare("UPDATE keys SET bound=? WHERE id=?").run(id, p.keyId);
        log.info(`key ${p.keyId} (${p.name}) now serves ${kind} ${id} only`);
      }
      return undefined;
    }
    // The shared enrollment token (from before each machine had a key): never in the place of a machine with its own key.
    if (holder) return `${kind} ${id} has a key of its own; connect with it, not the enrollment token`;
    return undefined;
  }

  /** The machine that another helper's key serves already: `machine`, or without one the machine `helperId` is named after. */
  otherHelperOn(helperId: string, machine?: string): string | undefined {
    const rows = this.db.prepare("SELECT * FROM keys WHERE revoked_at IS NULL AND bound LIKE '%@_%'").all() as Row[];
    for (const r of rows.filter((r) => r.scopes.split(",").includes("helper"))) {
      const at = r.bound!.lastIndexOf("@"), m = r.bound!.slice(at + 1);
      if (r.bound!.slice(0, at) !== helperId && (machine ? m === machine : namedAfter(helperId, m))) return m;
    }
    return undefined;
  }

  /** The keys in use that serve this machine: a worker's by its id, a helper's by its id with any machine. */
  keysFor(kind: "worker" | "helper", id: string): { id: string; hash: string }[] {
    const rows = this.db.prepare("SELECT * FROM keys WHERE revoked_at IS NULL AND bound IS NOT NULL").all() as Row[];
    return rows.filter((r) => r.scopes.split(",").includes(kind) && (kind === "worker" ? r.bound === id : r.bound!.startsWith(`${id}@`))).map((r) => ({ id: r.id, hash: r.hash }));
  }

  listKeys(): KeyRow[] {
    return (this.db.prepare("SELECT * FROM keys ORDER BY created_at").all() as Row[]).map(toKeyRow);
  }

  /** Revoke by id or (unrevoked) name. Its sessions end and its open channels close now. */
  revokeKey(idOrName: string): KeyRow | undefined {
    const row = (this.db.prepare("SELECT * FROM keys WHERE id=? OR (name=? AND revoked_at IS NULL) ORDER BY created_at DESC").get(idOrName, idOrName) as Row | undefined);
    if (!row) return undefined;
    if (!row.revoked_at) {
      const now = Date.now();
      this.db.prepare("UPDATE keys SET revoked_at=? WHERE id=?").run(now, row.id);
      this.db.prepare("UPDATE sessions SET revoked_at=? WHERE key_id=? AND revoked_at IS NULL").run(now, row.id);
      log.info(`key ${row.id} (${row.name}) revoked`);
      row.revoked_at = now;
    }
    this.sweep();
    return toKeyRow(row);
  }

  // ---------------- requests ----------------
  /** The principal behind a request, or undefined when it presents nothing valid (and auth is on). */
  resolve(req: Pick<http.IncomingMessage, "headers">): Principal | undefined {
    const token = bearer(req.headers.authorization);
    const p = token ? this.fromToken(token) : this.fromCookie(req.headers.cookie);
    if (p) return p;
    // Auth off: everything is allowed, as before there were keys. (A wrong key is still not an identity.)
    if (!this.cfg.requireAuth) return { kind: "open", name: "anyone (auth is off)", scopes: ["owner"] };
    // The switch-over's grace window: requests without any key still work, as before.
    if (this.inGrace() && !token) return { kind: "open", name: "anyone (switch-over grace window)", scopes: ["owner"] };
    return undefined;
  }

  private fromToken(token: string): Principal | undefined {
    if (token.startsWith("mk_")) {
      const row = this.db.prepare("SELECT * FROM keys WHERE hash=?").get(secretHash(token)) as Row | undefined;
      if (!row || row.revoked_at) return undefined;
      this.touch(row.id);
      return { kind: "key", keyId: row.id, name: row.name, scopes: row.scopes.split(",") as Scope[], ...(row.profile ? { profile: row.profile } : {}) };
    }
    if (this.cfg.legacyTokens === false) return undefined;
    if (this.cfg.clientToken && safeEqual(token, this.cfg.clientToken)) return { kind: "token", keyId: CLIENT_TOKEN_ID, name: "client token", scopes: ["owner"] };
    if (this.cfg.enrollmentToken && safeEqual(token, this.cfg.enrollmentToken)) return { kind: "token", name: "enrollment token", scopes: ["worker"] };
    return undefined;
  }

  private fromCookie(cookie: string | undefined): Principal | undefined {
    const secret = cookieValue(cookie, SESSION_COOKIE);
    if (!secret) return undefined;
    const hash = secretHash(secret);
    const s = this.db.prepare("SELECT key_id, expires_at, revoked_at FROM sessions WHERE hash=?").get(hash) as { key_id: string; expires_at: number; revoked_at: number | null } | undefined;
    if (!s || s.revoked_at || s.expires_at <= Date.now()) return undefined;
    const k = this.keyScopes(s.key_id);
    if (k && Date.now() - (this.lastUsed.get(hash) ?? 0) >= 60_000) {
      this.lastUsed.set(hash, Date.now());
      this.note(() => this.db.prepare("UPDATE sessions SET seen_at=? WHERE hash=?").run(Date.now(), hash));
    }
    // The key's profile comes along: signing in never widens what a key's client gets.
    return k ? { kind: "session", keyId: s.key_id, name: `${k.name} (dashboard)`, scopes: k.scopes, ...(k.profile ? { profile: k.profile } : {}), sessionHash: hash } : undefined;
  }

  /** A key's name and scopes if it is still valid ("client-token" while the config file has one). */
  private keyScopes(keyId: string): { name: string; scopes: Scope[]; profile?: string } | undefined {
    if (keyId === CLIENT_TOKEN_ID) return this.cfg.clientToken && this.cfg.legacyTokens !== false ? { name: "client token", scopes: ["owner"] } : undefined;
    const row = this.db.prepare("SELECT name, scopes, profile, revoked_at FROM keys WHERE id=?").get(keyId) as { name: string; scopes: string; profile: string | null; revoked_at: number | null } | undefined;
    return row && !row.revoked_at ? { name: row.name, scopes: row.scopes.split(",") as Scope[], ...(row.profile ? { profile: row.profile } : {}) } : undefined;
  }

  /** The key with this id while it is in use, as who it is on a request. */
  keyById(id: string): Principal | undefined {
    const k = this.keyScopes(id);
    return k && { kind: "key", keyId: id, ...k };
  }

  private touch(id: string) {
    const now = Date.now();
    if (now - (this.lastUsed.get(id) ?? 0) < 60_000) return;
    this.lastUsed.set(id, now);
    this.note(() => this.db.prepare("UPDATE keys SET last_used_at=? WHERE id=?").run(now, id));
  }

  /** When a key was last used is only a note: nobody is refused because it can't be written (a full disk, a lock). */
  private note(write: () => void) {
    try {
      write();
    } catch (e: any) {
      log.warn(`keys: when it was last used isn't noted: ${e.message}`);
    }
  }

  /** Whether p is still valid now (its key not revoked, its session not ended or expired). */
  stillValid(p: Principal): boolean {
    if (p.kind === "open") return true;
    if (p.sessionHash) {
      const s = this.db.prepare("SELECT expires_at, revoked_at FROM sessions WHERE hash=?").get(p.sessionHash) as { expires_at: number; revoked_at: number | null } | undefined;
      if (!s || s.revoked_at || s.expires_at <= Date.now()) return false;
    }
    return p.keyId ? !!this.keyScopes(p.keyId) : true;
  }

  // ---------------- dashboard sessions ----------------
  /** A session for p's key, in this browser; returns the cookie's secret and how long it lasts. */
  createSession(p: Principal, from: { browser?: string; address?: string } = {}): { secret: string; maxAgeSec: number } {
    if (!p.keyId) throw new Error("only a key or the client token can sign in to the dashboard");
    const secret = crypto.randomBytes(32).toString("base64url");
    const maxAgeSec = Math.round((this.cfg.sessionHours ?? SESSION_HOURS) * 3600);
    const now = Date.now();
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
    this.db.prepare("INSERT INTO sessions (hash, key_id, created_at, expires_at, id, browser, address, seen_at) VALUES (?,?,?,?,?,?,?,?)").run(secretHash(secret), p.keyId, now, now + maxAgeSec * 1000, "sb-" + crypto.randomBytes(6).toString("hex"), from.browser ?? null, from.address ?? null, now);
    return { secret, maxAgeSec };
  }

  /** The browsers signed in now; `me` marks the one that asks. */
  signedIn(me?: Principal): SignedIn[] {
    const rows = this.db.prepare("SELECT * FROM sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY COALESCE(seen_at, created_at) DESC").all(Date.now()) as { hash: string; key_id: string; created_at: number; expires_at: number; id: string; browser: string | null; address: string | null; seen_at: number | null }[];
    return rows.flatMap((r) => {
      const k = this.keyScopes(r.key_id);
      return k ? [{ id: r.id, browser: r.browser ?? "A browser", address: r.address ?? "", as: k.name, scopes: k.scopes, at: r.created_at, seenAt: r.seen_at ?? r.created_at, until: r.expires_at, current: r.hash === me?.sessionHash }] : [];
    });
  }

  /** Sign one browser out: its session ends, and its open pages are cut off now. */
  signOut(id: string): boolean {
    const done = this.db.prepare("UPDATE sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(Date.now(), id).changes > 0;
    if (done) this.sweep();
    return done;
  }

  endSession(cookie: string | undefined) {
    const secret = cookieValue(cookie, SESSION_COOKIE);
    if (!secret) return;
    this.db.prepare("UPDATE sessions SET revoked_at=? WHERE hash=? AND revoked_at IS NULL").run(Date.now(), secretHash(secret));
    this.sweep();
  }

  /** A one-time sign-in link's secret for p's key: valid for 5 minutes, once. */
  createSigninLink(p: Principal): { secret: string; expiresInSec: number } {
    if (!p.keyId) throw new Error("only a key or the client token can make a sign-in link");
    const secret = crypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    this.db.prepare("INSERT INTO signin_links (hash, key_id, created_at, expires_at) VALUES (?,?,?,?)").run(secretHash(secret), p.keyId, now, now + LINK_TTL_MS);
    return { secret, expiresInSec: LINK_TTL_MS / 1000 };
  }

  /** Use a sign-in link: the principal it signs in as, or undefined (unknown, used, expired, or its key revoked). */
  redeemLink(secret: string): Principal | undefined {
    const hash = secretHash(secret);
    const now = Date.now();
    const used = this.db.prepare("UPDATE signin_links SET used_at=? WHERE hash=? AND used_at IS NULL AND expires_at > ?").run(now, hash, now);
    if (!used.changes) return undefined;
    const { key_id } = this.db.prepare("SELECT key_id FROM signin_links WHERE hash=?").get(hash) as { key_id: string };
    const k = this.keyScopes(key_id);
    return k ? { kind: "key", keyId: key_id, name: k.name, scopes: k.scopes, ...(k.profile ? { profile: k.profile } : {}) } : undefined;
  }

  /** A key typed into the sign-in page. */
  principalForKey(key: string): Principal | undefined {
    const p = this.fromToken(key);
    return p && p.keyId ? p : undefined;
  }

  // ---------------- open channels ----------------
  /** Close this channel (a socket, a long request) as soon as p stops being valid. Returns the untrack function. */
  track(p: Principal, close: () => void): () => void {
    if (p.kind === "open") return () => {};
    const ch = { close };
    this.channels.set(ch, p);
    return () => void this.channels.delete(ch);
  }

  private sweep() {
    if (!this.channels.size) return;
    const verdict = new Map<string, boolean>();
    for (const [ch, p] of this.channels) {
      const k = `${p.keyId}|${p.sessionHash ?? ""}`;
      try {
        if (!verdict.has(k)) verdict.set(k, this.stillValid(p));
      } catch (e: any) {
        return log.warn(`keys: can't look whether open connections are still allowed: ${e.message}`); // looked at again in 2 s
      }
      if (verdict.get(k)) continue;
      this.channels.delete(ch);
      try {
        ch.close();
      } catch {}
    }
  }

  /** Whether p may do `need`. */
  static ok(p: Principal | undefined, need: Need): boolean {
    if (need === "public") return true;
    if (!p) return false;
    if (need === "any") return p.scopes.some((s) => s !== "worker" && s !== "helper");
    if (need === "worker|read") return allows(p.scopes, "worker") || allows(p.scopes, "read");
    // A push a helper's managed session starts from.
    if (need === "worker|read|helper") return allows(p.scopes, "worker") || allows(p.scopes, "read") || allows(p.scopes, "helper");
    return allows(p.scopes, need);
  }
}

/** What a route needs: a scope, a worker or reader, any client key, or nothing. */
export type Need = Scope | "public" | "any" | "worker|read" | "worker|read|helper";

export function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim() || undefined;
  }
  return undefined;
}

function toKeyRow(r: Row): KeyRow {
  return {
    id: r.id,
    name: r.name,
    scopes: r.scopes.split(",") as Scope[],
    ...(r.profile ? { profile: r.profile } : {}),
    ...(r.bound ? { bound: r.bound } : {}),
    createdAt: r.created_at,
    ...(r.last_used_at ? { lastUsedAt: r.last_used_at } : {}),
    ...(r.revoked_at ? { revokedAt: r.revoked_at } : {}),
  };
}
