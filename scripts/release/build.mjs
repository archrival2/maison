#!/usr/bin/env node
// Build Maison's release: one folder, and one archive, for every OS and architecture. It holds Maison's own
// code and its npm libraries, bundled; nothing native, nothing compiled. Node (22.19+, or 24.5+ on Node 24) and git are
// prerequisites the machine has, like any other third-party program: never bundled.
//
//   npm run build && node scripts/release/build.mjs [--out release] [--indicators]
//
// Built from the version's own tag (v0.2.0, with nothing changed), it is a release; anything else is a test build.
//
//   maison-<version>/
//     bin/maison                 launcher (sh): $MAISON_NODE or node on PATH runs lib/maison.mjs
//     bin/maison.cmd             the same for Windows
//     lib/maison.mjs             maison coordinator|worker|helper ARGS runs that program; anything else, the CLI
//     lib/cli.mjs, coordinator.mjs, worker.mjs, helper.mjs    start a program: this release's, or a newer one's that
//                                an update put in place (lib/hand-over.mjs). Services run these: <node> lib/worker.mjs run
//     lib/programs/*.mjs         the programs themselves, each with its npm libraries
//     lib/worker/*.js            programs the worker starts on their own (apple, oci, imgdiff, agent-run, summary-thread)
//     share/static, share/setup, share/plugins, share/gnome-shell, share/changes.json, share/eval/summaries
//     Maison Indicator.app, indicator/    the macOS and Windows indicators, with --indicators
//     manifest.json              version, commit, nodeMin, targets ["any"], SHA-256 of every file
//     LICENSE, THIRD-PARTY.md
//
// Every bundle checks the Node running it first, and says clearly when it is too old.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { notices, packagesIn, runtimePackages } from "../third-party.mjs";
import { changes } from "./changes.mjs";
import { isRelease } from "./version.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (n) => {
  const i = process.argv.indexOf(n);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const info = JSON.parse(fs.readFileSync(path.join(root, "packages/shared/dist/build-info.json"), "utf8"));
const { NODE_MIN, NODE_RULE, nodeSupported } = await import(new URL("../../packages/shared/dist/runtime.js", import.meta.url).href);
const { writeZip } = await import(new URL("../../packages/coordinator/dist/zip.js", import.meta.url).href);
const { PROGRAM_COMMANDS } = await import(new URL("../../packages/cli/dist/commands.js", import.meta.url).href);
const name = `maison-${info.version}`;
const outRoot = path.resolve(arg("--out") ?? path.join(root, "release"));
const out = path.join(outRoot, name);
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: exit ${r.status ?? r.signal}`);
};
const step = (m) => console.log(`release: ${m}`);

fs.rmSync(out, { recursive: true, force: true });
for (const d of ["bin", "lib/worker", "lib/programs", "share"]) fs.mkdirSync(path.join(out, d), { recursive: true });

// The first lines of every bundle: refuse an old Node clearly (before anything that needs a newer one loads), say
// where the release is, answer --version, and give bundled CommonJS libraries a require().
const banner = (program) =>
  [
    `import { createRequire as __maisonCreateRequire } from "node:module";`,
    `import { fileURLToPath as __maisonFileURLToPath } from "node:url";`,
    `const require = __maisonCreateRequire(import.meta.url);`,
    `{`,
    // nodeSupported from packages/shared/src/node-check.ts, as source (the bundles also import it, a little later).
    `  const supported = ${nodeSupported.toString()};`,
    `  if (!supported(process.versions.node)) {`,
    // The same sentence as packages/shared/src/node-check.ts (which every program also imports first).
    `    process.stderr.write("maison: needs ${NODE_RULE}; this is Node " + process.versions.node + " (" + process.execPath + "). Install a current Node (24 recommended: nodejs.org, or your package manager; maison setup prereqs lists the command) and run it again.\\n");`,
    `    process.exit(1);`,
    `  }`,
    `  globalThis.__MAISON_RELEASE__ ??= { root: __maisonFileURLToPath(new URL("../..", import.meta.url)).replace(/[\\\\/]$/, ""), program: ${JSON.stringify(program)} };`,
    program === "cli"
      ? ``
      : `  if (process.argv[2] === "--version") { process.stdout.write("maison-${program} ${info.version} (${String(info.commit).slice(0, 12)}), node " + process.versions.node + "\\n"); process.exit(0); }`,
    `}`,
  ].join("\n");

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  logLevel: "warning",
  define: { __MAISON_BUILD_INFO__: JSON.stringify(info) },
  metafile: true,
  // ws's optional native speed-ups: absent, as it expects.
  external: ["bufferutil", "utf-8-validate"],
};
const programs = { cli: "packages/cli/dist/index.js", coordinator: "packages/coordinator/dist/index.js", worker: "packages/worker/dist/index.js", helper: "packages/worker/dist/helper/index.js" };
/** Each bundle's esbuild result: its notices come from what it took in. */
const bundles = {};
for (const [p, entry] of Object.entries(programs)) {
  const rel = `lib/programs/${p}.mjs`;
  bundles[rel] = await build({ ...common, entryPoints: [path.join(root, entry)], outfile: path.join(out, rel), banner: { js: banner(p) } });
  step(`${rel} ${(fs.statSync(path.join(out, rel)).size / 1048576).toFixed(1)} MB`);
  fs.writeFileSync(
    path.join(out, "lib", `${p}.mjs`),
    `// Starts Maison's ${p}: this release's, or the one an update put in place (hand-over.mjs).
