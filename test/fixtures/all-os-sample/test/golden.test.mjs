import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// Checks Maison's checkout policy: the committed file arrives byte for byte (LF), on every OS.
test("the golden file is checked out with its committed line endings", () => {
  assert.equal(fs.readFileSync(new URL("../data/expected.txt", import.meta.url), "utf8"), ["line one", "line two", ""].join("\n"));
});
