// Where this Maison is installed, and the `current` link. A tarball install keeps each version in its own
// folder, side by side, with a link named `current` beside them that points at the one in use:
//
//   ~/.local/opt/maison/current -> maison-0.2.0-3650cd5
//   ~/.local/opt/maison/maison-0.2.0-3650cd5/
//   ~/.local/opt/maison/maison-0.2.0-f8382c9/
//
// The services run <base>/current/lib/<program>.mjs and the `maison` on PATH is <base>/current/bin/maison, so an
// update unpacks a version, moves the link and restarts the services, and never rewrites a service. On Windows the
// link is a directory junction, which needs no administrator. A package (MSI, pkg, deb, rpm) keeps its own folder, and
// the versions it was updated to go in one of the user's (hand-over.ts). A git checkout is updated with git (docs/checkout.md).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { builtAt, packageOf, standInFor, versionsHome } from "./hand-over.js";
import { releaseRoot } from "./runtime.js";

export type Layout =
  | { kind: "checkout" }
  /** Installed by a package: `tree` is its folder, `base` the user's versions, and `now` what runs of the two. */
  | { kind: "package"; tree: string; base: string; now: string }
  /** A release tree. `current` is the link when one points at this tree. */
  | { kind: "tree"; tree: string; base: string; current?: string };

/**
 * Whether a package put this tree there (packaging/README.md). On Windows that is anything in Program Files: nobody
 * unpacks a release there, and only an installer may write to it.
 */
const PACKAGES = [/^\/opt\/maison$/, /^\/Library\/Maison$/, /^[a-z]:\\Program Files\\[^\\]+\\?$/i];
export const fromPackage = (tree: string): boolean => PACKAGES.some((re) => re.test(tree));

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
};

/** The install a release tree (or a checkout, with no tree) belongs to. */
export function layoutOf(tree: string | undefined): Layout {
  if (!tree) return { kind: "checkout" };
  const t = real(tree) ?? tree;
  const base = path.dirname(t);
  const installed = [packageOf(base)?.root, packageOf(versionsHome())?.root === t || fromPackage(t) ? t : undefined].find((r) => r && fs.existsSync(r));
  if (installed) {
    const versions = installed === t ? versionsHome() : base;
    return { kind: "package", tree: installed, base: versions, now: standInFor(installed, versions) ?? installed };
  }
  const cur = path.join(base, "current");
  return { kind: "tree", tree: t, base, ...(real(cur) === t ? { current: cur } : {}) };
}

/**
 * The folder to write down for later (a service, an app's settings): it stays when the version changes. A package's
 * own, the `current` link of a tarball install, or the release's.
 */
export function installedRoot(): string | undefined {
  const l = layoutOf(releaseRoot());
  return l.kind === "checkout" ? undefined : l.kind === "package" ? l.tree : (l.current ?? l.tree);
}

/** Makes `target` the version that runs: one in `base`, or the package itself. */
export function useVersion(l: Exclude<Layout, { kind: "checkout" }>, target: string): void {
  if (l.kind === "package" && path.resolve(target) === path.resolve(l.tree)) {
    const cur = path.join(l.base, "current");
    if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) process.platform === "win32" ? fs.rmdirSync(cur) : fs.unlinkSync(cur);
    return;
  }
  pointCurrent(l.base, target);
  // After the link: until this is right, the package itself runs.
  if (l.kind === "package") writeWhole(path.join(l.base, ".package"), JSON.stringify({ root: l.tree, builtAt: builtAt(l.tree) }));
}

function writeWhole(file: string, text: string) {
  fs.writeFileSync(`${file}.new`, text, { flush: true });
  fs.renameSync(`${file}.new`, file);
}

/** A release tree checked against its manifest: every file there, each with its SHA-256. Throws with what is wrong. */
export function verifyTree(dir: string): { version: string; commit: string; tag?: string; nodeMin?: string; schemas?: Record<string, number> } {
  let m: any;
  try {
    m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  } catch {
    throw new Error(`${dir} has no manifest.json: it isn't a Maison release`);
  }
  if (m?.name !== "maison" || typeof m.version !== "string" || !m.files || typeof m.files !== "object") throw new Error(`${dir}/manifest.json isn't a Maison release manifest`);
  for (const [f, sha] of Object.entries<string>(m.files)) {
    if (f.startsWith("/") || f.split("/").includes("..")) throw new Error(`the manifest names a file outside the tree: ${f}`);
    let got: string;
    try {
      got = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, ...f.split("/")))).digest("hex");
    } catch {
      throw new Error(`${f} is in the manifest but missing from ${dir}`);
    }
    if (got !== sha) throw new Error(`${f} doesn't match the manifest: its SHA-256 is ${got}, not ${sha}`);
  }
  const schemas = m.schemas && typeof m.schemas === "object" ? Object.fromEntries(Object.entries(m.schemas).filter(([, v]) => Number.isInteger(v))) as Record<string, number> : undefined;
  return { version: m.version, commit: String(m.commit ?? ""), ...(m.tag ? { tag: String(m.tag) } : {}), ...(m.nodeMin ? { nodeMin: String(m.nodeMin) } : {}), ...(schemas ? { schemas } : {}) };
}

/**
 * Point `<base>/current` at `target`, a folder in `base`. On macOS and Linux a relative symlink, swapped in with a
 * rename so there is never a moment without it; on Windows a junction, replaced (a junction can't be renamed over).
 * The kind of link follows the OS this runs on, whatever OS a service plan is for.
 */
export function pointCurrent(base: string, target: string): string {
  const platform = process.platform;
  const cur = path.join(base, "current");
  if (platform === "win32") {
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink()) throw new Error(`${cur} is a folder, not a link: move it away first`);
    // A junction is removed as a link: its target's files stay.
    if (st) fs.rmdirSync(cur);
    fs.symlinkSync(path.resolve(target), cur, "junction");
    return cur;
  }
  const st = fs.lstatSync(cur, { throwIfNoEntry: false });
  if (st && !st.isSymbolicLink()) throw new Error(`${cur} is a folder, not a link: move it away first`);
  const tmp = path.join(base, `.current-${process.pid}`);
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(path.basename(target), tmp);
  fs.renameSync(tmp, cur);
  return cur;
}

/**
 * The path the services and the `maison` command should use for this tree: `<base>/current/...` when the tree sits
 * among versions, making or moving the link to this tree if needed (maison setup service runs from the version the
 * user chose). Undefined for a package, a checkout, or a base where `current` is a real folder.
 */
export function ensureCurrent(tree: string | undefined): string | undefined {
  const l = layoutOf(tree);
  if (l.kind !== "tree") return undefined;
  if (l.current) return l.current;
  // Only a folder that looks like an unpacked release: maison-<version>[-<commit>], as the tarball's top folder is.
  if (!/^maison-\d+\.\d+\.\d+/.test(path.basename(l.tree))) return undefined;
  try {
    return pointCurrent(l.base, l.tree);
  } catch {
    return undefined;
  }
}

/** The versions in `base`: folders with a Maison manifest, newest change first. */
export function versionsIn(base: string): { dir: string; mtime: number }[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(base);
  } catch {}
  return names
    .filter((n) => /^maison-\d/.test(n))
    .map((n) => path.join(base, n))
    .filter((d) => {
      try {
        return fs.lstatSync(d).isDirectory() && JSON.parse(fs.readFileSync(path.join(d, "manifest.json"), "utf8")).name === "maison";
      } catch {
        return false;
      }
    })
    .map((d) => ({ dir: d, mtime: fs.statSync(d).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
}
