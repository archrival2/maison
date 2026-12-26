// maison run --all-os --same GLOB: the run passes only when every system wrote the same files. The machines send their
// files' hashes with the result, the coordinator compares them, and the group's one verdict says what it found.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareSame, formatGroup } from "../../packages/shared/dist/index.js";

const G = ["tests/golden/*.txt"];
const f = (path, sha256 = "a", o = {}) => ({ path: `tests/golden/${path}.txt`, size: 1, sha256, ...o });
/** { linux: [files], macos: ... } as the systems of a run; a string is a status, null an older Maison. */
const systems = (o) => Object.entries(o).map(([os, x]) => ({ os, worker: `${os}-w`, status: typeof x === "string" ? x : "passed", ...(x && typeof x !== "string" ? { same: Array.isArray(x) ? { files: x } : x } : {}) }));
const compare = (o, notRun = []) => compareSame(G, systems(o), notRun);
const many = (n, sha, o) => Array.from({ length: n }, (_, i) => f(`f${i}`, sha, o));

test("every outcome of the comparison, in its words", () => {
  const ok = [f("a"), f("b"), f("c"), f("d")];
  assert.deepEqual(compare({ macos: ok, linux: ok, windows: ok }), { state: "passed", head: "same files on linux, macos, windows: 4 files match tests/golden/*.txt", lines: [] });
  const fails = (o, line, n = 1, of = 1, notRun) => assert.deepEqual(compare(o, notRun), { state: "failed", head: `files that differ (tests/golden/*.txt), ${n} of ${of}:`, lines: [line].flat() });
  fails({ linux: ok, macos: ok, windows: [f("a", "x"), ...ok.slice(1)] }, "tests/golden/a.txt: linux and macos agree; windows differs", 1, 4);
  fails({ linux: [f("a", "1")], macos: [f("a", "2")], windows: [f("a", "3")] }, "tests/golden/a.txt: different on linux, macos, windows");
  fails({ linux: [f("a", "1")], macos: [f("a", "1")], windows: [f("a", "3", { lf: "1" })] }, "tests/golden/a.txt: windows differs only in its line endings");
  fails({ linux: [f("a", "1")], windows: [f("a", "3", { lf: "1" })] }, "tests/golden/a.txt: linux and windows differ only in their line endings");
  fails({ linux: [f("a")], macos: [], windows: [f("a")] }, "tests/golden/a.txt: not on macos");
  fails({ linux: [f("a", "1")], macos: [], windows: [f("a", "2")] }, "tests/golden/a.txt: different on linux, windows; not on macos");
  fails({ linux: [f("a", "1")], macos: null, windows: [f("a", "2")] }, "tests/golden/a.txt: different on linux, windows", 1, 1, ["other"]); // a difference says more than who is missing

  assert.deepEqual(compare({ linux: "failed", macos: "timeout", windows: ok }), { state: "failed", head: "files not compared: linux failed, macos timed out", lines: [] });
  const error = (o, head, notRun) => assert.deepEqual(compare(o, notRun), { state: "error", head, lines: [] });
  error({ linux: [], macos: [] }, "no file matches tests/golden/*.txt on any system");
  error({ linux: many(4, "a", { old: true }), macos: many(4, "a", { old: true }) }, "4 files match tests/golden/*.txt, but this run wrote none of them: they are the files you sent");
  error({ linux: ok, macos: ok }, "same on linux and macos; not compared on windows, where no machine could run it", ["windows"]);
  error({ linux: ok }, "only linux could run it: nothing to compare with", ["macos"]);
  error({ linux: ok, macos: null }, "macos-w runs an older Maison that can't compare files: update it");
  error({ linux: { files: [], over: 1200 }, macos: ok }, "1,200 files match on linux: at most 1,000 can be compared");
  assert.equal(compare({ linux: ok, macos: "running" }), undefined);
  assert.equal(compare({ linux: "failed", macos: "queued" }), undefined);
});

test("a file counts when a system wrote it; one that nobody wrote may differ, and is counted as left out", () => {
  const old = { old: true };
  assert.deepEqual(compare({ linux: [f("a"), f("b", "1", old)], windows: [f("a"), f("b", "2", old)] }), { state: "passed", head: "same files on linux, windows: 1 file matches tests/golden/*.txt; 1 that this run didn't write left out", lines: [] });
  assert.equal(compare({ linux: [f("a", "1")], windows: [f("a", "2", old)] }).state, "failed", "written on one system only");
  assert.equal(compare({ linux: [f("caf\u00e9")], macos: [f("cafe\u0301")] }).state, "passed", "one name in two Unicode forms");
});

test("the group's text: its first line says it, the differences come first, and hundreds of them stay short", () => {
  const group = (o, status = {}) => ({ groupId: "g-1", same: compare(o), jobs: systems(o).map((s) => ({ jobId: `j-${s.os}`, repo: "game", task: "shell/run", status: s.status, worker: s.worker, os: s.os, ...status })) });
  const text = formatGroup(group({ linux: [f("a", "1")], macos: [f("a", "1")], windows: [f("a", "2")] }));
  assert.match(text, /^failed: game shell\/run wrote different files\n/);
  assert.match(text, /\nfiles that differ \(tests\/golden\/\*\.txt\), 1 of 1:\n  - tests\/golden\/a\.txt: linux and macos agree; windows differs\n/);
  assert.match(text, /\ncompare them: maison artifacts g-1 -o DIR \(a folder per OS\)\n/);
  assert.match(formatGroup(group({ linux: [], macos: [] })), /^error: game shell\/run: no file matches tests\/golden\/\*\.txt on any system\n/);
  assert.match(formatGroup(group({ linux: [f("a")], macos: [f("a")] })), /^passed: game shell\/run on linux, macos\n[^]*\nsame files on linux, macos: 1 file matches/);
  assert.match(formatGroup(group({ linux: "failed", macos: [f("a")] })), /^failed: [^]*\nfiles not compared: linux failed\n/);
  const long = (sha) => Array.from({ length: 300 }, (_, i) => f(`${"deep/".repeat(12)}${i}`, sha));
  const big = formatGroup(group({ linux: long("1"), windows: long("2") }));
  assert.ok(big.length <= 2000, `${big.length} characters`);
  assert.match(big, /300 of 300:\n  - tests\/golden\/deep/);
  assert.match(big, /\(\+\d+ more\)/);
});
