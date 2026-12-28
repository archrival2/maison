// The single-file CLI: packages/cli/dist/maison.mjs runs `maison` and `maison mcp` on a machine with only Node:
// copied alone into an empty folder (no node_modules anywhere above it), it still lists tools and talks to a pool.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Not spawnSync: the coordinator under test runs in this process and must keep answering.
const exec = async (file, args, opts) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(file, args, { ...opts, encoding: "utf8", timeout: 20_000 });
    return { status: 0, stdout, stderr };
  } catch (e) {
    return { status: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? String(e) };
  }
};
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ROOT, startCoordinator, FakeWorker, tmpDir, waitFor } from "../helpers.mjs";

const BUNDLE = path.join(ROOT, "packages/cli/dist/maison.mjs");

test("maison.mjs alone (no node_modules): version, workers, and maison mcp", async (t) => {
  assert.ok(fs.existsSync(BUNDLE), "npm run build writes packages/cli/dist/maison.mjs");
  // os.tmpdir() has no node_modules above it, so nothing can be resolved from outside the file.
  const dir = tmpDir("bm-bundle-");
  const file = path.join(dir, "maison.mjs");
  fs.copyFileSync(BUNDLE, file);
  assert.deepEqual(fs.readdirSync(dir), ["maison.mjs"]);

  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "bundle-w");
  await w.connect();
  t.after(async () => {
    w.ws.close();
    await co.close();
  });
  await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { what: "worker online" });
  const env = { ...process.env, MAISON_URL: co.url, MAISON_HOME: path.join(dir, "home") };

  const v = await exec(process.execPath, [file, "version"], { cwd: dir, env });
  assert.equal(v.status, 0, v.stderr);
  const commit = JSON.parse(fs.readFileSync(path.join(ROOT, "packages/shared/dist/build-info.json"), "utf8")).commit;
  assert.ok(v.stdout.includes(commit), `version names the build (${commit}): ${v.stdout}`);
  // `maison --version` and `-V` say the same.
  for (const f of ["--version", "-V"]) {
    const r = await exec(process.execPath, [file, f], { cwd: dir, env });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, v.stdout, f);
  }

  const ws = await exec(process.execPath, [file, "workers"], { cwd: dir, env });
  assert.equal(ws.status, 0, ws.stderr);
  assert.match(ws.stdout, /^bundle-w /m);

  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [file, "mcp"], cwd: dir, env, stderr: "pipe" }));
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map((x) => x.name).sort(), ["agent_pipeline", "apple_app", "ask_local_model", "bisect", "blender", "cancel", "compete_fixes", "container_image", "delegate", "encode", "fetch_artifacts", "ffmpeg", "generate_image", "get_answer", "get_logs", "godot_export", "job", "list_agents", "list_artifacts", "list_jobs", "list_models", "list_plugins", "list_sessions", "lora", "mutate", "rebench_worker", "release", "render", "run", "run_plugin", "screenshot", "screenshot_app", "session_control", "session_send", "start_session", "submit_job", "transcode_audio", "use_app", "workers"]);
  const r = await client.callTool({ name: "workers", arguments: {} });
  assert.match(r.content[0].text, /^bundle-w /m);
});
