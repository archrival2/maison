// The search behind `maison bisect`: which commits to try next, when the answer is known, and what one run says about
// its commit. Commit 0 is the good end, the last one the bad end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTestOutput } from "@maison/shared";
import { answer, bareName, judge, nextCommits, testMatcher } from "../../packages/coordinator/dist/bisect-search.js";

/** Search `count` commits where `is(i)` says what a run of commit i gives; returns the answer and how it was found. */
function search(count, is, atOnce) {
  const known = new Map([[0, "passed"], [count - 1, "failed"]]);
  let rounds = 0;
  let inRow = 0;
  for (;;) {
    const a = answer(count, known, inRow);
    if (a) return { ...a, rounds, tried: known.size - 2 };
    const next = nextCommits(count, known, atOnce);
    assert.ok(next.length && next.length <= atOnce && new Set(next).size === next.length && next.every((i) => !known.has(i)), `${next}`);
    rounds++;
    for (const i of next) known.set(i, is(i));
    inRow = next.every((i) => known.get(i) === "unknown") ? inRow + next.length : 0;
  }
}

test("every commit of 1 to 200 is found, with 1, 2, 3 or 5 machines, in as few rounds as there can be", () => {
  for (const atOnce of [1, 2, 3, 5])
    for (let n = 1; n <= 200; n++)
      for (let bad = 1; bad <= n; bad++) {
        const r = search(n + 1, (i) => (i >= bad ? "failed" : "passed"), atOnce);
        assert.equal(r.found, bad);
        assert.ok(r.rounds <= Math.ceil(Math.log(n) / Math.log(atOnce + 1) - 1e-9) + 1, `${n} commits, ${atOnce} at once: ${r.rounds} rounds`);
      }
});

test("commits that can't be tested: the answer is the few it may be, or the commit when they don't matter", () => {
  const is = (bad, unknown) => (i) => (unknown.includes(i) ? "unknown" : i >= bad ? "failed" : "passed");
  for (const atOnce of [1, 3]) {
    assert.deepEqual(search(24, is(12, [10, 11]), atOnce).between, [9, 12], "one of 10, 11 and 12");
    assert.equal(search(24, is(12, [3, 4, 20]), atOnce).found, 12);
    const wide = search(200, is(100, Array.from({ length: 50 }, (_, i) => 75 + i)), atOnce);
    assert.ok(wide.between[0] < 100 && wide.between[1] >= 100 && wide.tried <= 45, JSON.stringify(wide));
    // Everything between the ends can't be tested: it gives up after 20, not after all of them.
    const none = search(1000, (i) => "unknown", atOnce);
    assert.deepEqual(none.between, [0, 999]);
    assert.ok(none.tried >= 20 && none.tried <= 22, `${none.tried}`);
  }
  assert.deepEqual(search(4, () => "unknown", 5).between, [0, 3]);
});

const A = "Sim.Tests net10.0\tNs.PassRush.Sack";
const run = (o) => ({ status: "passed", exitCode: 0, ...o, summary: { failures: [], errors: [], steps: [], ...o.summary } });
const names = (passed, failed, from = "report") => ({ tests: { total: 1, passed: 0, failed: 0, skipped: 0 }, outcomes: { from, passed, failed } });

test("what one run says about its commit, for a test", () => {
  const is = (o) => judge({ test: A }, run(o)).is;
  assert.equal(is({ summary: names([A], []) }), "passed");
  assert.equal(is({ status: "failed", exitCode: 1, summary: names([A], ["x\tother"]) }), "passed", "another test's failure");
  assert.equal(is({ status: "failed", exitCode: 1, summary: names([], [A]) }), "failed");
  assert.equal(is({ status: "failed", exitCode: 8, summary: names([A], []) }), "passed", "a project left empty");
  assert.deepEqual(judge({ test: A }, run({ summary: names(["x\tother"], []) })), { is: "unknown", why: "the test isn't among those that ran" });
  assert.deepEqual(judge({ test: A }, run({ status: "failed", exitCode: 1, summary: { errors: ["a.cs(1,1): error CS1002"] } })), { is: "unknown", why: "it doesn't build" });
  assert.equal(is({ status: "failed", exitCode: 1, summary: { tests: { total: 9, failed: 1 }, failures: [{ name: "Sack", id: A }] } }), "failed", "more names than are sent: the failure itself is there");
});

test("an earlier commit can build the test's project for another .NET, or name the project otherwise", () => {
  const [now, then] = ["Sim.Tests net10.0\tNs.A.Works", "Sim.Tests net9.0\tNs.A.Works"];
  assert.equal(judge({ test: now }, run({ summary: names([then], []) })).is, "passed");
  assert.equal(judge({ test: now }, run({ status: "failed", exitCode: 1, summary: names([], [then]) })).is, "failed");
  assert.equal(judge({ test: now }, run({ status: "failed", exitCode: 1, summary: names([now], [then]) })).is, "passed", "its own project counts where it's there");
});

