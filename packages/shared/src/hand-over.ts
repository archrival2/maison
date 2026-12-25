// How an installed Maison (the MSI, the pkg, the deb or the rpm) runs a version newer than its installer's, with no
// administrator. The installer's folder belongs to the system, so updates go to a folder of the user's own:
//
//   <versions>/maison-0.3.0-3650cd5/    each version, unpacked
//   <versions>/current                  the one in use; no link: the installed one
//   <versions>/.package                 which installed Maison this is for: its folder, and when it was built
//
// Services, the `maison` command and the desktop apps keep starting the installed files. Each of a release's lib/*.mjs
// asks here first, and starts the same program of the version in use instead (scripts/release/build.mjs). Installing
// another package wins over all of it: `.package` then names a build that is no longer there.
//
// A release has this file on its own beside its programs, so it uses nothing but Node.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Where updates go, for this user. From the home folder alone: a service and a terminal have to agree on it. */
export function versionsHome(): string {
  if (process.env.MAISON_VERSIONS) return path.resolve(process.env.MAISON_VERSIONS);
  const base = process.platform === "darwin" ? ["Library", "Application Support"] : process.platform === "win32" ? ["AppData", "Local"] : [".local", "share"];
  return path.join(os.homedir(), ...base, "maison-versions");
}

const json = (file: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};
const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
};
const same = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

/** The installed Maison that the versions in `base` are for. */
export function packageOf(base: string): { root: string; builtAt: string } | undefined {
  const p = json(path.join(base, ".package"));
  return typeof p?.root === "string" && typeof p.builtAt === "string" ? { root: p.root, builtAt: p.builtAt } : undefined;
}

/** When the release in `root` was built, as its manifest says. */
export const builtAt = (root: string): string => String(json(path.join(root, "manifest.json"))?.builtAt ?? "");

/** The version in use instead of the installed Maison in `root`; undefined when that one is. */
export function standInFor(root: string, base = versionsHome()): string | undefined {
  const p = packageOf(base);
  if (!p || !same(real(p.root) ?? p.root, real(root) ?? root) || p.builtAt !== builtAt(root)) return undefined;
  const now = real(path.join(base, "current"));
  return now && fs.existsSync(path.join(now, "lib", "maison.mjs")) ? now : undefined;
}

/** For a release's lib/<program>.mjs, at `self`: the same program of the version in use, if that is another one. */
export function handOver(self: string, program: string): string | undefined {
  try {
    const to = standInFor(path.dirname(path.dirname(fileURLToPath(self))));
    const file = to && path.join(to, "lib", `${program}.mjs`);
    return file && fs.existsSync(file) ? pathToFileURL(file).href : undefined;
  } catch {
    return undefined;
  }
}

/** A service that fails before its own log starts says why there: an update that goes back quotes it. */
export function couldNotStart(program: string, e: unknown): void {
  const file = process.env.MAISON_LOG_FILE;
  const err = e as { stack?: string; said?: boolean };
  if (!file || err?.said) return;
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} error: ${program} couldn't start: ${err?.stack ?? e}\n`);
    err.said = true;
  } catch {}
}
