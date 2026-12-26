// Which .NET SDK a project accepts: the "sdk" part of its global.json, by Microsoft's rules
// (learn.microsoft.com/dotnet/core/tools/global-json). The coordinator picks a machine by them and the worker an
// install. Only version numbers are compared: running dotnet in the project's folder could start an SDK the project
// brings along, outside the sandbox.
import { versionMatches } from "./facts.js";
import { stripJsonc } from "./format.js";
import type { Capability, Requirements } from "./protocol.js";

export type SdkWant = { version: string; rollForward: string; allowPrerelease: boolean };

type Parts = { n: [major: number, minor: number, band: number, patch: number]; pre?: string };

function parts(version: string): Parts | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/.exec(version);
  return m ? { n: [Number(m[1]), Number(m[2]), Math.floor(Number(m[3]) / 100), Number(m[3]) % 100], ...(m[4] ? { pre: m[4] } : {}) } : undefined;
}

/** How many of major, minor and band must be the asked version's; the rest may be newer. */
const SAME: Record<string, number> = { patch: 3, latestpatch: 3, feature: 2, latestfeature: 2, minor: 1, latestminor: 1, major: 0, latestmajor: 0, disable: 4 };

/** What a global.json asks for. Undefined when Maison leaves the choice to .NET: no version, its own `paths`, or unreadable. */
export function sdkWant(globalJson: string): SdkWant | undefined {
  let sdk: any;
  try {
    // .NET allows comments, but calls a file with a comma before } or ] invalid.
    sdk = JSON.parse(stripJsonc(globalJson, { commas: true }))?.sdk;
  } catch {
    return undefined;
  }
  const { version, rollForward = "patch", allowPrerelease = true, paths } = sdk ?? {};
  if (typeof version !== "string" || !parts(version) || typeof rollForward !== "string" || typeof allowPrerelease !== "boolean" || !Object.hasOwn(SAME, rollForward.toLowerCase()) || paths) return undefined;
  return { version, rollForward, allowPrerelease };
}

export function sdkFits(version: string, want: SdkWant): boolean {
  const v = parts(version);
  const w = parts(want.version);
  const same = SAME[want.rollForward.toLowerCase()];
  if (!v || !w || same === undefined) return false;
  if (same === 4) return version === want.version;
  if (v.pre && !w.pre && !want.allowPrerelease) return false; // (.NET ignores it when a preview is asked for)
  for (let i = 0; i < 4; i++) if (v.n[i] !== w.n[i]) return i >= same && v.n[i]! > w.n[i]!;
  // The same numbers: a preview comes before its release.
  return !v.pre || (!!w.pre && v.pre.localeCompare(w.pre, "en", { numeric: true }) >= 0);
}

/** "10.0.400, latestFeature" */
export const sdkText = (w: SdkWant) => `${w.version}, ${w.rollForward}`;

/** What a job needs, as its requirements keep it: the clients' own, and what the project's global.json asks for. */
export type JobRequirements = Requirements & { sdk?: SdkWant };

/** Every version a toolchain has on a machine, PATH's first: what is shown of it. */
export const sdksOf = (c: Pick<Capability, "versions" | "installs">) => [...new Set([...c.versions, ...(c.installs ?? []).flatMap((i) => i.versions)])];

/** The first install with one SDK that the project accepts and that `version` (--version) names. */
export function pickInstall<T extends { versions: string[] }>(installs: T[], o: { want?: SdkWant; version?: string }): T | undefined {
  return installs.find((i) => i.versions.some((v) => (!o.want || sdkFits(v, o.want)) && (!o.version || versionMatches(v, o.version))));
}

/** Whether a command runs dotnet: the word, not dotnet-install.sh or ~/.dotnet. */
export const namesDotnet = (command: string | undefined) => /(^|[\s"'`(;&|/\\])dotnet(\.exe)?(?=$|[\s"'`);&|])/i.test(command ?? "");
