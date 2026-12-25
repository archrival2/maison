#!/usr/bin/env node
// The macOS pkg (unsigned), in a dmg: the release tree in /Library/Maison, the /usr/local/bin/maison
// link, Maison in Applications and Remove Maison in its Utilities (packaging/README.md). The installation check stops the install when Node
// or git is missing; preinstall and postinstall are in scripts/.
//
//   node packaging/macos/build-pkg.mjs <release folder maison-<version>/> [--out DIR] [--no-dmg] [--indicator APP]
//
// It builds the menu-bar app too (indicators/macos/build.sh, with Swift), unless --indicator names one that is built.
// Needs pkgbuild, productbuild and (for the dmg) hdiutil, which every macOS has. Writes DIR/maison-<version>.pkg and
// DIR/maison-<version>.dmg, each with a .sha256, and prints their paths. Run `npm run build` first: the Node rule
// comes from packages/shared.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { NODE_RULE, PKG_TEST_ID, nodeCheckJs, pkgVersion, readTree } from "../linux/tree.mjs";
import { LAUNCHD_PREFIX, LEGACY_LAUNCHD_PREFIX } from "../../packages/shared/dist/launchd.js";

const args = process.argv.slice(2);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const flag = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? (args.splice(i, 1), true) : false;
};
const outDir = path.resolve(opt("--out") ?? ".");
const noDmg = flag("--no-dmg");
const builtIndicator = opt("--indicator");
if (args.length !== 1) {
  console.error("usage: node packaging/macos/build-pkg.mjs <release folder> [--out DIR] [--no-dmg] [--indicator APP]");
  process.exit(2);
}
const here = (f) => new URL(f, import.meta.url);
const tree = readTree(args[0]);
const { id, version, channel } = pkgVersion(tree.manifest);
const run = (cmd, a) => {
  const r = spawnSync(cmd, a, { encoding: "utf8" });
  if (r.error) throw new Error(`${cmd}: ${r.error.message} (build the pkg on macOS)`);
  if (r.status !== 0) throw new Error(`${cmd} failed:\n${r.stderr || r.stdout}`);
};
const fill = (s) =>
  s.replaceAll("@NODE_CHECK@", nodeCheckJs).replaceAll("@NODE_RULE@", NODE_RULE).replaceAll("@CHANNEL@", channel)
    .replaceAll("@TEST_ID@", PKG_TEST_ID).replaceAll("@ID@", id).replaceAll("@VERSION@", version)
    .replaceAll("@LAUNCHD_PREFIX@", LAUNCHD_PREFIX).replaceAll("@LEGACY_PREFIX@", LEGACY_LAUNCHD_PREFIX);
const xml = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const sha = (f) => {
  const h = crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
  fs.writeFileSync(`${f}.sha256`, `${h}  ${path.basename(f)}\n`);
  return h;
};

