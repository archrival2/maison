// The .deb. The tree check and the version everywhere; building, its contents and its postinst where dpkg-deb
// is (Debian/Ubuntu workers). The tree is a generated stand-in with the release's layout and a real manifest.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { ROOT, tmpDir, rmQuiet } from "../helpers.mjs";
import { fakeTree } from "./packaging-tree.mjs";
import { readTree, debVersion, msiVersion, nodeCheckJs, NODE_RULE } from "../../packaging/linux/tree.mjs";
import { nodeSupported } from "../../packages/shared/dist/node-check.js";

test("a release tree is checked against its manifest before anything is packaged", () => {
  const d = tmpDir("pkg-tree-");
  try {
    const t = fakeTree(d);
    assert.equal(readTree(t).files.length, 9);
    fs.appendFileSync(path.join(t, "lib/worker.mjs"), "// changed\n");
    assert.throws(() => readTree(t), /lib\/worker\.mjs: sha256 .* doesn't match/);
    fs.rmSync(path.join(t, "lib/worker.mjs"));
    assert.throws(() => readTree(t), /missing from the tree/);
  } finally {
    rmQuiet(d);
  }
});

test("package versions: a release is X.Y.Z; a test build sorts before it, by build time", () => {
  assert.equal(debVersion({ version: "0.1.0", testBuild: false }), "0.1.0");
  assert.equal(debVersion({ version: "0.1.0", testBuild: true, builtAt: "2026-12-18T14:30:05.000Z", commit: "bcdb4482704e" }), "0.1.0~test202612181430.bcdb448");
  assert.throws(() => debVersion({ version: "0.1" }), /expected X\.Y\.Z/);
  // The shell check is nodeSupported itself, so they agree on every version.
  for (const v of ["20.18.0", "22.12.0", "22.18.1", "22.19.0", "23.11.0", "24.0.0", "24.4.0", "24.5.0", "25.1.0", "26.0.0"]) {
    const r = spawnSync(process.execPath, ["-e", nodeCheckJs.replaceAll("process.versions.node", JSON.stringify(v))]);
    assert.equal(r.status === 0, nodeSupported(v), `Node ${v}`);
  }
  assert.equal(NODE_RULE, "Node 22.19.0 or newer (on Node 24, 24.5.0 or newer; not Node 23)");
});

const dpkg = spawnSync("dpkg-deb", ["--version"]).status === 0;
test("the .deb: /opt/maison and /usr/bin/maison, Depends git, Node recommended; postinst checks the files and says what's missing", { skip: !dpkg && "no dpkg-deb here" }, () => {
  const d = tmpDir("pkg-deb-");
  try {
    const t = fakeTree(d);
    const out = execFileSync(process.execPath, [path.join(ROOT, "packaging/linux/build-deb.mjs"), t, "--out", path.join(d, "out")], { encoding: "utf8" });
    const deb = path.join(d, "out", "maison_0.1.0~test202612181430.bcdb448_all.deb");
    assert.match(out, /deb: .*maison_0\.1\.0~test202612181430\.bcdb448_all\.deb/);
    const info = execFileSync("dpkg-deb", ["-f", deb], { encoding: "utf8" });
    assert.match(info, /^Package: maison$/m);
    assert.match(info, /^Architecture: all$/m);
    assert.match(info, /^Depends: git$/m);
    assert.match(info, /^Recommends: nodejs \(>= 22\.19\), libnss3-tools, bubblewrap$/m);
    assert.match(info, /\(test build\)/);
    assert.ok(info.includes(`Needs ${NODE_RULE} and git.`), "the description states the whole Node rule");
    const list = execFileSync("dpkg-deb", ["-c", deb], { encoding: "utf8" });
    assert.match(list, /-rwxr-xr-x root\/root .* \.\/opt\/maison\/bin\/maison$/m);
    assert.match(list, /-rw-r--r-- root\/root .* \.\/opt\/maison\/lib\/maison\.mjs$/m);
    assert.match(list, /\.\/usr\/bin\/maison -> \/opt\/maison\/bin\/maison$/m);
    assert.match(list, /\.\/usr\/share\/gnome-shell\/extensions\/maison-indicator@maison -> \/opt\/maison\/share\/gnome-shell\/maison-indicator@maison$/m, "GNOME finds the indicator");
    assert.doesNotMatch(list, /node(\.exe)?$|winsw|nssm|\.node$/im, "no third-party program inside");
    // postinst, run against the unpacked files (DPKG_ROOT), as dpkg would after unpacking.
    const root = path.join(d, "root");
    execFileSync("dpkg-deb", ["-R", deb, root]);
    const env = { ...process.env, DPKG_ROOT: root };
    const ok = spawnSync("sh", [path.join(root, "DEBIAN/postinst"), "configure", ""], { encoding: "utf8", env });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /run this as yourself, without sudo: maison setup|it needs Node to run|it needs a newer Node/);
    for (const sc of ["preinst", "postinst", "prerm"]) assert.doesNotMatch(fs.readFileSync(path.join(root, "DEBIAN", sc), "utf8"), /@NODE_[A-Z]+@/, `${sc}: a placeholder left`);
    // An update keeps the old version's manifest, for "from this version to that one"; a new install has none.
    const previous = path.join(root, "opt/maison/previous.json");
    const pre = (...a) => assert.equal(spawnSync("sh", [path.join(root, "DEBIAN/preinst"), ...a], { encoding: "utf8", env }).status, 0);
    pre("install");
    assert.ok(!fs.existsSync(previous));
    pre("upgrade", "0.0.9");
    assert.equal(JSON.parse(fs.readFileSync(previous, "utf8")).version, "0.1.0");
    fs.appendFileSync(path.join(root, "opt/maison/lib/maison.mjs"), "// tampered\n");
    const bad = spawnSync("sh", [path.join(root, "DEBIAN/postinst"), "configure", ""], { encoding: "utf8", env });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /don't match the release's manifest/);
    // With --depends-node, Node is a hard dependency instead.
    execFileSync(process.execPath, [path.join(ROOT, "packaging/linux/build-deb.mjs"), t, "--out", path.join(d, "out2"), "--depends-node"]);
    const info2 = execFileSync("dpkg-deb", ["-f", path.join(d, "out2", path.basename(deb))], { encoding: "utf8" });
    assert.match(info2, /^Depends: git, nodejs \(>= 22\.19\)$/m);
    assert.doesNotMatch(info2, /^Recommends:.*nodejs/m);
  } finally {
    rmQuiet(d);
  }
});

