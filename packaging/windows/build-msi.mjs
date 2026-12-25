#!/usr/bin/env node
// The Windows MSI (unsigned): the release tree in Program Files\Maison, bin on the machine's PATH, the
// installer's own window (ui/), Maison in the Start menu (launcher/), and maison setup for unattended installs (packaging/README.md, "The Windows MSI").
//
//   node packaging/windows/build-msi.mjs <release folder maison-<version>/> [--out DIR]
//
// On Windows, with the .NET SDK (8 or newer). WiX 7.0.1 comes from NuGet as the project's SDK; the owner accepted
// its EULA for this project (maison.wixproj). Run `npm run build` first: the Node rule comes from packages/shared.
// Writes DIR/maison-<version>.msi (a test build: maison-<version>-test.<hours since 2026>.msi) with a .sha256.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { NODE_RULE, msiVersion, nodeCheckJs, readTree } from "../linux/tree.mjs";

const args = process.argv.slice(2);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const outDir = path.resolve(opt("--out") ?? ".");
if (args.length !== 1) {
  console.error("usage: node packaging/windows/build-msi.mjs <release folder> [--out DIR]");
  process.exit(2);
}
if (process.platform !== "win32") {
  console.error("build-msi: the MSI is built on Windows (WiX's custom-action host and the .NET Framework targeting pack)");
  process.exit(1);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const tree = readTree(args[0]);
const { version, channel } = msiVersion(tree.manifest);
const xml = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const run = (cmd, a) => {
  console.log(`> ${cmd} ${a.join(" ")}`);
  const r = spawnSync(cmd, a, { stdio: "inherit", cwd: here, shell: false });
  if (r.error) throw new Error(`${cmd}: ${r.error.message} (install the .NET SDK)`);
  if (r.status !== 0) throw new Error(`${cmd} ${a[0]} failed (exit ${r.status})`);
};

// What the window lists in an update: version|time|sentence for each entry, with || between them.
const list = path.join(tree.dir, "share/changes.json");
const news = (fs.existsSync(list) ? JSON.parse(fs.readFileSync(list, "utf8")) : []).map((c) => [c.version, c.at ?? "", c.text.replaceAll("|", "/")].join("|")).join("||") || "none";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "maison-msi-"));
try {
  const generated = path.join(work, "generated.wxs");
  fs.writeFileSync(generated, `<?xml version="1.0" encoding="utf-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Fragment>
    <Property Id="MAISON_NODE_RULE" Value="${xml(NODE_RULE)}" />
    <Property Id="MAISON_NODE_CHECK" Value="${xml(nodeCheckJs)}" />
    <Property Id="MAISON_BUILD" Value="${xml([tree.manifest.version, tree.manifest.builtAt, tree.manifest.testBuild ? "test" : "release"].join("|"))}" />
    <Property Id="MAISON_CHANGES" Value="${xml(news)}" />
  </Fragment>
</Wix>
`);
  // x64: WiX then packs the actions with its 64-bit loader, so Windows Installer runs them in its 64-bit host.
  for (const p of ["actions/MaisonActions.csproj", "ui/MaisonUi.csproj"]) run("dotnet", ["build", path.join(here, p), "-c", "Release", "-p:Platform=x64", "-nologo", "-v", "minimal"]);
  run("dotnet", ["build", path.join(here, "launcher", "Launcher.csproj"), "-c", "Release", "-nologo", "-v", "minimal"]);
  // The tray app, for the .NET on the user's PC. Its self-test runs here, with the dotnet that built it (indicators/windows/build.ps1).
  const indicator = path.join(work, "indicator");
  run("dotnet", ["publish", path.join(here, "..", "..", "indicators", "windows", "MaisonIndicator.csproj"), "-c", "Release", "-r", "win-x64", "--self-contained", "false", "-p:DebugType=none", "-o", indicator, "-nologo", "-v", "minimal"]);
  run("dotnet", [path.join(indicator, "MaisonIndicator.dll"), "--selftest"]);
  run("dotnet", ["build", path.join(here, "maison.wixproj"), "-c", "Release", "-nologo", "-v", "minimal", `-p:Tree=${path.resolve(tree.dir)}${path.sep}`, `-p:Indicator=${indicator}${path.sep}`, `-p:MsiVersion=${version}`, `-p:Channel=${channel}`, `-p:Generated=${generated}`, `-p:OutputPath=${path.join(work, "out")}${path.sep}`, `-p:IntermediateOutputPath=${path.join(work, "obj")}${path.sep}`]);
  const built = path.join(work, "out", "maison.msi");
  fs.mkdirSync(outDir, { recursive: true });
  const name = `maison-${tree.manifest.version}${channel === "test" ? `-test.${version.split(".").pop()}` : ""}.msi`;
  const out = path.join(outDir, name);
  fs.copyFileSync(built, out);
  const sha = crypto.createHash("sha256").update(fs.readFileSync(out)).digest("hex");
  fs.writeFileSync(`${out}.sha256`, `${sha}  ${name}\n`);
  console.log(`msi: ${out} ${(fs.statSync(out).size / 1e6).toFixed(1)} MB sha256 ${sha} (ProductVersion ${version}, ${channel})`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
