#!/usr/bin/env node
// Every earlier release, and what its data looked like: packaging/releases.json. The upgrade test
// (test/state/upgrade.test.mjs) builds each release's database and config files and upgrades them with this code, so
// a release is tested from every one before it, not only the last.
//
//   node scripts/release/history.mjs add <tag> [--version X.Y.Z]   record a release, from the tag's own source
//   node scripts/release/history.mjs check                          the file matches this checkout's migrations
//
// For each release it keeps the database schema (PRAGMA user_version) and each config file kind's schemaVersion its
// code wrote. Once, for each database migration, it keeps a hash of the migration's code as it was released. The
// test replays this checkout's migrations up to a release's schema to build that release's database, which is only
// the same database if no released migration has changed since: the hashes say so.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const HISTORY = path.join(root, "packaging", "releases.json");
const DB_TS = "packages/coordinator/src/db.ts";
const FORMAT_TS = "packages/shared/src/format.ts";

const hash = (s) => crypto.createHash("sha256").update(s.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);

/**
 * Each migration's code in db.ts, by version: its `up` (its name may be reworded), with addColumn, which ups call.
 * Whitespace doesn't count.
 */
export function migrationHashes(dbTs) {
  const start = dbTs.indexOf("const MIGRATIONS");
  if (start < 0) return {};
  const body = dbTs.slice(start, dbTs.indexOf("\n];", start));
  // addColumn's body: its signature's types were renamed, which changes nothing it does.
  const add = dbTs.match(/function addColumn\([^)]*\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
  const out = {};
  for (const part of body.split(/\n  \{\n    version: /).slice(1)) {
    const v = parseInt(part, 10);
    const up = part.slice(part.indexOf("up:"));
    out[v] = hash(up + (up.includes("addColumn(") ? add : ""));
  }
  return out;
}

/** The highest schemaVersion of each file kind format.ts migrates to; none before format.ts existed. */
export function formatVersions(formatTs) {
  const out = {};
  if (!formatTs) return out;
  const start = formatTs.indexOf("const MIGRATIONS");
  const body = formatTs.slice(start, formatTs.indexOf("\n};", start));
  for (const m of body.matchAll(/^\s+"?([\w-]+)"?: \[(.*)\],?$/gm)) {
    const tos = [...m[2].matchAll(/\bto: (\d+)/g)].map((x) => Number(x[1]));
    out[m[1]] = tos.length ? Math.max(...tos) : 0;
  }
  return out;
}

const show = (ref, file) => {
  try {
    return execFileSync("git", ["-C", root, "show", `${ref}:${file}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
};

export const readHistory = () => JSON.parse(fs.readFileSync(HISTORY, "utf8"));

/** Problems with the history against this checkout's db.ts: a released migration changed, or a release is missing. */
export function checkHistory(h = readHistory(), dbTs = fs.readFileSync(path.join(root, DB_TS), "utf8")) {
  const now = migrationHashes(dbTs);
  const problems = [];
  for (const [v, was] of Object.entries(h.migrations))
    if (now[v] !== was) problems.push(`database migration ${v} changed after it was released: add a new migration instead, and put this one back`);
  for (const r of h.releases) for (let v = 1; v <= r.database; v++) if (!h.migrations[v]) problems.push(`${r.tag} has schema ${r.database}, but migration ${v} has no hash`);
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, tag] = process.argv.slice(2);
  if (cmd === "check") {
    const p = checkHistory();
    for (const s of p) console.error(s);
    if (!p.length) console.log(`${readHistory().releases.length} releases; no released migration has changed`);
    process.exit(p.length ? 1 : 0);
  } else if (cmd === "add" && tag) {
    const at = process.argv.indexOf("--version");
    const dbTs = show(tag, DB_TS);
    if (!dbTs) {
      console.error(`${tag} has no ${DB_TS}`);
      process.exit(2);
    }
    const version = at > 0 ? process.argv[at + 1] : JSON.parse(show(tag, "package.json")).version;
    const hashes = migrationHashes(dbTs);
    const database = Math.max(0, ...Object.keys(hashes).map(Number));
    const h = fs.existsSync(HISTORY) ? readHistory() : { releases: [], migrations: {} };
    if (h.releases.some((r) => r.tag === tag)) {
      console.error(`${tag} is already in ${path.relative(root, HISTORY)}`);
      process.exit(2);
    }
    for (const [v, x] of Object.entries(hashes)) h.migrations[v] ??= x;
    const commit = execFileSync("git", ["-C", root, "rev-list", "-n1", tag], { encoding: "utf8" }).trim();
    h.releases.push({ version, tag, commit, database, formats: formatVersions(show(tag, FORMAT_TS)) });
    fs.writeFileSync(HISTORY, JSON.stringify(h, null, 2) + "\n");
    console.log(`added ${tag} (${version}, database schema ${database})`);
  } else {
    console.error("usage: node scripts/release/history.mjs add <tag> [--version X.Y.Z] | check");
    process.exit(2);
  }
}
