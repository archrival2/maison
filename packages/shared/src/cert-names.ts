import crypto from "node:crypto";

/** [tag, start of content, end of content] of the DER element at `at`. */
export function derElement(b: Buffer, at: number): [number, number, number] {
  const tag = b[at]!;
  let n = b[at + 1]!;
  let start = at + 2;
  if (n & 0x80) {
    const k = n & 0x7f;
    n = 0;
    for (let i = 0; i < k; i++) n = n * 256 + b[start + i]!;
    start += k;
  }
  if (!Number.isInteger(start + n) || start + n > b.length) throw new Error("a certificate that ends too early");
  return [tag, start, start + n];
}
/** The elements inside [start, end). */
export function derChildren(b: Buffer, start: number, end: number): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let at = start; at < end; ) {
    const e = derElement(b, at);
    out.push(e);
    at = e[2];
  }
  return out;
}

const NAME_CONSTRAINTS = Buffer.from([0x55, 0x1d, 0x1e]);

/**
 * The names and addresses a CA certificate may vouch for, from its critical name constraints (Node doesn't read them).
 * undefined: it has none, or some this can't read, so it could vouch for any site.
 */
export function permittedNames(caPem: string): { dns: string[]; ips: number } | undefined {
  try {
    const b = new crypto.X509Certificate(caPem).raw;
    const [, certStart] = derElement(b, 0);
    const [, tbsStart, tbsEnd] = derElement(b, certStart);
    const extensions = derChildren(b, tbsStart, tbsEnd).find(([tag]) => tag === 0xa3);
    if (!extensions) return undefined;
    const [, listStart, listEnd] = derElement(b, extensions[1]);
    for (const [, s, e] of derChildren(b, listStart, listEnd)) {
      const [id, critical, value] = derChildren(b, s, e);
      if (!id || !b.subarray(id[1], id[2]).equals(NAME_CONSTRAINTS)) continue;
      if (critical?.[0] !== 0x01 || !b[critical[1]] || !value) return undefined;
      const [, ncStart, ncEnd] = derElement(b, value[1]);
      const permitted = derChildren(b, ncStart, ncEnd).find(([tag]) => tag === 0xa0);
      if (!permitted) return undefined;
      const dns: string[] = [];
      let ips = 0;
      for (const [, ss, se] of derChildren(b, permitted[1], permitted[2])) {
        const [tag, from, to] = derElement(b, ss);
        // Only a plain name or address: a subtree with a minimum or maximum isn't one of ours.
        if (to !== se) return undefined;
        const v = b.subarray(from, to);
        if (tag === 0x82) dns.push(v.toString("latin1").toLowerCase());
        else if (tag === 0x87) {
          const half = v.length / 2;
          if ((half !== 4 && half !== 16) || !v.subarray(half).every((x) => x === 0xff)) return undefined; // a range
          ips++;
        } else return undefined;
      }
      // A kind that isn't named isn't limited: both must be.
      return dns.length && ips ? { dns, ips } : undefined;
    }
  } catch {}
  return undefined;
}

/** Endings that belong to the internet, not to a machine (two letters are a country's): a certificate limited to "com" could vouch for every .com. */
const PUBLIC_ENDINGS = new Set("com net org edu gov mil int arpa info biz app dev web shop online site cloud xyz page blog tech store live news top pro name mobi".split(" "));

/**
 * Whether a browser may be told to trust this CA: it can vouch for a machine on the network and for nothing else.
 * Allowed are a machine's own name, names under .local, and the very host this machine reaches the pool at.
 */
export function vouchesOnlyForPool(caPem: string, url: string): boolean {
  const names = permittedNames(caPem);
  if (!names) return false;
  const host = new URL(url).hostname.toLowerCase();
  return names.dns.every((n) => {
    if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(n)) return false; // also "" and ".x", which mean everything under them
    if (n.includes(".")) return n.endsWith(".local") || n === host;
    return !/^[a-z]{2}$/.test(n) && n !== "local" && !PUBLIC_ENDINGS.has(n);
  });
}
