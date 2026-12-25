// Mutation testing as a plugin (Stryker.NET first). A plugin can work on a pushed repository: the coordinator
// picks its items from the repository's files (split.repoFiles); a template repeats arguments per item ({each}); a
// tool sets its own environment and PATH folders; each piece's JSON report is counted (tally) and the counts are
// summed over the pieces into one score.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ROOT, makeRepo, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli, CLI } from "../helpers.mjs";
import { builtinDefinitionsDir, expand, formatShards, loadDefinitions, tallyLine, toolEnv } from "../../packages/shared/dist/index.js";
import { readTally } from "../../packages/worker/dist/plugin.js";

const FAKE = path.join(ROOT, "test/fixtures/fake-dotnet-stryker/dotnet" + (process.platform === "win32" ? ".cmd" : ""));
const defs = loadDefinitions([builtinDefinitionsDir()]);

const cli = (url, cwd, ...args) => runCli(args, { url, cwd });

test("the mutate-dotnet plugin and stryker-net tool load; {each} repeats arguments per item; a tool's env and PATH folders", () => {
  assert.deepEqual(defs.problems ?? [], []);
  const r = defs.plugins.get("mutate-dotnet");
  assert.equal(r.expose.command, "mutate");
  assert.ok(r.split.repoFiles && r.tally?.score);
  const args = expand(r.command, { items: ["src/A.cs", "src/B.cs"], out: "/o", project: "App.csproj" }, "list");
  assert.deepEqual(args, ["stryker", "-m", "**/src/A.cs", "-m", "**/src/B.cs", "-p", "App.csproj", "-r", "json", "-r", "progress", "-O", "/o"]);
  assert.deepEqual(expand([{ each: "items", then: ["-x", "{item}"] }], {}), [], "no items: nothing");

  const t = defs.tools.get("stryker-net");
  const dir = tmpDir("bm-tooldir-");
  const env = toolEnv({ env: { DOTNET_ROLL_FORWARD: "Major" }, paths: [dir, path.join(dir, "absent")] }, { PATH: "/usr/bin" });
  assert.equal(env.DOTNET_ROLL_FORWARD, "Major");
  assert.equal(env.PATH.split(path.delimiter)[0], dir, "an existing folder goes first");
  assert.ok(!env.PATH.includes("absent"), "a missing one is left out");
  assert.equal(t.env.DOTNET_ROLL_FORWARD, "Major");
  // {dir}: the folder of the install's program, links followed (DOTNET_ROOT for Stryker's own launcher).
  const real = path.join(dir, "real");
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, "dotnet"), "");
  let exe = path.join(real, "dotnet");
  if (process.platform !== "win32") {
    exe = path.join(dir, "dotnet-link");
    fs.symlinkSync(path.join(real, "dotnet"), exe);
  }
  assert.equal(toolEnv(t, { PATH: "" }, exe).DOTNET_ROOT, fs.realpathSync(real));
  rmQuiet(dir);
});

test("a tally: each piece's report counted, summed into one score; partial while pieces are out", () => {
  const out = tmpDir("bm-tally-");
  fs.mkdirSync(path.join(out, "reports"));
  const st = (...s) => s.map((status) => ({ status }));
  fs.writeFileSync(path.join(out, "reports", "mutation-report.json"), JSON.stringify({ files: { a: { mutants: st("Killed", "Killed", "Survived", "Ignored") }, b: { mutants: st("NoCoverage", "Timeout") } } }));
  const counts = readTally(defs.plugins.get("mutate-dotnet"), out);
  assert.deepEqual(counts, { Killed: 2, Survived: 1, Ignored: 1, NoCoverage: 1, Timeout: 1 });
  assert.equal(readTally(defs.plugins.get("mutate-dotnet"), tmpDir("bm-empty-")), undefined, "no report: nothing counted");
  const line = tallyLine({ counts, reported: 2, of: 2, score: { label: "mutation score", detected: 3, total: 5, pct: 60 } });
  assert.equal(line, "mutation score: 60.00 % (3 of 5; Killed 2, Ignored 1, NoCoverage 1, Survived 1, Timeout 1)");
  assert.match(tallyLine({ counts, reported: 1, of: 3, score: { label: "mutation score", detected: 3, total: 5, pct: 60 } }), /^mutation score so far \(1 of 3 pieces\): 60\.00 %/);
  const g = { groupId: "g-1", kind: "shards", what: "mutate-dotnet", units: "files", jobs: [{ jobId: "j-1", status: "passed", worker: "a", shard: { index: 0, count: 1, label: "2 files" }, frames: { done: 2, total: 2 } }], tally: { counts, reported: 1, of: 1, score: { label: "mutation score", detected: 3, total: 5, pct: 60 } } };
  const text = formatShards(g).split("\n");
  assert.match(text[0], /^passed: /, "the verdict stays first");
  assert.match(text[1], /^mutation score: 60\.00 %/, "the score right after it");
  rmQuiet(out);
});

