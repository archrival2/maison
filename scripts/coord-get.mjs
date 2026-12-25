#!/usr/bin/env node
// GET a coordinator URL for container-update.sh and print the body; exit 1 on any failure.
//   node coord-get.mjs URL [--ca FILE]
// --ca: trust that CA certificate (the coordinator's own, kept beside worker.json) for this request.
// The key, if any, comes from the environment variable MAISON_KEY (never on a command line).
import fs from "node:fs";
import tls from "node:tls";

const [url, ...rest] = process.argv.slice(2);
const i = rest.indexOf("--ca");
const ca = i >= 0 ? rest[i + 1] : undefined;
if (ca && fs.existsSync(ca)) tls.setDefaultCACertificates([...tls.getCACertificates("default"), fs.readFileSync(ca, "utf8")]);
try {
  const key = process.env.MAISON_KEY;
  const r = await fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(3000) });
  if (!r.ok) process.exit(1);
  process.stdout.write(await r.text());
} catch {
  process.exit(1);
}
