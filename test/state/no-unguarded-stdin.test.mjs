// Writing to a child's stdin after it exited fails with EPIPE, and with no error listener on the stream that error
// is thrown: it took down a test's coordinator mid-push twice (concurrent-push, store.ts's git()). Every file
// that writes to a child's stdin also listens for the stream's errors; the child's exit says what happened.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, tmpDir, rmQuiet } from "../helpers.mjs";

function* sources(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) yield* sources(f);
    else if (/\.(ts|mts)$/.test(e.name) && !e.name.endsWith(".d.ts")) yield f;
  }
}

test("every write to a child's stdin has an error listener on that stream in the same file", () => {
  const bad = [];
  for (const pkg of fs.readdirSync(path.join(ROOT, "packages"))) {
    const src = path.join(ROOT, "packages", pkg, "src");
    if (!fs.existsSync(src)) continue;
    for (const f of sources(src)) {
      const s = fs.readFileSync(f, "utf8");
      const writes = s.match(/\.stdin\??\.(end|write)\(/g)?.length ?? 0;
      const guards = s.match(/\.stdin\??\.on\("error"/g)?.length ?? 0;
      if (writes && !guards) bad.push(`${path.relative(ROOT, f)}: ${writes} stdin write(s), no stdin error listener`);
    }
  }
  assert.deepEqual(bad, []);
});

test("the coordinator's git() survives git exiting before it reads its input", async () => {
  const { RepoStore } = await import("../../packages/coordinator/dist/store.js");
  const d = tmpDir("stdin-epipe-");
  try {
    const store = new RepoStore(d);
    // No such repository and no such command: git exits at once, without reading the 8 MB on its stdin.
    const r = await store.git("missing", ["no-such-command"], "x".repeat(8 * 1024 * 1024));
    assert.notEqual(r.code, 0);
  } finally {
    rmQuiet(d);
  }
});
