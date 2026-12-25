// The coordinator's certificates, made in-process: a release must not need an openssl program (a clean
// Linux has none, nor a Windows machine without Git). Just enough DER to write the two certificates tls.ts issues
// (a name-constrained CA, and the server certificate it signs), ECDSA P-256 with SHA-256, signed with node:crypto.
import crypto from "node:crypto";
import { derChildren, derElement as element } from "@maison/shared";

// --- DER -------------------------------------------------------------------------------------------------------
function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const b: number[] = [];
  for (let v = n; v > 0; v >>= 8) b.unshift(v & 0xff);
  return Buffer.from([0x80 | b.length, ...b]);
}
const tlv = (tag: number, ...content: Buffer[]) => {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...c: Buffer[]) => tlv(0x30, ...c);
const set = (...c: Buffer[]) => tlv(0x31, ...c);
const explicit = (n: number, ...c: Buffer[]) => tlv(0xa0 | n, ...c);
const octets = (b: Buffer) => tlv(0x04, b);
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, "utf8"));
/** A non-negative INTEGER from big-endian bytes (minimal, with a 0 byte when the top bit is set). */
function integer(bytes: Buffer): Buffer {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  let b = bytes.subarray(i);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}
const int = (n: number) => integer(Buffer.from(n.toString(16).padStart(2, "0").replace(/^(.(..)*)$/, "0$1"), "hex"));
function oid(dotted: string): Buffer {
  const p = dotted.split(".").map(Number);
  const out = [p[0] * 40 + p[1]];
  for (const v of p.slice(2)) {
    const b = [v & 0x7f];
    for (let x = v >>> 7; x > 0; x >>>= 7) b.unshift(0x80 | (x & 0x7f));
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
}
/** A BIT STRING of whole bytes (a key, a signature). */
const bits = (b: Buffer) => tlv(0x03, Buffer.from([0]), b);
/** KeyUsage-style named bits (bit 0 is the first): minimal, its unused trailing bits counted. */
function namedBits(set: number[]): Buffer {
  const top = Math.max(...set);
  const bytes = Buffer.alloc(Math.floor(top / 8) + 1);
  for (const n of set) bytes[n >> 3] |= 0x80 >> (n & 7);
  return tlv(0x03, Buffer.from([7 - (top & 7)]), bytes);
}
function time(d: Date): Buffer {
  const iso = d.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z"; // YYYYMMDDHHMMSSZ
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(iso.slice(2), "ascii")) : tlv(0x18, Buffer.from(iso, "ascii"));
}

// --- names -----------------------------------------------------------------------------------------------------
/** The bytes of an IPv4 or IPv6 address. */
export function ipBytes(ip: string): Buffer {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return Buffer.from(ip.split(".").map(Number));
  const [head, tail = ""] = ip.includes("::") ? ip.split("::") : [ip, undefined as unknown as string];
  const parts = (s: string) => (s ? s.split(":") : []);
  let h = parts(head);
  let t = ip.includes("::") ? parts(tail) : [];
  // An IPv4 tail (::ffff:1.2.3.4) is two groups.
  const v4 = (a: string[]) => {
    const last = a[a.length - 1];
    if (last && last.includes(".")) {
      const b = ipBytes(last);
      a.splice(a.length - 1, 1, b.readUInt16BE(0).toString(16), b.readUInt16BE(2).toString(16));
    }
    return a;
  };
  if (ip.includes("::")) t = v4(t);
  else h = v4(h);
  const groups = ip.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  if (groups.length !== 8) throw new Error(`not an IP address: ${ip}`);
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16), i * 2));
  return out;
}
const dnsName = (d: string) => tlv(0x82, Buffer.from(d, "ascii"));
const ipName = (b: Buffer) => tlv(0x87, b);
const cn = (s: string) => seq(set(seq(oid("2.5.4.3"), utf8(s))));

// --- extensions ------------------------------------------------------------------------------------------------
const ext = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));
/** The SubjectPublicKeyInfo of a key (DER), and the key bytes in it (what a key identifier hashes). */
function spki(key: crypto.KeyObject): { der: Buffer; keyBits: Buffer } {
  const der = crypto.createPublicKey(key).export({ type: "spki", format: "der" });
  // SEQUENCE { AlgorithmIdentifier, BIT STRING }: the BIT STRING is the last element; skip its tag, length and the
  // unused-bits byte.
  const pub = crypto.createPublicKey(key).export({ format: "jwk" }) as { x: string; y: string };
  const keyBits = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, "base64url"), Buffer.from(pub.y, "base64url")]);
  return { der, keyBits };
}
/** RFC 5280's method 1 key identifier: SHA-1 of the public key bits (what openssl's "hash" makes). */
const keyId = (keyBits: Buffer) => crypto.createHash("sha1").update(keyBits).digest();

