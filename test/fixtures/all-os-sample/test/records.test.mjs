import { test } from "node:test";
import assert from "node:assert/strict";
import { records } from "../src/records.mjs";

test("records reads one record per line of the committed file", () => {
  assert.deepEqual(records(new URL("../data/records.txt", import.meta.url)), ["alpha", "beta", "gamma"]);
});
