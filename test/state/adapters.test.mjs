// Build adapters: toolchains are files. A new one (here a made-up Zig adapter in the owner's definitions
// folder) is detected, recognised, planned and given its environment with no code change; broken ones are refused
// with the reason; JUnit XML reports are read like TRX.
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ProbeCache } from "../../packages/worker/dist/tools.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fakeDotnet, makeRepo, ROOT, tmpDir } from "../helpers.mjs";

const shared = await import(pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href);
const { planSteps, jobEnv } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/runner.js")).href);
const { detectCapabilities } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/detect.js")).href);
const job = (o) => ({ jobId: "j-1", repoName: "r", type: "zig", action: "test", args: [], env: {}, timeoutSec: 60, ...o });

function write(dir, files) {
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), typeof c === "string" ? c : JSON.stringify(c, null, 2));
  }
  return dir;
}

const ZIG = {
  schemaVersion: 1,
  kind: "adapter",
  name: "zig",
  description: "Zig (a test adapter)",
  // A stand-in for `zig version` that every machine has.
  detect: { versions: { run: `node -e "console.log('0.13.0')"` }, tools: { zls: { run: "maison-no-such-program-zls --version" } } },
  infer: { priority: 5, markers: [{ file: "^build\\.zig$" }] },
  actions: {
    build: { steps: [{ name: "build", run: ["zig build"] }] },
    test: { steps: [{ name: "test", run: ["zig build test", "--summary all", { if: "windows", then: ["-Dwin"] }] }] },
    fmt: { needs: "zls", steps: [{ name: "fmt", run: ["zig fmt ."] }] },
  },
  env: { ZIG_GLOBAL_CACHE_DIR: "{cache}/zig", ZIG_DEBUG: { value: "1", notFor: ["build"] } },
  caches: ["zig"],
};

test("a machine reports every .NET install: PATH's first, then worker.json's, then the usual folders, newest first", async () => {
  const top = fs.realpathSync(tmpDir("bm-sdks-"));
  const dir = (n) => path.join(top, n);
  const onPath = fakeDotnet(dir("path"), ["10.0.116", "11.0.101"]);
  fakeDotnet(dir("usual a"), ["9.0.300"]);
  fakeDotnet(dir("usual b"), ["10.0.405"]);
  // As Homebrew's: the program in one folder says its SDKs are in another.
  fakeDotnet(dir("usual c"), ["10.0.400"], dir("libexec"));
  fakeDotnet(dir("libexec"), ["10.0.400"]);
  const own = fakeDotnet(dir("own"), ["8.0.100"]);
  fs.mkdirSync(dir("usual d"));
  fs.symlinkSync(dir("path"), dir("usual e"), "junction"); // PATH's again, by another way
  write(dir("usual f"), { [path.basename(own)]: process.platform === "win32" ? "@exit /b 1\r\n" : "#!/bin/sh\nexit 1\n" });
  fs.chmodSync(path.join(dir("usual f"), path.basename(own)), 0o755);

  const dotnet = shared.loadDefinitions([shared.builtinDefinitionsDir()]).adapters.get("dotnet");
  const usual = [path.join(top, "usual *", path.basename(own))];
  const only = (run) => new Map([["dotnet", { ...dotnet, detect: { ...dotnet.detect, versions: { ...dotnet.detect.versions, run }, installs: { ...dotnet.detect.installs, windows: usual, macos: usual, linux: usual } } }]]);
  const caps = async (run, o) => (await detectCapabilities(only(run), o)).caps.find((c) => c.type === "dotnet");
  const list = `"${onPath}" --list-sdks`;
  const tools = { dotnet: [{ path: own }, { path: path.join(top, "gone", "dotnet") }] };

  const cap = await caps(list, { tools });
  assert.deepEqual(cap.versions, ["10.0.116", "11.0.101"], "versions stay PATH's");
  assert.deepEqual(cap.installs, [
    { root: dir("path"), versions: ["10.0.116", "11.0.101"], onPath: true },
    { root: dir("own"), versions: ["8.0.100"] },
    { root: dir("usual b"), versions: ["10.0.405"] },
    { root: dir("libexec"), versions: ["10.0.400"] },
    { root: dir("usual a"), versions: ["9.0.300"] },
  ]);
  assert.deepEqual((await caps(list, { tools, findTools: false })).installs.map((i) => i.root), [dir("path"), dir("own")]);

  // Nothing on PATH: still a .NET machine, but no fact and no version that a job gets without asking.
  const off = await caps("maison-no-such-program --list-sdks");
  assert.deepEqual([off.versions, off.installs[0]], [[], { root: dir("path"), versions: ["10.0.116", "11.0.101"] }]);
  const facts = shared.factsOf({ os: { family: "linux", arch: "x64" }, cpuCores: 1, memTotalMB: 1, labels: [], capabilities: [off] });
  assert.equal(facts.dotnet, undefined);
  assert.deepEqual(shared.sdksOf(cap).slice(0, 4), ["10.0.116", "11.0.101", "8.0.100", "10.0.405"], "what the pages show");
  assert.equal(await caps("maison-no-such-program --list-sdks", { findTools: false }), undefined, "none at all");

  // Another SDK added beside: the program looks the same, and the answer isn't yesterday's.
  const cache = new ProbeCache(path.join(top, "kept.json"));
  const o = { tools, findTools: false, cache };
  const versions = async () => (await caps(list, o)).installs.map((i) => i.versions.join());
  assert.deepEqual(await versions(), ["10.0.116,11.0.101", "8.0.100"]);
  const was = fs.statSync(own);
  fakeDotnet(dir("own"), ["8.0.200"]);
  fs.utimesSync(own, was.atime, was.mtime);
  assert.deepEqual(await versions(), ["10.0.116,11.0.101", "8.0.200"]);
});

