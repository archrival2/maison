// The egress proxy of a sandboxed job: the job's only way out. It forwards HTTPS (CONNECT) and plain HTTP to
// the hosts the job may reach (its toolchain's package registries, an agent's provider) and refuses the rest,
// recording what it refused for the job's report. It runs in the worker, outside the sandbox; the job reaches it
// through HTTPS_PROXY / HTTP_PROXY (macOS: a localhost port the sandbox allows; Linux: a unix socket bound into the
// job's network namespace, see sandbox.ts).
import http from "node:http";
import dns from "node:dns";
import net from "node:net";
import fs from "node:fs";

export type Egress = {
  /** "127.0.0.1:PORT" or the unix socket's path. */
  address: string;
  port?: number;
  /** Refused destinations, "host:port", in order, each once. */
  denied: string[];
  /** Destinations reached. */
  allowed: string[];
  close(): Promise<void>;
};

/** Headers about the connection to the proxy itself. A "trailer" sent on makes Node throw: this proxy passes none on. */
const PROXY_ONLY = ["proxy-connection", "proxy-authorization", "proxy-authenticate", "keep-alive", "te", "trailer", "upgrade"];
const endToEnd = (h: http.IncomingHttpHeaders) => Object.fromEntries(Object.entries(h).filter(([k]) => !PROXY_ONLY.includes(k)));

/** Does `host` match an allowed pattern: "registry.npmjs.org" exactly, "*.nuget.org" any subdomain of nuget.org. */
export function hostAllowed(host: string, allow: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return allow.some((p) => {
    const q = p.toLowerCase().trim();
    if (q === "*") return true;
    if (q.startsWith("*.")) return h.endsWith(q.slice(1)) && h.length > q.length - 1;
    return h === q;
  });
}

const PORTS = new Set([443, 80]);

// (An IPv4 address written as an IPv6 one, "::ffff:7f00:1", is found by the IPv4 rules.)
const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8);
LOOPBACK.addAddress("0.0.0.0");
LOOPBACK.addAddress("::1", "ipv6");
LOOPBACK.addAddress("::", "ipv6");

/** This machine itself: its own services (the helper's hook, a local model server, the coordinator) aren't a job's. */
export function loopbackAddress(a: string): boolean {
  const x = a.replace(/%.*$/, "");
  return net.isIP(x) !== 0 && LOOPBACK.check(x, net.isIPv6(x) ? "ipv6" : "ipv4");
}

