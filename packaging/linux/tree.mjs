// What every package builder shares: reading a release tree and checking it against its manifest, the package
// version, and the Node rule as a shell-embeddable check.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The release tree at `dir` (maison-<version>/), every file checked against manifest.json. Throws on a mismatch. */
export function readTree(dir) {
  dir = path.resolve(dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  if (manifest.name !== "maison" || !manifest.version || !manifest.files) throw new Error(`${dir}: not a Maison release tree`);
  const files = Object.keys(manifest.files).sort();
  for (const f of files) {
    if (f.startsWith("/") || f.split("/").includes("..")) throw new Error(`manifest: bad path ${f}`);
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) throw new Error(`${f}: in the manifest, missing from the tree`);
    const sha = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    if (sha !== manifest.files[f]) throw new Error(`${f}: sha256 ${sha} doesn't match the manifest's ${manifest.files[f]}`);
  }
  return { dir, manifest, files };
}

/**
 * The package version: the release's, and for a test build a pre-release suffix that sorts before the release and by
 * build time: 0.1.0~test202612181430.bcdb448 (deb; rpm takes the same with ~).
 */
export function debVersion(m) {
  if (!/^\d+\.\d+\.\d+$/.test(m.version)) throw new Error(`version ${m.version}: expected X.Y.Z`);
  if (!m.testBuild) return m.version;
  const t = String(m.builtAt ?? "").replace(/[-:T]/g, "").slice(0, 12);
  return `${m.version}~test${t}.${String(m.commit ?? "").slice(0, 7)}`;
}

/**
 * The MSI's ProductVersion. Windows Installer compares only major.minor.build (255.255.65535), and no suffix is
 * allowed. A release is X.Y.Z under the release UpgradeCode. A test build is X.Y.<hours since 2026-01-01 UTC> under
 * a separate test UpgradeCode: test MSIs upgrade each other in build order, and a release MSI removes any test build.
 */
export const MSI_TEST_EPOCH = Date.UTC(2026, 0, 1);
export function msiVersion(m) {
  const [x, y, z] = m.version.split(".").map(Number);
  if (x > 255 || y > 255) throw new Error(`version ${m.version}: an MSI takes at most 255.255.65535`);
  if (!m.testBuild) {
    if (z > 65535) throw new Error(`version ${m.version}: an MSI takes at most 255.255.65535`);
    return { version: m.version, channel: "release" };
  }
  const t = Date.parse(m.builtAt);
  if (!Number.isFinite(t) || t < MSI_TEST_EPOCH) throw new Error(`builtAt ${m.builtAt}: a test build needs its build time`);
  const hours = Math.floor((t - MSI_TEST_EPOCH) / 3_600_000);
  if (hours > 65535) throw new Error("test build numbers ran out (65535 hours after 2026-01-01): move MSI_TEST_EPOCH");
  return { version: `${x}.${y}.${hours}`, channel: "test" };
}

// Node's rule, from the code every program checks it with (packages/shared's node-check; run `npm run build`
// first), so the packages' messages and checks can't drift from the programs'.
import { NODE_RULE, nodeSupported } from "../../packages/shared/dist/node-check.js";
export { NODE_RULE };

/** The GNOME indicator: in the release, and where GNOME looks for the extensions of every user. */
export const EXTENSION = "share/gnome-shell/maison-indicator@maison";
export const EXTENSION_LINK = "usr/share/gnome-shell/extensions/maison-indicator@maison";

/** nodeSupported as JS for `node -e '...'` in a shell script: exit 0 when the running Node is supported. */
export const nodeCheckJs = `const nodeSupported = ${nodeSupported.toString()}; process.exit(nodeSupported(process.versions.node) ? 0 : 1)`.replace(/\s*\n\s*/g, " ");
if (nodeCheckJs.includes("'")) throw new Error("nodeSupported's source has a single quote; it can't go inside '...' in a shell script");

/** The macOS pkg's identifier and version. A test build has its own identifier, as a test MSI has its own
 * UpgradeCode, and its version adds the build time as a fourth field: 0.2.0.202612181430. */
export const PKG_ID = "io.github.archrival2.maison.pkg";
export const PKG_TEST_ID = "io.github.archrival2.maison.pkg.test";
export function pkgVersion(m) {
  if (!m.testBuild) return { id: PKG_ID, version: m.version, channel: "release" };
  const t = new Date(m.builtAt);
  if (Number.isNaN(t.getTime())) throw new Error(`manifest builtAt ${JSON.stringify(m.builtAt)} isn't a time`);
  const stamp = t.toISOString().replace(/[-:T]/g, "").slice(0, 12);
  return { id: PKG_TEST_ID, version: `${m.version}.${stamp}`, channel: "test" };
}