test("a new adapter file works without a code change: detected, recognised, planned, given its caches", async () => {
  const defsDir = write(tmpDir("bm-adapters-"), { "zig/adapter.jsonc": `// owner-added\n${JSON.stringify(ZIG)}` });
  const defs = shared.loadDefinitions([shared.builtinDefinitionsDir(), defsDir]);
  assert.deepEqual(defs.problems, []);
  assert.deepEqual([...defs.adapters.keys()].sort(), ["cmake", "dotnet", "go", "godot", "java", "node", "python", "rust", "swift", "zig"]);

  // Detected as a capability; an action whose tool is missing (zls) isn't offered.
  const { caps } = await detectCapabilities(defs.adapters);
  const zig = caps.find((c) => c.type === "zig");
  assert.deepEqual(zig, { type: "zig", versions: ["0.13.0"], actions: ["build", "test", "run"], tools: {} });
  assert.equal(caps.at(-1).type, "shell", "shell is always there, last");

  // `maison run` with no --type: priority 5 beats node's package.json.
  const proj = write(tmpDir("bm-zigproj-"), { "build.zig": "", "package.json": { scripts: { test: "x" } } });
  assert.deepEqual(shared.inferTask(proj, defs.adapters), { type: "zig", action: "test", why: "build.zig" });
  assert.equal(shared.inferTask(proj).type, "node", "without the owner's adapter: node");

  // Its steps, the job's args on the last one; an unknown action names what it can do.
  const [s] = planSteps(job({ args: ["-Dfoo=a b"] }), proj, path.join(proj, "res"), proj, { adapters: defs.adapters });
  assert.equal(s.name, "test");
  assert.match(s.cmd, new RegExp(`^zig build test --summary all${process.platform === "win32" ? " -Dwin" : ""} `));
  assert.match(s.cmd, /-Dfoo=a b['"]$/);
  assert.throws(() => planSteps(job({ action: "publish" }), proj, proj, proj, { adapters: defs.adapters }), /zig\/publish.*can build, test, fmt/);
  // A custom command runs as is.
  assert.deepEqual(planSteps(job({ action: "run", command: "zig env" }), proj, proj, proj, { adapters: defs.adapters }), [{ name: "command", cmd: "zig env" }]);

  // Its environment, for every build job (a shell job calling zig gets the cache too).
  const cache = tmpDir("bm-cache-");
  const e = jobEnv(cache, job({ type: "shell", action: "run" }), { adapters: defs.adapters });
  assert.equal(e.ZIG_GLOBAL_CACHE_DIR, path.join(cache, "zig"));
  assert.equal(e.ZIG_DEBUG, "1");
  assert.equal(jobEnv(cache, job({ action: "build" }), { adapters: defs.adapters }).ZIG_DEBUG, undefined, "notFor: build");
  assert.ok(e.NUGET_PACKAGES && e.npm_config_cache, "the built-in adapters' caches still apply");
});

test("broken adapters are refused with the reason; the built-in ones load clean", () => {
  const bad = (o) => shared.parseDefinition(JSON.stringify({ ...ZIG, ...o }), "x/adapter.jsonc").problem;
  assert.match(bad({ name: "shell" }), /"shell" is built in/);
  assert.match(bad({ detect: { ...ZIG.detect, installs: { run: "{exe:q} version" } } }), /detect\.installs works only in the dotnet adapter/);
  assert.match(bad({ project: "cobol" }), /no built-in helper "cobol"/);
  assert.match(bad({ actions: { run: { steps: [{ name: "run", run: ["x"] }] } } }), /actions\.run/);
  assert.match(bad({ actions: { fmt: { needs: "zigfmt", steps: [{ name: "fmt", run: ["x"] }] } } }), /needs: no detect\.tools entry zigfmt/);
  assert.match(bad({ infer: { markers: [{ file: "(" }] } }), /infer\.markers\.0\.file: not a regular expression/);
  assert.match(bad({ actions: { test: { steps: [] } } }), /actions\.test\.steps/);
  assert.match(bad({ results: ["tap"] }), /results/);
  assert.deepEqual(shared.loadDefinitions([shared.builtinDefinitionsDir()]).problems, []);
});

test("JUnit XML reports: counts, failing test with class, message and location; summarize reads them when the adapter says so", () => {
  const dir = write(tmpDir("bm-junit-"), {
    "reports/TEST-calc.xml": `<?xml version="1.0"?>
<testsuites><testsuite name="calc" tests="4" failures="1" errors="1" skipped="1">
  <testcase classname="calc.AddTest" name="adds" time="0.01"/>
  <testcase classname="calc.SubTest" name="subtracts" file="src/test/java/calc/SubTest.java" line="17"><failure message="expected:&lt;1&gt; but was:&lt;2&gt;">org.opentest4j.AssertionFailedError</failure></testcase>
  <testcase classname="calc.DivTest" name="divides"><error type="ArithmeticException">java.lang.ArithmeticException: / by zero
\tat calc.Div.run(Div.java:9)</error></testcase>
  <testcase classname="calc.MulTest" name="multiplies"><skipped/></testcase>
</testsuite></testsuites>`,
    "reports/other.xml": "<project><not-junit/></project>",
  });
  const r = shared.parseJunit(dir);
  assert.deepEqual(r.tests, { total: 4, passed: 1, failed: 2, skipped: 1 });
  assert.deepEqual(r.failures[0], { name: "calc.SubTest.subtracts", id: "\tcalc.SubTest.subtracts", message: "expected:<1> but was:<2>", location: "src/test/java/calc/SubTest.java:17" });
  assert.equal(r.failures[1].name, "calc.DivTest.divides");
  assert.equal(r.failures[1].location, "Div.java:9");

  const sum = (results) => shared.summarize({ type: "x", action: "test", lines: [], resultsDir: dir, results, steps: [], ok: false });
  assert.equal(sum(["junit"]).tests.failed, 2);
  assert.equal(sum(undefined).tests, undefined, "TRX only by default: JUnit files aren't read unless the adapter says so");
});

test("a test that failed and passed when run again counts once, as passed, when its program says so too; .NET: tests without output are counted right", () => {
  const sum = (files, results, ok) => {
    const d = tmpDir("bm-again-");
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(d, f), text);
    const s = shared.summarize({ type: "x", action: "test", lines: [], resultsDir: d, results, steps: [], ok });
    return [s.tests, s.failures.map((f) => f.name), s.note];
  };
  const fail = (n) => `<testcase classname="A" name="${n}"><failure message="boom at last">x</failure></testcase>`;
  const pass = (n) => `<testcase classname="A" name="${n}"/>`;
  const suite = (...t) => `<testsuite>${t.join("")}</testsuite>`;
  const counts = (total, passed, failed) => ({ total, passed, failed, skipped: 0 });
  assert.deepEqual(sum({ "r.xml": suite(fail("t"), fail("t"), pass("t"), pass("u")) }, ["junit"], true), [counts(2, 2, 0), [], "one test failed at first and passed when run again: A.t"]);
  assert.deepEqual(sum({ "r.xml": suite(fail("t"), pass("t")) }, ["junit"], false), [counts(2, 1, 1), ["A.t"], undefined], "its program says it failed");
  assert.deepEqual(sum({ "r.xml": suite(pass("t"), fail("t")) }, ["junit"], true)[0], counts(2, 1, 1), "passed first, failed last");
  assert.deepEqual(sum({ "m1.xml": suite(fail("t")), "m2.xml": suite(pass("t")) }, ["junit"], true)[1], ["A.t"], "another module's test of the same name");
  const prints = (tag) => `<testcase classname="A" name="t"><${tag}><![CDATA[got <error code="404">none</error> and <skipped/>]]></${tag}></testcase>`;
  assert.deepEqual(sum({ "r.xml": suite(prints("system-out"), prints("system-err"), pass("u")) }, ["junit"], true)[0], counts(3, 3, 0), "what a test prints is no verdict");
  // A failure that quotes such a report itself.
  assert.equal(sum({ "r.xml": suite(`<testcase classname="A" name="t"><failure><![CDATA[got <system-out>]]></failure><system-out>x</system-out></testcase>`) }, ["junit"], false)[0].failed, 1);
  // Microsoft.Testing.Platform's retry: a file per attempt, the second with only what failed.
  const trx = (dll, ...tests) => `<TestRun><Results>${tests.map(([n, o, at], i) => `<UnitTestResult testId="${i}" testName="${n}" outcome="${o}" startTime="${at}"${o === "Passed" ? " />" : "><Output><ErrorInfo><Message>no</Message></ErrorInfo></Output></UnitTestResult>"}`).join("")}</Results><TestDefinitions>${tests.map(([n], i) => `<UnitTest name="${n}" storage="x" id="${i}"><Execution id="e" /><TestMethod codeBase="${dll}" className="N.C" name="${n}" /></UnitTest>`).join("")}</TestDefinitions><ResultSummary><Counters total="${tests.length}" passed="${tests.filter((t) => t[1] === "Passed").length}" failed="${tests.filter((t) => t[1] === "Failed").length}" /></ResultSummary></TestRun>`;
  const first = trx("a.dll", ["ok", "Passed", "T1"], ["flaky", "Failed", "T2"], ["bad", "Failed", "T3"]);
  assert.deepEqual(sum({ "2.trx": first, "1.trx": trx("a.dll", ["flaky", "Passed", "T4"]) }, ["trx"], true).slice(0, 2), [counts(3, 2, 1), ["bad"]]);
  assert.deepEqual(sum({ "1.trx": first, "2.trx": trx("b.dll", ["flaky", "Passed", "T4"]) }, ["trx"], true)[1], ["flaky", "bad"], "another project's");
});

test("locations in a warm workspace (worker/ws/<repo>/<slot>) are relative to the checkout, like a job's own checkout", () => {
  assert.equal(shared.shortLocation("D:\\maison-data\\worker\\ws\\calc-dotnet\\0\\Calc.Tests\\UnitTest1.cs", 13), "Calc.Tests/UnitTest1.cs:13");
  assert.equal(shared.shortLocation("/home/u/.local/share/maison/worker/ws/my.repo/2/src/a.go", "7"), "src/a.go:7");
  assert.equal(shared.shortLocation("/data/jobs/j-0123abcd/src/test/x.js", 1), "test/x.js:1");
  assert.equal(
    shared.relativeToCheckout("error at D:\\maison-data\\worker\\ws\\calc\\1\\src\\A.cs(3,5): error CS1002"),
    "error at src/A.cs(3,5): error CS1002",
  );
});

test("the uncommitted changes that a review gets: new files too, ignored ones not, and git's own state is left alone", () => {
  const repo = makeRepo({ "a.txt": "1\n", "sub/b.txt": "1\n", ".gitignore": "secret.txt\n" });
  const git = (...a) => spawnSync("git", a, { cwd: repo.dir, encoding: "utf8" }).stdout;
  assert.equal(shared.uncommittedDiff(repo.dir), "");
  fs.writeFileSync(path.join(repo.dir, "a.txt"), "2\n");
  fs.writeFileSync(path.join(repo.dir, "new.txt"), "x\n");
  fs.writeFileSync(path.join(repo.dir, "secret.txt"), "x\n");
  const before = git("status", "--porcelain");
  const diff = shared.uncommittedDiff(path.join(repo.dir, "sub"));
  assert.deepEqual([...diff.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]), ["a.txt", "new.txt"]);
  assert.ok(diff.endsWith("+x\n"), "whole, so it applies");
  for (const [k, v] of [["color.ui", "always"], ["diff.noprefix", "true"], ["diff.external", "echo"]]) git("config", k, v);
  assert.equal(shared.uncommittedDiff(repo.dir), diff, "whatever the user's own git settings");
  assert.equal(git("status", "--porcelain"), before);
});