test("a runner that names only the tests that failed (Jest, pytest's own output): the others passed", () => {
  const is = (o) => judge({ test: "\tadds" }, run(o)).is;
  const said = (total, failed, names) => ({ tests: { total, passed: total - failed, failed, skipped: 0 }, failures: names.map((n) => ({ name: n, id: `\t${n}` })), ...(names.length ? { outcomes: { from: "output", passed: [], failed: names.map((n) => `\t${n}`) } } : {}) });
  assert.equal(is({ summary: said(3, 0, []) }), "passed");
  assert.equal(is({ status: "failed", exitCode: 1, summary: said(3, 1, ["subtracts"]) }), "passed");
  assert.equal(is({ status: "failed", exitCode: 1, summary: said(3, 1, ["adds"]) }), "failed");
  assert.equal(is({ status: "failed", exitCode: 1, summary: said(30, 22, ["subtracts"]) }), "unknown", "not every failure has a name");
  assert.equal(is({ summary: said(0, 0, []) }), "unknown");
  assert.equal(parseTestOutput(["FAILED tests/test_a.py::test_x - assert 1 == 2", "=== 1 failed, 1 passed in 0.10s ==="]).failures[0].id, "\ttests/test_a.py::test_x");
});

test("what one run says about its commit, for a test run that failed without a failed test", () => {
  const is = (o) => judge({ suite: true }, run(o)).is;
  const tests = { total: 3, passed: 3, failed: 0, skipped: 0 };
  assert.equal(is({ summary: { tests } }), "passed");
  assert.equal(is({ status: "failed", exitCode: 3, summary: { tests } }), "failed", "a coverage limit, a crash at the end");
  assert.deepEqual(judge({ suite: true }, run({ status: "failed", exitCode: 1, summary: { errors: ["no"] } })), { is: "unknown", why: "it doesn't build" });
});

test("what one run says about its commit, for a command, a build and a time limit", () => {
  const cmd = (o, want = { command: true }) => judge(want, run({ ...o, summary: { steps: [{ name: "command", exitCode: o.exitCode, durationMs: 1 }], ...o.summary } })).is;
  assert.equal(cmd({}), "passed");
  assert.equal(cmd({ status: "failed", exitCode: 3 }), "failed");
  assert.equal(cmd({ status: "failed", exitCode: 125 }), "unknown");
  assert.equal(cmd({ status: "failed", exitCode: 1, summary: { steps: [{ name: "install", exitCode: 1, durationMs: 1 }] } }), "unknown", "the packages weren't installed: the command never ran");
  const build = (o) => judge({ build: true }, run(o)).is;
  assert.equal(build({}), "passed");
  assert.equal(build({ status: "failed", exitCode: 1, summary: { errors: ["no"] } }), "failed");
  assert.equal(build({ status: "failed", exitCode: 1, summary: { tests: { total: 3, passed: 2, failed: 1, skipped: 0 } } }), "passed", "it built; its tests are another matter");
  for (const want of [{ test: A }, { command: true }, { build: true }]) {
    for (const status of ["cancelled", "error"]) assert.equal(judge(want, run({ status, exitCode: null })).is, "unknown");
    assert.equal(judge(want, run({ status: "failed", exitCode: null })).is, "unknown", "no exit code: the machine's problem");
    assert.deepEqual(judge(want, run({ status: "timeout", exitCode: null })), { is: "unknown", why: "it reached the time limit" });
    assert.equal(judge({ ...want, timedOut: true }, run({ status: "timeout", exitCode: null })).is, "failed", "as the job that is being looked into did");
  }
});

test("a test named by hand: its shown name, its class and name, all cases of a theory; in any project", () => {
  const m = (want, id) => testMatcher(want)(id);
  for (const want of ["Ns.PassRush.Sack", "PassRush.Sack", "Sack", A]) assert.ok(m(want, A), want);
  assert.ok(!m("Rush.Sack", A) && !m("Ns.PassRush", A) && !m("sack", A));
  assert.ok(m("PassRush.Adds", "x\tNs.PassRush.Adds(x: 1)") && m("Ns.PassRush.Adds(x: 1)", "x\tNs.PassRush.Adds(x: 1)") && !m("PassRush.Adds(x: 2)", "x\tNs.PassRush.Adds(x: 1)"));
  // Only a method's argument list is taken off, not a "(" in a test's title.
  assert.deepEqual(["x\tNs.A.Adds(x: 1)", "x\tNs.A.Adds<int>(s: \"a)b\")", "\ta.T.adds(int, int)[1]", "\tparse(null) throws", "\tparse(null)", "\tapi.parse(null) throws"].map(bareName), ["x\tNs.A.Adds", "x\tNs.A.Adds<int>", "\ta.T.adds", "\tparse(null) throws", "\tparse(null)", "\tapi.parse(null) throws"]);
  assert.ok(!m("parse", "\tparse(null) throws") && m("parse(null) throws", "\tparse(null) throws"));
  assert.ok(m("adds two numbers", "\tadds two numbers") && m("TestUpper", "ex/a\tTestUpper/b"));
  // Several cases: one that failed makes it failed.
  assert.equal(judge({ test: "PassRush.Adds" }, run({ status: "failed", exitCode: 1, summary: names(["x\tNs.PassRush.Adds(x: 1)"], ["x\tNs.PassRush.Adds(x: 2)"]) })).is, "failed");
});
