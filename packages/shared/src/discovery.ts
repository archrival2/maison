import dns from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import dgram from "node:dgram";
import { spawn, type ChildProcess } from "node:child_process";
import dnsPacket from "dns-packet";
import path from "node:path";
import { configDir, readJsonFile, writeSecretJson } from "./config.js";
import { Bonjour } from "bonjour-service";
import { MDNS_TYPE } from "./protocol.js";
import { stopChild } from "./child.js";

const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

/** Interfaces that aren't a LAN to other machines: containers, VM switches and bridges, VPN tunnels. */
const VIRTUAL = /^(docker|br-|veth|virbr|vmnet|vboxnet|cni|flannel|podman|lxc|lxd|zt|utun|tun|tap|wg|tailscale|awdl|llw|bridge|ap\d|anpi|vEthernet \((WSL|Default Switch))/i;

export interface LanAddress {
  name: string;
  address: string;
  family: "IPv4" | "IPv6";
  cidr?: string | null;
}

/**
 * This machine's LAN addresses: what mDNS should use, one per interface and family. Internal and virtual
 * interfaces (containers, VM switches, VPN tunnels) and IPv6 link-local addresses are left out.
 */
export function lanAddresses(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): LanAddress[] {
  const out: LanAddress[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list || VIRTUAL.test(name)) continue;
    for (const a of list) {
      if (a.internal || a.mac === "00:00:00:00:00:00") continue;
      if (a.family === "IPv6" && /^fe80:/i.test(a.address)) continue;
      out.push({ name, address: a.address, family: a.family, cidr: a.cidr });
    }
  }
  return out;
}

const v4num = (a: string) => a.split(".").reduce((n, x) => (n << 8) + Number(x), 0) >>> 0;
/** Whether IPv4 `a` is in the subnet of one of `mine` (e.g. 192.168.1.20 with 192.168.1.5/24). */
function sameSubnet(a: string, mine: LanAddress[]): boolean {
  return mine.some((m) => {
    const c = m.family === "IPv4" && m.cidr?.match(/\/(\d+)$/);
    if (!c) return false;
    const bits = Number(c[1]);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (v4num(a) & mask) === (v4num(m.address) & mask);
  });
}

/**
 * The addresses a coordinator's answers carry, as URLs to try, best first: IPv4 on one of this machine's
 * subnets, other IPv4 (not loopback), then routable IPv6 ([...]). Link-local IPv6 needs an interface the URL can't
 * carry, so it isn't offered; neither are addresses no answer could reach (loopback, unspecified).
 */
export function candidateUrls(answers: { addresses?: string[]; port: number }[], mine: LanAddress[] = lanAddresses()): string[] {
  const near: string[] = [];
  const far: string[] = [];
  const v6: string[] = [];
  for (const a of answers)
    for (const addr of a.addresses ?? []) {
      if (IPV4.test(addr)) {
        if (/^(127\.|0\.|169\.254\.)/.test(addr)) continue;
        (sameSubnet(addr, mine) ? near : far).push(`http://${addr}:${a.port}`);
      } else if (addr.includes(":") && !/^(fe80:|::1$|::$)/i.test(addr)) v6.push(`http://[${addr}]:${a.port}`);
    }
  return [...new Set([...near, ...far, ...v6])];
}

/**
 * The first URL whose /healthz answers within `ms` (all tried at once; the earlier in the list wins a tie). A
 * coordinator that accepts only HTTPS says so there (`https: true`): its https address is returned instead.
 */
export async function firstReachable(urls: string[], ms = 2000): Promise<string | undefined> {
  if (!urls.length) return undefined;
  const results = await Promise.all(
    urls.map(async (u): Promise<string | undefined> => {
      try {
        const r = await fetch(`${u}/healthz`, { signal: AbortSignal.timeout(ms) });
        if (r.status >= 500) return undefined;
        const j = (await r.json().catch(() => ({}))) as { https?: unknown };
        return j?.https === true && u.startsWith("http:") ? u.replace(/^http:/, "https:") : u;
      } catch {
        return undefined;
      }
    }),
  );
  return results.find((x) => x !== undefined);
}

type Answer = { addresses?: string[]; port: number; host?: string };

/** The machine a .local name means: mac-mini for mac-mini.local, and for maison-mac-mini.local, which a pool announces (not on a Mac). */
const machineOf = (host = "") => host.toLowerCase().split(".")[0]!.replace(/^maison-/, "");

/** The questions a querier sends: PTR for the service type. */
const SERVICE = `_${MDNS_TYPE}._tcp.local`;
const MDNS_V4 = "224.0.0.251";