const top = fs.mkdtempSync(path.join(os.tmpdir(), "maison-pkg-"));
try {
  // The payload, laid out as it lands on the disk.
  const root = path.join(top, "root");
  const M = path.join(root, "Library/Maison");
  for (const f of tree.files) {
    const to = path.join(M, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(tree.dir, f), to);
    fs.chmodSync(to, f.startsWith("bin/") && !f.endsWith(".cmd") ? 0o755 : 0o644);
  }
  fs.copyFileSync(path.join(tree.dir, "manifest.json"), path.join(M, "manifest.json"));
  fs.chmodSync(path.join(M, "manifest.json"), 0o644);
  fs.writeFileSync(path.join(M, "sha256sums"), tree.files.map((f) => `${tree.manifest.files[f]}  ${f}\n`).join(""), { mode: 0o644 });
  fs.mkdirSync(path.join(root, "usr/local/bin"), { recursive: true });
  fs.symlinkSync("/Library/Maison/bin/maison", path.join(root, "usr/local/bin/maison"));

  // The menu-bar app, beside the programs: Maison starts it, for each user who turned it on.
  const indicator = path.resolve(builtIndicator ?? fileURLToPath(new URL("../../indicators/macos/dist/Maison Indicator.app", import.meta.url)));
  if (!builtIndicator) run("bash", [fileURLToPath(new URL("../../indicators/macos/build.sh", import.meta.url))]);
  run("ditto", [indicator, path.join(M, "Maison Indicator.app")]);

  // Two small apps: a script each, with no window of its own and so no icon in the Dock.
  const app = (where, name, script, bundleId, resources = {}) => {
    const to = path.join(root, where, "Contents");
    for (const d of ["MacOS", "Resources"]) fs.mkdirSync(path.join(to, d), { recursive: true });
    fs.writeFileSync(path.join(to, "MacOS", script), fs.readFileSync(here(`./app/${script}`), "utf8"), { mode: 0o755 });
    fs.copyFileSync(here("./resources/maison.icns"), path.join(to, "Resources/maison.icns"));
    for (const f of Object.keys(resources)) fs.writeFileSync(path.join(to, "Resources", f), resources[f], { mode: 0o755 });
    fs.writeFileSync(path.join(to, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>${name}</string>
  <key>CFBundleDisplayName</key><string>${name}</string>
  <key>CFBundleIdentifier</key><string>${id}.${bundleId}</string>
  <key>CFBundleExecutable</key><string>${script}</string>
  <key>CFBundleIconFile</key><string>maison</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${xml(tree.manifest.version)}</string>
  <key>CFBundleVersion</key><string>${xml(version)}</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`);
    return where;
  };
  const apps = [
    app("Applications/Maison.app", "Maison", "maison", "app"),
    "Library/Maison/Maison Indicator.app",
    app("Applications/Utilities/Remove Maison.app", "Remove Maison", "remove-maison", "remove", { "remove-files": fill(fs.readFileSync(here("./app/remove-files"), "utf8")) }),
  ];

  const scripts = path.join(top, "scripts");
  fs.mkdirSync(scripts);
  for (const s of ["preinstall", "postinstall"]) fs.writeFileSync(path.join(scripts, s), fill(fs.readFileSync(here(`./scripts/${s}`), "utf8")), { mode: 0o755 });

  // Installer moves an app it finds elsewhere unless told not to: these stay in /Applications.
  const plist = path.join(top, "component.plist");
  fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><array>${apps
    .map(
      (a) => `<dict>
  <key>BundleHasStrictIdentifier</key><true/>
  <key>BundleIsRelocatable</key><false/>
  <key>BundleIsVersionChecked</key><false/>
  <key>BundleOverwriteAction</key><string>upgrade</string>
  <key>RootRelativeBundlePath</key><string>${a}</string>
</dict>`,
    )
    .join("")}</array></plist>
`);
  const pkgs = path.join(top, "pkgs");
  fs.mkdirSync(pkgs);
  run("pkgbuild", ["--quiet", "--root", root, "--component-plist", plist, "--scripts", scripts, "--identifier", id, "--version", version, "--install-location", "/", "--ownership", "recommended", path.join(pkgs, "maison-component.pkg")]);

  const res = path.join(top, "resources");
  fs.mkdirSync(res);
  for (const f of ["background.png", "background-dark.png", "welcome.html", "conclusion.html"]) fs.copyFileSync(here(`./resources/${f}`), path.join(res, f));
  const dist = path.join(top, "distribution.xml");
  fs.writeFileSync(dist, fill(fs.readFileSync(here("./distribution.xml"), "utf8")).replaceAll("@TITLE@", xml(`Maison ${tree.manifest.version}${channel === "test" ? " (test build)" : ""}`)));
  fs.mkdirSync(outDir, { recursive: true });
  const base = `maison-${tree.manifest.version}${channel === "test" ? `-test.${version.split(".").pop()}` : ""}`;
  const pkg = path.join(outDir, `${base}.pkg`);
  run("productbuild", ["--quiet", "--distribution", dist, "--package-path", pkgs, "--resources", res, pkg]);
  console.log(`pkg: ${pkg} ${(fs.statSync(pkg).size / 1e6).toFixed(1)} MB sha256 ${sha(pkg)}`);

  if (!noDmg) {
    const vol = path.join(top, "dmg");
    fs.mkdirSync(vol);
    fs.copyFileSync(pkg, path.join(vol, "Install Maison.pkg"));
    // The pkg shows Maison's icon in the image's window.
    const icon = 'ObjC.import("AppKit"); function run([icon, f]) { if (!$.NSWorkspace.sharedWorkspace.setIconForFileOptions($.NSImage.alloc.initWithContentsOfFile(icon), f, 0)) throw new Error("no icon for " + f); }';
    run("osascript", ["-l", "JavaScript", "-e", icon, fileURLToPath(here("./resources/maison.icns")), path.join(vol, "Install Maison.pkg")]);
    const dmg = path.join(outDir, `${base}.dmg`);
    fs.rmSync(dmg, { force: true });
    run("hdiutil", ["create", "-quiet", "-volname", `Maison ${tree.manifest.version}`, "-srcfolder", vol, "-format", "UDZO", "-ov", dmg]);
    console.log(`dmg: ${dmg} ${(fs.statSync(dmg).size / 1e6).toFixed(1)} MB sha256 ${sha(dmg)}`);
  }
} finally {
  fs.rmSync(top, { recursive: true, force: true });
}
