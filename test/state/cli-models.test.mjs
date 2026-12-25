// `maison models` lists the pool's model servers and models from the coordinator's status, says which can
// answer now and, for the others, why not and what to change. It only reads: nothing loads a model.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, startCoordinator, tmpDir, CLI } from "../helpers.mjs";
import { modelsText } from "../../packages/cli/dist/models.js";


test("maison models: each server's state, its models, the coordinator's advice, and whether anything can answer", () => {
  const t = modelsText({
    servers: [
      { key: "pc-2/ollama", engine: "ollama", online: true, exposed: false, models: [{ id: "gemma:7b", loaded: false }], note: 'found, not exposed: add "pc-2/ollama" to models.expose in coordinator.json to use it' },
      { key: "pc-1/llamacpp", engine: "llamacpp", online: true, exposed: true, inFlight: 2, models: [{ id: "qwen", loaded: true, summaries: { state: "approved", named: 9, total: 10 } }, { id: "other", loaded: false }] },
      { key: "pc-3/gpuengine", engine: "gpuengine", online: false, exposed: true, models: [] },
      { key: "pc-4/lmstudio", engine: "lmstudio", online: true, exposed: true, allowLoading: true, models: [{ id: "m", loaded: false }] },
    ],
  });
  const lines = t.split("\n");
  // Exposed servers first, then by name.
  assert.deepEqual(
    lines.filter((l) => !l.startsWith(" ") && l.includes(": ")),
    ["pc-1/llamacpp: answering (2 running)", "pc-3/gpuengine: offline", "pc-4/lmstudio: no model loaded (may load one on request)", "pc-2/ollama: found, not exposed"],
  );
  assert.match(t, /^  qwen  loaded; summaries approved \(9\/10\)$/m);
  assert.match(t, /^  other  not loaded$/m);
  assert.match(t, /^  add "pc-2\/ollama" to models\.expose in coordinator\.json to use it$/m, "the advice, without repeating the state");
  assert.match(t, /^1 server\(s\) can answer now/m);
  assert.match(modelsText({ servers: [] }), /^No model servers found\./);
  assert.match(modelsText({ servers: [{ key: "a/b", online: true, exposed: false, models: [] }] }), /No model can answer now: expose a server/);
});

test("maison models: the CLI command against a coordinator (text and --json), extra arguments refused", async (t) => {
  const co = await startCoordinator();
  t.after(() => co.close());
  // Spawned, not spawnSync: the coordinator answers from this process.
  const run = (...a) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [CLI, ...a], { env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: tmpDir("bm-cli-") } });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  const r = await run("models");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^No model servers found\./);
  const j = await run("models", "--json");
  assert.equal(j.status, 0, j.stderr);
  assert.ok(Array.isArray(JSON.parse(j.stdout).servers));
  const bad = await run("models", "x");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /maison models: unexpected argument x/);
});
