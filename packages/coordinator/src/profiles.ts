// Profiles: what one client sees and gets. A profile in coordinator.json names the MCP tools a client may use,
// the models it is offered, default needs for the jobs it submits, and a timeout cap. A request gets profiles from
// its key (keys create --profile), from the address it used (/mcp/p/<name>, /v1/p/<name>/...), and from the MCP
// client's own name (clientProfiles). Profiles only take things away: with several, a client gets what all of them
// allow, and never more than its key's scopes. With auth off, the address and the client's name are all there is.
import type { Principal } from "./auth.js";
import type { Requirements } from "@maison/shared";
import { globRe } from "@maison/shared";

export interface Profile {
  description?: string;
  /** MCP tools offered (default: all the key's scopes allow). */
  tools?: string[];
  /** Models offered, by id or "<owner>/<server>/<model id>", * for any part (default: all). */
  models?: string[];
  /** Requirements added to the jobs this client submits when it doesn't set them. */
  needs?: Partial<Pick<Requirements, "os" | "labels" | "workerId">>;
  /** The longest timeout a job from this client may ask for. */
  maxTimeoutSec?: number;
  /** This client's jobs always run in the sandbox. */
  sandbox?: boolean;
}

export interface Applied {
  names: string[];
  tools?: Set<string>;
  models?: string[][];
  needs: Profile["needs"];
  maxTimeoutSec?: number;
  sandbox?: boolean;
}

export class ProfileError extends Error {}


/** The profiles that apply to one request, combined. */
export function applyProfiles(all: Record<string, Profile> | undefined, o: { who?: Principal; address?: string; client?: string; clientProfiles?: Record<string, string> }): Applied {
  const names: string[] = [];
  const add = (n: string | undefined, why: string) => {
    if (!n || names.includes(n)) return;
    if (!all?.[n]) throw new ProfileError(`no profile "${n}" (${why}); coordinator.json has: ${Object.keys(all ?? {}).join(", ") || "none"}`);
    names.push(n);
  };
  add(o.who?.profile, `the key ${o.who?.name}'s profile`);
  add(o.address, "in the address");
  const byClient = o.client ? o.clientProfiles?.[o.client] : undefined;
  // A client's own name can't be checked: it only picks a profile when nothing stronger did.
  if (!names.length && byClient) add(byClient, `clientProfiles["${o.client}"]`);
  const ps = names.map((n) => all![n]);
  const out: Applied = { names, needs: {} };
  for (const p of ps) {
    if (p.tools) out.tools = out.tools ? new Set(p.tools.filter((t) => out.tools!.has(t))) : new Set(p.tools);
    if (p.models) (out.models ??= []).push(p.models);
    if (p.sandbox) out.sandbox = true;
    if (p.maxTimeoutSec !== undefined) out.maxTimeoutSec = Math.min(out.maxTimeoutSec ?? Infinity, p.maxTimeoutSec);
    for (const [k, v] of Object.entries(p.needs ?? {})) if (!(k in out.needs!)) (out.needs as any)[k] = v;
  }
  return out;
}

/** Whether a model is offered: by its id, or "<owner>/<server>/<id>". */
export function modelAllowed(a: Applied, model: { id: string; key?: string }): boolean {
  return (a.models ?? []).every((list) => list.some((p) => globRe(p).test(model.id) || (!!model.key && globRe(p).test(`${model.key}/${model.id}`))));
}

/** A model the profile offers, by its id or on one of the servers that has it. */
export function offeredModel(a: Applied, id: string, targets: { model: string; key: string }[]): boolean {
  return !a.models || modelAllowed(a, { id }) || targets.some((t) => t.model === id && modelAllowed(a, { id, key: t.key }));
}

/** A job's requirements and timeout with the profile's defaults and cap. */
export function applyToJob<T extends { requirements?: Requirements; timeoutSec?: number }>(a: Applied, input: T, defaultTimeoutSec: number): T {
  if (!a.names.length) return input;
  const req = { ...(input.requirements ?? {}) } as Requirements;
  for (const [k, v] of Object.entries(a.needs ?? {})) if ((req as any)[k] === undefined) (req as any)[k] = v;
  if (a.sandbox) req.sandbox = true; // not the client's to turn off
  const out = { ...input, requirements: req };
  if (a.maxTimeoutSec !== undefined) {
    const t = input.timeoutSec;
    if (t !== undefined && t > a.maxTimeoutSec) throw new ProfileError(`timeout ${t} s is over this client's limit of ${a.maxTimeoutSec} s (profile ${a.names.join(", ")})`);
    if (input.timeoutSec === undefined) out.timeoutSec = Math.min(defaultTimeoutSec, a.maxTimeoutSec);
  }
  return out;
}

/** Recent clients for the dashboard: who used the coordinator, with which key and profile, how often. */
export class Clients {
  private seen = new Map<string, { name: string; version?: string; key?: string; profile?: string; via: string; address: string; lastSeen: number; count: number }>();
  /** MCP clientInfo from an initialize request, remembered per address and user agent (the HTTP transport is stateless). */
  private names = new Map<string, { name: string; version?: string; at: number }>();

  remember(addr: string, ua: string, info: { name?: unknown; version?: unknown }) {
    if (typeof info.name !== "string") return;
    this.names.set(`${addr}\0${ua}`, { name: info.name.slice(0, 100), ...(typeof info.version === "string" ? { version: info.version.slice(0, 40) } : {}), at: Date.now() });
    if (this.names.size > 500) this.names.delete(this.names.keys().next().value!);
  }
  nameOf(addr: string, ua: string) {
    const n = this.names.get(`${addr}\0${ua}`);
    return n && Date.now() - n.at < 86_400_000 ? n : undefined;
  }

  see(o: { addr: string; ua: string; via: string; who?: Principal; profile: string[] }) {
    const n = this.nameOf(o.addr, o.ua);
    const name = n?.name ?? (o.ua.split(/[\s/]/)[0] || "(unknown)");
    const k = `${name}\0${o.who?.keyId ?? ""}\0${o.via}\0${o.profile.join(",")}`;
    const cur = this.seen.get(k);
    this.seen.delete(k);
    this.seen.set(k, {
      name,
      ...(n?.version ? { version: n.version } : {}),
      ...(o.who && o.who.kind !== "open" ? { key: o.who.name } : {}),
      ...(o.profile.length ? { profile: o.profile.join(" + ") } : {}),
      via: o.via,
      address: o.addr,
      lastSeen: Date.now(),
      count: (cur?.count ?? 0) + 1,
    });
    if (this.seen.size > 100) this.seen.delete(this.seen.keys().next().value!);
  }

  list() {
    return [...this.seen.values()].reverse();
  }
}
