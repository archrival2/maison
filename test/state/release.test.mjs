// Cross-build targets proved by probes (dotnet-aot), and the release fan-out (release-aot: maison release / MCP
// release): one call, each target on a machine that can build it, tests where the machine is the target's kind, one
// folder per target. A stand-in SDK (test/fixtures/fake-dotnet-aot) pretends to be each machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ROOT, makeRepo, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli, CLI } from "../helpers.mjs";
import { loadDefinitions } from "@maison/shared";
import { probeInstall, ProbeCache } from "../../packages/worker/dist/tools.js";

const FIXTURE = path.join(ROOT, "test/fixtures/fake-dotnet-aot");

/** A stand-in SDK pretending to be a machine of kind `rid` whose toolchain builds `can`. */
function fakeSdk(rid, can, version) {
  const dir = tmpDir("bm-aot-");
  for (const f of fs.readdirSync(FIXTURE)) fs.copyFileSync(path.join(FIXTURE, f), path.join(dir, f));
  fs.chmodSync(path.join(dir, "dotnet"), 0o755);
  fs.writeFileSync(path.join(dir, "host.json"), JSON.stringify({ rid, can, ...(version ? { version } : {}) }));
  return { dir, exe: path.join(dir, process.platform === "win32" ? "dotnet.cmd" : "dotnet"), runs: () => (fs.existsSync(path.join(dir, "runs.log")) ? fs.readFileSync(path.join(dir, "runs.log"), "utf8") : "") };
}

const cli = (url, cwd, ...args) => runCli(args, { url, cwd });

test("dotnet-aot: one capability per target, only the machine's own OS tried; costly probes are kept across restarts and probed again when asked", async () => {
  const defs = loadDefinitions([path.join(ROOT, "plugins")]);
  assert.deepEqual(defs.problems, []);
  const def = defs.tools.get("dotnet-aot");
  assert.deepEqual(Object.keys(def.capabilities), ["win-x64", "win-arm64", "linux-x64", "linux-arm64", "osx-x64", "osx-arm64"]);
  const r = defs.plugins.get("release-aot");
  assert.equal(r.split.param, "targets");
  assert.equal(r.expose.command, "release");

  // A distribution's own .NET (Ubuntu's) reports its distro RID: still Linux.
  const sdk = fakeSdk("ubuntu.24.04-x64", ["linux-x64"]);
  const cacheFile = path.join(sdk.dir, "probe-cache.json");
  const logs = [];
  const probe = (cache) => probeInstall(def, sdk.exe, { tmp: sdk.dir, cache, log: (l) => logs.push(l) });
  const i1 = await probe(new ProbeCache(cacheFile));
  assert.equal(i1.version, "10.0.100");
  assert.equal(i1.caps["linux-x64"].ok, true, JSON.stringify(i1.caps));
  assert.equal(i1.caps["linux-arm64"].ok, false);
  assert.match(i1.caps["linux-arm64"].detail, /no cross toolchain/);
  assert.equal(i1.caps["win-x64"].ok, false);
  assert.match(i1.caps["win-x64"].detail, /another OS/);
  const published = () => sdk.runs().split("\n").filter((l) => /publish\.proj/.test(l)).length;
  assert.equal(published(), 2, "only the two linux targets were built");
  // A restart (a new cache object on the same file): nothing is built again; the results are the same.
  const i2 = await probe(new ProbeCache(cacheFile));
  assert.equal(published(), 2, sdk.runs());
  assert.deepEqual(i2.caps, i1.caps);
  assert.ok(logs.some((l) => /linux-x64: ok: .*kept: from the cache, (less than a minute|\d+ min) old\)/.test(l)), logs.join("\n"));
  // Asked to probe again (a rebench clears it): built again.
  const c = new ProbeCache(cacheFile);
  c.clear();
  await probe(c);
  assert.equal(published(), 4);
  rmQuiet(sdk.dir);
});

