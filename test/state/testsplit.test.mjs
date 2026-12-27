// Test splits. `maison run --shards N` on a test action: list the test units on one machine, cut them into N
// pieces of about equal learned time, run them across the pool, one merged verdict as if the suite had run whole.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { FakeWorker, makeRepo, ROOT, startCoordinator, TEST_DEFINITIONS, startRealWorker, tmpDir, waitFor, rmQuiet, runCli } from "../helpers.mjs";
import { formatGroup, formatShards, loadDefinitions, builtinDefinitionsDir } from "../../packages/shared/dist/index.js";
import { planAdapter, nodeTestSplit } from "../../packages/worker/dist/adapters.js";
import { jobEnv, runSteps } from "../../packages/worker/dist/runner.js";
import { cutByTime, TestSplits } from "../../packages/coordinator/dist/testsplit.js";
import { migrate } from "../../packages/coordinator/dist/db.js";
import { Db as Database } from "../../packages/coordinator/dist/sqlite.js";

const cli = (url, home, ...args) => runCli(args, { url, home });

const adapters = loadDefinitions([builtinDefinitionsDir()]).adapters;

test("cutting by learned time: longest first into the least loaded piece; never more pieces than units", () => {
  const bins = cutByTime([{ id: "a", ms: 50 }, { id: "b", ms: 30 }, { id: "c", ms: 20 }, { id: "d", ms: 20 }, { id: "e", ms: 10 }], 2);
  assert.deepEqual(bins, [["a", "d"], ["b", "c", "e"]]);
  assert.equal(cutByTime([{ id: "x", ms: 1 }], 4).length, 1);
  const w = cutByTime(Array.from({ length: 12 }, (_, i) => ({ id: `u${String(i).padStart(2, "0")}`, ms: 10 })), 3, [2, 1, 1]);
  assert.deepEqual(w.map((b) => b.length), [6, 3, 3], "a piece of weight 2 takes twice the work");
  assert.deepEqual(cutByTime(["a", "b", "c", "d"].map((id) => ({ id, ms: 0 })), 2), [["a", "c"], ["b", "d"]], "units of no time are shared out, not piled on the first piece");
  // Deterministic: the same units and times always give the same pieces.
  const units = Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, ms: (i * 37) % 11 + 1 }));
  assert.deepEqual(cutByTime(units, 4), cutByTime([...units].reverse(), 4));
  const loads = cutByTime(units, 4).map((b) => b.reduce((s, id) => s + units.find((u) => u.id === id).ms, 0));
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 11, String(loads));
});

