#!/usr/bin/env node
// Run test/fixtures/all-os-sample on every OS of the pool and print the one combined result.
//   node scripts/all-os-sample.mjs [--dir PARENT] [--keep]
// Copies the fixture into a new git repository under PARENT (default: the system temp folder), committed byte for
// byte (no line-ending conversion), adds a file at a path over 200 characters long, then runs
// `maison run --all-os` with this checkout's CLI and keeps waiting until every OS is done. Exit code as maison run's.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const parent = args.includes("--dir") ? args[args.indexOf("--dir") + 1] : os.tmpdir();
const dir = fs.mkdtempSync(path.join(parent, "all-os-sample-"));
const repo = path.join(dir, "all-os-sample");
fs.cpSync(path.join(ROOT, "test/fixtures/all-os-sample"), repo, { recursive: true });
// A file deep enough that the path passes 260 characters inside a Windows worker's work folder.
const deep = path.join(repo, "deep", ...Array.from({ length: 8 }, (_, i) => `level-${i}-${"x".repeat(18)}`), "leaf.txt");
fs.mkdirSync(path.dirname(deep), { recursive: true });
fs.writeFileSync(deep, "deep\n");

const env = { ...process.env, GIT_AUTHOR_NAME: "maison", GIT_AUTHOR_EMAIL: "maison@localhost", GIT_COMMITTER_NAME: "maison", GIT_COMMITTER_EMAIL: "maison@localhost" };
const git = (...a) => {
  const r = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "core.longpaths=true", ...a], { cwd: repo, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
};
git("init", "-q", "-b", "main");
git("add", "-A");
git("commit", "-q", "-m", "all-os sample: a case-sensitivity bug and a line-ending bug");
console.error(`sample repository: ${repo} (deep file path inside it: ${path.relative(repo, deep).length} characters)`);

const cli = path.join(ROOT, "packages/cli/dist/index.js");
let r = spawnSync(process.execPath, [cli, "run", repo, "--all-os", "--type", "node", "--action", "test", "--wait", "50"], { encoding: "utf8" });
let out = r.stdout;
// Still running: keep waiting on the group.
for (let i = 0; i < 12 && r.status === 3; i++) {
  const g = out.match(/\bg-[0-9a-f]{10}\b/)?.[0];
  if (!g) break;
  r = spawnSync(process.execPath, [cli, "job", g, "--wait", "50"], { encoding: "utf8" });
  out = r.stdout;
}
process.stdout.write(out);
if (r.stderr) process.stderr.write(r.stderr);
console.error(`(${out.trimEnd().length} characters)`);
if (!args.includes("--keep")) fs.rmSync(dir, { recursive: true, force: true });
process.exitCode = r.status ?? 2;