/**
 * Read a coordinator's answers out of an mDNS response: its port (SRV) and addresses (A/AAAA), plus the address the
 * response came from, which is the coordinator's own (some responders send only the PTR and SRV).
 */
export function answersFromResponse(packet: { answers?: any[]; additionals?: any[] }, from?: string, service = SERVICE): Answer[] {
  const records = [...(packet.answers ?? []), ...(packet.additionals ?? [])];
  const ours = records.filter((r) => r.type === "PTR" && String(r.name).toLowerCase() === service).map((r) => String(r.data).toLowerCase());
  const out: Answer[] = [];
  for (const inst of ours) {
    const srv = records.find((r) => r.type === "SRV" && String(r.name).toLowerCase() === inst);
    if (!srv?.data?.port) continue;
    const target = String(srv.data.target ?? "").toLowerCase();
    const addrs = records.filter((r) => (r.type === "A" || r.type === "AAAA") && String(r.name).toLowerCase() === target).map((r) => String(r.data));
    out.push({ port: srv.data.port, host: target, addresses: [...new Set([...addrs, ...(from ? [from] : [])])] });
  }
  return out;
}

/**
 * The query packet: one PTR question with the QU bit (RFC 6762 5.4: answer by unicast). Sent from a port other than
 * 5353 it is also a "legacy unicast" query (6.7), which every responder answers straight to the sender: so the answer
 * can't be lost to another program holding 5353 (avahi, Bonjour) or to a Wi-Fi network that drops multicast.
 */
export function queryPacket(id = 0, service = SERVICE): Buffer {
  const buf: Buffer = dnsPacket.encode({ type: "query", id, flags: 0, questions: [{ type: "PTR", name: service, class: "IN" }] });
  buf.writeUInt16BE(0x8001, buf.length - 2); // QU bit on the (only) question's class
  return buf;
}

/**
 * A responder's unicast reply to an mDNS query, for bonjour-service, which answers only by multicast: the
 * records `recordsFor(name, type)` holds for each question, with SRV/TXT and A/AAAA as additionals. A query from a
 * port other than 5353 is a legacy unicast query (RFC 6762 6.7): the reply echoes its id and questions and caps TTLs
 * at 10 s. A query from 5353 may have asked for a unicast answer (QU; the decoder drops that bit), so it gets one too:
 * a duplicate of the multicast answer at worst. The packet (for multicast-dns's send), or undefined when nothing
 * asked is ours.
 */
export function unicastReply(recordsFor: (name: string, type: string) => any[], query: { id?: number; questions?: { name: string; type: string }[] }, fromPort: number): object | undefined {
  const legacy = fromPort !== 5353;
  const answers: any[] = [];
  let additionals: any[] = [];
  for (const q of query.questions ?? []) {
    const found = q.type === "ANY" ? ["PTR", "SRV", "TXT", "A", "AAAA"].flatMap((t) => recordsFor(q.name, t)) : recordsFor(q.name, q.type);
    answers.push(...found);
    for (const r of found.filter((x) => x.type === "PTR")) additionals.push(...recordsFor(r.data, "SRV"), ...recordsFor(r.data, "TXT"));
  }
  if (!answers.length) return undefined;
  for (const t of new Set([...answers, ...additionals].filter((r) => r.type === "SRV").map((r) => r.data.target)))
    additionals.push(...recordsFor(t, "A"), ...recordsFor(t, "AAAA"));
  additionals = additionals.filter((r) => !answers.includes(r));
  const fix = (r: any) => (legacy ? { ...r, ttl: Math.min(r.ttl ?? 10, 10), flush: false } : r);
  return {
    type: "response",
    id: legacy ? (query.id ?? 0) : 0,
    flags: 1 << 10, // authoritative
    ...(legacy ? { questions: (query.questions ?? []).map((q) => ({ name: q.name, type: q.type, class: "IN" })) } : {}),
    answers: answers.map(fix),
    additionals: [...new Set(additionals)].map(fix),
  };
}

/**
 * Make a bonjour-service responder also answer each query by unicast to whoever asked, using its internals
 * (server.mdns, server.recordsFor): a querier next to avahi, or on Wi-Fi that drops multicast, still hears it.
 */
