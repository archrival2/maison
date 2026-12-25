// Third-party licences: runtime packages on the allowed list, THIRD-PARTY.md current, notices in the bundle.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { allowed, notices, packagesIn, runtimePackages, table } from "../../scripts/third-party.mjs";
import { ROOT } from "../helpers.mjs";

test("every package Maison runs with has an allowed licence and its licence text", () => {
  const pkgs = runtimePackages(ROOT);
  assert.ok(pkgs.length > 20, `${pkgs.length} runtime packages`);
  assert.deepEqual(pkgs.filter((p) => !allowed(p.license)).map((p) => `${p.name}: ${p.license}`), []);
  // Dev-only packages (TypeScript, esbuild) are not among them.
  assert.ok(!pkgs.some((p) => p.name === "typescript" || p.name === "esbuild"));
  assert.ok(!pkgs.some((p) => p.name.startsWith("@maison/")));
  // SPDX expressions: any part of an OR, every part of an AND.
  assert.equal(allowed("(MIT OR GPL-3.0)"), true);
  assert.equal(allowed("MIT AND GPL-3.0"), false);
  assert.equal(allowed("GPL-3.0"), false);
  assert.equal(allowed("UNKNOWN"), false);
});

test("THIRD-PARTY.md lists exactly the runtime packages and their licences", () => {
  const doc = fs.readFileSync(path.join(ROOT, "THIRD-PARTY.md"), "utf8");
  const want = table(runtimePackages(ROOT));
  assert.ok(doc.includes(want), "THIRD-PARTY.md is out of date: replace its npm table with the output of `node scripts/third-party.mjs`");
  assert.match(doc, /Maison ships no third-party program/);
});

test("the single-file CLI carries the notices of exactly the packages inlined in it", () => {
  const pkgs = runtimePackages(ROOT);
  const meta = { inputs: { "node_modules/zod/v4/core/core.js": {}, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js": {}, "packages/cli/dist/index.js": {} } };
  const used = packagesIn(meta, pkgs).map((p) => p.name);
  assert.deepEqual(used.sort(), ["@modelcontextprotocol/sdk", "zod"]);
  const text = notices(packagesIn(meta, pkgs));
  assert.match(text, /^@modelcontextprotocol\/sdk \S+ \(MIT\)/);
  assert.match(text, /Permission is hereby granted/);
  const bundle = path.join(ROOT, "packages/cli/dist/maison.mjs");
  if (fs.existsSync(bundle)) {
    const tail = fs.readFileSync(bundle, "utf8").slice(-400_000);
    assert.match(tail, /^\/\/ Third-party software in this file \(licences and notices\):$/m);
    assert.match(tail, /^\/\/ zod \S+ \(MIT\)/m);
  }
});