import { couldNotStart, handOver } from "./hand-over.mjs";
try {
  await import(handOver(import.meta.url, "${p}") ?? "./programs/${p}.mjs");
} catch (e) {
  couldNotStart("${p}", e);
  throw e;
}
`,
  );
}
fs.copyFileSync(path.join(root, "packages/shared/dist/hand-over.js"), path.join(out, "lib", "hand-over.mjs"));
// Programs the worker starts on their own (and copies into a job's folder): standalone.
for (const s of ["apple.js", "imgdiff.js", "oci.js", "agent-run.js", "summary-thread.js"])
  bundles[`lib/worker/${s}`] = await build({
    ...common,
    define: {},
    entryPoints: [path.join(root, "packages/worker/dist", s)],
    outfile: path.join(out, "lib", "worker", s),
    banner: { js: `import { createRequire as __maisonCreateRequire } from "node:module"; const require = __maisonCreateRequire(import.meta.url);` },
  });
// Each file carries others' code, so it carries their notices too (MIT, ISC and BSD ask for that): at its end, as
// comments, for exactly the packages it took code from (as the single-file CLI does).
const runtime = runtimePackages(root);
for (const [rel, result] of Object.entries(bundles)) {
  const used = packagesIn(result.metafile, runtime);
  if (!used.length) continue;
  const text = `Third-party software in this file (licences and notices):\n\n${notices(used)}`;
  fs.appendFileSync(path.join(out, rel), `\n${text.split("\n").map((l) => `// ${l}`.trimEnd()).join("\n")}\n`);
  step(`${rel}: notices of ${used.length} packages`);
}
// lib/worker/*.js are ES modules (the bundles' format): say so for node.
fs.writeFileSync(path.join(out, "lib", "worker", "package.json"), '{ "type": "module" }\n');

// The dispatcher and the launchers.
fs.writeFileSync(
  path.join(out, "lib", "maison.mjs"),
  `// maison coordinator|worker|helper COMMAND runs that program when COMMAND is one of its own (maison worker run);
