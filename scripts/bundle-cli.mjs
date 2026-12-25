// The single-file CLI: packages/cli/dist/maison.mjs, everything (zod, the MCP SDK, ...) inlined, so `maison` and
// `maison mcp` run on a machine with only Node: `node maison.mjs run`. Runs after tsc and build-info.mjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { notices, packagesIn, runtimePackages } from "./third-party.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const info = JSON.parse(fs.readFileSync(path.join(root, "packages/shared/dist/build-info.json"), "utf8"));
const out = path.join(root, "packages/cli/dist/maison.mjs");
const result = await build({
  entryPoints: [path.join(root, "packages/cli/dist/index.js")],
  outfile: out,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  legalComments: "none",
  logLevel: "warning",
  metafile: true,
  define: { __MAISON_BUILD_INFO__: JSON.stringify(info) },
  // CommonJS dependencies inside an ES module still call require() for Node's own modules.
  banner: { js: 'import { createRequire as __maisonCreateRequire } from "node:module"; const require = __maisonCreateRequire(import.meta.url);' },
});
// The file carries others' code, so it carries their notices too (MIT, ISC and BSD ask for that): at its end, as
// comments, for exactly the packages it took code from.
const used = packagesIn(result.metafile, runtimePackages(root));
const text = `Third-party software in this file (licences and notices):\n\n${notices(used)}`;
fs.appendFileSync(out, `\n${text.split("\n").map((l) => `// ${l}`.trimEnd()).join("\n")}\n`);
console.log(`bundle ${path.relative(root, out)} ${(fs.statSync(out).size / 1024).toFixed(0)} KiB, notices of ${used.length} packages`);
