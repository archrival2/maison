// The Nodes Maison runs on (22.19 or newer on Node 22, 24.5 or newer on Node 24, any from 25).
// Two things decide it: node:sqlite without a flag (22.13) and tls.setDefaultCACertificates, which trusting a
// pinned coordinator needs (22.19 and 24.5; Node 23 never had it). Imported first by every program
// (`import "@maison/shared/node-check"`), so another Node gets one plain sentence instead of a TypeError from deep
// inside: ES modules run their imports in order, and this file uses nothing an old Node lacks. A release's bundles
// check the same, with the same sentence, in their first lines.
export const NODE_MIN = "22.19.0";
/** What NODE_MIN means in words, for messages. */
export const NODE_RULE = "Node 22.19.0 or newer (on Node 24, 24.5.0 or newer; not Node 23)";

/** Whether `version` (process.versions.node) is a Node Maison runs on. */
export function nodeSupported(version: string = process.versions.node): boolean {
  const [a = 0, b = 0] = version.split(".").map(Number);
  return a === 22 ? b >= 19 : a === 24 ? b >= 5 : a >= 25;
}

// Windows looks for a program in the folder it is started from before PATH: `maison run` in someone's project ran the
// git.exe lying there. Not with this, for this program and what it starts. Jobs don't get it (the worker's runner.ts).
if (process.platform === "win32") process.env.NoDefaultCurrentDirectoryInExePath = "1";

if (!nodeSupported()) {
  process.stderr.write(
    `maison: needs ${NODE_RULE}; this is Node ${process.versions.node} (${process.execPath}). ` +
      `Install a current Node (24 recommended: nodejs.org, or your package manager; maison setup prereqs lists the command) and run it again.\n`,
  );
  process.exit(1);
}
