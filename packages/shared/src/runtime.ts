// Where Maison's own files are, and how it starts its own programs. Two ways to run, both with the
// machine's own Node (a prerequisite, like git: never bundled):
//   - from a checkout: node runs packages/*/dist/*.js, and files sit where the build put them;
//   - from a release (scripts/release/build.mjs): one folder for every OS,
//       bin/maison, bin/maison.cmd   launchers: node lib/maison.mjs ARGS
//       lib/maison.mjs               maison coordinator|worker|helper ARGS, or the CLI
//       lib/{cli,coordinator,worker,helper}.mjs   start each program, or a newer version's (hand-over.ts)
//       lib/programs/*.mjs           the programs, each bundled with its npm libraries
//       lib/worker/*.js              programs the worker starts on their own
//       share/{static,plugins,eval}  files the programs read
//     Each bundle sets globalThis.__MAISON_RELEASE__ before its code runs (its first lines, from its own location);
//     nothing here reads a module's own location then (a bundle's is lib/programs/, not packages/*/dist).
import path from "node:path";

export type Program = "cli" | "coordinator" | "worker" | "helper";

interface Release {
  /** The release's folder (lib/..). */
  root: string;
  program: Program;
}

const release = (): Release | undefined => (globalThis as { __MAISON_RELEASE__?: Release }).__MAISON_RELEASE__;

/** Running from a release (not a checkout). */
export function inRelease(): boolean {
  return !!release();
}

/** The release's folder, if running from one. */
export function releaseRoot(): string | undefined {
  return release()?.root;
}

/**
 * A file that ships with Maison: in a release, <root>/<rel> (rel like "share/static" or "lib/worker/oci.js"); from a
 * checkout, where `dev()` says (computed only then: it usually reads the module's own location).
 */
export function shippedFile(rel: string, dev: () => string): string {
  const r = release();
  return r ? path.join(r.root, ...rel.split("/")) : dev();
}

/**
 * How to start one of Maison's own programs: [command, first arguments]. Always this Node: in a release with the
 * program's bundle, from a checkout with its script (`devScript()`).
 */
export function selfCommand(p: Program, devScript: () => string): [string, string[]] {
  const r = release();
  return [process.execPath, [r ? path.join(r.root, "lib", `${p}.mjs`) : devScript()]];
}

export { NODE_MIN, NODE_RULE, nodeSupported } from "./node-check.js";
