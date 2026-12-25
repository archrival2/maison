import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spkiPin } from "@maison/shared";
import { log } from "./log.js";
import { makeCa, makeServerCert } from "./x509.js";

/**
 * The coordinator's own certificates. One CA key per coordinator, kept like its other secrets (mode 600
 * in the config folder): its public key is what Maison's workers and CLIs pin. Its certificate is name-constrained to
 * the coordinator's own names and addresses, so trusting it in a browser can't vouch for any other site. The server
 * certificate is short-lived and signed by it; both are reissued (same CA key) when names or addresses change or
 * expiry nears, which needs no re-pairing.
 *
 * A browser keeps the CA certificate it was told to trust, with the addresses of that day. So a client that asks for
 * the coordinator by name gets a second server certificate with its names only: that one stays inside what the browser
 * trusts when the network hands the machine another address.
 */
export interface TlsFiles {
  key: string;
  cert: string;
  /** PEM of the CA certificate (what clients install and keep). */
  ca: string;
  /** base64 SHA-256 of the CA's public key (SubjectPublicKeyInfo): the pin. */
  pin: string;
  names: string[];
  /** The certificate for a client that asks by name, and those names. */
  named?: { cert: string; dns: string[] };
}

const SERVER_DAYS = 90;
const CA_DAYS = 3650;

/**
 * The names and addresses this coordinator answers to (cert SANs and CA name constraints). Not localhost, 127.0.0.1
 * or ::1 unless the owner names them (publicUrl, allowedHosts): a browser on another machine that trusts this CA
 * must not let it vouch for that machine's own local services.
 */
export function ownNames(publicUrl: string, extra: string[] = []): { dns: string[]; ips: string[] } {
  const short = os.hostname().replace(/\.local$/, "").split(".")[0].toLowerCase();
  const dns = new Set([short, `${short}.local`, ...extra.filter((h) => !/^[\d.:]+$/.test(h))]);
  const ips = new Set<string>();
  try {
    const h = new URL(publicUrl).hostname.replace(/^\[|\]$/g, "");
    (/^[\d.]+$/.test(h) || h.includes(":") ? ips : dns).add(h.toLowerCase());
  } catch {}
  for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) if (!a.internal && (a.family === "IPv4" || (a.family === "IPv6" && !a.address.startsWith("fe80")))) ips.add(a.address);
  for (const h of extra) if (/^[\d.:]+$/.test(h)) ips.add(h);
  return { dns: [...dns].sort(), ips: [...ips].sort() };
}


function writeSecret(file: string, data: string) {
  fs.writeFileSync(file, data, { mode: 0o600, flush: true });
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

const newKeyPem = () => crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;

/**
 * Whether cert (PEM) was made for every one of `names` (recorded beside it when made: Node can't read name
 * constraints) and is valid for at least `days` more days.
 */
function covers(certPem: string, madeFor: string[] | undefined, names: string[], days: number): boolean {
  try {
    const c = new crypto.X509Certificate(certPem);
    if (new Date(c.validTo).getTime() - Date.now() < days * 86400_000) return false;
    return !!madeFor && names.every((n) => madeFor.includes(n));
  } catch {
    return false;
  }
}

/** Make or refresh the CA and server certificate in `dir` (the coordinator's config folder). */
export function ensureTls(dir: string, publicUrl: string, extraNames: string[] = []): TlsFiles {
  const tdir = path.join(dir, "tls");
  fs.mkdirSync(tdir, { recursive: true, mode: 0o700 });
  const f = (n: string) => path.join(tdir, n);
  const want = ownNames(publicUrl, extraNames);
  if (!fs.existsSync(f("ca.key"))) writeSecret(f("ca.key"), newKeyPem());
  if (!fs.existsSync(f("server.key"))) writeSecret(f("server.key"), newKeyPem());
  const host = os.hostname().replace(/\.local$/, "").split(".")[0];
  // Told apart by the key as well: a browser's list may hold the certificate of a pool this machine ran before.
  const caName = `Maison pool on ${host} (${crypto.createHash("sha256").update(crypto.createPublicKey(fs.readFileSync(f("ca.key"), "utf8")).export({ type: "spki", format: "der" })).digest("hex").slice(0, 6).toUpperCase()})`;
  let caChanged = false;
  const all = [...want.dns, ...want.ips];
  const made = (() => {
    try {
      return JSON.parse(fs.readFileSync(f("names.json"), "utf8")) as { ca?: string[]; server?: string[]; named?: string[] };
    } catch {
      return {};
    }
  })();
  // The CA certificate: reissued with the same key when the names it may vouch for change.
  const caCert = fs.existsSync(f("ca.crt")) ? fs.readFileSync(f("ca.crt"), "utf8") : "";
  if (!covers(caCert, made.ca, all, 365)) {
    fs.writeFileSync(f("ca.crt.new"), makeCa({ key: fs.readFileSync(f("ca.key"), "utf8"), commonName: caName, days: CA_DAYS, dns: want.dns, ips: want.ips }), { flush: true });
    fs.renameSync(f("ca.crt.new"), f("ca.crt"));
    made.ca = all;
    caChanged = true;
    log.info(`tls: CA certificate ${caCert ? "reissued (same key)" : "made"} for ${[...want.dns, ...want.ips].join(", ")}`);
  }
  const srv = fs.existsSync(f("server.crt")) ? fs.readFileSync(f("server.crt"), "utf8") : "";
  if (caChanged || !covers(srv, made.server, all, 30)) {
    fs.writeFileSync(
      f("server.crt.new"),
      makeServerCert({ key: fs.readFileSync(f("server.key"), "utf8"), caKey: fs.readFileSync(f("ca.key"), "utf8"), caCert: fs.readFileSync(f("ca.crt"), "utf8"), commonName: host, days: SERVER_DAYS, dns: want.dns, ips: want.ips }),
      { flush: true },
    );
    fs.renameSync(f("server.crt.new"), f("server.crt"));
    made.server = all;
    log.info(`tls: server certificate ${srv ? "renewed" : "made"} (valid ${SERVER_DAYS} days)`);
  }
  const byName = fs.existsSync(f("server-names.crt")) ? fs.readFileSync(f("server-names.crt"), "utf8") : "";
  if (caChanged || made.named?.length !== want.dns.length || !covers(byName, made.named, want.dns, 30)) {
    fs.writeFileSync(
      f("server-names.crt.new"),
      makeServerCert({ key: fs.readFileSync(f("server.key"), "utf8"), caKey: fs.readFileSync(f("ca.key"), "utf8"), caCert: fs.readFileSync(f("ca.crt"), "utf8"), commonName: host, days: SERVER_DAYS, dns: want.dns, ips: [] }),
      { flush: true },
    );
    fs.renameSync(f("server-names.crt.new"), f("server-names.crt"));
    made.named = want.dns;
  }
  fs.writeFileSync(f("names.json"), JSON.stringify(made) + "\n");
  const ca = fs.readFileSync(f("ca.crt"), "utf8");
  // The chain the server presents: its certificate, then the CA's.
  return { key: fs.readFileSync(f("server.key"), "utf8"), cert: fs.readFileSync(f("server.crt"), "utf8") + ca, ca, pin: spkiPin(ca), names: [...want.dns, ...want.ips], named: { cert: fs.readFileSync(f("server-names.crt"), "utf8") + ca, dns: want.dns } };
}
