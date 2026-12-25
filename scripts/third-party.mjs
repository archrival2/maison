// Third-party packages Maison runs with: their licences, checked against the allowed list, and their notices for
// copies that carry their code (the single-file CLI, scripts/bundle-cli.mjs).
//   node scripts/third-party.mjs            the runtime packages as a Markdown table (for THIRD-PARTY.md)
//   node scripts/third-party.mjs --check    exit 1 if a runtime package's licence isn't on the allowed list
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Licences a runtime dependency may have: permissive, and compatible with the GPL tools Maison drives. */
export const ALLOWED = ["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD", "BlueOak-1.0.0", "CC0-1.0", "Python-2.0"];

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i;

/** The packages installed for running (not dev), from package-lock.json: name, version, licence, licence texts. */
export function runtimePackages(root = ROOT) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const out = new Map();
  for (const [key, v] of Object.entries(lock.packages ?? {})) {
    if (!key.includes("node_modules/") || v.dev || v.link) continue;
    const name = key.split("node_modules/").pop();
    if (name.startsWith("@maison/")) continue;
    const dir = path.join(root, key);
    let pj = {};
    try {
      pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    } catch {
      continue; // listed for another platform, not installed here
    }
    const license = v.license ?? (typeof pj.license === "string" ? pj.license : pj.licenses?.map((l) => l.type).join(" OR ")) ?? "UNKNOWN";
    const texts = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => LICENSE_FILE.test(f)).sort() : [];
    const id = `${name}@${v.version}`;
    if (!out.has(id)) out.set(id, { name, version: v.version, license, dir, texts, repository: typeof pj.repository === "string" ? pj.repository : pj.repository?.url });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** Whether an SPDX expression is allowed: every part of an AND, any part of an OR. */
export function allowed(expr) {
  const e = expr.replace(/[()]/g, " ").trim();
  if (/\bOR\b/.test(e)) return e.split(/\s+OR\s+/).some((x) => allowed(x));
  return e.split(/\s+AND\s+/).every((x) => ALLOWED.includes(x.trim()));
}

/** The notices for these packages (their licence files, or the licence named where a package ships none). */
export function notices(pkgs) {
  const parts = [];
  for (const p of pkgs) {
    const body = p.texts.map((f) => fs.readFileSync(path.join(p.dir, f), "utf8").trim()).join("\n\n");
    parts.push(`${p.name} ${p.version} (${p.license})${p.repository ? ` ${p.repository.replace(/^git\+/, "")}` : ""}\n\n${body || `Licensed under ${p.license}; the package ships no licence file.`}`);
  }
  return parts.join(`\n\n${"-".repeat(76)}\n\n`);
}

/** The packages a bundle took code from, given esbuild's metafile. */
export function packagesIn(metafile, pkgs) {
  const names = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input.replace(/\\/g, "/"));
    if (m) names.add(m[1]);
  }
  return pkgs.filter((p) => names.has(p.name));
}

/** One row per package and licence (versions left out: they change with every update). */
export function table(pkgs) {
  const rows = [...new Set(pkgs.map((p) => `| ${p.name} | ${p.license} |`))];
  return ["| Package | Licence |", "|---|---|", ...rows].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pkgs = runtimePackages();
  if (process.argv.includes("--check")) {
    const bad = pkgs.filter((p) => !allowed(p.license));
    for (const p of bad) console.error(`${p.name}@${p.version}: ${p.license} is not on the allowed list (scripts/third-party.mjs ALLOWED)`);
    console.log(`${pkgs.length} runtime packages, ${bad.length} not allowed`);
    process.exit(bad.length ? 1 : 0);
  }
  console.log(table(pkgs));
}
