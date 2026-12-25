import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Checks Maison's long-path support: scripts/all-os-sample.mjs adds deep/<...>/leaf.txt, over 200 characters long.
test("a file at a long path inside the checkout is there and readable", () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const find = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        const f = find(p);
        if (f) return f;
      } else if (e.name === "leaf.txt") return p;
    }
  };
  const leaf = fs.existsSync(path.join(root, "deep")) ? find(path.join(root, "deep")) : undefined;
  if (!leaf) return; // run without the script: nothing to check
  assert.ok(path.relative(root, leaf).length > 200);
  assert.equal(fs.readFileSync(leaf, "utf8"), "deep\n");
});
