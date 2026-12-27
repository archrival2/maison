// Godot: the godot tool (standard and .NET builds told apart; each export target proved by a test export),
// the godot adapter (import, build, GUT and GdUnit4 tests with file:line, only where Godot ran headless), and the
// godot-export plugin (each target on a machine whose templates passed, one folder per target). A stand-in Godot
// (test/fixtures/fake-godot) pretends to be each machine's install; the sample is generated
// (test/fixtures/godot-sample).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, makeRepo, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli } from "../helpers.mjs";
import { loadDefinitions, parseJunit } from "@maison/shared";
import { clip, probeInstall } from "../../packages/worker/dist/tools.js";
import { makeGodotSample } from "../fixtures/godot-sample/make-sample.mjs";

const FIXTURE = path.join(ROOT, "test/fixtures/fake-godot");

/** A stand-in Godot install: `host` says what it is (version, mono, templates, broken). */
function fakeGodot(host = {}) {
  const dir = tmpDir("bm-godot-");
  for (const f of fs.readdirSync(FIXTURE)) fs.copyFileSync(path.join(FIXTURE, f), path.join(dir, f));
  fs.chmodSync(path.join(dir, "godot"), 0o755);
  fs.writeFileSync(path.join(dir, "host.json"), JSON.stringify(host));
  return { dir, exe: path.join(dir, process.platform === "win32" ? "godot.cmd" : "godot"), runs: () => (fs.existsSync(path.join(dir, "runs.log")) ? fs.readFileSync(path.join(dir, "runs.log"), "utf8") : "") };
}

/** A generated sample in a repository, with a stand-in for the test framework's entry point. */
function sample(o = {}) {
  const addons = tmpDir("bm-addons-");
  if (o.runner === "gdunit4") {
    fs.mkdirSync(path.join(addons, "gdUnit4/bin"), { recursive: true });
    fs.writeFileSync(path.join(addons, "gdUnit4/bin/GdUnitCmdTool.gd"), "extends SceneTree\n");
  } else {
    fs.mkdirSync(path.join(addons, "gut"), { recursive: true });
    fs.writeFileSync(path.join(addons, "gut/gut_cmdln.gd"), "extends SceneTree\n");
  }
  const dir = tmpDir("bm-godot-sample-");
  makeGodotSample(dir, { ...o, addons });
  const files = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files[path.relative(dir, p).replace(/\\/g, "/")] = fs.readFileSync(p, "utf8");
    }
  };
  walk(dir);
  rmQuiet(dir);
  rmQuiet(addons);
  if (o.extra) Object.assign(files, o.extra);
  return makeRepo(files);
}

const cli = (url, cwd, ...args) => runCli(args, { url, cwd });