export function answerUnicast(b: Bonjour, warn: (m: string) => void = () => {}): void {
  const server = (b as any).server;
  server?.mdns?.on("query", (q: any, rinfo: { address: string; port: number }) => {
    try {
      const reply = unicastReply((name, type) => server.recordsFor(name, type), q, rinfo.port);
      if (reply) server.mdns.send(reply, { port: rinfo.port, address: rinfo.address });
    } catch (e) {
      warn(`mDNS unicast answer to ${rinfo.address}:${rinfo.port} failed: ${(e as Error).message}`);
    }
  });
}

/** RFC 6762's retransmissions within a window: 0, 1 s, 2 s, then 4 s. */
export const QUERY_AT = [0, 1000, 2000, 4000];

/**
 * Ask for _maison._tcp from an ephemeral port on each LAN IPv4 interface (the legacy unicast queries above),
 * retransmitting on QUERY_AT; `found` gets every answer. Returns a stop function.
 */
function unicastQuerier(ifaces: (string | undefined)[], timeoutMs: number, found: (a: Answer) => void, type: string): () => void {
  const service = `_${type}._tcp.local`;
  const sockets: dgram.Socket[] = [];
  const timers: NodeJS.Timeout[] = [];
  for (const iface of ifaces) {
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    sockets.push(sock);
    sock.on("error", () => {}); // a network that refuses multicast: the other sources still run
    sock.on("message", (msg, rinfo) => {
      try {
        const p = dnsPacket.decode(msg);
        if (p.type === "response") for (const a of answersFromResponse(p, rinfo.address, service)) found(a);
      } catch {}
    });
    sock.bind({ port: 0, address: iface }, () => {
      try {
        if (iface) sock.setMulticastInterface(iface);
        sock.setMulticastTTL(255);
      } catch {}
      for (const at of QUERY_AT.filter((t) => t < timeoutMs))
        timers.push(setTimeout(() => sock.send(queryPacket(0, service), 5353, MDNS_V4, () => {}), at));
    });
  }
  return () => {
    for (const t of timers) clearTimeout(t);
    for (const s of sockets)
      try {
        s.close();
      } catch {}
  };
}

