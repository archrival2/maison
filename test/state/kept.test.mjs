// What's slow to find is kept, one file per machine, shared by the CLI and the worker. An entry is used
// while it's younger than a day and its programs look the same; --fresh and maison worker rescan check again.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli, CLI } from "../helpers.mjs";
import { KeptResults, fileStamp, keptLabel, keptOr } from "../../packages/shared/dist/kept.js";
import { loadDefinitions } from "@maison/shared";
import { probeInstall, ProbeCache } from "../../packages/worker/dist/tools.js";

const FIXTURE = path.join(ROOT, "test/fixtures/fake-dotnet-aot");

function fakeSdk() {
  const dir = tmpDir("bm-kept-");
  for (const f of fs.readdirSync(FIXTURE)) fs.copyFileSync(path.join(FIXTURE, f), path.join(dir, f));
  fs.chmodSync(path.join(dir, "dotnet"), 0o755);
  fs.writeFileSync(path.join(dir, "host.json"), JSON.stringify({ rid: process.platform === "win32" ? "win-x64" : "linux-x64", can: [] }));
  const exe = path.join(dir, process.platform === "win32" ? "dotnet.cmd" : "dotnet");
  const versions = () => (fs.existsSync(path.join(dir, "runs.log")) ? fs.readFileSync(path.join(dir, "runs.log"), "utf8") : "").split("\n").filter((l) => l === "--version").length;
  return { dir, exe, versions };
}

test("kept results: used while young and unchanged; a changed program, an old entry or fresh checks again; two writers keep both", async () => {
  const dir = tmpDir("bm-kept-");
  try {
    const file = path.join(dir, "kept.json");
    const prog = path.join(dir, "prog");
    fs.writeFileSync(prog, "one");
    let calls = 0;
    const find = () => ++calls;
    const a = new KeptResults(file);
    const r1 = await keptOr(a, "k", { stamp: fileStamp(prog) }, find);
    assert.deepEqual(r1, { v: 1 }, "found now: no age");
    const r2 = await keptOr(new KeptResults(file), "k", { stamp: fileStamp(prog) }, find);
    assert.equal(r2.v, 1, "a second process uses it");
    assert.equal(typeof r2.at, "number");
    assert.equal(keptLabel(r2.at), "from the cache, less than a minute old");
    assert.equal(keptLabel(undefined), "checked now");
    assert.match(keptLabel(Date.now() - 3 * 3600_000), /^from the cache, 3 h old$/);
    // The same size but other bytes and another time.
    const st = fs.statSync(prog);
    fs.writeFileSync(prog, "two");
    fs.utimesSync(prog, st.atime, new Date(st.mtimeMs + 2000));
    assert.equal((await keptOr(new KeptResults(file), "k", { stamp: fileStamp(prog) }, find)).v, 2, "a changed program is checked again");
    assert.equal((await keptOr(new KeptResults(file), "k", { stamp: fileStamp(prog), fresh: true }, find)).v, 3, "fresh checks again");
    assert.equal((await keptOr(new KeptResults(file), "k", { stamp: fileStamp(prog), hours: 0 }, find)).v, 4, "older than the limit");
    // A missing program gives no stamp: nothing is kept for it.
    assert.equal(fileStamp(path.join(dir, "gone")), "");
    assert.equal((await keptOr(new KeptResults(file), "gone", { stamp: "" }, find)).v, 5);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).gone, undefined);
    // Two processes writing at once: each keeps its own entries.
    const x = new KeptResults(file);
    const y = new KeptResults(file);
    x.keep("x", 1);
    y.keep("y", 2);
    const both = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(both.x.v, 1);
    assert.equal(both.y.v, 2);
    assert.equal(both.k.v, 4, "and the earlier ones");
    // Entries of an older version (no "v") are dropped at the next save.
    fs.writeFileSync(file, JSON.stringify({ old: { ok: true, at: Date.now() } }));
    new KeptResults(file).keep("z", 1);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))), ["z"]);
    // A file that isn't JSON costs checking again, nothing more.
    fs.writeFileSync(file, "not json");
    assert.equal((await keptOr(new KeptResults(file), "k", { stamp: fileStamp(prog) }, find)).v, 6);
  } finally {
    rmQuiet(dir);
  }
});

test("a tool's version run is kept while its program is unchanged; a changed program is asked again", async () => {
  const def = loadDefinitions([path.join(ROOT, "plugins")]).tools.get("dotnet-aot");
  const sdk = fakeSdk();
  try {
    const file = path.join(sdk.dir, "kept.json");
    const logs = [];
    const probe = () => probeInstall(def, sdk.exe, { tmp: sdk.dir, cache: new ProbeCache(file), log: (l) => logs.push(l) });
    const i1 = await probe();
    assert.equal(i1.version, "10.0.100");
    assert.equal(sdk.versions(), 1);
    const i2 = await probe();
    assert.equal(sdk.versions(), 1, "a restart doesn't ask again");
    assert.equal(i2.fingerprint, i1.fingerprint);
    assert.ok(logs.some((l) => /fingerprint .*; from the cache, less than a minute old\)/.test(l)), logs.join("\n"));
    fs.appendFileSync(sdk.exe, process.platform === "win32" ? "\r\nrem updated\r\n" : "\n# updated\n");
    await probe();
    assert.equal(sdk.versions(), 2, "an updated program is asked again");
    const c = new ProbeCache(file);
    c.clearTools();
    await probeInstall(def, sdk.exe, { tmp: sdk.dir, cache: c });
    assert.equal(sdk.versions(), 3, "after clearTools (a rescan)");
  } finally {
    rmQuiet(sdk.dir);
  }
});

