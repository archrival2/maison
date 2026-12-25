// Which version this is, which one it replaced, and what changed between them. A release has share/changes.json, the
// changelog's entries with their dates (scripts/release/changes.mjs). An installer that replaces a version keeps that
// one's manifest beside the new files, as previous.json.
import fs from "node:fs";
import path from "node:path";
import { changesSince, layoutOf, releaseRoot, versionName, type Built, type Change } from "@maison/shared";
import { cliDir } from "./core.js";
// @ts-expect-error the dashboard's own words: a browser file, without types
import { localTimes } from "../../coordinator/static/model.js";
export { localTimes };

export { changesSince, versionName, type Built } from "@maison/shared";

export interface Versions {
  now: string;
  /** The version it replaced. */
  from?: string;
  /** What is new since then, newest first, a sentence each. */
  news: string[];
  /** An installer replaced it within the last hour. An update from the dashboard has said so there. */
  fresh: boolean;
}

const read = <T>(f: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8")) as T;
  } catch {
    return undefined;
  }
};

const manifestOf = (root: string) => read<Built>(path.join(root, "manifest.json"));
/** From the release in `before` to the one in `root`. */
export function versionsBetween(before: Built | undefined, root: string): Versions | undefined {
  const now = manifestOf(root);
  if (!now?.version) return undefined;
  if (!before?.version || before.builtAt === now.builtAt) return { now: versionName(now), news: [], fresh: false };
  return { now: versionName(now), from: versionName(before), news: changesSince(before, read<Change[]>(path.join(root, "share", "changes.json")) ?? []), fresh: false };
}
/** This installed release, and the one it replaced; undefined in a checkout. */
export function installedVersions(root = releaseRoot()): Versions | undefined {
  if (!root) return undefined;
  const file = path.join(root, "previous.json");
  const v = versionsBetween(read<Built>(file), root);
  const l = layoutOf(root), updated = l.kind === "package" && fs.realpathSync(l.tree) !== fs.realpathSync(root);
  return v?.from ? { ...v, fresh: !updated && Date.now() - fs.statSync(file).ctimeMs < 3_600_000 } : v;
}
/** For setup's page: `fresh` only the first time it opens after an installer. Later it is this computer's settings. */
export function versionsOnce(root = releaseRoot(), seen = path.join(cliDir(), "seen-version.json")): Versions | undefined {
  const v = installedVersions(root);
  if (!v?.fresh) return v;
  const builtAt = manifestOf(root!)?.builtAt;
  if (read<Built>(seen)?.builtAt === builtAt) return { ...v, fresh: false };
  try {
    fs.mkdirSync(path.dirname(seen), { recursive: true });
    fs.writeFileSync(seen, JSON.stringify({ builtAt }) + "\n");
  } catch {}
  return v;
}

/** Test builds share a number: "from 0.2.0 to 0.2.0" says nothing. */
const otherNumber = (v: Versions) => v.from?.split(" ")[0] !== v.now.split(" ")[0];

/** The same as lines for a terminal; `most` keeps a long list short. */
export function changesText(v: Versions, most = Infinity): string {
  if (!v.from) return localTimes(`Maison ${v.now}`);
  const shown = v.news.slice(0, most).map((t) => `- ${t}`);
  const rest = v.news.length - shown.length;
  return [localTimes(otherNumber(v) ? `Maison was updated from ${v.from} to ${v.now}.` : `Maison ${v.now}`), ...(shown.length ? ["What's new:", ...shown] : []), ...(rest > 0 ? [`and ${rest} more: maison version --changes`] : [])].join("\n");
}