// Upgrade order: a test build sorts before its release and after an older release, test builds
// sort by build time, in dpkg and rpm (each where it is installed) and in the MSI's numeric versions.
const ordered = [
  "0.1.0",
  debVersion({ version: "0.2.0", testBuild: true, builtAt: "2026-12-18T14:30:05Z", commit: "bcdb4482704e" }),
  debVersion({ version: "0.2.0", testBuild: true, builtAt: "2026-12-19T09:05:00Z", commit: "0123456789ab" }),
  "0.2.0",
  debVersion({ version: "0.2.1", testBuild: true, builtAt: "2027-01-02T00:00:00Z", commit: "fedcba987654" }),
  "0.2.1",
  "0.10.0",
];
const hasDpkg = spawnSync("dpkg", ["--version"]).status === 0;
test("dpkg puts a test build before its release, and test builds in build order", { skip: !hasDpkg && "no dpkg here" }, () => {
  for (let i = 0; i + 1 < ordered.length; i++) {
    const r = spawnSync("dpkg", ["--compare-versions", ordered[i], "lt", ordered[i + 1]]);
    assert.equal(r.status, 0, `${ordered[i]} < ${ordered[i + 1]}`);
  }
});
const hasRpm = spawnSync("rpm", ["--version"]).status === 0;
test("rpm puts a test build before its release, and test builds in build order", { skip: !hasRpm && "no rpm here" }, () => {
  for (let i = 0; i + 1 < ordered.length; i++) {
    const r = spawnSync("rpm", ["--eval", `%{lua: print(rpm.vercmp("${ordered[i]}", "${ordered[i + 1]}"))}`], { encoding: "utf8" });
    assert.equal(r.stdout.trim(), "-1", `${ordered[i]} < ${ordered[i + 1]}`);
  }
});
test("MSI versions: a release is X.Y.Z; test builds are X.Y.<hours since 2026> on their own channel, rising", () => {
  assert.deepEqual(msiVersion({ version: "0.2.0", testBuild: false }), { version: "0.2.0", channel: "release" });
  const a = msiVersion({ version: "0.2.0", testBuild: true, builtAt: "2026-12-18T14:30:05Z" });
  const b = msiVersion({ version: "0.2.0", testBuild: true, builtAt: "2026-12-18T15:00:00Z" });
  assert.equal(a.channel, "test");
  assert.equal(a.version, "0.2.8438");
  assert.ok(Number(b.version.split(".")[2]) > Number(a.version.split(".")[2]), "a later build has a higher build field");
  assert.throws(() => msiVersion({ version: "256.0.0" }), /255\.255\.65535/);
  assert.throws(() => msiVersion({ version: "0.2.0", testBuild: true }), /needs its build time/);
});

// Found by the new-user run: the scripts read a field that `setup status --all-users --json` doesn't have, so an
// update restarted nothing and a removal left the services behind.
test("the package's scripts read the services that setup status --all-users --json lists", { skip: process.platform === "win32" }, () => {
  const answer = JSON.stringify({ ok: true, exit: 0, services: [
    { user: "alex", role: "coordinator", unit: "maison-coordinator.service", active: true },
    { user: "alex", role: "worker", unit: "maison-worker.service", active: false },
  ] });
  // The status command answers with exactly this field.
  const src = fs.readFileSync(path.join(ROOT, "packages/cli/src/setup.ts"), "utf8");
  assert.match(src, /return \{ services: list, exit: EXIT\.ok \};/);
  const read = (f) => {
    const js = /-e '(let d = "";[\s\S]*?)' \| \{/.exec(fs.readFileSync(path.join(ROOT, "packaging/linux/deb", f), "utf8"))[1];
    return spawnSync(process.execPath, ["-e", js], { input: answer, encoding: "utf8" }).stdout.trim();
  };
  assert.equal(read("postinst"), "alex maison-coordinator.service", "an update restarts what is running");
  assert.equal(read("prerm"), "alex coordinator\nalex worker", "a removal removes both");
});
