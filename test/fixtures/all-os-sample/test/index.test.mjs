import { test } from "node:test";
import assert from "node:assert/strict";

test("welcome greets the user", async () => {
  const { welcome } = await import("../src/index.mjs");
  assert.equal(welcome("ada"), "HELLO, ADA");
});