test("maison release: each target on a machine that proved it can build it, tests where the machine is the target's kind, one folder per target; a target nothing can build is refused up front (CLI and MCP)", async () => {
  const co = await startCoordinator();
  const mac = fakeSdk("osx-arm64", ["osx-arm64", "osx-x64"]);
  const lin = fakeSdk("linux-x64", ["linux-x64"]);
  // lin also has a newer SDK, preferred there; the Mac has only the older one. A release comes from one version.
  const lin11 = fakeSdk("linux-x64", ["linux-x64"], "11.0.101");
  const a = startRealWorker(co.url, { workerId: "mac", maxJobs: 2, config: { tools: { "dotnet-aot": [{ path: mac.exe }] }, findTools: false } });
  const b = startRealWorker(co.url, { workerId: "lin", maxJobs: 2, config: { tools: { "dotnet-aot": [{ path: lin11.exe, preferred: true }, { path: lin.exe }] }, findTools: false } });
  const repo = makeRepo({
    "src/Hello/Hello.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
    "src/Hello/Program.cs": "System.Console.WriteLine(1);\n",
    "tests/Hello.Tests/Hello.Tests.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
  });
  const out = tmpDir("bm-rel-out-");
  try {
    await waitFor(() => ["mac", "lin"].every((id) => co.c.workers.get(id)?.status === "online" && co.c.workers.get(id).info.tools?.some((t) => t.tool === "dotnet-aot")) && co.c.workers.get("lin").info.tools.filter((t) => t.tool === "dotnet-aot").length === 2, { timeoutMs: 30_000, what: "two workers with dotnet-aot" });
    const r = await cli(co.url, repo.dir, "release", ".", "--project", "src/Hello/Hello.csproj", "--tests", "tests/Hello.Tests", "--targets", "osx-arm64,osx-x64,linux-x64", "--wait", "60", "-o", out);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out.split("\n")[0], /^passed: release-aot: 3 targets in 3 pieces/, r.out);
    // Where: each machine with the targets it built (a plugin that reports no progress counts its passed pieces).
    assert.match(r.out, /^  mac \(2 targets\): /m, r.out);
    assert.match(r.out, /^  lin \(1 target\): /m, r.out);
    // One SDK version for every target: the newest both machines have, said once; and which targets ran tests.
    assert.match(r.out, /^built with dotnet-aot 10\.0\.100$/m, r.out);
    assert.match(r.out, /^tests: run for 2 of 3 targets: linux-x64, osx-arm64; not run for 1: osx-x64 \(this machine is osx-arm64\)$/m, r.out);
    assert.equal(lin.runs().split("\n").filter((l) => /release\.proj/.test(l)).length, 1, "lin built with its 10.0.100, not its preferred 11.0.101");
    assert.equal(lin11.runs().split("\n").filter((l) => /release\.proj/.test(l)).length, 0);
    // The plugin list says which targets each machine can build.
    const rec = (await (await fetch(`${co.url}/api/plugins`)).json()).plugins.find((x) => x.name === "release-aot");
    assert.deepEqual(rec.runsOn.sort(), ["lin: targets linux-x64", "mac: targets osx-x64, osx-arm64"]);
    assert.equal(rec.split.param, "targets");
    const gid = r.out.match(/\b(g-[0-9a-f]+)\b/)[1];
    const on = Object.fromEntries(co.c.groupJobs(gid).map((j) => [j.plugin.params.targets, j.workerId]));
    assert.deepEqual(on, { "osx-arm64": "mac", "osx-x64": "mac", "linux-x64": "lin" }, "no machine named: each target where its probe passed");
    for (const t of ["osx-arm64", "osx-x64", "linux-x64"]) assert.equal(fs.readFileSync(path.join(out, t, "Hello"), "utf8"), `program for ${t}\n`);
    assert.deepEqual(fs.readdirSync(out).sort(), ["linux-x64", "osx-arm64", "osx-x64"], "one folder per target");
    // Tests ran where the machine is the target's kind, and said why not elsewhere.
    const logOf = async (t) => (await cli(co.url, repo.dir, "logs", co.c.groupJobs(gid).find((j) => j.plugin.params.targets === t).id)).out;
    assert.match(await logOf("osx-arm64"), /osx-arm64 tests run here/);
    assert.match(await logOf("linux-x64"), /linux-x64 tests run here/);
    assert.match(await logOf("osx-x64"), /osx-x64 tests not run \(this machine is osx-arm64\)/);

    // Nothing can build linux-arm64 or win-x64: refused before anything runs, saying why per machine.
    const no = await cli(co.url, repo.dir, "release", ".", "--targets", "osx-arm64,linux-arm64,win-x64", "--wait", "10");
    assert.equal(no.code, 2, no.out + no.err);
    assert.match(no.out + no.err, /targets=linux-arm64: .*no cross toolchain/);
    assert.match(no.out + no.err, /targets=win-x64: .*another OS/);
    assert.ok(!/targets=osx-arm64/.test(no.out + no.err), "the target that can be built is not among the reasons");
    // Pinning a version some target's machine lacks is refused, naming the target and the versions there are.
    const pin = await cli(co.url, repo.dir, "release", ".", "--targets", "osx-arm64,linux-x64", "--sdk", "11.0.101", "--wait", "10");
    assert.equal(pin.code, 2, pin.out + pin.err);
    assert.match(pin.out + pin.err, /dotnet-aot 11\.0\.101 can't run .* for targets=osx-arm64: no machine has that version able to \(versions in the pool: 11\.0\.101, 10\.0\.100\)/);
    // Pinned to what covers the targets asked: it is used (lin's newer SDK for a Linux-only release).
    const only = await cli(co.url, repo.dir, "release", ".", "--project", "src/Hello/Hello.csproj", "--targets", "linux-x64", "--sdk", "11.0.101", "--wait", "60");
    assert.equal(only.code, 0, only.out + only.err);
    assert.match(only.out, /^built with dotnet-aot 11\.0\.101$/m, only.out);

    // The CLI's MCP server: the release tool takes the folder and the targets.
    const home = tmpDir("bm-mcp-");
    const mcp = new Client({ name: "t", version: "0" });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo.dir, env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home }, stderr: "pipe" }));
    try {
      const { tools } = await mcp.listTools();
      const t = tools.find((x) => x.name === "release");
      assert.ok(t, "an MCP tool release");
      assert.ok(t.inputSchema.properties.path && t.inputSchema.properties.targets && !t.inputSchema.properties.frames);
      const res = await mcp.callTool({ name: "release", arguments: { path: ".", project: "src/Hello/Hello.csproj", targets: "linux-x64", wait: 50 } }, undefined, { timeout: 60_000 });
      const text = res.content.map((c) => c.text).join("\n");
      assert.match(text, /passed: release-aot: 1 target in 1 piece/, text);
    } finally {
      await Promise.race([mcp.close(), new Promise((r) => setTimeout(r, 5000))]);
      rmQuiet(home);
    }
  } finally {
    await a.stop();
    await b.stop();
    await co.close();
    for (const d of [mac.dir, lin.dir, lin11.dir, out]) rmQuiet(d);
    repo.cleanup?.();
  }
});