export async function startEgress(o: { allow: string[]; socketPath?: string; log?: (l: string) => void }): Promise<Egress> {
  const denied: string[] = [];
  const allowed: string[] = [];
  const note = (list: string[], d: string) => list.includes(d) || (list.length < 200 && list.push(d));
  // "host" or "*.domain": HTTPS and HTTP ports; "host:port": that port only (a private registry).
  const exact = (host: string, port: number) => o.allow.some((p) => p.toLowerCase() === `${host.toLowerCase()}:${port}`);
  const ok = (host: string, port: number) => (PORTS.has(port) && hostAllowed(host, o.allow.filter((p) => !p.includes(":")))) || exact(host, port);
  // A name that resolves to this machine (localhost, a rebinding domain) is refused at connect, unless the owner
  // named that exact host:port (a registry on this machine).
  const lookupFor = (host: string, port: number): net.LookupFunction => (h, opts, cb) =>
    dns.lookup(h, { ...opts, all: true }, (err, list) => {
      const done = cb as (...a: unknown[]) => void;
      if (err) return done(err);
      if (!exact(host, port) && list.some((x) => loopbackAddress(x.address))) {
        refuse(`${host} (this machine)`, port);
        return done(Object.assign(new Error(`${host} is this machine, which a sandboxed job doesn't reach`), { code: "EACCES" }));
      }
      // As asked: every address (net's happy eyeballs), or the first.
      if ((opts as { all?: boolean }).all) return done(null, list);
      done(null, list[0]?.address, list[0]?.family);
    });
  const literalLoopback = (host: string, port: number) => net.isIP(host) !== 0 && loopbackAddress(host) && !exact(host, port);
  const refuse = (host: string, port: number) => {
    note(denied, `${host}:${port}`);
    o.log?.(`sandbox: refused network to ${host}:${port} (not among this job's allowed hosts)`);
  };
  const server = http.createServer((req, res) => {
    req.on("error", () => res.destroy());
    res.on("error", () => undefined);
    // Plain HTTP through the proxy: an absolute URL.
    let u: URL;
    try {
      u = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end("maison sandbox: only proxy requests\n");
      return;
    }
    const port = Number(u.port || 80);
    if (u.protocol !== "http:" || !ok(u.hostname, port) || literalLoopback(u.hostname.replace(/^\[|\]$/g, ""), port)) {
      refuse(u.hostname, port);
      res.writeHead(403, { "content-type": "text/plain" }).end(`maison sandbox: ${u.hostname}:${port} isn't among this job's allowed hosts\n`);
      return;
    }
    note(allowed, `${u.hostname}:${port}`);
    const failed = (e: Error) => (res.headersSent ? res.destroy() : res.writeHead(502).end(`maison sandbox: ${e.message}\n`));
    // What either side sent and Node refuses to send on fails this request, not the worker.
    try {
      const up = http.request({ host: u.hostname, port, method: req.method, path: u.pathname + u.search, headers: endToEnd(req.headers), lookup: lookupFor(u.hostname, port) }, (r) => {
        r.on("error", failed);
        try {
          res.writeHead(r.statusCode ?? 502, endToEnd(r.headers));
          r.pipe(res);
        } catch (e) {
          r.destroy();
          failed(e as Error);
        }
      });
      up.on("error", failed);
      up.on("close", () => res.headersSent || failed(new Error("no answer"))); // (a 101, say)
      res.on("close", () => res.writableFinished || up.destroy()); // the job stopped listening
      req.pipe(up);
    } catch (e) {
      failed(e as Error);
    }
  });
  const tunnels = new Set<net.Socket>();
  server.on("connect", (req, sock: net.Socket, head) => {
    tunnels.add(sock);
    // A job's connection may reset at any point: never let that reach the worker.
    sock.on("error", () => sock.destroy());
    sock.on("close", () => tunnels.delete(sock));
    const m = String(req.url ?? "").match(/^\[?([^\]]+?)\]?:(\d+)$/);
    const host = m?.[1] ?? "";
    const port = Number(m?.[2] ?? 0);
    if (!m || !ok(host, port) || literalLoopback(host, port)) {
      refuse(host || String(req.url), port);
      sock.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nmaison sandbox: ${host}:${port} isn't among this job's allowed hosts\n`);
      return;
    }
    note(allowed, `${host}:${port}`);
    const up = net.connect({ port, host, lookup: lookupFor(host, port) }, () => {
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    const end = () => (up.destroy(), sock.destroy());
    up.on("error", () => (sock.writable ? sock.end("HTTP/1.1 502 Bad Gateway\r\n\r\n") : undefined, end()));
    sock.on("error", end);
    sock.on("close", end);
  });
  server.on("clientError", (_e, sock) => sock.destroy());
  if (o.socketPath) {
    fs.rmSync(o.socketPath, { force: true });
    await new Promise<void>((r, j) => server.once("error", j).listen(o.socketPath, () => r()));
    fs.chmodSync(o.socketPath, 0o666); // the job (perhaps another account) connects to it
  } else await new Promise<void>((r, j) => server.once("error", j).listen(0, "127.0.0.1", () => r()));
  const a = server.address();
  const port = typeof a === "object" && a ? a.port : undefined;
  return {
    address: o.socketPath ?? `127.0.0.1:${port}`,
    port,
    denied,
    allowed,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
        for (const t of tunnels) t.destroy();
        if (o.socketPath) fs.rmSync(o.socketPath, { force: true });
      }),
  };
}