// anything else is the CLI, which has maison worker list, maison coordinator --help and the like.
import { handOver } from "./hand-over.mjs";
const programs = ${JSON.stringify(PROGRAM_COMMANDS)};
const newer = handOver(import.meta.url, "maison");
if (newer) await import(newer);
else {
  // --help always goes to the CLI: a program given \`run --help\` would start.
  const own = programs[process.argv[2]]?.includes(process.argv[3]) && !process.argv.slice(3).some((a) => a === "--help" || a === "-h");
  const p = own ? process.argv.splice(2, 1)[0] : "cli";
  await import(\`./\${p}.mjs\`);
}
`,
);
fs.writeFileSync(
  path.join(out, "bin", "maison"),
  `#!/bin/sh
# Maison's launcher: the Node in $MAISON_NODE, or node on PATH, runs lib/maison.mjs. ${NODE_RULE} is a
# prerequisite (maison setup prereqs says how to install it).
self=$0
case $self in */*) ;; *) self=$(command -v "$self") ;; esac
# A link on PATH (/usr/local/bin/maison -> <release>/bin/maison): follow it to the release.
while [ -L "$self" ]; do
  t=$(readlink "$self"); case $t in /*) self=$t ;; *) self=$(dirname "$self")/$t ;; esac
done
node=\${MAISON_NODE:-$(command -v node)}
if [ -z "$node" ]; then
  echo "maison: no Node was found on this computer. Install ${NODE_RULE}, from https://nodejs.org or your package manager, and run this again." >&2
  echo "If Node is somewhere that isn't on PATH, set MAISON_NODE to its program." >&2
  exit 1
fi
exec "$node" "$(dirname "$self")/../lib/maison.mjs" "$@"
`,
  { mode: 0o755 },
);
fs.writeFileSync(
  path.join(out, "bin", "maison.cmd"),
  [
    "@echo off",
    `rem Maison's launcher: the Node in MAISON_NODE, or node on PATH, runs lib\\maison.mjs (${NODE_RULE}).`,
    "setlocal",
    'set "MAISON_LAUNCH_NODE=%MAISON_NODE%"',
    'if not defined MAISON_LAUNCH_NODE for %%n in (node.exe) do set "MAISON_LAUNCH_NODE=%%~$PATH:n"',
    "if not defined MAISON_LAUNCH_NODE (",
    `  echo maison: no Node was found on this computer. Install ${NODE_RULE.replace(/[()]/g, "^$&")}, from https://nodejs.org, and run this again in a new terminal. 1>&2`,
    "  echo If Node is somewhere that isn't on PATH, set MAISON_NODE to its program. 1>&2",
    "  exit /b 1",
    ")",
    '"%MAISON_LAUNCH_NODE%" "%~dp0..\\lib\\maison.mjs" %*',
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n"),
);

// Files the programs read.
const copy = (from, to) => fs.cpSync(path.join(root, from), path.join(out, to), { recursive: true, filter: (f) => !/(^|[\\/])(node_modules|\.DS_Store)$/.test(f) });
copy("packages/coordinator/static", "share/static");
copy("packages/cli/static", "share/setup");
copy("plugins", "share/plugins");
// The GNOME indicator, which has nothing to build. The macOS and Windows ones are built on a Mac and on Windows
// (indicators/README.md). An installer brings its own; the archives that machines update from need both.
copy("indicators/gnome/maison-indicator@maison", "share/gnome-shell/maison-indicator@maison");
if (process.argv.includes("--indicators")) {
  copy("indicators/macos/dist/Maison Indicator.app", "Maison Indicator.app");
  copy("indicators/windows/dist/MaisonIndicator", "indicator");
  // A download of a job's files doesn't keep this.
  fs.chmodSync(path.join(out, "Maison Indicator.app/Contents/MacOS/MaisonIndicator"), 0o755);
} else step("without the Mac's and Windows' indicators: an update to this leaves those as they are (--indicators)");
if (fs.existsSync(path.join(root, "eval/summaries"))) copy("eval/summaries", "share/eval/summaries");
fs.writeFileSync(path.join(out, "share", "changes.json"), JSON.stringify(changes(root), null, 1) + "\n");
copy("LICENSE", "LICENSE");
copy("THIRD-PARTY.md", "THIRD-PARTY.md");

// What is in it, with each file's hash: what a package checks before it trusts the folder.
const files = {};
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f);
    else files[path.relative(out, f).split(path.sep).join("/")] = crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
  }
};
walk(out);
// The schemas of the data this release reads: maison update refuses to go back to one that can't read a machine's.
const { SCHEMA_VERSION } = await import(new URL("../../packages/coordinator/dist/db.js", import.meta.url).href);
const { FORMAT_VERSION } = await import(new URL("../../packages/shared/dist/format.js", import.meta.url).href);
const schemas = { database: SCHEMA_VERSION, ...FORMAT_VERSION };
const manifest = { name: "maison", version: info.version, commit: info.commit, tag: info.tag, builtAt: new Date().toISOString(), nodeMin: NODE_MIN, node: NODE_RULE, targets: ["any"], testBuild: !isRelease(info), schemas, files };
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

// The archives: the same folder as .tar.gz and .zip (Windows opens zip on its own). The zip is made from the tarball,
// with Maison's own writer: Linux's tar can't write one. The tarball's entries belong to
// 0:0, as the .deb's do: a root `tar -x` on another machine would otherwise give the files to whichever account has
// the builder's uid there. GNU tar and bsdtar (macOS, Windows) spell that differently; a zip stores no owners.
const bsdtar = /bsdtar/.test(spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout ?? "");
const rootOwned = bsdtar ? ["--uid", "0", "--gid", "0", "--numeric-owner"] : ["--owner=0", "--group=0", "--numeric-owner"];
for (const ext of ["tar.gz", "zip"]) {
  const archive = path.join(outRoot, `${name}.${ext}`);
  fs.rmSync(archive, { force: true });
  if (ext === "zip") {
    const to = fs.createWriteStream(archive);
    await writeZip([{ file: path.join(outRoot, `${name}.tar.gz`), encoding: "gzip", prefix: "" }], to);
    to.end();
    await finished(to);
  } else run("tar", [...rootOwned, "-czf", archive, "-C", outRoot, name]);
  const sha = crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  fs.writeFileSync(`${archive}.sha256`, `${sha}  ${path.basename(archive)}\n`);
  step(`${path.relative(process.cwd(), archive)} ${(fs.statSync(archive).size / 1048576).toFixed(1)} MB sha256 ${sha}`);
}

// The release notes, from CHANGELOG.md (scripts/release/version.mjs notes): beside the archives, for where it is
// published.
const notes = spawnSync(process.execPath, [path.join(root, "scripts/release/version.mjs"), "notes", info.version], { encoding: "utf8" });
if (notes.status === 0) {
  fs.writeFileSync(path.join(outRoot, `${name}-notes.md`), notes.stdout);
  step(`${path.relative(process.cwd(), path.join(outRoot, `${name}-notes.md`))}`);
} else step(`no release notes: ${notes.stderr.trim()}`);
