import crypto from "node:crypto";
import https from "node:https";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import tls from "node:tls";
import { resolveCoordinatorUrl } from "./discovery.js";
import type { PoolAddress } from "./pairing.js";

/**
 * Pinning the coordinator's key. A coordinator with its own certificates has one CA key; Maison's
 * workers and CLIs record that key's hash (the pin) when they join, are approved or log in, and keep the CA
 * certificate. They trust that certificate for this process only, and when the coordinator's certificates change
 * (renewed, new names after a move) they fetch the CA certificate again and accept it only if its key matches the pin.
 */

/** base64 SHA-256 of a certificate's public key (SubjectPublicKeyInfo, DER): the form curl and git pin. */
export function spkiPin(certPem: string): string {
  const der = new crypto.X509Certificate(certPem).publicKey.export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(der).digest("base64");
}

/**
 * The one certificate in `pem`. A pin is the hash of one key: with a second certificate behind the first, the second
 * would be trusted although nobody compared it.
 */
function oneCertificate(pem: string): string {
  if ((pem.match(/-----BEGIN /g) ?? []).length !== 1) throw new Error("the coordinator must send exactly one certificate");
  return new crypto.X509Certificate(pem).toString();
}

const trusted = new Set<string>();
/** Trust this CA certificate in this process (fetch, WebSocket, https), besides the system's. */
export function trustCoordinatorCa(caPem: string | undefined) {
  const ca = caPem && oneCertificate(caPem);
  if (!ca || trusted.has(ca)) return;
  trusted.add(ca);
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), ...trusted]);
}

export class PinMismatch extends Error {
  constructor(readonly url: string, readonly pinned: string, readonly got: string) {
    super(`the coordinator at ${url} presents a different key (pinned ${pinned.slice(0, 16)}..., got ${got.slice(0, 16)}...): refusing it. If the pool really was replaced, join or log in again with --fingerprint and the one its Access page shows.`);
  }
}

/** A pool answers at `url`, but refuses the name in it (the coordinator's requestGuard). */
export class NameRefused extends Error {
  constructor(url: string) {
    const u = new URL(url);
    super(`The machine at ${u.hostname} runs Maison, but its pool doesn't know the name ${u.hostname} yet. Open its dashboard by its IP address. Under Settings, Advanced, set Address to https://${u.host}, and restart Maison on that machine. Or use the IP address here too.`);
  }
}

/** Whether `ca` signed `leaf`, itself or through the certificates that were presented with it. */
function issuedBy(leaf: crypto.X509Certificate | undefined, ca: crypto.X509Certificate): boolean {
  const signed = (c: crypto.X509Certificate, by: crypto.X509Certificate) => c.fingerprint256 === by.fingerprint256 || (c.checkIssued(by) && c.verify(by.publicKey));
  for (let c = leaf, n = 0; c && n < 10; n++) {
    if (signed(c, ca)) return true;
    const next: crypto.X509Certificate | undefined = c.issuerCertificate;
    c = next && next.fingerprint256 !== c.fingerprint256 && signed(c, next) ? next : undefined;
  }
  return false;
}

/**
 * The coordinator's CA certificate and pin, read from GET /api/ca without trusting anything yet. Over HTTPS it
 * also checks that the certificate the server presented was issued by that CA. With `pin`, a different key throws
 * PinMismatch.
 */
export function fetchCoordinatorCa(url: string, pin?: string, timeoutMs = 10_000): Promise<{ ca: string; pin: string }> {
  const u = new URL("/api/ca", url);
  return new Promise((resolve, reject) => {
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.get(u, { rejectUnauthorized: false, timeout: timeoutMs, agent: false } as https.RequestOptions, (res) => {
      const leaf = u.protocol === "https:" ? (res.socket as tls.TLSSocket).getPeerX509Certificate?.() : undefined;
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (body += d));
      res.on("end", () => {
        try {
          if (res.statusCode === 403 && /"error":"Host '.*' is not allowed/.test(body)) throw new NameRefused(url);
          if (res.statusCode !== 200) throw new Error(`GET ${u}: HTTP ${res.statusCode}`);
          const j = JSON.parse(body) as { ca?: string };
          if (!j.ca) throw new Error(`${url} has no certificate of its own (tls off)`);
          const pem = oneCertificate(j.ca);
          const got = spkiPin(pem);
          if (pin && got !== pin) throw new PinMismatch(url, pin, got);
          if (u.protocol === "https:") {
            const ca = new crypto.X509Certificate(pem);
            if (!issuedBy(leaf, ca))
              throw new Error(`the certificate ${url} presents was not issued by the CA it sends`);
          }
          resolve({ ca: pem, pin: got });
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`GET ${u}: timed out`)));
    req.on("error", reject);
  });
}

/** The pins of every certificate a server presents (leaf to root), and whether it verifies to `ca` alone (not the system's CAs) for its name. */
export function probeChain(url: string, ca?: string, timeoutMs = 10_000): Promise<{ pins: string[]; trusted: boolean; nameOk: boolean }> {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port: Number(u.port || 443), servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false, ...(ca ? { ca: [ca] } : {}), timeout: timeoutMs } as tls.ConnectionOptions, () => {
      const pins: string[] = [];
      let c: any = sock.getPeerCertificate(true);
      const seen = new Set<string>();
      while (c?.raw && !seen.has(c.fingerprint256)) {
        seen.add(c.fingerprint256);
        pins.push(spkiPin(new crypto.X509Certificate(c.raw).toString()));
        c = c.issuerCertificate;
      }
      const leaf = sock.getPeerCertificate();
      const nameOk = !tls.checkServerIdentity(host, leaf as tls.PeerCertificate);
      const trusted = sock.authorized && nameOk;
      sock.end();
      resolve({ pins, trusted, nameOk });
    });
    sock.on("timeout", () => sock.destroy(new Error(`${url}: TLS handshake timed out`)));
    sock.on("error", reject);
  });
}

