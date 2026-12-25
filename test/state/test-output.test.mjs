// What test runners and compilers print, read into counts, failures and errors: several packages in one log, Apple's
// two test libraries, Jest's own headings, and compilers' errors. The workspace-*.txt logs are real ones: Jest in a and
// b, node:test in c and d; two of b's tests and one of d's fail.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../helpers.mjs";
import { parseErrors, parseTestOutput, summarize } from "../../packages/shared/dist/index.js";

const read = (text) => {
  const { tests, failures } = parseTestOutput(text.split("\n"));
  return { counts: tests && [tests.total, tests.passed, tests.failed, tests.skipped], failures: failures.map((f) => f.name) };
};

test("a workspace's packages: every package's tests count, and each failure has its place", () => {
  for (const by of ["npm", "pnpm", "turbo"]) {
    const { tests, failures } = parseTestOutput(fs.readFileSync(path.join(ROOT, `test/fixtures/test-output/workspace-${by}.txt`), "utf8").split("\n"));
    assert.deepEqual(tests, { total: 8, passed: 5, failed: 3, skipped: 0 }, by);
    assert.deepEqual(failures.map((f) => f.name).sort(), ["breaks one", "breaks two", "d1"], by);
    assert.equal(failures.find((f) => f.name === "d1").location, "z.test.js:1", by);
    assert.match(failures.find((f) => f.name === "breaks two").message, /Expected: 3/, by);
  }
});

test("two runs in one log are added up; a run inside another's output isn't, where the runner says when it starts", () => {
  assert.deepEqual(read("      Tests  3 passed (3)\n      Tests  2 failed | 1 passed (3)").counts, [6, 4, 2, 0], "Vitest");
  assert.deepEqual(read("  suite\n    1) m2\n\n  1 passing (2ms)\n  1 failing\n\n  1) suite\n       m2:\n     Error: no\n\n  other\n    1) x\n\n  3 passing (2ms)\n  1 pending"), { counts: [6, 4, 1, 1], failures: ["suite"] }, "Mocha");
  const pytest = (end) => `===== test session starts =====\n${end}`;
  assert.deepEqual(read([pytest("==== 3 passed in 0.10s ===="), pytest("FAILED t.py::a - assert 0\n==== 2 failed, 1 passed, 1 skipped in 61.10s (0:01:01) ====")].join("\n")), { counts: [7, 4, 2, 1], failures: ["t.py::a"] }, "pytest");
  assert.deepEqual(read([pytest("Fatal Python error: Segmentation fault"), pytest("==== 2 failed in 0.10s ===="), pytest("==== 3 passed in 0.10s ====")].join("\n")).counts, [5, 3, 2, 0], "pytest, after a crash");
  assert.deepEqual(read(pytest(`${pytest("==== 5 failed in 0.10s ====")}\n==== 1 failed in 0.20s ====`)).counts, [1, 0, 1, 0], "pytest in pytest");
  const node = (n, list) => `✖ bad ${n} (1ms)\n▶ suite ${n}\n  ✖ in suite (1ms)\n✖ suite ${n} (2ms)\nℹ tests 2\nℹ pass 0\nℹ fail 2\n\n✖ failing tests:\n\ntest at ${n}.js:3:1\n✖ bad ${n} (1ms)\n${list}`;
  assert.deepEqual(read(`${node(1, "")}\n${node(2, "")}`), { counts: [4, 0, 4, 0], failures: ["bad 1", "bad 2"] }, "node:test: a suite of the second run isn't a failed test of the first");
});

test("XCTest: the outermost count holds the others; skipped tests; one test can fail twice", () => {
  const suite = (name, n, failed, more = "") => `Test Suite '${name}' failed at 2026-12-24 10:00:00.000.\n\t Executed ${n} tests, with ${more}${failed} failures (0 unexpected) in 0.1 (0.1) seconds`;
  const run = [suite("ATests", 2, 0), "Test Case '-[L.BTests testThree]' failed (0.1 seconds).", suite("BTests", 3, 2, "1 test skipped and "), suite("LTests.xctest", 5, 2, "1 test skipped and "), suite("All tests", 5, 2, "1 test skipped and ")].join("\n");
  assert.deepEqual(read(run).counts, [5, 3, 1, 1]);
  assert.deepEqual(read(`${run}\n${suite("All tests", 4, 0)}`).counts, [9, 7, 1, 1], "two test targets");
});