export interface Issued {
  /** PEM. */
  cert: string;
}

const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));

function sign(tbs: Buffer, caKey: crypto.KeyObject): string {
  const sig = crypto.sign("sha256", tbs, { key: caKey, dsaEncoding: "der" });
  const der = seq(tbs, ECDSA_SHA256, bits(sig));
  return `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n$/, "")}\n-----END CERTIFICATE-----\n`;
}

const serial = () => integer(Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(15)]));

/**
 * A self-signed CA certificate, name-constrained to `dns` and `ips` (each IP exactly: a full mask), path length 0,
 * that can sign certificates and CRLs only.
 */
export function makeCa(o: { key: string; commonName: string; days: number; dns: string[]; ips: string[]; now?: Date }): string {
  const key = crypto.createPrivateKey(o.key);
  const { der, keyBits } = spki(key);
  const now = o.now ?? new Date();
  const name = cn(o.commonName);
  const permitted = [
    ...o.dns.map((d) => seq(dnsName(d))),
    ...o.ips.map((ip) => {
      const b = ipBytes(ip);
      return seq(ipName(Buffer.concat([b, Buffer.alloc(b.length, 0xff)])));
    }),
  ];
  const tbs = seq(
    explicit(0, int(2)),
    serial(),
    ECDSA_SHA256,
    name,
    seq(time(now), time(new Date(now.getTime() + o.days * 86400_000))),
    name,
    der,
    explicit(
      3,
      seq(
        ext("2.5.29.19", true, seq(bool(true), int(0))), // basicConstraints CA:TRUE, pathlen:0
        ext("2.5.29.15", true, namedBits([5, 6])), // keyUsage keyCertSign, cRLSign
        ext("2.5.29.14", false, octets(keyId(keyBits))), // subjectKeyIdentifier
        ext("2.5.29.30", true, seq(tlv(0xa0, ...permitted))), // nameConstraints permitted
      ),
    ),
  );
  return sign(tbs, key);
}

/** A server certificate for `dns` and `ips`, signed by the CA (its certificate PEM and key PEM). */
export function makeServerCert(o: { key: string; caKey: string; caCert: string; commonName: string; days: number; dns: string[]; ips: string[]; now?: Date }): string {
  const key = crypto.createPrivateKey(o.key);
  const caKey = crypto.createPrivateKey(o.caKey);
  const ca = new crypto.X509Certificate(o.caCert);
  // The issuer is the CA's subject, byte for byte: taken from the CA certificate itself.
  const issuer = caSubjectDer(ca.raw);
  const now = o.now ?? new Date();
  const san = [...o.dns.map(dnsName), ...o.ips.map((ip) => ipName(ipBytes(ip)))];
  const tbs = seq(
    explicit(0, int(2)),
    serial(),
    ECDSA_SHA256,
    issuer,
    seq(time(now), time(new Date(now.getTime() + o.days * 86400_000))),
    cn(o.commonName),
    spki(key).der,
    explicit(
      3,
      seq(
        ext("2.5.29.19", true, seq()), // basicConstraints CA:FALSE
        ext("2.5.29.15", true, namedBits([0])), // keyUsage digitalSignature
        ext("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))), // extendedKeyUsage serverAuth
        ext("2.5.29.17", false, seq(...san)), // subjectAltName
        ext("2.5.29.35", false, seq(tlv(0x80, keyId(spki(caKey).keyBits)))), // authorityKeyIdentifier keyid
      ),
    ),
  );
  return sign(tbs, caKey);
}

// --- reading the CA's subject back ----------------------------------------------------------------------------
/** The subject Name (DER) of a certificate (DER). */
function caSubjectDer(cert: Buffer): Buffer {
  const [, certStart] = element(cert, 0); // Certificate
  const [, tbsStart, tbsEnd] = element(cert, certStart); // TBSCertificate
  const fields = derChildren(cert, tbsStart, tbsEnd);
  // version [0], serial, signature, issuer, validity, subject
  const i = fields[0][0] === 0xa0 ? 5 : 4;
  // The element whole, its tag and length included: from where the one before it ends.
  return cert.subarray(fields[i - 1][2], fields[i][2]);
}
