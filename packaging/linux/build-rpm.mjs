#!/usr/bin/env node
// The .rpm (unsigned): the same files as the .deb (packaging/README.md), the release tree in /opt/maison
// and `maison` in /usr/bin. Requires git; Node is Recommended (rpm 4.12 and later), or Required with --depends-node.
// The install and removal scripts are the .deb's (deb/preinst, deb/postinst, deb/prerm), called with dpkg's arguments.
//
//   node packaging/linux/build-rpm.mjs <release folder maison-<version>/> [--out DIR] [--depends-node]
//
// Needs rpmbuild. Writes DIR/maison-<version>-1.noarch.rpm and prints its path and sha256.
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
  console.error("usage: node packaging/linux/build-rpm.mjs <release folder> [--out DIR] [--depends-node]");
  process.exit(2);
}
const tree = readTree(args[0]);
const version = debVersion(tree.manifest); // rpm sorts "~" before anything too
const top = fs.mkdtempSync(path.join(os.tmpdir(), "maison-rpm-"));
try {
  const root = path.join(top, "root");
  for (const f of tree.files) {
    const to = path.join(root, "opt/maison", f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(tree.dir, f), to);
  }
  fs.copyFileSync(path.join(tree.dir, "manifest.json"), path.join(root, "opt/maison/manifest.json"));
  fs.mkdirSync(path.join(root, "usr/bin"), { recursive: true });
  fs.symlinkSync("/opt/maison/bin/maison", path.join(root, "usr/bin/maison"));
  // GNOME lists the extension, turned off; `maison setup` turns it on for a user who wants it.
  if (tree.files.some((f) => f.startsWith(`${EXTENSION}/`))) {
    fs.mkdirSync(path.dirname(path.join(root, EXTENSION_LINK)), { recursive: true });
    fs.symlinkSync(`/opt/maison/${EXTENSION}`, path.join(root, EXTENSION_LINK));
  }
  fs.mkdirSync(path.join(root, "usr/share/maison"), { recursive: true });
  fs.writeFileSync(path.join(root, "usr/share/maison/sha256sums"), tree.files.map((f) => `${tree.manifest.files[f]}  ${f}\n`).join(""));
  fs.mkdirSync(path.join(root, "usr/share/licenses/maison"), { recursive: true });
  fs.copyFileSync(path.join(tree.dir, "LICENSE"), path.join(root, "usr/share/licenses/maison/LICENSE"));

  // rpm expands macros in scriptlets: a literal % is written %%.
  const script = (s) => fs.readFileSync(new URL(`./deb/${s}`, import.meta.url), "utf8").replaceAll("@NODE_CHECK@", nodeCheckJs).replaceAll("@NODE_RULE@", NODE_RULE).replaceAll("%", "%%");
  // rpm calls %post with 1 (install) or 2+ (upgrade) and %preun with 0 (remove) or 1+ (upgrade); the scripts take
  // dpkg's "configure [old-version]" and "remove". Each runs as its own sh so its `exit` ends only it.
  const wrap = (name, body, argsSh) => `${argsSh}\nsh -s -- "$@" <<'MAISON_${name.toUpperCase()}'\n${body}\nMAISON_${name.toUpperCase()}\n`;
  const post = wrap("postinst", script("postinst"), 'if [ "$1" -gt 1 ]; then set -- configure upgrade; else set -- configure ""; fi');
  const pre = wrap("preinst", script("preinst"), 'if [ "$1" -gt 1 ]; then set -- upgrade; else set -- install; fi');
  const preun = wrap("prerm", script("prerm"), 'if [ "$1" -eq 0 ]; then set -- remove; else set -- upgrade; fi');

  const files = [];
  const dirs = []; // rpm removes only the folders the package lists
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = path.posix.join(rel, e.name);
      if (e.isDirectory()) {
        if (r.startsWith("opt/maison") || r.startsWith("usr/share/maison") || r.startsWith("usr/share/licenses/maison")) dirs.push(r);
        walk(r);
      }
      else files.push(r);
    }
  };
  walk("");
  const attr = (f) => (f.startsWith("opt/maison/bin/") && !f.endsWith(".cmd") ? "%attr(0755,root,root)" : "%attr(0644,root,root)");
  const nodeDep = "nodejs >= 22.19";
  const spec = [
    "Name: maison",
    `Version: ${version}`,
    "Release: 1",
    `Summary: Maison: build and test on your own machines${tree.manifest.testBuild ? " (test build)" : ""}`,
    "License: MIT",
    "BuildArch: noarch",
    "Requires: git",
    dependsNode ? `Requires: ${nodeDep}` : `Recommends: ${nodeDep}`,
    "Recommends: nss-tools",
    "Recommends: bubblewrap",
    "AutoReqProv: no",
    "",
    "%description",
    "A coordinator and workers that run builds, tests and jobs across your own computers.",
    "To start a pool or join one, run: maison setup",
    `Needs ${NODE_RULE} and git.`,
    "",
    "%install",
    `cp -a ${JSON.stringify(root)}/. %{buildroot}/`,
    "",
    "%pre",
    pre,
    "%post",
    post,
    "%preun",
    preun,
    "%files",
    ...dirs.map((d) => `%dir %attr(0755,root,root) /${d}`),
    ...files.map((f) => (f === "usr/bin/maison" || f === EXTENSION_LINK ? `/${f}` : `${attr(f)} /${f}`)),
    "",
  ].join("\n");
  const specFile = path.join(top, "maison.spec");
  fs.writeFileSync(specFile, spec);
  const r = spawnSync("rpmbuild", ["-bb", "--define", `_topdir ${path.join(top, "rpmbuild")}`, "--define", "__os_install_post %{nil}", "--define", "_build_id_links none", specFile], { encoding: "utf8" });
  if (r.error) throw new Error(`rpmbuild: ${r.error.message} (install rpm, or build the .rpm in packaging/linux/clean-rpm.sh)`);
  if (r.status !== 0) throw new Error(`rpmbuild failed:\n${r.stderr || r.stdout}`);
  const built = path.join(top, "rpmbuild/RPMS/noarch", `maison-${version}-1.noarch.rpm`);
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, path.basename(built));
  fs.copyFileSync(built, out);
  const sha = crypto.createHash("sha256").update(fs.readFileSync(out)).digest("hex");
  fs.writeFileSync(`${out}.sha256`, `${sha}  ${path.basename(out)}\n`);
  console.log(`rpm: ${out} ${(fs.statSync(out).size / 1e6).toFixed(1)} MB sha256 ${sha}`);
} finally {
  fs.rmSync(top, { recursive: true, force: true });
}
