// A child whose spawn failed has no pid yet, and kill() on it signals pid 0: our own process group (it once took
// down a whole `npm test` job). Children are stopped through stopChild (packages/shared/src/child.ts). Any other
// kill must be listed here with its reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../helpers.mjs";

const ALLOWED = [
  ["packages/shared/src/child.ts", "return p.kill(signal);", "stopChild itself, after its pid and exit checks"],
  ["packages/worker/src/move-data.ts", "process.kill(pid, 0);", "signal 0: is that pid alive (from a pid file)"],
  ["packages/shared/src/windows-task.ts", "process.kill(pid, 0);", "signal 0: is that pid alive, checked above to be over 0"],
  ["packages/worker/src/move-data.ts", 'process.kill(pid, "SIGTERM");', "the worker's pid from its pid file, never 0"],
  ["packages/worker/src/helper/services.ts", "process.kill(pid, 0);", "signal 0: is that pid alive"],
  ["packages/worker/src/helper/services.ts", 'process.kill(-pid, hard ? "SIGKILL" : "SIGTERM");', "the group of a service started detached (its own group)"],
  ["packages/worker/src/helper/services.ts", 'process.kill(pid, hard ? "SIGKILL" : "SIGTERM");', "fallback for that service's pid, checked above"],
  ["packages/worker/src/helper/index.ts", 'process.kill(pid, "SIGTERM");', "the old helper's pid from its pid file"],
  ["packages/worker/src/helper/screenshots.ts", "else process.kill(-p.pid, \"SIGKILL\");", "the group of a program started detached for its screenshot, with everything it started"],
  ["packages/worker/src/helper/desk-programs.ts", 'process.kill(-root, "SIGKILL");', "the group of an app started detached to stay open; apps.ts asks for it only with its pid"],
  ["packages/worker/src/helper/desk-programs.ts", "if (!Number(d.length)) { if (root > 1) $.kill(-root, 9); return; }", "macOS: the same group, once the helper is gone (it runs in osascript, which has no child of its own)"],
  ["packages/worker/src/own-programs.ts", "process.kill(-pid, signal);", "the group of a job started detached, its pid checked when it was noted; one written down is checked to be over 1"],
  ["packages/worker/src/own-programs.ts", 'process.kill(pid, "SIGKILL");', "a job's programs when memory runs out: pids just read from the system's list, never 0"],
  ["packages/worker/src/own-programs.ts", "return process.kill(-pid, 0);", "signal 0: is anything of that group left"],
  ["packages/worker/src/agent-run.ts", 'child.kill("SIGTERM");', "the agent runner is copied alone into a job folder (node only, no @maison/shared); its own child, still running"],
  ["packages/worker/src/agent-run.ts", 'child.kill("SIGKILL")', "the same, hard, 5 s later"],
];

function* sources(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) yield* sources(f);
    else if (/\.(ts|mts|js|mjs)$/.test(e.name) && !e.name.endsWith(".d.ts")) yield f;
  }
}

test("no raw .kill( or process.kill( outside stopChild, except the listed ones", () => {
  const found = [];
  for (const pkg of fs.readdirSync(path.join(ROOT, "packages"))) {
    const src = path.join(ROOT, "packages", pkg, "src");
    if (!fs.existsSync(src)) continue;
    for (const f of sources(src)) {
      const rel = path.relative(ROOT, f).replace(/\\/g, "/");
      fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        if (!/\.kill\(/.test(line)) return;
        const ok = ALLOWED.some(([file, snippet]) => file === rel && line.includes(snippet));
        if (!ok) found.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  assert.deepEqual(found, [], "use stopChild(child) from @maison/shared, or add the line to ALLOWED with its reason");
});

test("every allowlist entry still matches a line (no stale entries)", () => {
  for (const [file, snippet] of ALLOWED) assert.ok(fs.readFileSync(path.join(ROOT, file), "utf8").includes(snippet), `${file}: ${snippet}`);
});