test("godot tool: a real headless run, the .NET build told apart, each export target proved by a test export of a copy of the probe project", async () => {
  const defs = loadDefinitions([path.join(ROOT, "plugins")]);
  assert.deepEqual(defs.problems, []);
  const def = defs.tools.get("godot");
  assert.deepEqual(Object.keys(def.capabilities), ["headless", "dotnet", "export-windows", "export-linux", "export-macos", "export-web"]);
  const tmp = tmpDir("bm-godot-probe-");
  const probe = (g) => probeInstall(def, g.exe, { tmp, log: () => {} });

  const std = fakeGodot();
  const s = await probe(std);
  assert.equal(s.version, "4.8");
  assert.equal(s.fingerprint, "4.8+stable, fa4e00001");
  assert.equal(s.caps.headless.ok, true, JSON.stringify(s.caps));
  assert.equal(s.caps.dotnet.ok, false);
  assert.match(s.caps.dotnet.detail, /no C# in this build/);
  for (const t of ["windows", "linux", "macos", "web"]) assert.equal(s.caps[`export-${t}`].ok, true, `export-${t}: ${s.caps[`export-${t}`].detail}`);
  // Each probe ran on its own copy of the probe project, not on the definition's folder, and the copies are gone.
  const paths = std.runs().split("\n").filter((l) => l.includes("--path")).map((l) => l.split(" ")[l.split(" ").indexOf("--path") + 1]);
  assert.equal(paths.length, 6);
  assert.equal(new Set(paths).size, 6, "a fresh copy per probe");
  assert.ok(paths.every((p) => p.startsWith(tmp)), paths.join("\n"));
  assert.ok(!fs.existsSync(path.join(ROOT, "plugins/tools/godot/probe/.godot")), "Godot never wrote into the definition");
  assert.deepEqual(fs.readdirSync(tmp), [], "no copies left");

  // The .NET build: a different fingerprint, C# proved; no Web export (Godot 4 can't with C#), and no macOS
  // templates installed: each refused with Godot's own reason.
  const mono = fakeGodot({ mono: true, templates: ["windows", "linux"] });
  const m = await probe(mono);
  assert.equal(m.fingerprint, "4.8+stable, mono, fa4e00001");
  assert.equal(m.caps.dotnet.ok, true);
  assert.equal(m.caps["export-windows"].ok, true);
  assert.equal(m.caps["export-web"].ok, false);
  assert.match(m.caps["export-web"].detail, /Exporting to Web is currently not supported in Godot 4 when using C#/);
  // A long reason is cut after its last whole sentence that fits, never mid-word.
  assert.match(m.caps["export-web"].detail, /Use Godot 3 to target Web with C#\/Mono instead\.$/);
  assert.equal(m.caps["export-macos"].ok, false);
  assert.match(m.caps["export-macos"].detail, /No export template found .*macos_release\.zip/);

  // An install that can't run a project headless counts for nothing.
  const broken = await probe(fakeGodot({ broken: true }));
  assert.equal(broken.caps.headless.ok, false);
  assert.match(broken.caps.headless.detail, /Unable to create DisplayServer/);
  rmQuiet(tmp);
});

test("GUT and GdUnit4 reports: each failing test with its script's file:line and the assertion's own words", () => {
  const dir = tmpDir("bm-junit-godot-");
  // As GUT 9.6 and GdUnit4 6.2 wrote them on pc-1 (Godot 4.8).
  fs.writeFileSync(path.join(dir, "gut.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="GutTests" failures="1" tests="2" >
  <testsuite name="test/test_calc.gd" tests="2" failures="1" skipped="0" time="0.000691" >
      <testcase name="test_add" assertions="1" status="fail" classname="test/test_calc.gd" time="0.000515" >
      <failure message="failed"><![CDATA[[5] expected to equal [6]:  2 + 3
            at line 4]]></failure></testcase>
      <testcase name="test_scale" assertions="1" status="pass" classname="test/test_calc.gd" time="0.000176" >
      </testcase>
  </testsuite>
</testsuites>
`);
  fs.mkdirSync(path.join(dir, "gdunit/report_1"), { recursive: true });
  fs.writeFileSync(path.join(dir, "gdunit/report_1/results.xml"), `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites id="2026-12-17" name="report_1" tests="2" failures="1" skipped="0" flaky="0" time="0.000">
	<testsuite id="0" name="calc_test" package="test" timestamp="2026-12-17T14:16:06" hostname="localhost" tests="2" failures="1" errors="0" skipped="0" flaky="0" time="0.010">
		<testcase name="test_add" classname="calc_test" time="0.002">
			<failure message="FAILED: res://test/calc_test.gd:4" type="FAILURE">
<![CDATA[
Expecting:
 6
 but was
 5
	at 'test_add' in res://test/calc_test.gd:4
]]>
			</failure>
		</testcase>
		<testcase name="test_scale" classname="calc_test" time="0.001"></testcase>
	</testsuite>
</testsuites>
`);
  const r = parseJunit(dir);
  assert.deepEqual(r.tests, { total: 4, passed: 2, failed: 2, skipped: 0 });
  const byName = Object.fromEntries(r.failures.map((f) => [f.name, f]));
  assert.deepEqual(byName["test_calc.test_add"], { name: "test_calc.test_add", id: "\ttest_calc.test_add", message: "[5] expected to equal [6]:  2 + 3", location: "test/test_calc.gd:4" });
  assert.deepEqual(byName["calc_test.test_add"], { name: "calc_test.test_add", id: "\tcalc_test.test_add", message: "Expecting: 6 but was 5", location: "test/calc_test.gd:4" });
  rmQuiet(dir);
});

test("godot adapter and godot-export: only machines where Godot ran headless get Godot jobs; tests fail with file:line; each export target on a machine whose templates passed, one folder per target", async () => {
  const co = await startCoordinator();
  const std = fakeGodot();
  const mono = fakeGodot({ mono: true, templates: ["windows", "linux"] });
  const nogo = fakeGodot({ broken: true });
  const w = [
    startRealWorker(co.url, { workerId: "std", maxJobs: 2, config: { tools: { godot: [{ path: std.exe }] }, findTools: false } }),
    startRealWorker(co.url, { workerId: "net", maxJobs: 2, config: { tools: { godot: [{ path: mono.exe }] }, findTools: false } }),
    startRealWorker(co.url, { workerId: "none", maxJobs: 2, config: { tools: { godot: [{ path: nogo.exe }] }, findTools: false } }),
  ];
  const out = tmpDir("bm-godot-out-");
  try {
    const typeOf = (id) => co.c.workers.get(id)?.info.capabilities.find((c) => c.type === "godot");
    await waitFor(() => ["std", "net", "none"].every((id) => co.c.workers.get(id)?.status === "online" && co.c.workers.get(id).info.tools?.some((t) => t.tool === "godot")), { timeoutMs: 30_000, what: "three workers probed" });
    assert.deepEqual(typeOf("std")?.versions, ["4.8"]);
    assert.deepEqual(typeOf("std")?.actions.sort(), ["build", "run", "test"]);
    assert.ok(typeOf("net"));
    assert.equal(typeOf("none"), undefined, "Godot that can't run headless: no godot jobs");

    // Tests, GUT: the failing one with its file:line, wherever it ran (never on "none").
    const gut = sample({ runner: "gut", broken: true });
    const r1 = await cli(co.url, gut.dir, "run", "--type", "godot", "--action", "test", "--wait", "60");
    assert.equal(r1.code, 1, r1.out + r1.err);
    assert.match(r1.out, /test_calc\.test_add .*test\/test_calc\.gd:4/, r1.out);
    assert.match(r1.out, /expected to equal \[6\]/);
    // GdUnit4, and a passing run.
    const gdu = sample({ runner: "gdunit4", broken: true });
    const r2 = await cli(co.url, gdu.dir, "run", "--type", "godot", "--action", "test", "--wait", "60");
    assert.equal(r2.code, 1, r2.out + r2.err);
    assert.match(r2.out, /calc_test\.test_add .*test\/calc_test\.gd:4/, r2.out);
    assert.match(r2.out, /Expecting: 6 but was 5/);
    // GdUnit4 ends with 101 when all passed and some objects weren't freed.
    const r2b = await cli(co.url, sample({ runner: "gdunit4", extra: { "orphans.gd": "extends Node\n" } }).dir, "run", "--type", "godot", "--action", "test", "--wait", "60");
    assert.equal(r2b.code, 0, r2b.out + r2b.err);
    const ok = sample({ runner: "gut" });
    const r3 = await cli(co.url, ok.dir, "run", "--type", "godot", "--action", "test", "--wait", "60");
    assert.equal(r3.code, 0, r3.out + r3.err);
    assert.match(r3.out, /2 tests passed/, r3.out);
    // `maison run` with no --type knows a Godot project by its project.godot; its import ran first.
    const r4 = await cli(co.url, ok.dir, "run", "--wait", "60");
    assert.equal(r4.code, 0, r4.out + r4.err);
    assert.match(r4.out, /godot\/test/, r4.out);
    for (const id of co.c.listJobs(20).filter((j) => j.type === "godot").map((j) => j.workerId)) assert.notEqual(id, "none");
    assert.match(std.runs() + mono.runs(), /--headless --path \. --import/);
    // A script that doesn't parse: Godot itself ends with 0, and the frameworks leave such a test script out.
    const torn = sample({ runner: "gut", extra: { "torn.gd": "extends Node\nfunc a():\n\tSYNTAX_ERROR\n" } });
    for (const action of ["test", "build"]) {
      const t = await cli(co.url, torn.dir, "run", "--type", "godot", "--action", action, "--wait", "60");
      assert.equal(t.code, 1, t.out + t.err);
      assert.match(t.out, /torn\.gd/, t.out);
    }
    // Pinned to the machine whose Godot doesn't run: refused, not run there.
    const r5 = await cli(co.url, ok.dir, "run", "--type", "godot", "--worker", "none", "--wait", "20");
    assert.equal(r5.code, 2, r5.out + r5.err);
    assert.match(r5.out + r5.err, /no registered worker satisfies the type/);
    assert.ok(!/gut_cmdln/.test(nogo.runs()), "nothing ran on none");
    // A C# project on the standard build: said plainly.
    const cs = sample({ runner: "gut", extra: { "sample.csproj": '<Project Sdk="Godot.NET.Sdk/4.8.0" />\n' } });
    const r6 = await cli(co.url, cs.dir, "run", "--type", "godot", "--action", "test", "--worker", "std", "--wait", "60");
    assert.notEqual(r6.code, 0);
    assert.match(r6.out + r6.err, /C# Godot project: it needs the \.NET build of Godot/);
    // With --needs godot:dotnet it goes where the .NET build is, and runs there.
    const r7 = await cli(co.url, cs.dir, "run", "--type", "godot", "--action", "test", "--needs", "godot:dotnet", "--wait", "60");
    assert.equal(r7.code, 0, r7.out + r7.err);
    assert.match(r7.out, / on net /, r7.out);

    // Its help says outputs come back only with --out (a repository plugin runs among the project's sources).
    const help = await cli(co.url, ok.dir, "godot-export", "--help");
    assert.match(help.out + help.err, /--out DIR: download the outputs there \(only when given/);
    assert.doesNotMatch(help.out + help.err, /default \.\/godot-export/);
    // Export: four targets, no machine named. Only std has macOS and Web templates (net's Godot is the .NET build).
    const r = await cli(co.url, ok.dir, "godot-export", ".", "--wait", "60", "-o", out);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out.split("\n")[0], /^passed: godot-export: 4 targets in 4 pieces/, r.out);
    assert.match(r.out, /^built with godot 4\.8$/m, r.out);
    assert.match(r.out, /^export: exported for 4 of 4 targets: linux \(maison-sample\.x86_64, 2 files, 0\.1 MB\), macos \(maison-sample\.zip, 1 files, 0\.1 MB\), web \(index\.html, 3 files, 0\.1 MB\), windows \(maison-sample\.exe, 2 files, 0\.1 MB\)$/m, r.out);
    const gid = r.out.match(/\b(g-[0-9a-f]+)\b/)[1];
    const on = Object.fromEntries(co.c.groupJobs(gid).map((j) => [j.plugin.params.targets, j.workerId]));
    assert.equal(on.macos, "std");
    assert.equal(on.web, "std");
    // The where-line names every export the machine did, not only its first piece's.
    const stdLine = r.out.split("\n").find((l) => /^  std \(/.test(l)) ?? "";
    const did = Object.entries(on).filter(([, id]) => id === "std").map(([t]) => `export-${t}`);
    for (const c of did) assert.match(stdLine, new RegExp(c), r.out);
    assert.ok(Object.values(on).every((id) => id !== "none"), JSON.stringify(on));
    assert.deepEqual(fs.readdirSync(out).sort(), ["linux", "macos", "web", "windows"], "one folder per target");
    assert.equal(fs.readFileSync(path.join(out, "windows", "maison-sample.exe")).subarray(0, 2).toString(), "MZ");
    assert.deepEqual(fs.readdirSync(path.join(out, "web")).sort(), ["index.html", "index.pck", "index.wasm"]);
    // The plugin list says which targets each machine can export.
    const rec = (await (await fetch(`${co.url}/api/plugins`)).json()).plugins.find((x) => x.name === "godot-export");
    assert.deepEqual(rec.runsOn.sort(), ["net: targets windows, linux", "std: targets windows, linux, macos, web"]);

    // A C# project for the Web: no machine can (the .NET build can't), refused up front with Godot's reason.
    const no = await cli(co.url, ok.dir, "godot-export", ".", "--edition", "dotnet", "--targets", "web,linux", "--wait", "10");
    assert.equal(no.code, 2, no.out + no.err);
    assert.match(no.out + no.err, /targets=web: .*(not supported in Godot 4 when using C#|dotnet)/);
    assert.ok(!/targets=linux/.test(no.out + no.err), no.out + no.err);
    // Pinning a version no machine has is refused.
    const pin = await cli(co.url, ok.dir, "godot-export", ".", "--targets", "linux", "--godot", "4.7", "--wait", "10");
    assert.equal(pin.code, 2, pin.out + pin.err);
    assert.match(pin.out + pin.err, /godot 4\.7/);
  } finally {
    for (const x of w) await x.stop();
    await co.close();
    for (const d of [std.dir, mono.dir, nogo.dir, out]) rmQuiet(d);
  }
});

test("probe reasons are cut at a sentence or a word, never mid-word", () => {
  assert.equal(clip("short."), "short.");
  const first = "w ".repeat(50).trim() + ".";
  assert.equal(clip(`${first} ${"y ".repeat(100)}`), first);
  assert.equal(clip("a".repeat(150) + " " + "b".repeat(100)), "a".repeat(150) + "…");
  assert.equal(clip("z".repeat(300)).length, 201);
});
