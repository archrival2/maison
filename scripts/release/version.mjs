#!/usr/bin/env node
// Maison's version: semantic versions, 0.x until the public 1.0. A 0.x release that changes a command, a
// config file or the database is the next minor version; one with fixes only is the next patch.
//
//   node scripts/release/version.mjs set X.Y.Z     every package.json and package-lock.json, and the CHANGELOG
//                                                  section "## X.Y.Z (not released yet)" dated today
//   node scripts/release/version.mjs notes [X.Y.Z] the release notes: that version's CHANGELOG section (by default
//                                                  this checkout's version)
//   node scripts/release/version.mjs check [TAG]   the versions agree, and the CHANGELOG has this version; with a
//                                                  release's tag, that it is this version's and the section is dated
//
// --root DIR works on another checkout (the tests use a copy).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const at = args.indexOf("--root");
const root = at >= 0 ? path.resolve(args.splice(at, 2)[1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGES = ["", "packages/shared", "packages/coordinator", "packages/worker", "packages/cli"];
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;
const read = (f) => JSON.parse(fs.readFileSync(path.join(root, f), "utf8"));
const write = (f, o) => fs.writeFileSync(path.join(root, f), JSON.stringify(o, null, 2) + "\n");
const changelog = () => fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8");

/** The CHANGELOG's sections, newest first: version, the heading's note in parentheses, and the text under it. */
export function sections(text) {
  const out = [];
  const parts = text.split(/^## /m).slice(1);
  for (const p of parts) {
    const head = p.slice(0, p.indexOf("\n"));
    const m = /^(\d+\.\d+\.\d+\S*)(?: \(([^)]*)\))?/.exec(head);
    if (m) out.push({ version: m[1], note: m[2] ?? "", body: p.slice(p.indexOf("\n") + 1).trim() });
  }
  return out;
}

/** Whether a build (packages/shared/dist/build-info.json) is a release: from the version's own tag, with nothing changed. */
export const isRelease = (info) => info.tag === `v${info.version}` && !String(info.commit).endsWith("-dirty");

/** What is wrong with the versions: package files that disagree, a version that isn't semantic, no CHANGELOG section. */
export function versionProblems(tag) {
  const problems = [];
  const version = read("package.json").version;
  if (!SEMVER.test(version)) problems.push(`package.json's version ${version} isn't a semantic version (X.Y.Z)`);
  for (const p of PACKAGES) {
    const j = read(path.join(p, "package.json"));
    if (j.version !== version) problems.push(`${p || "."}/package.json is ${j.version}, not ${version}`);
    for (const [d, v] of Object.entries(j.dependencies ?? {})) if (d.startsWith("@maison/") && v !== version) problems.push(`${p}/package.json wants ${d} ${v}, not ${version}`);
  }
  const lock = read("package-lock.json");
  for (const p of PACKAGES) if (lock.packages?.[p]?.version !== version) problems.push(`package-lock.json has ${p || "the root"} at ${lock.packages?.[p]?.version}, not ${version}`);
  const section = sections(changelog()).find((s) => s.version === version);
  if (!section) problems.push(`CHANGELOG.md has no section for ${version}`);
  if (tag && tag !== `v${version}`) problems.push(`the tag ${tag} isn't this version's, v${version}`);
  if (tag && section && !/^\d{4}-\d\d-\d\d$/.test(section.note)) problems.push(`CHANGELOG.md's section for ${version} has no date: run node scripts/release/version.mjs set ${version}`);
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, v] = args;
  if (cmd === "set" && v) {
    if (!SEMVER.test(v)) {
      console.error(`${v} isn't a semantic version (X.Y.Z)`);
      process.exit(2);
    }
    for (const p of PACKAGES) {
      const f = path.join(p, "package.json");
      const j = read(f);
      j.version = v;
      for (const d of Object.keys(j.dependencies ?? {})) if (d.startsWith("@maison/")) j.dependencies[d] = v;
      write(f, j);
    }
    const lock = read("package-lock.json");
    lock.version = v;
    for (const p of PACKAGES) {
      const e = lock.packages[p];
      e.version = v;
      for (const d of Object.keys(e.dependencies ?? {})) if (d.startsWith("@maison/")) e.dependencies[d] = v;
    }
    write("package-lock.json", lock);
    // Its section, dated: "## X.Y.Z (not released yet)" becomes "## X.Y.Z (YYYY-MM-DD)".
    const text = changelog();
    const heading = new RegExp(`^## ${v.replace(/\./g, "\\.")} \\(not released yet\\)$`, "m");
    if (!heading.test(text)) {
      console.error(`CHANGELOG.md has no "## ${v} (not released yet)" section: write what changed there first`);
      process.exit(1);
    }
    fs.writeFileSync(path.join(root, "CHANGELOG.md"), text.replace(heading, `## ${v} (${new Date().toISOString().slice(0, 10)})`));
    console.log(`version ${v} in ${PACKAGES.length} package files and package-lock.json; CHANGELOG.md's section is dated`);
  } else if (cmd === "notes") {
    const version = v ?? read("package.json").version;
    const s = sections(changelog()).find((x) => x.version === version);
    if (!s) {
      console.error(`CHANGELOG.md has no section for ${version}`);
      process.exit(1);
    }
    process.stdout.write(`# Maison ${version}${s.note ? ` (${s.note})` : ""}\n\n${s.body}\n`);
  } else if (cmd === "check") {
    const p = versionProblems(v);
    for (const s of p) console.error(s);
    if (!p.length) console.log(`version ${read("package.json").version}: the package files and CHANGELOG.md agree`);
    process.exit(p.length ? 1 : 0);
  } else {
    console.error("usage: node scripts/release/version.mjs set X.Y.Z | notes [X.Y.Z] | check [TAG]  [--root DIR]");
    process.exit(2);
  }
}
