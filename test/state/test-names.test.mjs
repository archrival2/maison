// The names of the tests that passed and failed, which the pool's test history and `maison bisect` go by: the same test
// has the same id on every machine, two tests of one name have two, and a list that isn't whole isn't sent.
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, tmpDir } from "../helpers.mjs";

const shared = await import(pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href);
const { planAdapter, builtinAdapters } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/adapters.js")).href);
const read = (o) => shared.summarize({ type: "x", action: "test", lines: [], steps: [], ok: false, ...o });
const fixture = (f) => fs.readFileSync(path.join(ROOT, "test/fixtures/test-output", f), "utf8").split("\n");

/** A TRX file as `dotnet test` writes it. tests: [class, shown name, outcome, start time]. */
function trx(tests, dll = "/w/bin/Release/net10.0/Calc.Tests.dll") {
  const n = (o) => tests.filter((t) => t[2] === o).length;
  return `<TestRun><Results>${tests.map(([, name, outcome, at = ""], i) => `<UnitTestResult testId="t${i}" testName="${name}" outcome="${outcome}" startTime="${at}">${outcome === "Failed" ? "<Output><ErrorInfo><Message>no</Message></ErrorInfo></Output>" : ""}</UnitTestResult>`).join("")}</Results>
<TestDefinitions>${tests.map(([cls, name], i) => `<UnitTest name="${name}" id="t${i}" storage="x"><Execution id="e${i}" /><TestMethod codeBase="${dll}" className="${cls}" name="${name}" /></UnitTest>`).join("")}</TestDefinitions>
<ResultSummary outcome="Completed"><Counters total="${tests.length}" executed="${tests.length}" passed="${n("Passed")}" failed="${n("Failed")}" /></ResultSummary></TestRun>`;
}
function reports(files) {
  const dir = path.join(tmpDir("bm-names-"), "results");
  fs.mkdirSync(dir);
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
}
const ofTrx = (files, o = {}) => read({ resultsDir: reports(files), ...o });

test("a .NET test is known by its assembly, framework, class and name, whatever the machine's folders", () => {
  const two = ofTrx({ "a.trx": trx([["Ns.A", "Works", "Passed"], ["Ns.B", "Works", "Failed"], ["Ns.C", "Ns.C.Adds(x: 1)", "Passed"]]) });
  assert.deepEqual(two.outcomes, { from: "report", passed: ["Calc.Tests net10.0\tNs.A.Works", "Calc.Tests net10.0\tNs.C.Adds(x: 1)"], failed: ["Calc.Tests net10.0\tNs.B.Works"] });
  assert.equal(two.failures[0].id, "Calc.Tests net10.0\tNs.B.Works", "a failure says which of them it is");
  assert.equal(two.failures[0].name, "Works", "and is shown as before");
  const id = (dll) => ofTrx({ "a.trx": trx([["Ns.A", "Works", "Passed"]], dll) }).outcomes.passed[0];
  assert.equal(id("C:\\a\\bin\\Release\\net10.0\\X.dll"), id("/b/net9.0/bin/Debug/net10.0/X.dll"));
  assert.notEqual(id("/b/bin/Debug/net9.0/X.dll"), id("/b/bin/Debug/net10.0/X.dll"));
  assert.equal(id("/b/out/X.dll"), "X\tNs.A.Works");
});

test("one failure in a run makes a test failed, unless its runner tried it again until it passed", () => {
  const twice = trx([["Ns.A", "Works(x: 1)", "Failed", "1"], ["Ns.A", "Works(x: 1)", "Passed", "2"]]);
  assert.deepEqual([ofTrx({ "a.trx": twice }).outcomes.passed, ofTrx({ "a.trx": twice }).outcomes.failed], [[], ["Calc.Tests net10.0\tNs.A.Works(x: 1)"]]);
  const again = ofTrx({ "a.trx": twice }, { ok: true }).outcomes;
  assert.deepEqual([again.passed, again.failed], [["Calc.Tests net10.0\tNs.A.Works(x: 1)"], ["Calc.Tests net10.0\tNs.A.Works(x: 1)"]], "it did both");
});

test("every failed test is named, beyond the 20 that are shown; a list that is too long isn't sent", () => {
  const some = ofTrx({ "a.trx": trx(Array.from({ length: 25 }, (_, i) => ["Ns.A", `T${i}`, "Failed"])) });
  assert.deepEqual([some.failures.length, some.outcomes.failed.length], [20, 25]);
  const many = (n) => ofTrx({ "a.trx": trx(Array.from({ length: n }, (_, i) => ["Ns.A", `T${i}`, "Passed"])) }).outcomes;
  assert.equal(many(20_000).passed.length, 20_000);
  assert.equal(many(20_001), undefined);
});