/** Where the system's own mDNS (avahi on Linux) can be asked too: its resolved answers, as `found`. */
function avahiBrowse(timeoutMs: number, found: (a: Answer) => void, type: string): () => void {
  if (process.platform !== "linux") return () => {};
  let p: ChildProcess | undefined;
  try {
    p = spawn("avahi-browse", ["-r", "-p", "-t", `_${type}._tcp`], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return () => {};
  }
  p.on("error", () => {}); // not installed
  let buf = "";
  p.stdout?.on("data", (d) => {
    buf += d;
    let n;
    while ((n = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, n);
      buf = buf.slice(n + 1);
      // =;iface;IPv4;name;_maison._tcp;local;host.local;192.168.1.5;7878;"txt"...
      const f = line.split(";");
      if (f[0] === "=" && f[7] && Number(f[8])) found({ addresses: [f[7]], port: Number(f[8]), host: f[6] });
    }
  });
  const t = setTimeout(() => stopChild(p), timeoutMs);
  return () => {
    clearTimeout(t);
    stopChild(p);
  };
}

/**
 * Find a coordinator advertising _maison._tcp (on every LAN interface, IPv4 and IPv6; robust on Wi-Fi and
 * next to avahi). Three sources at once: unicast-answer queries from an ephemeral port per LAN interface,
 * retransmitted at 0, 1, 2 and 4 s; the multicast browse on 5353 (bonjour-service); and avahi's own resolver where
 * it is installed. Once one answer has addresses, the others get 400 ms more, then the first address whose /healthz
 * answers wins: one on this machine's own subnet first, so a coordinator's container or VPN addresses don't win.
 * If none answers, an answer's advertised URL (usually a .local name). With `name`, only the pool on that machine.
 */
export function discoverCoordinator(timeoutMs = 5000, opts: { type?: string; avahi?: boolean; multicastBrowse?: boolean; name?: string } = {}): Promise<string | undefined> {
  // The other opts are for tests: another service type (so a test's stand-in is never a real pool's), one source alone.
  const type = opts.type ?? MDNS_TYPE;
  return new Promise((resolve) => {
    const mine = lanAddresses();
    // One socket per LAN IPv4 interface: multicast goes out through one interface otherwise.
    const v4 = [...new Set(mine.filter((m) => m.family === "IPv4").map((m) => m.address))];
    const ifaces = v4.length > 1 ? v4 : [undefined];
    // (Bonjour passes its options on to multicast-dns, whose `interface` its types omit.)
    const bs = opts.multicastBrowse === false ? [] : ifaces.map((iface) => new Bonjour((iface ? { interface: iface } : {}) as any, () => {}));
    const answers: Answer[] = [];
    let fallback: string | undefined;
    let finished = false;
    let settle: NodeJS.Timeout | undefined;
    const browsers: { stop: () => void }[] = [];
    const stops: (() => void)[] = [];
    const wanted = (a: { host?: string }) => !opts.name || machineOf(a.host) === machineOf(opts.name);
    const add = (a: Answer) => {
      if (finished || !a.addresses?.length || !wanted(a)) return;
      answers.push(a);
      // Other sources' and interfaces' answers arrive within moments: wait briefly for them, then try what we have.
      settle ??= setTimeout(finish, 400);
    };
    const finish = async () => {
      if (finished) return;
      finished = true;
      clearTimeout(t);
      clearTimeout(settle);
      for (const b of browsers) b.stop();
      for (const b of bs) b.destroy();
      for (const s of stops) s();
      resolve((await firstReachable(candidateUrls(answers, mine))) ?? fallback);
    };
    const t = setTimeout(finish, timeoutMs);
    const found = (svc: { addresses?: string[]; txt?: unknown; host: string; port: number }) => {
      if (!wanted(svc)) return;
      // An answer without addresses (e.g. while the coordinator re-registers after a restart) is kept as a last
      // resort, not used: its txt url is a .local name, which is what fails to resolve in some contexts.
      fallback ??= (svc.txt as Record<string, string> | undefined)?.url ?? `http://${svc.host}:${svc.port}`;
      add(svc);
    };
    if (opts.multicastBrowse !== false) for (const b of bs) browsers.push(b.find({ type }, found));
    stops.push(unicastQuerier(ifaces, timeoutMs, add, type));
    if (opts.avahi !== false) stops.push(avahiBrowse(timeoutMs, add, type));
  });
}

const cacheFile = () => path.join(configDir(), "resolved-hosts.json");
/** The addresses that worked; a damaged file is as none (the next one is written over it). */
function addresses(): Record<string, string> {
  try {
    return readJsonFile<Record<string, string>>(cacheFile()) ?? {};
  } catch {
    return {};
  }
}
function remember(host: string, address: string) {
  if (!IPV4.test(address)) return; // only addresses: a name here would defeat the cache's purpose
  try {
    const c = addresses();
    if (c[host] === address) return;
    c[host] = address;
    writeSecretJson(cacheFile(), c);
  } catch {}
}

/**
 * Turn a *.local coordinator URL into one with an IPv4 address. Windows' .local resolution is
 * intermittent, so: resolve once (no later re-resolve by fetch/WebSocket), else mDNS discovery, else
 * the last address that worked (cached in <config>/resolved-hosts.json). The pool found on the network has to be on
 * the machine that was named, unless there is a `pin`: then any will do (its machine may have a new name), since the
 * caller refuses one with another key.
 */
export async function resolveCoordinatorUrl(
  url: string,
  log?: (m: string) => void,
  deps: { pin?: string; lookup?: (host: string) => Promise<string>; discover?: (timeoutMs: number, name?: string) => Promise<string | undefined> } = {},
): Promise<string> {
  const lookup = deps.lookup ?? (async (h: string) => (await dns.lookup(h, { family: 4 })).address);
  const discover = deps.discover ?? ((ms: number, name?: string) => discoverCoordinator(ms, { name }));
  const u = new URL(url);
  const host = u.hostname;
  if (!host.endsWith(".local")) return url;
  const withAddr = (a: string) => {
    u.hostname = a;
    return u.toString().replace(/\/+$/, "");
  };
  try {
    const address = await lookup(host);
    remember(host, address);
    return withAddr(address);
  } catch {}
  let found = await discover(3000, deps.pin ? undefined : host);
  // Anyone on the network can answer: an address given with https stays https, since what is sent there may be secret.
  if (u.protocol === "https:") found = found?.replace(/^http:/i, "https:");
  let foundHost: string | undefined;
  try {
    foundHost = found ? new URL(found).hostname : undefined;
  } catch {}
  if (found && foundHost && IPV4.test(foundHost)) {
    log?.(`${host} does not resolve here; using ${found} (found via mDNS)`);
    remember(host, foundHost);
    return found;
  }
  const cached = addresses()[host];
  if (cached && IPV4.test(cached)) {
    log?.(`${host} does not resolve here; using last known address ${cached}`);
    return withAddr(cached);
  }
  if (found) {
    log?.(`${host} does not resolve here and no address is known; trying ${found} (found via mDNS)`);
    return found;
  }
  return url;
}
