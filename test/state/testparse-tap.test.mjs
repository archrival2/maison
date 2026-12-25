// node:test's TAP output (Node 22 writes TAP when its output isn't a terminal): failures come with their
// message and file:line from the YAML block, not the block's raw lines. The fixture is real Node 22 output.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../helpers.mjs";
import { parseTestOutput } from "@maison/shared";

test("node:test TAP (Node 22): counts, and each failure's message (block or one-line) and location", () => {
  const lines = fs.readFileSync(path.join(ROOT, "test/fixtures/node22-tap.txt"), "utf8").split("\n");
  const r = parseTestOutput(lines);
  assert.deepEqual(r.tests, { total: 3, passed: 1, failed: 2, skipped: 0 });
  assert.equal(r.failures.length, 2);
  const [a, b] = r.failures;
  assert.equal(a.name, "capitalize");
  assert.equal(a.message, "Expected values to be strictly equal: 'hello' !== 'Hello'");
  assert.match(a.location, /test\/strings\.test\.js:4$/);
  assert.equal(b.name, "thrown");
  assert.equal(b.message, "boom: it's broken");
  assert.match(b.location, /test\/strings\.test\.js:5$/);
  for (const f of r.failures) assert.doesNotMatch(f.message, /duration_ms|---|failureType/);
  // The same with every line's indentation gone, as log lines may reach the parser.
  const flat = parseTestOutput(lines.map((l) => l.trim()));
  assert.deepEqual(flat.failures, r.failures);
  // And with blank lines where the worker's reads ended (it splits each chunk on newlines), e.g. right after "not ok".
  const chunked = parseTestOutput(lines.flatMap((l) => (/^(not ok|ok) \d+/.test(l) || /^\s*---\s*$/.test(l) ? [l, ""] : [l])));
  assert.deepEqual(chunked.failures, r.failures);
});