test("JUnit reports: class and name, with the module a report is from", () => {
  const xml = '<testsuite><testcase classname="calc.CalcTest" name="adds"/><testcase classname="calc.CalcTest" name="fails"><failure message="no"/></testcase><testcase classname="calc.CalcTest" name="skips"><skipped/></testcase></testsuite>';
  assert.deepEqual(read({ resultsDir: reports({ "a.xml": xml }), results: ["junit"] }).outcomes, { from: "report", passed: ["\tcalc.CalcTest.adds"], failed: ["\tcalc.CalcTest.fails"] });
  const root = tmpDir("bm-names-");
  const dir = path.join(root, "app", "build", "test-results");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "a.xml"), xml);
  assert.deepEqual(read({ reportDirs: [dir], cwd: root, root, results: ["junit"] }).outcomes.passed, ["app/build/test-results\tcalc.CalcTest.adds"]);
});

test("without a report, what the output names: node, go and cargo", () => {
  const node = read({ lines: ["✔ adds (1.2ms)", "﹣ later (0.1ms) # SKIP", "✖ takes away (0.8ms)", "ℹ tests 3", "ℹ pass 1", "ℹ fail 1", "ℹ skipped 1", "✖ failing tests:", "", "test at a.test.mjs:3:1", "✖ takes away (0.8ms)", "  Error: no"] });
  assert.deepEqual(node.outcomes, { from: "output", passed: ["\tadds"], failed: ["\ttakes away"] });
  assert.equal(node.failures[0].id, "\ttakes away");
  const tap = read({ lines: ["TAP version 13", "ok 1 - adds", "ok 2 - later # SKIP", "not ok 3 - takes away", "1..3", "# tests 3", "# pass 1", "# fail 1", "# skipped 1"] });
  assert.deepEqual(tap.outcomes, { from: "output", passed: ["\tadds"], failed: ["\ttakes away"] });
  const go = read({ lines: ["=== RUN   TestNew", "--- PASS: TestNew (0.00s)", "PASS", "ok  \tex/a\t0.01s", "=== RUN   TestNew", "=== RUN   TestNew/deep", "    b_test.go:9: no", "--- FAIL: TestNew (0.00s)", "    --- FAIL: TestNew/deep (0.00s)", "FAIL", "FAIL\tex/b\t0.01s"] });
  assert.deepEqual(go.outcomes, { from: "output", passed: ["ex/a\tTestNew"], failed: ["ex/b\tTestNew", "ex/b\tTestNew/deep"] });
  assert.ok(go.failures.length && go.failures.every((f) => f.id.startsWith("ex/b\t")));
  const cargo = read({ lines: fixture("cargo-test.txt") }).outcomes;
  assert.ok(cargo.failed.includes("\ttests::subtracts_seeded_failure") && cargo.passed.length >= 1, JSON.stringify(cargo));
  const nextest = read({ lines: fixture("cargo-nextest.txt") }).outcomes;
  assert.ok(nextest.failed.includes("\ttests::subtracts_seeded_failure") && nextest.passed.length >= 1, JSON.stringify(nextest));
  assert.equal(read({ lines: ["Build succeeded."], ok: true }).outcomes, undefined);
  assert.equal(read({ lines: ["✔ adds (1.2ms)", "ℹ tests 1", "ℹ pass 1"], noTests: true }).outcomes, undefined);
});

test("xUnit writes its own report where the project has no TrxReport package, and nothing else would refuse the option", () => {
  const cmd = (refs, args = []) => {
    const dir = tmpDir("bm-xunit-");
    fs.writeFileSync(path.join(dir, "global.json"), JSON.stringify({ test: { runner: "Microsoft.Testing.Platform" } }));
    refs.forEach((r, i) => fs.writeFileSync(path.join(dir, `p${i}.csproj`), `<Project><ItemGroup><PackageReference Include="${r}" /></ItemGroup></Project>`));
    return planAdapter(builtinAdapters().get("dotnet"), { action: "test", args }, dir, dir, { os: "linux", resultsDir: "/r" }).at(-1).cmd;
  };
  const count = (s) => (s.match(/--report-(xunit-)?trx\b/g) ?? []).join(" ");
  assert.equal(count(cmd(["xunit.v3"])), "--report-xunit-trx");
  assert.equal(count(cmd(["xunit.v3.mtp-v2"])), "--report-xunit-trx");
  assert.equal(count(cmd(["xunit.v3", "Microsoft.Testing.Extensions.TrxReport"])), "--report-trx");
  assert.equal(count(cmd(["xunit.v3"], ["--report-xunit-trx"])), "--report-xunit-trx", "given already: once");
  assert.equal(count(cmd(["xunit.v3", "Microsoft.Testing.Extensions.TrxReport"], ["--report-trx"])), "--report-trx");
  for (const other of ["MSTest", "NUnit", "TUnit"]) assert.equal(count(cmd(["xunit.v3", other])), "", other);
});
