#!/usr/bin/env node
// One index for a set of release archives: SHA256SUMS (sha256sum -c reads it) and release.json (each
// archive's size and SHA-256, and the release's manifest: version, commit, nodeMin, every file's SHA-256).
//
//   node scripts/release/index.mjs <folder with maison-<version>.tar.gz / .zip and maison-<version>/manifest.json>
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const dir = path.resolve(process.argv[2] ?? "release");
const archives = fs.readdirSync(dir).filter((f) => /^maison-[^/]+\.(zip|tar\.gz)$/.test(f)).sort();
if (!archives.length) throw new Error(`no release archives in ${dir}`);
const entries = archives.map((f) => {
  const data = fs.readFileSync(path.join(dir, f));
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, f.replace(/\.(zip|tar\.gz)$/, ""), "manifest.json"), "utf8"));
  } catch {}
  return { file: f, bytes: data.length, sha256: crypto.createHash("sha256").update(data).digest("hex"), manifest };
});
const commits = [...new Set(entries.map((e) => e.manifest?.commit).filter(Boolean))];
if (commits.length > 1) console.error(`warning: the archives come from different commits: ${commits.join(", ")}`);
// What changed, for the page that offers the update.
let changes = [];
try {
  changes = JSON.parse(fs.readFileSync(path.join(dir, archives[0].replace(/\.(zip|tar\.gz)$/, ""), "share", "changes.json"), "utf8"));
} catch {}
fs.writeFileSync(path.join(dir, "SHA256SUMS"), entries.map((e) => `${e.sha256}  ${e.file}\n`).join(""));
const m = entries.find((e) => e.manifest)?.manifest;
fs.writeFileSync(path.join(dir, "release.json"), JSON.stringify({ name: "maison", version: m?.version, commit: commits[0], ...(m?.tag ? { tag: m.tag } : {}), ...(m?.testBuild ? { testBuild: true } : {}), nodeMin: m?.nodeMin, targets: m?.targets, builtAt: m?.builtAt ?? new Date().toISOString(), archives: entries.map(({ manifest, ...e }) => e), changes, files: m?.files }, null, 2) + "\n");
for (const e of entries) console.log(`${e.file.padEnd(28)} ${(e.bytes / 1048576).toFixed(1).padStart(5)} MB  ${e.sha256}`);
