// Stand-ins for a Mac's Command Line Tools (7c tests): swift, codesign, lipo, hdiutil, security and run (which runs a
// built "executable"). host.json beside them says what this Mac can do: {"archs": ["arm64"], "native": "arm64",
// "identities": ["Developer ID Application: Test (TEAM123456)"]}. Executables are text: "FAKE-MACHO arch=A,B" and
// what the package prints. Every call is logged to runs.log.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const here = path.dirname(fileURLToPath(import.meta.url));
export const host = { archs: ["arm64"], native: "arm64", identities: [], ...(fs.existsSync(path.join(here, "host.json")) ? JSON.parse(fs.readFileSync(path.join(here, "host.json"), "utf8")) : {}) };
export const argv = process.argv.slice(2);
export const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
export const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
export function log(name) {
  fs.appendFileSync(path.join(here, "runs.log"), `${name} ${argv.join(" ")}\n`);
}
export function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}
/** Every file under dir, relative path -> base64. */
export function pack(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p).split(path.sep).join("/");
      if (e.isSymbolicLink()) out[rel] = { link: fs.readlinkSync(p) };
      else if (e.isDirectory()) walk(p);
      else out[rel] = fs.readFileSync(p).toString("base64");
    }
  };
  walk(dir);
  return out;
}
export function unpack(files, dir) {
  for (const [rel, v] of Object.entries(files)) {
    const p = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (typeof v === "string") fs.writeFileSync(p, Buffer.from(v, "base64"));
  }
}