test("a capability probe that fails is kept too, under the same key; a changed program or a rescan asks again", async () => {
  const dir = tmpDir("bm-kept-def-");
  try {
    // A tool whose one capability always fails, and which counts its runs.
    fs.mkdirSync(path.join(dir, "tools", "slowtool"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tools", "slowtool", "tool.jsonc"),
      JSON.stringify({ schemaVersion: 1, kind: "tool", name: "slowtool", description: "a stand-in", find: { names: ["slowtool"] }, version: { args: ["--version"], timeoutSec: 30, match: "^slowtool (?<version>\\d+\\.\\d+)", fingerprint: [] }, capabilities: { build: { description: "builds", args: ["build"], expect: "^built$", timeoutSec: 30 } } }),
    );
    const prog = path.join(dir, "slowtool.mjs");
    fs.writeFileSync(prog, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(path.join(dir, "runs.log"))}, process.argv[2] + "\\n"); console.log(process.argv[2] === "--version" ? "slowtool 1.0" : "no toolchain here");\n`);
    const runs = (w) => (fs.existsSync(path.join(dir, "runs.log")) ? fs.readFileSync(path.join(dir, "runs.log"), "utf8") : "").split("\n").filter((l) => l === w).length;
    const def = loadDefinitions([dir]).tools.get("slowtool");
    const file = path.join(dir, "kept.json");
    const probe = (cache = new ProbeCache(file)) => probeInstall(def, prog, { tmp: dir, cache });
    const i1 = await probe();
    assert.equal(i1.caps.build.ok, false);
    assert.equal(runs("build"), 1);
    const i2 = await probe();
    assert.equal(runs("build"), 1, "a restart doesn't run the failing probe again");
    assert.deepEqual(i2.caps.build, i1.caps.build);
    fs.appendFileSync(prog, "// updated\n");
    await probe();
    assert.equal(runs("build"), 2, "an updated program is probed again");
    const c = new ProbeCache(file);
    c.clearTools();
    await probe(c);
    assert.equal(runs("build"), 3, "and after a rescan");
  } finally {
    rmQuiet(dir);
  }
});

test("setup prereqs: the report on stdout, in columns; the cache note on stderr", async () => {
  const home = tmpDir("bm-kept-pre-");
  try {
    const run = () => spawnSyncNode([CLI, "setup", "prereqs"], { ...process.env, MAISON_HOME: home });
    const a = run();
    assert.match(a.stdout, /^ok {7}node {12}Node /m, a.stdout);
    assert.match(a.stdout, /^ok {7}git {13}/m);
    assert.doesNotMatch(a.stderr, /^ok/m);
    const b = run();
    assert.match(b.stderr.replace(/\s+/g, " "), /\(The versions are from the cache, less than a minute old\. Run with --fresh to check again\.\)/);
    assert.doesNotMatch(b.stdout, /from the cache/);
  } finally {
    rmQuiet(home);
  }
});

function spawnSyncNode(a, env) {
  return spawnSync(process.execPath, a, { env, encoding: "utf8" });
}

const cli = (url, ...args) => runCli(args, { url, home: null });

test("a worker restarted with unchanged tools doesn't check them again; maison worker rescan makes it, without the benchmark", async () => {
  const co = await startCoordinator();
  const sdk = fakeSdk();
  const config = { tools: { "dotnet-aot": [{ path: sdk.exe }] }, findTools: false };
  let w = startRealWorker(co.url, { workerId: "kw", config });
  const home = w.home;
  try {
    const online = async () => waitFor(async () => (await (await fetch(`${co.url}/api/workers`)).json()).find((x) => x.workerId === "kw" && x.online), 30_000);
    await online();
    assert.equal(sdk.versions(), 1);
    await w.stop({ keep: true });
    w = startRealWorker(co.url, { workerId: "kw", home, config });
    await waitFor(() => /registered as kw/.test(w.log()), 30_000);
    assert.equal(sdk.versions(), 1, `the restart used what it kept:\n${w.log()}`);
    const benchBefore = (await online()).bench?.measuredAt;
    const r = await cli(co.url, "worker", "rescan", "kw");
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^kw checked its tools again: .*\bdotnet-aot@10\.0\.100\b.*\n$/);
    assert.match(r.err, /asking kw to check their tools again/);
    assert.equal(sdk.versions(), 2, "rescan asked the tool again");
    assert.equal((await online()).bench?.measuredAt, benchBefore, "and didn't run the benchmark");
    const none = await cli(co.url, "worker", "rescan", "nope", "--json");
    assert.equal(none.code, 2, "couldn't be done");
    assert.equal(JSON.parse(none.out)[0].message, "nope isn't online");
  } finally {
    await w.stop();
    rmQuiet(sdk.dir);
    await co.close();
  }
});

test("maison worker detect and maison gpus say when the result came from the cache; --fresh checks again", async () => {
  const home = tmpDir("bm-kept-home-");
  try {
    const env = { ...process.env, MAISON_HOME: home, MAISON_NVIDIA_SMI: path.join(home, "none"), MAISON_FAKE_BENCH: "1000" };
    const run = (...a) =>
      new Promise((res) => {
        const p = spawn(process.execPath, [CLI, ...a], { env });
        let out = "";
        let err = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (err += d));
        p.on("close", (code) => res({ code, out, err }));
      });
    const g1 = await run("gpus");
    assert.equal(g1.code, 0, g1.err);
    assert.doesNotMatch(g1.out, /from the cache/);
    const g2 = await run("gpus");
    assert.match(g2.out, /\(from the cache, (less than a minute|\d+ min) old\. Run with --fresh to check again\.\)\n$/);
    assert.equal(g2.out.replace(/\(from the cache.*\n$/, ""), g1.out, "the same reading");
    const gj = JSON.parse((await run("gpus", "--json")).out);
    assert.ok(Date.parse(gj.keptAt) <= Date.now());
    assert.doesNotMatch((await run("gpus", "--fresh")).out, /from the cache/);
    const d1 = await run("worker", "detect");
    assert.equal(d1.code, 0, d1.err);
    assert.doesNotMatch(d1.err, /from the cache/);
    const d2 = await run("worker", "detect");
    assert.match(d2.err, /^maison worker detect: from the cache, (less than a minute|\d+ min) old\. Run with --fresh to check again\.\n$/m, JSON.stringify({ d1, d2 }));
    assert.deepEqual(JSON.parse(d2.out).caps, JSON.parse(d1.out).caps);
    assert.doesNotMatch((await run("worker", "detect", "--fresh")).err, /from the cache/);
  } finally {
    rmQuiet(home);
  }
});

test("a worker joins the pool before its costly checks, runs them then, and doesn't at its next start", { timeout: 90_000 }, async () => {
  const dir = tmpDir("bm-later-");
  const tool = path.join(dir, "tools", "slowtool");
  fs.mkdirSync(tool, { recursive: true });
  const cap = (script, more) => ({ description: "A check of the test's", args: ["-e", script], timeoutSec: 30, expect: "FINE", ...more });
  fs.writeFileSync(
    path.join(tool, "tool.json"),
    JSON.stringify({
      schemaVersion: 1,
      kind: "tool",
      name: "slowtool",
      description: "A tool with a quick check and a costly one, for a test",
      find: { names: [] },
      version: { args: ["--version"], timeoutSec: 20, match: "^v(?<version>\\d+\\.\\d+)" },
      capabilities: { quick: cap("console.log('FINE')"), costly: cap("setTimeout(() => console.log('FINE'), 5000)", { cacheHours: 24 }) },
    }),
  );
  const co = await startCoordinator();
  const start = (o) => startRealWorker(co.url, { workerId: "later-w", env: { MAISON_COSTLY_CHECKS_MS: "1000" }, config: { definitions: [dir], findTools: false, tools: { slowtool: [{ path: process.execPath }] } }, ...o });
  const caps = async () => (await (await fetch(`${co.url}/api/workers`)).json()).find((w) => w.workerId === "later-w" && w.online)?.tools?.find((t) => t.tool === "slowtool")?.caps;
  let w = start();
  try {
    const first = await waitFor(caps, { timeoutMs: 40_000, what: "the worker in the pool" });
    assert.equal(first.quick.ok, true);
    assert.deepEqual([first.costly.ok, first.costly.detail], [false, "still being checked"], "in the pool before the costly check has ended");
    await waitFor(async () => (await caps())?.costly.ok, { timeoutMs: 40_000, what: "the costly check's result" });
    assert.match(w.log(), /checked once this machine is in the pool, since it can take minutes: slowtool@\S+ costly/);
    assert.match(w.log(), /the rest of the tools are checked/);
    const { home } = w;
    await w.stop({ keep: true });
    w = start({ home });
    await waitFor(() => /registered as later-w/.test(w.log()), { timeoutMs: 40_000, what: "the worker back in the pool" });
    assert.equal((await waitFor(caps, { what: "its tools" })).costly.ok, true);
    assert.doesNotMatch(w.log(), /checked once this machine is in the pool/);
  } finally {
    await w.stop();
    await co.close();
    rmQuiet(dir);
  }
});

test("a command that took too long says so in its output, so its answer isn't kept", async () => {
  const { sh } = await import("../../packages/worker/dist/detect.js");
  const r = await sh(`"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, 300);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /timed out/);
});