test("Swift Testing: tests with a name of their own and with arguments; beside XCTest", () => {
  const log = `Test Suite 'All tests' passed at 2026-12-24 10:00:00.000.
	 Executed 0 tests, with 0 failures (0 unexpected) in 0.0 (0.0) seconds
✘ Test "Adds numbers" recorded an issue at A.swift:7:33: Expectation failed: (add(1,1) → 2) == 3
✘ Test "Adds numbers" failed after 0.001 seconds with 1 issue.
✘ Test many(n:) recorded an issue with 1 argument n → 1 at A.swift:8:50: Expectation failed: (add(n,0) → 1) == 2
✘ Test many(n:) with 3 test cases failed after 0.001 seconds with 2 issues.
✘ Test plain() recorded an issue at A.swift:10:22: Expectation failed
✘ Test plain() failed after 0.001 seconds with 1 issue.
✔ Test good() passed after 0.001 seconds.
✘ Test run with 5 tests in 0 suites failed after 0.002 seconds with 4 issues.`;
  assert.deepEqual(read(log), { counts: [5, 2, 3, 0], failures: ["Adds numbers", "many(n:)", "plain()"] });
  assert.equal(parseTestOutput(log.split("\n")).failures[1].location, "A.swift:8");
  assert.deepEqual(read(log.replace("Executed 0 tests", "Executed 4 tests")).counts, [9, 6, 3, 0]);
});

test("Jest's headings for what tests printed and for its warnings aren't failed tests; a test of that name is", () => {
  const end = "\nTests:       2 passed, 2 total";
  assert.deepEqual(read(`PASS a.test.js\n  ● Console\n\n    console.log\n      hello\n\n● Validation Warning:\n\n  Unknown option "foo"\n${end}`), { counts: [2, 2, 0, 0], failures: [] });
  assert.deepEqual(read(`FAIL a.test.js\n  ● Console\n\n    expect(received).toBe(expected)\n`).failures, ["Console"]);
});

test("a run that ended with 0 doesn't fail because a test printed another run's failures; one with failures of its own does", () => {
  const sum = (text, ok = true) => summarize({ type: "node", action: "test", lines: text.split("\n"), steps: [], ok }).tests;
  const own = (fail) => `Tests:       1 failed, 2 total\n--- FAIL: TestX (0.00s)\nℹ tests 2\nℹ pass ${2 - fail}\nℹ fail ${fail}`;
  assert.deepEqual(sum(own(0)), { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.equal(sum(own(1)).failed, 3);
  assert.equal(sum(own(0), false).failed, 2);
  assert.equal(sum("Tests:       2 passed, 2 total\nTests:       3 passed, 3 total").total, 5);
});

test("compilers' and linkers' errors are named; failed assertions, warnings and notes aren't", () => {
  const errors = [
    "a.cpp:1:10: fatal error: nope.h: No such file or directory",
    "src/my file.c:1:20: error: use of undeclared identifier 'x'",
    "c.cpp:(.text+0x9): undefined reference to `g()'",
    '  "g()", referenced from:',
    "clang++: error: linker command failed with exit code 1 (use -v to see invocation)",
    "A.java:1: error: incompatible types: String cannot be converted to int",
    "/w/L.swift:1:26: error: cannot convert return expression of type 'String' to return type 'Int'",
    "e: file:///w/A.kt:3:5 Unresolved reference: x",
    "[ERROR] /w/A.java:[7,20] incompatible types",
    "b.cpp(12): error C2065: 'x': undeclared identifier",
    "b.cpp(1): fatal error C1083: Cannot open include file: 'nope.h'",
  ];
  for (const e of errors) assert.deepEqual(parseErrors([e]), [e.trim()]);
  for (const no of ["a.c:1:2: warning: unused variable 'x' [-Wunused]", "b.c:1:20: note: each undeclared identifier is reported once", "/w/A.swift:12: error: -[L.BTests testThree] : XCTAssertEqual failed", "e: ", "[ERROR] Failed to execute goal"])
    assert.deepEqual(parseErrors([no]), [], no);
});