test("maison mutate on a .NET repository: its source files are picked and spread over machines; one merged mutation score (CLI and MCP)", async () => {
  const co = await startCoordinator();
  const cfg = { tools: { "stryker-net": [{ path: FAKE }] }, findTools: false };
  const a = startRealWorker(co.url, { workerId: "a", maxJobs: 2, config: cfg });
  const b = startRealWorker(co.url, { workerId: "b", maxJobs: 2, config: cfg });
  const repo = makeRepo({
    "src/App/App.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
    "src/App/A.cs": "// MUT:K\n// MUT:K\n// MUT:K\n// MUT:S\n",
    "src/App/B.cs": "// MUT:K\n// MUT:K\n// MUT:S\n// MUT:S\n",
    "src/App/Deep/C.cs": "// MUT:K\n// MUT:N\n",
    "src/App/obj/Gen.cs": "// MUT:S\n// MUT:S\n",
    "tests/App.Tests/App.Tests.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
    "tests/App.Tests/ATests.cs": "// MUT:S\n",
    "README.md": "MUT:S\n",
  });
  try {
    await waitFor(() => ["a", "b"].every((id) => co.c.workers.get(id)?.status === "online" && co.c.workers.get(id).info.tools?.some((t) => t.tool === "stryker-net")), { timeoutMs: 30_000, what: "two workers with stryker-net" });
    const r = await cli(co.url, repo.dir, "mutate", "tests/App.Tests", "--chunk", "1", "--wait", "60");
    assert.equal(r.code, 0, r.out + r.err);
    const lines = r.out.split("\n");
    // A.cs 3 killed 1 survived; B.cs 2 and 2; C.cs 1 killed, 1 not covered: 6 of 10. obj/ and the tests left out.
    assert.match(lines[0], /^passed: .*3 files in 3 pieces/, r.out);
    assert.equal(lines[1], "mutation score: 60.00 % (6 of 10; Killed 6, Ignored 3, Survived 3, NoCoverage 1)");
    const gid = r.out.match(/\b(g-[0-9a-f]+)\b/)[1];
    const pieces = co.c.groupJobs(gid);
    assert.deepEqual(pieces.flatMap((j) => j.shard.items).sort(), ["src/App/A.cs", "src/App/B.cs", "src/App/Deep/C.cs"]);
    assert.ok(pieces.every((j) => j.cwd === "tests/App.Tests"), "each piece runs in the test project's folder");
    assert.equal(new Set(pieces.map((j) => j.workerId)).size, 2, "spread over both machines");

    // Narrowed by source folder; a glob that matches nothing is refused, naming it.
    const narrow = await cli(co.url, repo.dir, "mutate", "tests/App.Tests", "--source", "src/App/Deep", "--wait", "60");
    assert.match(narrow.out.split("\n")[1] ?? "", /^mutation score: 50\.00 % \(1 of 2;/, narrow.out + narrow.err);
    // A file named the Windows way is the same file.
    const named = await cli(co.url, repo.dir, "mutate", "tests/App.Tests", "--items", "src\\App\\A.cs", "--wait", "60");
    assert.equal(named.code, 0, named.out + named.err);
    assert.deepEqual(co.c.listJobs(1)[0].shard.items, ["src/App/A.cs"]);
    const none = await cli(co.url, repo.dir, "mutate", "tests/App.Tests", "--source", "lib", "--wait", "10");
    assert.equal(none.code, 2, none.out + none.err);
    assert.match(none.out + none.err, /no file of .* matches lib\/\*\*\/\*\.cs/);

    // The CLI's MCP server: the plugin's tool takes the project folder.
    const home = tmpDir("bm-mcp-");
    const mcp = new Client({ name: "t", version: "0" });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo.dir, env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home }, stderr: "pipe" }));
    try {
      const { tools } = await mcp.listTools();
      const tool = tools.find((x) => x.name === "mutate");
      assert.ok(tool?.inputSchema.properties.path && !tool.inputSchema.properties.frames, JSON.stringify(tool?.inputSchema.properties));
      const res = await mcp.callTool({ name: "mutate", arguments: { path: "tests/App.Tests", wait: 50 } }, undefined, { timeout: 60_000 });
      const text = res.content.map((x) => x.text).join("\n");
      assert.match(text, /^passed: [\s\S]*\nmutation score: 60\.00 % \(6 of 10;/, text);
    } finally {
      await Promise.race([mcp.close(), new Promise((r) => setTimeout(r, 5000))]);
      rmQuiet(home);
    }
  } finally {
    await a.stop();
    await b.stop();
    await co.close();
    rmQuiet(repo.dir);
  }
});