test("every language's test action can be split: list steps, a piece's filter, or the runner's own partition", () => {
  const dir = tmpDir("bm-split-");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "npm run build && node --test --test-force-exit test/a/*.test.mjs test/b.test.mjs" } }));
  assert.deepEqual(nodeTestSplit(dir), { nodeTestFiles: "test/a/*.test.mjs test/b.test.mjs", nodeTestPrefix: "npm run build && ", nodeTestRun: "npm run build && node --test --test-force-exit" });
  const base = { resultsDir: "/r" };
  const list = planAdapter(adapters.get("node"), { action: "test", args: [], shard: { index: 0, count: 3, list: true } }, dir, dir, base);
  assert.deepEqual("maison-file a b.mjs".match(list.at(-1).list)[1], "a b.mjs");
  assert.match(list.at(-1).cmd, /^npm run build && node /, "the files may only be there after the build");
  assert.equal(list.at(-1).path[0], path.join(dir, "node_modules", ".bin"));
  assert.match(list.at(-1).cmd, /list-tests\.mjs.? test\/a\/\*\.test\.mjs test\/b\.test\.mjs$/);
  const piece = planAdapter(adapters.get("node"), { action: "test", args: [], shard: { index: 1, count: 3, items: ["test/a/x.test.mjs", "test/b.test.mjs"], tests: true } }, dir, dir, base);
  assert.match(piece.at(-1).cmd, /^npm run build && node --test --test-force-exit --test-reporter=spec --test-reporter-destination=stdout --test-reporter=file:\/\/\S+\/times-reporter\.mjs --test-reporter-destination=stdout .?test\/a\/x\.test\.mjs.? .?test\/b\.test\.mjs.?$/);
  // npm test runs these two as well.
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { pretest: "tsc", test: "node --test dist/*.test.js" } }));
  assert.match(planAdapter(adapters.get("node"), { action: "test", args: [], shard: { index: 0, count: 3, list: true } }, dir, dir, base).at(-1).cmd, /^npm run pretest && node /);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { posttest: "lint", test: "node --test dist/*.test.js" } }));
  assert.match(nodeTestSplit(dir).whyNoList, /posttest/);
  // A test script maison can't take apart: said plainly, the suite isn't run N times.
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "jest" } }));
  assert.throws(() => planAdapter(adapters.get("node"), { action: "test", args: [], shard: { index: 0, count: 2, list: true } }, dir, dir, base), /can't list this node project's tests.*isn't node --test FILES/);

  const go = planAdapter(adapters.get("go"), { action: "test", args: [], shard: { index: 0, count: 2, items: ["ex/a", "ex/b"], tests: true } }, dir, dir, base);
  assert.equal(go.at(-1).cmd, "go test ex/a ex/b -v");
  assert.equal(planAdapter(adapters.get("go"), { action: "test", args: [] }, dir, dir, base).at(-1).cmd, "go test ./... -v", "unsplit runs are unchanged");
  const dn = planAdapter(adapters.get("dotnet"), { action: "test", args: [], shard: { index: 0, count: 2, items: ["Ns.A", "Ns.B+C"], tests: true } }, dir, dir, base);
  assert.match(dn.at(-1).cmd, /--filter .?FullyQualifiedName~Ns\.A\.\|FullyQualifiedName~Ns\.B\+C\..?$/);
  const mdir = tmpDir("bm-mtp-");
  fs.writeFileSync(path.join(mdir, "global.json"), JSON.stringify({ test: { runner: "Microsoft.Testing.Platform" } }));
  const mtp = planAdapter(adapters.get("dotnet"), { action: "test", args: [], shard: { index: 0, count: 2, items: ["Ns.A", "Ns.B+C"], tests: true } }, mdir, mdir, base);
  assert.match(mtp.at(-1).cmd, /--filter-class .?Ns\.A.? --filter-class .?Ns\.B\+C.?$/, "Microsoft.Testing.Platform (xunit.v3): one --filter-class per class");
  // Microsoft.Testing.Platform's "zero tests ran" (8) from a project with none of the piece's classes, or none after the
  // job's own filter while listing. A variable: the job may give --ignore-exit-code too, which is refused twice.
  const ignored = (shard) => jobEnv("/c", { jobId: "j-1", type: "dotnet", action: "test", args: [], ...(shard ? { shard } : {}) }).TESTINGPLATFORM_EXITCODE_IGNORE;
  assert.equal(ignored({ index: 0, count: 2, list: true }), "8");
  assert.equal(ignored({ index: 0, count: 2, items: ["Ns.A"], tests: true }), "8");
  assert.equal(ignored(), undefined, "a whole run without tests still fails");
  assert.equal(ignored({ index: 0, count: 2, start: 1, end: 5 }), undefined, "nor a sweep's piece");
  const times = new RegExp(adapters.get("dotnet").shard.times);
  const t = "  Passed Ns.Sub.ClassA.Method_one(x: 1) [1 s 12 ms]".match(times).groups;
  assert.deepEqual([t.unit, t.dur], ["Ns.Sub.ClassA", "1 s 12 ms"]);
  assert.equal("  Failed Ns.Outer+Inner.M [< 1 ms]".match(times).groups.unit, "Ns.Outer+Inner");
  const listing = (d) => planAdapter(adapters.get("dotnet"), { action: "test", args: [], shard: { index: 0, count: 2, list: true } }, d, d, base).at(-1);
  assert.equal(listing(mdir).cmd, "dotnet test --list-tests", "Microsoft.Testing.Platform refuses MSBuild's options");
  const mre = new RegExp(listing(mdir).list), re = new RegExp(listing(dir).list);
  assert.deepEqual(["  Ns.A.One", "  Ns.A+In.T(x: 1)", "  adds two numbers", "  One", "Discovered 4 tests.", ""].map((l) => { const m = l.match(mre); return m && (m[1] ?? "lost"); }), ["Ns.A", "Ns.A+In", "lost", "lost", null, null]);
  assert.equal("  Mtp.Tests.Sub.AlphaTests.Two(x: 1)".match(re)[1], "Mtp.Tests.Sub.AlphaTests", "MTP lists with two spaces");
  assert.equal("Discovered 5 tests in assembly - /x/Mtp.Tests.dll (net11.0|arm64)".match(re), null);
  assert.equal("    Ns.Sub.ClassA.Method_one".match(re)[1], "Ns.Sub.ClassA");
  assert.equal("    Ns.Outer+Inner.Theory(x: 1, y: \"a\")".match(re)[1], "Ns.Outer+Inner");
  assert.equal("The following Tests are available:".match(re), null);
  const cm = planAdapter(adapters.get("cmake"), { action: "test", args: [], shard: { index: 1, count: 4, tests: true } }, dir, dir, { ...base, "tool.ctest": "3.30" });
  assert.match(cm.at(-1).cmd, / -I 2,,4$/);
  assert.throws(() => planAdapter(adapters.get("rust"), { action: "test", args: [], shard: { index: 0, count: 2, tests: true } }, dir, dir, base), /needs nextest/);
  const rs = planAdapter(adapters.get("rust"), { action: "test", args: [], shard: { index: 0, count: 2, tests: true } }, dir, dir, { ...base, "tool.nextest": "0.9" });
  assert.match(rs.at(-1).cmd, /nextest\.mjs.? --partition count:1\/2$/);
  assert.equal("    Ns.A.Generic<System.Int32>(x: 1)".match(re)[1], "Ns.A");
  const sw = new RegExp(adapters.get("swift").shard.list.match);
  assert.equal(sw.exec("MyLibTests.ParserTests/testEmpty")[1], "MyLibTests.ParserTests");
  assert.equal(sw.exec("MyLibTests.example(x:)")[1], "MyLibTests.example", "a Swift Testing function outside a type");
  const sp = planAdapter(adapters.get("swift"), { action: "test", args: [], shard: { index: 0, count: 2, items: ["M.example", "M.Suite"], tests: true } }, dir, dir, base).at(-1).cmd;
  const only = new RegExp(sp.match(/--filter ['"]?([^'"]+)/)[1]);
  assert.deepEqual(["M.example()/T.swift:3:2", "M.Suite/a()", "M.exampleTwo()", "M.SuiteB/a()"].map((x) => only.test(x)), [true, true, false, false]);
});

test("Maven's test classes: the compiled ones with Surefire's names; a pom with its own choice refuses the split; a piece gets a file", () => {
  const dir = tmpDir("bm-java-");
  const put = (f, text = "") => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  };
  for (const c of ["com/ex/FooTest", "com/ex/FooTest$In", "com/ex/Helper", "com/ex/build/BarTests"]) put(`target/test-classes/${c}.class`);
  for (const c of ["com/k/\u8a66Test", "com/k/TestThree", "com/k/a b$c"]) put(`build/target/test-classes/${c}.class`);
  put("target/classes/com/ex/MainTest.class");
  put("src/test/resources/sample/pom.xml", "<project><plugin><artifactId>maven-surefire-plugin</artifactId><includes/></plugin></project>");
  put("build/pom.xml", "<project/>");
  put("pom.xml", "<project><build><resources><resource><directory>x</directory></resource></resources></build><plugin><artifactId>maven-jar-plugin</artifactId><includes/></plugin><plugin><artifactId>maven-surefire-plugin</artifactId><version>3</version></plugin></project>");
  const node = (...args) => spawnSync(process.execPath, [path.join(ROOT, "plugins/adapters/java/tests.mjs"), ...args], { cwd: dir, encoding: "utf8" }).stdout.trim().split("\n");
  const all = ["com.ex.FooTest", "com.ex.build.BarTests", "com.k.TestThree", "com.k.~8a66Test"].map((c) => `maison-class ${c}`);
  assert.deepEqual(node(), all);
  for (const [own, why] of [["<plugin><artifactId>maven-surefire-plugin</artifactId><configuration><includes><include>**/*Spec.java</include></includes></configuration></plugin>", "<includes>"], ["<properties><surefire.excludesFile>x</surefire.excludesFile></properties>", "<surefire.excludesFile>"], ["<build><directory>out</directory></build>", "<directory>"]]) {
    put("build/pom.xml", `<project>${own}</project>`);
    assert.deepEqual(node().filter((l) => /lost/.test(l)), [`maison-lost ${path.join("build", "pom.xml")} chooses its own test classes or folders with ${why}`]);
  }
  node(path.join(dir, "piece.txt"), "com.ex.FooTest/com.k.~8a66Test");
  assert.equal(fs.readFileSync(path.join(dir, "piece.txt"), "utf8"), "com/ex/FooTest.class\ncom/k/?Test.class\n");
  const re = new RegExp(adapters.get("java").shard.list.match);
  assert.deepEqual(["maison-class a.B", "maison-lost x", "class a.B"].map((l) => l.match(re)?.[1] ?? !!l.match(re)), ["a.B", true, false]);
});

test("Java: a piece is the whole run told which classes are its own; the job's arguments go to the listing too", () => {
  const plan = (file, shard) => {
    const dir = tmpDir("bm-java-");
    fs.writeFileSync(path.join(dir, file), "<project/>");
    return planAdapter(adapters.get("java"), { action: "test", args: ["-Pslow"], shard }, dir, dir, { resultsDir: "/r", "tool.gradle": "9.2", "tool.mvn": "3.9" }).map((s) => s.cmd);
  };
  const piece = { index: 0, count: 2, items: ["a.A", "b.~8a66"], tests: true };
  assert.match(plan("build.gradle", { index: 0, count: 2, list: true })[0], /^gradle test .*--continue .*-I \S*java\S*\/tests\.gradle --no-daemon '?-Pslow'?$/);
  assert.match(plan("build.gradle", piece).at(-1), /-I \S*java\S*\/tests\.gradle -Pmaison\.classes=["']?a\.A\/b\.~8a66["']? /);
  assert.doesNotMatch(plan("build.gradle").at(-1), / -I /);
  assert.deepEqual(plan("pom.xml", { index: 0, count: 2, list: true }).map((c) => /^mvn -B -q test-compile .*-Pslow|tests\.mjs.?$/.test(c)), [true, true]);
  const [write, run] = plan("pom.xml", piece);
  assert.match(write, /tests\.mjs\S* \S*\/piece\.txt \S*a\.A\/b\.~8a66/);
  assert.match(run, /^mvn -B test -Dsurefire\.includesFile=\S*\/piece\.txt/);
  assert.equal(plan("pom.xml").length, 1);
});

test("Node's test files: names that are patterns are escaped, installed packages left out; go lists by the job's build tags", () => {
  const dir = tmpDir("bm-node-");
  for (const f of ["app/[id]/(x)/page.test.js", "a.test.js", "node_modules/d/d.test.js"]) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), 'require("node:test")("t", () => {})');
  }
  const units = spawnSync(process.execPath, [path.join(ROOT, "plugins/adapters/node/list-tests.mjs"), "**/*.test.js"], { cwd: dir, encoding: "utf8" }).stdout.trim().split("\n").map((l) => l.replace("maison-file ", ""));
  assert.deepEqual(units, ["a.test.js", "app/[[]id]/[(]x)/page.test.js"]);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  assert.match(spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...units], { cwd: dir, encoding: "utf8", env }).stdout, /^# pass 2$/m);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --import ./setup.mjs --test a.test.js" } }));
  assert.equal(nodeTestSplit(dir).nodeTestFiles, "a.test.js");
  assert.match(nodeTestSplit(dir).nodeTestRun, /--import \.\/setup\.mjs --test$/);
  const go = (...args) => planAdapter(adapters.get("go"), { action: "test", args, shard: { index: 0, count: 2, list: true } }, dir, dir, {}).at(-1).cmd.replace(/["']/g, "");
  assert.deepEqual([go("-run", "X"), go("-run", "X", "-tags", "db"), go("-tags=db")], ["go list ./...", "go list -tags db ./...", "go list -tags=db ./..."]);
});

const python = ["python3", "python"].find((p) => spawnSync(p, ["-m", "pytest", "--version"]).status === 0);
test("pytest itself names the files of its tests, whatever its options print", { skip: python ? false : "no pytest here" }, () => {
  const dir = tmpDir("bm-py-");
  const put = (f, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  };
  put("test_a.py", "import pytest\n@pytest.mark.parametrize('x', ['a::b', 'c d'])\ndef test_a(x): pass\n");
  put("slow tests/test_b.py", "import helper\nclass TestB:\n  def test_b(self): pass\n");
  put("helper.py", "");
  put("usage.md", ">>> 1 + 1\n2\n");
  const list = () => spawnSync(python, [path.join(ROOT, "plugins/adapters/python/list-tests.py")], { cwd: dir, encoding: "utf8" });
  const re = new RegExp(adapters.get("python").shard.list.match);
  for (const options of ["", "-q", "-v", "-ra -vv"]) {
    put("pytest.ini", `[pytest]\naddopts = ${options} --doctest-glob=*.md\n`);
    const r = list();
    assert.deepEqual([r.status, r.stdout.split(/\r?\n/).map((l) => l.match(re)?.[1]).filter(Boolean).sort()], [0, ["slow tests/test_b.py", "test_a.py", "usage.md"]], options);
  }
  // A folder with settings of its own: a piece of only its files would go by them.
  put("sub/test_c.py", "def test_c(): pass\n");
  put("sub/pyproject.toml", "[project]\nname='x'\n");
  assert.doesNotMatch(list().stdout, /maison-lost/);
  put("sub/pyproject.toml", "[tool.pytest.ini_options]\naddopts='-k nothing'\n");
  assert.match(list().stdout, /^maison-lost sub\/test_c\.py: a piece would use the settings in .*pyproject\.toml/m);
  put("test_bad.py", "import nope\n");
  assert.equal(list().status, 2, "a file that can't be read fails the listing");
});

test("a listed test no unit can be named for fails the list job and is shown, rather than never run", async () => {
  const run = (names) => {
    const steps = [{ name: "list", cmd: "node list.mjs", list: adapters.get("dotnet").shard.list.match.at(-1).match }];
    const dir = tmpDir("bm-list-");
    fs.writeFileSync(path.join(dir, "list.mjs"), `console.log(${JSON.stringify(names.join("\n"))})`);
    return runSteps({ job: { jobId: "j-1", type: "dotnet", action: "test", args: [], timeoutSec: 30 }, steps, cwd: dir, env: process.env, emit: () => {} }).done;
  };
  const head = ["  Determining projects to restore...", "  Calc -> /x/bin/Calc.dll", "    0 Warning(s)", "The following Tests are available:"];
  const ok = await run([...head, "    Ns.A.One", "    Ns.B.Two(x: 1)"]);
  assert.deepEqual([ok.status, ok.summary.listed], ["passed", ["Ns.A", "Ns.B"]]);
  const no = await run([...head, "    Ns.A.One", "    adds two numbers"]);
  assert.equal(no.status, "failed");
  assert.match(no.summary.note, /^can't split this suite: 1 listed test\(s\) .*\(adds two numbers\); run it whole/);
});

test("a .NET project without tests, or with none left after a filter, doesn't fail a run whose tests all passed", async () => {
  const mdir = tmpDir("bm-mtp-");
  fs.writeFileSync(path.join(mdir, "global.json"), JSON.stringify({ test: { runner: "Microsoft.Testing.Platform" } }));
  const planned = planAdapter(adapters.get("dotnet"), { action: "test", args: [] }, mdir, mdir, { os: process.platform, resultsDir: "/r", installKey: "k", testDir: "t" }).at(-1);
  const run = (total, failed, succeeded, skipped, code) => {
    const dir = tmpDir("bm-empty-");
    const said = ["Test run summary: Failed!", "  error: 1", `  total: ${total}`, `  failed: ${failed}`, `  succeeded: ${succeeded}`, `  skipped: ${skipped}`, "  duration: 1s", `Test run completed with non-success exit code: ${code}`].join("\n");
    fs.writeFileSync(path.join(dir, "t.mjs"), `console.log(${JSON.stringify(said)}); process.exitCode = ${code};`);
    return runSteps({ job: { jobId: "j-1", type: "dotnet", action: "test", args: [], timeoutSec: 30 }, steps: [{ ...planned, cmd: "node t.mjs" }], cwd: dir, env: process.env, emit: () => {} }).done;
  };
  const ok = await run(200, 0, 200, 0, 8);
  assert.deepEqual([ok.status, ok.exitCode, ok.summary.tests.passed, ok.summary.errors, ok.summary.tail], ["passed", 0, 200, [], undefined]);
  assert.equal(ok.summary.steps.at(-1).exitCode, 0, "nor does the step show as failed");
  assert.equal(ok.summary.note, "some of the test projects had no tests to run");
  const none = await run(0, 0, 0, 0, 8);
  assert.deepEqual([none.status, none.summary.note], ["failed", "no tests ran"], "a filter that matches nothing still fails");
  assert.equal((await run(3, 0, 0, 3, 8)).status, "failed", "all skipped is no pass");
  assert.equal((await run(200, 1, 199, 0, 8)).status, "failed");
  assert.equal((await run(200, 0, 200, 0, 7)).status, "failed", "a project that crashed ends with another code");
});

test("a split's pieces go where they'd finish soonest, by each machine's learned speed on the repository", () => {
  const db = new Database(":memory:");
  migrate(db);
  let jobs = [];
  const ts = new TestSplits({ db, groupJobs: () => jobs, workers: new Map() });
  const unit = (u, ms) => db.prepare("INSERT INTO test_units (repo_name, type, unit, ms, runs, at) VALUES ('r', 'node', ?, ?, 1, 0)").run(u, ms);
  ["a", "b", "c", "d"].forEach((u) => unit(u, 100_000));
  const piece = (id, index, items, extra = {}) => ({ id, repoName: "r", type: "node", groupId: "g", status: "queued", shard: { index, items, tests: true, ways: 2 }, ...extra });
  const fast = { id: "fast", bench: 10_000 };
  const slow = { id: "slow", bench: 10_000 }; // the same score; slower on this suite, once learned
  // First guess from the benchmark: equal.
  assert.equal(ts.factor("r", "node", slow), 1);
  // A piece on slow takes 3x its work: learned (all its units were timed before).
  ts.finished(piece("p0", 0, ["a"], { status: "passed", workerId: "slow", summary: { steps: [{ name: "test", durationMs: 300_000 }] } }));
  assert.equal(ts.factor("r", "node", slow), (1 + 3) / 2, "averaged with the first guess");
  assert.equal(ts.factor("r", "node", fast), 1);
  assert.equal(db.prepare("SELECT ms FROM test_units WHERE unit='a'").get().ms, (100_000 + 300_000 / 1) / 2, "the unit's time through the speed known before");
  // fast runs a piece that ends in 10 s; the last piece (100 s of work) waits for fast (110 s) rather than start on
  // slow (200 s at factor 2).
  const now = 1_000_000;
  jobs = [piece("p1", 1, ["b"], { status: "running", workerId: "fast", startedAt: now - 90_000 }), piece("p2", 2, ["c"])];
  assert.equal(ts.layout(jobs[1], [slow], [fast, slow], now).get(jobs[1].id), undefined, "waits for the faster machine");
  // Two pieces left: the first goes to fast once free, the second starts on slow now (it ends sooner than after fast).
  jobs.push(piece("p3", 3, ["d"]));
  assert.equal(ts.layout(jobs[2], [slow], [fast, slow], now).get(jobs[2].id), "slow", "the later piece starts on the free machine");
  // Nothing of the split running: the first free machine starts, whatever its speed.
  jobs = [piece("p4", 0, ["a"])];
  assert.equal(ts.layout(jobs[0], [slow], [fast, slow], now).get(jobs[0].id), "slow");
});

test("a piece's command stays short enough for Windows, and every unit is in one piece", async () => {
  const co = await startCoordinator({ core: { definitions: [builtinDefinitionsDir(), TEST_DEFINITIONS] } });
  try {
    const listed = Array.from({ length: 400 }, (_, i) => `com.example.some.quite.long.package.name.Class${i}Test`);
    const { groupId, jobs } = co.c.testSplits.submit({ repoName: "r", source: { kind: "git", url: "x", ref: "main" }, type: "java", action: "test" }, 2);
    co.c.testSplits.listed({ ...jobs[0], status: "passed", summary: { listed } });
    const pieces = co.c.groupJobs(groupId).filter((j) => j.shard.tests);
    assert.deepEqual(pieces.flatMap((j) => j.shard.items).sort(), [...listed].sort());
    for (const p of pieces) assert.ok(p.shard.items.join("/").length <= 6000);
    assert.ok(pieces.every((p) => p.shard.count === pieces.length && p.shard.ways === 2));
  } finally {
    await co.close();
  }
});

test("a test list that was cut off refuses the split", async () => {
  const dir = tmpDir("bm-long-");
  fs.writeFileSync(path.join(dir, "list.mjs"), "for (let i = 0; i < 110_000; i++) console.log('maison-file ' + i)");
  const r = await runSteps({ job: { jobId: "j-1", type: "node", action: "test", args: [], timeoutSec: 60 }, steps: [{ name: "list", cmd: "node list.mjs", list: "^maison-file (.+)$" }], cwd: dir, env: process.env, emit: () => {} }).done;
  assert.equal(r.status, "failed");
  assert.match(r.summary.note, /the list is too long/);
});

test("a full disk while the pieces are queued: none of them is, and the split carries on once there is room", async () => {
  const co = await startCoordinator({ core: { definitions: [builtinDefinitionsDir(), TEST_DEFINITIONS] } });
  const listed = Array.from({ length: 9 }, (_, i) => `t${i}.test.mjs`);
  const w = new FakeWorker(co.url, "w1", {
    lossless: true,
    features: ["testShards", "shards"],
    info: { capabilities: [{ type: "node", versions: ["24"], actions: ["test"], tools: {} }] },
    onJob(job, fw) {
      const m = { type: "job_done", jobId: job.jobId, status: "passed", exitCode: 0, durationMs: 5, summary: { failures: [], errors: [], steps: [], ...(job.shard?.list ? { listed } : { tests: { total: 1, passed: 1, failed: 0, skipped: 0 } }) } };
      fw.send({ type: "job_started", jobId: job.jobId });
      fw.unacked.set(job.jobId, m);
      fw.send(m);
    },
  });
  try {
    await w.connect();
    const prepare = co.c.db.prepare.bind(co.c.db);
    let inserts = 0, full = true;
    co.c.db.prepare = (sql) => {
      if (full && sql.includes("INSERT INTO jobs") && ++inserts === 4) throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      return prepare(sql);
    };
    const { groupId } = co.c.testSplits.submit({ repoName: "r", source: { kind: "git", url: "x", ref: "main" }, type: "node", action: "test" }, 3);
    await waitFor(() => inserts >= 4, { what: "the disk to be full" });
    const view = async () => (await fetch(`${co.url}/api/groups/${groupId}`)).json();
    const half = await view();
    assert.deepEqual([half.done, half.jobs.length], [false, 0], "not passed, and no piece without the others");
    full = false;
    for (const m of w.unacked.values()) w.send(m); // the worker sends its result again
    const g = await waitFor(async () => { const v = await view(); return v.done && v; }, { what: "the split" });
    assert.equal(g.jobs.length, g.jobs[0].shard.count);
    assert.ok(g.jobs.length >= 3 && g.jobs.every((j) => j.status === "passed"), g.text);
  } finally {
    await w.close();
    await co.close();
  }
});

test("a split's longest piece goes to the fast machine that listed it; a secret removed meanwhile ends the split with the reason", async () => {
  const co = await startCoordinator({ core: { definitions: [builtinDefinitionsDir(), TEST_DEFINITIONS] } });
  const listed = Array.from({ length: 9 }, (_, i) => `t${i}.test.mjs`);
  const at = {};
  let gone = false, refuse = false;
  const machine = (id, benchScore) => new FakeWorker(co.url, id, {
    features: ["testShards", "shards", "secrets"],
    info: { benchScore, capabilities: [{ type: "node", versions: ["24"], actions: ["test"], tools: {} }] },
    onJob(job, fw) {
      fw.send({ type: "job_started", jobId: job.jobId });
      if (!job.shard?.list) return void (at[job.shard.index] ??= id);
      gone = refuse;
      fw.send({ type: "job_done", jobId: job.jobId, status: "passed", exitCode: 0, durationMs: 5, summary: { failures: [], errors: [], steps: [], listed } });
    },
  });
  const workers = [machine("fast", 20000), machine("slow", 5000)];
  try {
    for (const w of workers) await w.connect();
    Object.defineProperty(co.c, "secrets", { value: { refuse: () => (gone ? "no secret named NPM" : undefined), values: () => ({}), allowedOn: () => true } });
    const split = (requirements) => co.c.testSplits.submit({ repoName: "r", source: { kind: "git", url: "x", ref: "main" }, type: "node", action: "test", ...(requirements ? { requirements } : {}) }, 2).groupId;
    refuse = true;
    const refused = split({ secrets: ["NPM"] });
    const list = await waitFor(() => co.c.groupJobs(refused).find((j) => j.status === "error"), { what: "the list job to end" });
    assert.match(list.summary.note, /no secret named NPM/);
    assert.equal(co.c.groupJobs(refused).length, 1);

    refuse = gone = false;
    split();
    await waitFor(() => Object.keys(at).length === 2, { what: "a piece on each" });
    assert.equal(at[0], "fast");
  } finally {
    for (const w of workers) await w.close();
    await co.close();
  }
});

test("a split's verdict reads like one run: counts summed, failures by name, pieces and machines", () => {
  const piece = (i, status, tests, failures = []) => ({ jobId: `j${i}`, status, repo: "r", task: "node/test", worker: i % 2 ? "b" : "a", durationSec: 10, tests, failures, shard: { index: i, count: 3, label: "2 files", tests: true, keepGoing: true } });
  const g = { groupId: "g-1", kind: "shards", tests: true, units: "files", what: "r node/test", elapsedSec: 12, jobs: [piece(0, "passed", { total: 4, passed: 4, failed: 0, skipped: 0 }), piece(1, "failed", { total: 5, passed: 4, failed: 1, skipped: 0 }, [{ name: "zeta fails", message: "expected 1\nmore" }]), piece(2, "failed", { total: 3, passed: 2, failed: 1, skipped: 0 }, [{ name: "alpha fails", location: "test/a.test.mjs:3" }])], stages: [{ jobId: "jl", status: "passed", stage: "list", worker: "a", durationSec: 1 }] };
  const text = formatShards(g);
  assert.match(text, /^failed: r node\/test in 12 s \(2 of 12 tests failed\), in 3 pieces/);
  assert.match(text, /- alpha fails \(test\/a\.test\.mjs:3\)\n  - zeta fails: expected 1\n/);
  const busy = formatShards({ ...g, jobs: [...g.jobs.slice(0, 2), { ...g.jobs[2], status: "running", durationSec: undefined }] });
  assert.match(busy, /^running: r node\/test: .*2 of 3 pieces done, 1 failed so far/, "a test split keeps going: still running");
  const ok = formatShards({ ...g, jobs: g.jobs.map((j) => ({ ...j, status: "passed", failures: [], tests: { ...j.tests, failed: 0, passed: j.tests.total } })) });
  assert.match(ok, /^passed: r node\/test in 12 s \(12 tests passed\), in 3 pieces \(a 2, b 1\)/);
  // What a passed piece or system says beyond that is shown, also when there is no room for every piece.
  const note = "one test failed at first and passed when run again: a";
  const many = Array.from({ length: 200 }, (_, i) => ({ ...piece(i, "passed", undefined), ...(i === 150 ? { note } : {}) }));
  assert.match(formatShards({ ...g, jobs: many }), /151  2 files  passed on a in 10 s  j150\n +one test failed at first/);
  const full = formatShards({ ...g, jobs: many.map((j, i) => (i === 199 ? g.jobs[1] : { ...j, note: "x".repeat(300) })) });
  assert.ok(full.length <= 2000 && /- zeta fails: expected 1/.test(full) && /group g-1/.test(full), `notes leave room for the failure:\n${full}`);
  assert.match(formatGroup({ groupId: "g-2", jobs: [{ ...piece(0, "passed"), os: "linux", note }] }), /j0\n +one test failed at first/);
});

test("maison run --shards N on a node --test suite: listed, split across the pool, one merged verdict; times are learned", async () => {
  const co = await startCoordinator();
  const a = startRealWorker(co.url, { workerId: "a", maxJobs: 2 });
  const b = startRealWorker(co.url, { workerId: "b", maxJobs: 2 });
  // The test files are there only after the script's first step, which uses a program of the project's own.
  const files = { "package.json": JSON.stringify({ name: "split", private: true, scripts: { test: "own-build && node --test --test-force-exit test/*.test.mjs" } }), "node_modules/.bin/own-build": "#!/bin/sh\nmkdir -p test && cp src/* test/\n", "node_modules/.bin/own-build.cmd": "@xcopy /y /i /q src test >nul\r\n" };
  // A handle left open (as real suites do; --test-force-exit ends them): per-file times must still come through.
  for (let i = 1; i <= 6; i++) files[`src/t${i}.test.mjs`] = `import { test } from "node:test";\nimport assert from "node:assert";\nsetInterval(() => {}, 1000);\ntest("t${i} works", () => assert.equal(1, ${i === 4 ? 2 : 1}));\ntest("t${i} also", () => {});\n`;
  const repo = makeRepo(files);
  repo.git("update-index", "--chmod=+x", "node_modules/.bin/own-build");
  repo.git("commit", "-q", "-m", "a program");
  if (process.platform !== "win32") fs.chmodSync(path.join(repo.dir, "node_modules/.bin/own-build"), 0o755);
  const home = tmpDir("bm-cli-");
  try {
    await waitFor(() => co.c.workers.size === 2 && [...co.c.workers.values()].every((w) => w.status === "online"), { timeoutMs: 30_000, what: "two workers" });
    const whole = await cli(co.url, home, "run", repo.dir, "--wait", "60");
    assert.match(whole.out, /^failed: .*\(1 of 12 tests failed\)/, whole.out + whole.err);
    const r = await cli(co.url, home, "run", repo.dir, "--shards", "3", "--wait", "60");
    assert.equal(r.code, 1, r.out + r.err);
    // Nothing learned yet: 3 ways, 3 pieces a way (here one file each).
    assert.match(r.out, /^failed: .* \(1 of 12 tests failed\), in 6 pieces/, r.out);
    assert.match(r.out, /t4 works/);
    const gid = co.c.listJobs(20).find((j) => j.shard?.list)?.groupId;
    const jobs = co.c.groupJobs(gid);
    assert.equal(jobs.filter((j) => j.shard?.list).length, 1, "listed once");
    const pieces = jobs.filter((j) => j.shard?.tests);
    assert.equal(pieces.length, 6);
    assert.ok(pieces.every((j) => j.shard.ways === 3));
    // At most 3 at once (the N of --shards 3), whichever machines.
    const most = Math.max(...pieces.map((p) => pieces.filter((q) => q.startedAt <= p.startedAt && q.finishedAt > p.startedAt).length));
    assert.ok(most <= 3, `${most} pieces ran at once`);
    assert.deepEqual(pieces.flatMap((j) => j.shard.items).sort(), Array.from({ length: 6 }, (_, i) => `test/t${i + 1}.test.mjs`), "every file exactly once");
    assert.equal(new Set(pieces.map((j) => j.workerId)).size, 2, "both machines took pieces");
    const learned = co.c.db.prepare("SELECT COUNT(*) n FROM test_units WHERE repo_name=?").get(pieces[0].repoName).n;
    assert.equal(learned, 6, "each file's time is learned for the next split");
    // From the files' own times (the reporter), not shares of their pieces.
    assert.ok(pieces.every((j) => j.summary?.unitMs && Object.keys(j.summary.unitMs).every((f) => j.shard.items.includes(f))), JSON.stringify(pieces.map((j) => j.summary?.unitMs)));
    // Learned: the files are quick, so a piece each way (not 3 a way: start-up would cost more than it gains).
    const two = await cli(co.url, home, "run", repo.dir, "--shards", "2", "--wait", "60");
    assert.match(two.out, /\(1 of 12 tests failed\), in 2 pieces \(a 1, b 1\)/, two.out);
    // Refused before anything runs: a split of something that isn't a test action, or with a command.
    const bad = await cli(co.url, home, "run", repo.dir, "--shards", "2", "--action", "build", "--type", "node");
    assert.match(bad.out + bad.err, /splits the test action, not build/);
    const cmd = await cli(co.url, home, "run", repo.dir, "--shards", "2", "--command", "echo hi");
    assert.match(cmd.out + cmd.err, /use over to split a command/);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    await co.close();
  }
});

test("a test script whose last step is a declared wrapper of node --test (Maison's own run-tests.mjs) can be split by file", () => {
  const dir = tmpDir("bm-split-wrap-");
  try {
    const test = "npm run build && node scripts/run-tests.mjs --test-timeout=300000 test/state/*.test.mjs test/bundles/*.test.mjs";
    // Undeclared: refused, saying how to declare it.
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test } }));
    assert.match(nodeTestSplit(dir).whyNoList, /nodeTestWrapper/);
    // Declared (as Maison's own package.json does): files and the run without them, the wrapper kept.
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test }, maison: { nodeTestWrapper: "./scripts/run-tests.mjs" } }));
    assert.deepEqual(nodeTestSplit(dir), { nodeTestFiles: "test/state/*.test.mjs test/bundles/*.test.mjs", nodeTestPrefix: "npm run build && ", nodeTestRun: "npm run build && node scripts/run-tests.mjs --test-timeout=300000" });
    const base = { resultsDir: "/r" };
    const piece = planAdapter(adapters.get("node"), { action: "test", args: [], shard: { index: 1, count: 3, items: ["test/state/a.test.mjs"], tests: true } }, dir, dir, base);
    assert.match(piece.at(-1).cmd, /^npm run build && node scripts\/run-tests\.mjs --test-timeout=300000 --test-reporter=spec .* test\/state\/a\.test\.mjs$/);
    // A different script than the declared wrapper is still refused.
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node scripts/other.mjs test/*.test.mjs" }, maison: { nodeTestWrapper: "scripts/run-tests.mjs" } }));
    assert.match(nodeTestSplit(dir).whyNoList, /isn't node --test FILES or node scripts\/run-tests\.mjs FILES/);
    // Maison's own package.json declares its wrapper, and its test script splits.
    assert.ok(nodeTestSplit(ROOT).nodeTestFiles, JSON.stringify(nodeTestSplit(ROOT)));
  } finally {
    rmQuiet(dir);
  }
});