export interface CoordinatorTrust {
  coordinatorPin?: string;
  coordinatorCa?: string;
}

/**
 * What to keep of the certificate a pool sent along with a key: one certificate, whose key is the pin the pool names
 * and, when `pin` is known already, that one. Undefined from a pool without HTTPS.
 */
export function trustFrom(url: string, c: { pin?: string; ca?: string } | undefined, pin?: string): Required<CoordinatorTrust> | undefined {
  if (!c?.pin && !pin) return undefined;
  const ca = oneCertificate(String(c?.ca ?? ""));
  const got = spkiPin(ca);
  if (got !== (pin ?? c!.pin)) throw new PinMismatch(url, pin ?? c!.pin!, got);
  return { coordinatorPin: got, coordinatorCa: ca };
}

/**
 * Before talking to an https coordinator: check that it presents the pinned key, and trust its CA certificate in
 * this process. Without a pin yet, the key seen now is recorded (trust on first use). When the key matches but the
 * kept CA certificate no longer verifies (renewed, new names), the coordinator's current CA certificate is fetched,
 * checked against the pin and kept. Returns the state to save when it changed; throws PinMismatch.
 */
export async function ensureTrusted(url: string, st: CoordinatorTrust, say: (m: string) => void = () => {}): Promise<CoordinatorTrust | undefined> {
  if (!url.startsWith("https:")) return undefined;
  // A kept certificate that isn't the pinned one is fetched again below.
  let kept: string | undefined;
  try {
    kept = trustFrom(url, { ca: st.coordinatorCa }, st.coordinatorPin)?.coordinatorCa;
  } catch {}
  const { pins, trusted } = await probeChain(url, kept);
  if (st.coordinatorPin && !pins.includes(st.coordinatorPin)) throw new PinMismatch(url, st.coordinatorPin, pins[pins.length - 1] ?? "none");
  if (kept && trusted) {
    trustCoordinatorCa(kept);
    return undefined;
  }
  const got = await fetchCoordinatorCa(url, st.coordinatorPin);
  if (!st.coordinatorPin) say(`trusting the coordinator's key ${got.pin} (first use; compare it with the dashboard's access page)`);
  else say("the coordinator's certificate changed with the same key; keeping the new one");
  trustCoordinatorCa(got.ca);
  return { coordinatorPin: got.pin, coordinatorCa: got.ca };
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * A pinned https address that its certificate can vouch for. The coordinator's CA leaves out loopback names (a
 * browser that trusts it must not let it vouch for that machine's own local services), so a worker or CLI on the
 * coordinator's machine configured with 127.0.0.1 uses this machine's LAN address instead, which the certificate
 * covers. Kept as is when it verifies (e.g. the owner listed 127.0.0.1 in publicUrl or allowedHosts).
 */
export async function verifiableUrl(url: string, st: CoordinatorTrust): Promise<string> {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (u.protocol !== "https:" || !LOOPBACK.has(host) || !st.coordinatorPin) return url;
  try {
    // Only when the pinned key answers there and its certificate doesn't name the loopback host; anything else is
    // left to ensureTrusted (a different key is refused there).
    const p = await probeChain(url, st.coordinatorCa, 3000);
    if (p.nameOk || !p.pins.includes(st.coordinatorPin)) return url;
  } catch {
    return url;
  }
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list ?? [])
      if (!a.internal && a.family === "IPv4") {
        u.hostname = a.address;
        return u.toString().replace(/\/+$/, "");
      }
  return url;
}

/**
 * The pool at `url`, checked before anything secret is sent: its key against `pin` when there is one, else the key
 * seen now (trust on first use). Send keys and codes to what this returns, with poolRequest.
 */
export async function checkedPool(url: string, pin?: string): Promise<PoolAddress> {
  const base = (await resolveCoordinatorUrl(url, undefined, { pin })).replace(/\/+$/, "");
  try {
    const got = await fetchCoordinatorCa(base, pin);
    return { base: await verifiableUrl(base.replace(/^http:/, "https:"), { coordinatorPin: got.pin, coordinatorCa: got.ca }), ...got };
  } catch (e) {
    if (pin || !/tls off|HTTP 404/.test((e as Error).message)) throw e;
    return { base };
  }
}
