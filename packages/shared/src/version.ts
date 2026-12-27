import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface BuildInfo {
  version: string;
  /** Short commit of the build, "-dirty" if built with uncommitted changes. */
  commit: string;
  tag: string | null;
  builtAt: string;
  committedAt?: string | null;
}

let cached: BuildInfo | undefined;
/** Set by the single-file build (scripts/bundle-cli.mjs), which has no build-info.json beside it. */
declare const __MAISON_BUILD_INFO__: BuildInfo | undefined;
/** What this process was built from (written by scripts/build-info.mjs at build time). */
export function buildInfo(): BuildInfo {
  if (cached) return cached;
  if (typeof __MAISON_BUILD_INFO__ !== "undefined") return (cached = __MAISON_BUILD_INFO__);
  try {
    cached = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "build-info.json"), "utf8"));
  } catch {
    cached = { version: "0.0.0", commit: "unknown", tag: null, builtAt: "" };
  }
  return cached!;
}

/**
 * Optional protocol features, announced in `register` (worker) and `registered` (coordinator). A side only sends
 * a message type the other declared; workers from before feature negotiation declare nothing.
 */
export const WORKER_FEATURES = ["jobAck", "finishedJobs", "rebench", "unknownTypesIgnored", "jobProgress", "artifacts", "shards", "plugins", "repoPlugins", "stages", "settings", "secrets", "shardVars", "shardEach", "testShards", "helperTools", "guestLoad", "rescan", "testNames", "apps"] as const;
export const COORDINATOR_FEATURES = ["jobAck", "finishedJobs", "rebench", "unknownTypesIgnored", "jobProgress", "settings", "logAck"] as const;
