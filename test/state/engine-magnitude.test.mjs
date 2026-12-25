// The built-in Magnitude profile: found on its published defaults, never loads, and a user's copy overrides it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { tmpDir, rmQuiet } from "../helpers.mjs";
import { builtinDefinitionsDir, loadDefinitions, engineCandidates, probeEngine, gpuLoaded } from "../../packages/shared/dist/index.js";

const builtin = () => loadDefinitions([builtinDefinitionsDir()]);

test("the built-in magnitude profile parses, on Magnitude's published port and path, with never-load semantics", () => {
  const d = builtin();
  assert.deepEqual(d.problems, []);
  const e = d.engines.get("magnitude");
  assert.ok(e, "a built-in engine");
  assert.equal(e.port, 10100);
  assert.equal(e.base, "/inference/v1");
  assert.deepEqual(e.loaded, { how: "gpu" }, "it doesn't say which model is loaded");
  assert.notEqual(e.probeByDefault, false, "looked for without config");
  assert.deepEqual(e.summaryParams, { reasoning_effort: "none" });
  const { candidates } = engineCandidates(d.engines, { detect: true });
  assert.equal(candidates.find((c) => c.id === "magnitude")?.url, "http://127.0.0.1:10100/inference/v1");
});

test("a found Magnitude counts a model only while its processes hold GPU memory, and then only the pinned or only one", async () => {
  // A stand-in on a free port: GET /models only. Anything else (a request naming a model) fails the test.
  const asked = [];
  const srv = http.createServer((q, s) => {
    asked.push(`${q.method} ${q.url}`);
    if (q.method !== "GET" || q.url !== "/inference/v1/models") return s.writeHead(500).end();
    s.setHeader("content-type", "application/json");
    s.end(JSON.stringify({ data: [
      { id: "big", context_length: 131072, supported_parameters: ["tools"], architecture: { input_modalities: ["text", "image"] } },
      { id: "small", top_provider: { context_length: 32768 } },
    ] }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = srv.address().port;
    const engines = builtin().engines;
    const cand = (pin) => engineCandidates(engines, { detect: true, ports: { magnitude: port }, pin }).candidates.find((c) => c.id === "magnitude");
    const r = await probeEngine(cand());
    assert.deepEqual([r.engine, r.loadedBy, r.model], ["magnitude", "gpu", undefined]);
    assert.deepEqual(r.models.map((m) => [m.id, m.contextLength, !!m.tools, !!m.vision]), [["big", 131072, true, true], ["small", 32768, false, false]]);
    assert.ok(r.models.every((m) => m.loaded === undefined), "the probe itself never claims one is loaded");
    assert.deepEqual(gpuLoaded(r, true).filter((m) => m.loaded), [], "two listed, none pinned: none used");
    assert.deepEqual(gpuLoaded(r, false).filter((m) => m.loaded), []);
    const pinned = await probeEngine(cand("small"));
    assert.deepEqual(gpuLoaded(pinned, true).filter((m) => m.loaded).map((m) => m.id), ["small"]);
    assert.deepEqual(gpuLoaded(pinned, false).filter((m) => m.loaded), [], "no GPU memory held: nothing loaded");
    assert.deepEqual([...new Set(asked)], ["GET /inference/v1/models"]);
  } finally {
    srv.close();
  }
});

test("a magnitude profile in <data>/config/plugins still overrides the built-in one", () => {
  const user = tmpDir("eng-user-");
  try {
    fs.mkdirSync(path.join(user, "engines", "magnitude"), { recursive: true });
    fs.writeFileSync(path.join(user, "engines", "magnitude", "engine.jsonc"), JSON.stringify({ schemaVersion: 1, kind: "engine", name: "magnitude", description: "mine", port: 10101, base: "/inference/v1", loaded: { how: "gpu" } }));
    const e = loadDefinitions([builtinDefinitionsDir(), user]).engines.get("magnitude");
    assert.deepEqual([e.description, e.port], ["mine", 10101]);
  } finally {
    rmQuiet(user);
  }
});
