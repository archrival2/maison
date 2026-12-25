#!/usr/bin/env node
// The .deb (unsigned): Maison's release tree in /opt/maison and `maison` in /usr/bin. Nothing else:
// Node and git are prerequisites (Depends: git; Node is Recommended, or Depended on with --depends-node for a distro
// whose own nodejs is new enough), never bundled. The package asks nothing; `maison setup`, run by the user, joins a
// coordinator and installs the services (systemd user units). See packaging/README.md.
//
//   node packaging/linux/build-deb.mjs <release folder maison-<version>/> [--out DIR] [--depends-node]
//
// Needs dpkg-deb (any Debian or Ubuntu). Writes DIR/maison_<version>_all.deb and prints its path and sha256.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { EXTENSION, EXTENSION_LINK, NODE_RULE, debVersion, nodeCheckJs, readTree } from "./tree.mjs";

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
const dependsNode = flag("--depends-node");
if (args.length !== 1) {
  console.error("usage: node packaging/linux/build-deb.mjs <release folder> [--out DIR] [--depends-node]");
  process.exit(2);
}
const tree = readTree(args[0]); // refuses a tree that doesn't match its manifest
const version = debVersion(tree.manifest);
const stage = fs.mkdtempSync(path.join(os.tmpdir(), "maison-deb-"));
try {
  const root = path.join(stage, "root");
  const opt_ = path.join(root, "opt/maison");
  for (const f of tree.files) {
    const to = path.join(opt_, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(tree.dir, f), to);
    fs.chmodSync(to, f.startsWith("bin/") && !f.endsWith(".cmd") ? 0o755 : 0o644);
  }
  fs.copyFileSync(path.join(tree.dir, "manifest.json"), path.join(opt_, "manifest.json"));
  fs.chmodSync(path.join(opt_, "manifest.json"), 0o644);
  fs.mkdirSync(path.join(root, "usr/bin"), { recursive: true });
  fs.symlinkSync("/opt/maison/bin/maison", path.join(root, "usr/bin/maison"));
  // GNOME lists the extension, turned off; `maison setup` turns it on for a user who wants it.
  if (tree.files.some((f) => f.startsWith(`${EXTENSION}/`))) {
    fs.mkdirSync(path.dirname(path.join(root, EXTENSION_LINK)), { recursive: true });
    fs.symlinkSync(`/opt/maison/${EXTENSION}`, path.join(root, EXTENSION_LINK));
  }
  const share = path.join(root, "usr/share/maison");
  fs.mkdirSync(share, { recursive: true });
  fs.writeFileSync(path.join(share, "sha256sums"), tree.files.map((f) => `${tree.manifest.files[f]}  ${f}\n`).join(""));
  const doc = path.join(root, "usr/share/doc/maison");
  fs.mkdirSync(doc, { recursive: true });
  fs.copyFileSync(path.join(tree.dir, "LICENSE"), path.join(doc, "copyright"));

  const kb = Math.ceil(tree.files.reduce((n, f) => n + fs.statSync(path.join(tree.dir, f)).size, 0) / 1024);
  const nodeDep = "nodejs (>= 22.19)";
  const control = [
    "Package: maison",
    `Version: ${version}`,
    "Architecture: all",
    "Maintainer: Maison <noreply@maison.invalid>",
    `Installed-Size: ${kb}`,
    `Depends: git${dependsNode ? `, ${nodeDep}` : ""}`,
    // libnss3-tools has certutil, with which setup makes Chrome and Firefox trust the pool. bubblewrap is the sandbox.
    `Recommends: ${dependsNode ? "" : `${nodeDep}, `}libnss3-tools, bubblewrap`,
    "Section: devel",
    "Priority: optional",
    `Description: Maison: build and test on your own machines${tree.manifest.testBuild ? " (test build)" : ""}`,
    " A coordinator and workers that run builds, tests and jobs across your own computers.",
    " To start a pool or join one, run: maison setup",
    ` Needs ${NODE_RULE} and git.`,
    "",
  ].join("\n");
  const deb = path.join(root, "DEBIAN");
  fs.mkdirSync(deb);
  fs.writeFileSync(path.join(deb, "control"), control);
  for (const s of ["preinst", "postinst", "prerm"]) {
    const body = fs.readFileSync(new URL(`./deb/${s}`, import.meta.url), "utf8").replaceAll("@NODE_CHECK@", nodeCheckJs).replaceAll("@NODE_RULE@", NODE_RULE);
    fs.writeFileSync(path.join(deb, s), body);
    fs.chmodSync(path.join(deb, s), 0o755);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `maison_${version}_all.deb`);
  const r = spawnSync("dpkg-deb", ["--root-owner-group", "-Zxz", "--build", root, out], { encoding: "utf8" });
  if (r.error) throw new Error(`dpkg-deb: ${r.error.message} (build the .deb on Debian or Ubuntu)`);
  if (r.status !== 0) throw new Error(`dpkg-deb failed: ${r.stderr || r.stdout}`);
  const sha = crypto.createHash("sha256").update(fs.readFileSync(out)).digest("hex");
  fs.writeFileSync(`${out}.sha256`, `${sha}  ${path.basename(out)}\n`);
  console.log(`deb: ${out} ${(fs.statSync(out).size / 1e6).toFixed(1)} MB sha256 ${sha}`);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
