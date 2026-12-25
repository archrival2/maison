// Records what was built: written to packages/shared/dist/build-info.json after `tsc -b` (npm run build).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a) => {
  try {
    return execFileSync("git", a, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};
const commit = git("rev-parse", "--short=7", "HEAD") || "unknown";
// package-lock.json is left out: npm install may rewrite it on a deployed machine without any code change.
const dirty = git("status", "--porcelain", "--untracked-files=no", "--", ".", ":!package-lock.json") ? "-dirty" : "";
const info = {
  version: JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version,
  commit: commit + dirty,
  tag: git("describe", "--tags", "--exact-match", "HEAD") || null,
  builtAt: new Date().toISOString(),
  // When the commit was made: tells a machine ahead of the coordinator from one behind it.
  committedAt: git("log", "-1", "--format=%cI", "HEAD") || null,
};
fs.mkdirSync(path.join(root, "packages/shared/dist"), { recursive: true });
fs.writeFileSync(path.join(root, "packages/shared/dist/build-info.json"), JSON.stringify(info, null, 2) + "\n");
console.log(`build ${info.version} ${info.commit}${info.tag ? ` (${info.tag})` : ""}`);
