// The history of each test: a failure says whether it is new, failed before, passes and fails on the same code, or
// passes on one machine and fails on another. Real commits in a real store; the machines and their results are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeWorker, git, makeRepo, rmQuiet, startCoordinator, waitFor } from "../helpers.mjs";

const T = "Sim.Tests net10.0\tPassRush.Sack_ends_play";
const DOTNET = [{ type: "dotnet", versions: ["10.0.100"], actions: ["test"], tools: {} }, { type: "node", versions: ["24.0.0"], actions: ["test"], tools: {} }];

/** A pool with two windows machines and a repository of commits c[0..n]; run() is one test run with a given result. */
async function pool(n = 24, more = []) {
  const coord = await startCoordinator();
  const repo = makeRepo();
  const c = [repo.head()];
  for (let i = 1; i <= n; i++) {
    repo.git("commit", "-q", "--allow-empty", "-m", `change ${i}`);
    c.push(repo.head());
  }
  const machines = {};
  let next;
  for (const [id, os] of [["office-pc", "windows"], ["studio-pc", "windows"], ["linux-box", "linux"], ...more])
    machines[id] = await new FakeWorker(coord.url, id, {
      features: ["testShards", "shards"],
      info: { os: { family: os, version: "test", arch: "x64" }, capabilities: DOTNET },
      onJob: (job, fw) => {
        fw.send({ type: "job_started", jobId: job.jobId });
        fw.send({ type: "job_done", jobId: job.jobId, durationMs: 10, ...next });
      },
    }).connect().then(() => id);
  await coord.c.store.ensure("game");
  const sync = () => git(coord.c.store.dir("game"), "fetch", "-q", repo.dir, "+refs/*:refs/maison/t/*");
  sync();
  /** A snapshot as `maison run` makes one of a folder with uncommitted changes. */
  const edited = (sha, text, { dirty = true } = {}) => {
    const s = repo.git("commit-tree", `${sha}^{tree}`, "-p", sha, "-m", `maison snapshot of ${sha.slice(0, 12)}${dirty ? ` with uncommitted changes\n\n${text}` : ""}`);
    repo.git("update-ref", `refs/snap/${s}`, s);
    sync();
    return s;
  };
  const run = async (sha, { pass = [], fail = [], on = "office-pc", from = "report", status, ...o } = {}) => {
    status ??= fail.length ? "failed" : "passed";
    next = {
      status, exitCode: status === "passed" ? 0 : 1,
      summary: { tests: { total: pass.length + fail.length, passed: pass.length, failed: fail.length, skipped: 0 }, failures: fail.map((id) => ({ name: id.split("\t")[1], id })), errors: [], steps: [], outcomes: { from, passed: pass, failed: fail } },
    };
    const b = await coord.c.registerHead("game", sha);
    const j = coord.c.submitJob({ repoName: "game", source: { kind: "bundle", bundleId: b.id, headSha: sha }, type: "dotnet", action: "test", args: [], env: {}, requirements: { workerId: on }, timeoutSec: 60, ...o });
    await waitFor(() => coord.c.getJob(j.id).finishedAt, { what: "the run to end" });
    return coord.c.getJob(j.id);
  };
  const says = async (...a) => (await run(...a)).summary.failures[0].history?.text;
  return { coord, c, repo, edited, run, says, short: (sha) => sha.slice(0, 7), async close() { await coord.close(); rmQuiet(repo.dir); } };
}

test("new, failed before, at your last commit, and nothing when nothing is known", async () => {
  const p = await pool();
  const { c, run, says, short, edited } = p;
  assert.equal(await says(c[0], { fail: [T] }), undefined, "the first run of all");
  await run(c[1], { pass: [T] });
  const j = await run(c[24], { fail: [T] });
  assert.deepEqual(j.summary.failures[0].history, { state: "new", text: `new: it passed on windows at ${short(c[1])}, 23 commits back`, commit: c[1], suspects: 23 });
  assert.equal(j.summary.outcomes, undefined, "the names are in the history, not in the job");
  assert.equal(await says(c[24], { fail: [T], on: "linux-box" }), undefined, "another system");
  assert.equal(await says(c[24], { fail: [T], args: ["-c", "Release"] }), undefined, "other arguments");
  assert.equal(await says(c[24], { fail: [T], env: { A: "1" } }), undefined, "another environment");
  assert.equal(await says(c[24], { fail: [T], cwd: "sub" }), undefined, "another folder");
  assert.equal(await says(c[24], { fail: ["Sim.Tests net9.0\tPassRush.Sack_ends_play"] }), undefined, "another test");
  await run(c[19], { fail: [T] });
  assert.equal(await says(c[24], { fail: [T] }), `failed before: on windows at ${short(c[19])}, 5 commits back`);
  await run(c[23], { pass: [T] });
  assert.equal(await says(c[24], { fail: [T] }), `new: it passed on windows at ${short(c[23])}, 1 commit back`);
  await p.close();
});

test("with uncommitted changes: always measured against the commits, whatever was tried before", async () => {
  const p = await pool(3);
  const { c, run, says, short, edited } = p;
  await run(c[3], { pass: [T] });
  for (const i of [1, 2, 3]) {
    const j = await run(edited(c[3], `edit ${i}`), { fail: [T] });
    assert.deepEqual(j.summary.failures[0].history, { state: "new", text: `new: it passed on windows at your last commit, ${short(c[3])}`, commit: c[3], suspects: 1 }, `edit ${i}`);
  }
  for (let i = 0; i < 30; i++) await run(edited(c[3], `good ${i}`), { pass: [T] });
  assert.equal(await says(edited(c[3], "bad"), { fail: [T] }), `new: it passed on windows at your last commit, ${short(c[3])}`, "30 good edits don't push the commit's pass out");
  // Failing at the last commit already: not these changes.
  const U = "Sim.Tests net10.0\tOther";
  await run(c[3], { fail: [U] });
  assert.equal(await says(edited(c[3], "more"), { fail: [U] }), `failed before: on windows at your last commit, ${short(c[3])}`);
  // Only ever passed with changes: said so.
  const V = "Sim.Tests net10.0\tThird";
  await run(edited(c[1], "x"), { pass: [V] });
  assert.equal(await says(c[3], { fail: [V] }), `new: it passed on windows at ${short(c[1])} with uncommitted changes, 2 commits back`);
  // A snapshot made only because of Git LFS is its commit.
  await run(edited(c[2], "", { dirty: false }), { pass: [V] });
  assert.equal(await says(c[3], { fail: [V] }), `new: it passed on windows at ${short(c[2])}, 1 commit back`);
  await p.close();
});

test("the same code: unsteady on one machine, or different by machine", async () => {
  const p = await pool(3);
  const { c, run, says, short } = p;
  await run(c[3], { pass: [T], on: "office-pc" });
  assert.equal(await says(c[3], { fail: [T], on: "studio-pc" }), "differs by machine: passes on office-pc, fails on studio-pc, on this same code");
  assert.equal(await says(c[3], { fail: [T], on: "office-pc" }), "unsteady: on windows it both passed and failed on this same code");
  // At an earlier commit: that is no "new" either.
  const U = "Sim.Tests net10.0\tOther";
  await run(c[1], { pass: [U] });
  await run(c[1], { fail: [U] });
  assert.equal(await says(c[3], { fail: [U] }), `unsteady: on windows it both passed and failed at ${short(c[1])}, 2 commits back`);
  await p.close();
});

test("a pass on another branch says nothing", async () => {
  const p = await pool(3);
  const { c, repo, run, says } = p;
  repo.git("checkout", "-q", "-b", "side", c[1]);
  repo.git("commit", "-q", "--allow-empty", "-m", "side");
  const side = repo.head();
  p.edited(side, "sync");
  await run(side, { pass: [T] });
  assert.equal(await says(c[3], { fail: [T] }), undefined);
  await p.close();
});

test("without a report only whole runs count: a run that passed, or a split one whose pieces all did", async () => {
  const p = await pool(5);
  const { c, run, says, short } = p;
  const N = "\tadds";
  const node = { type: "node", from: "output", on: "linux-box" };
  await run(c[1], { pass: [N], ...node });
  await run(c[2], { pass: [N], fail: ["\tother"], ...node });
  assert.equal(await says(c[5], { fail: [N], ...node }), `new: the whole run passed on linux at ${short(c[1])}, 4 commits back`);
  const piece = (index, groupId, o) => ({ ...node, groupId, shard: { index, count: 2, tests: true, keepGoing: true, items: [`t${index}`] }, ...o });
  await run(c[3], { pass: [N], ...piece(0, "g-half") });
  await run(c[3], { fail: ["\tother"], ...piece(1, "g-half") });
  assert.equal(await says(c[5], { fail: [N], ...node }), `new: the whole run passed on linux at ${short(c[1])}, 4 commits back`, "one piece failed");
  await run(c[4], { pass: [N], ...piece(0, "g-both") });
  assert.equal(await says(c[5], { fail: [N], ...node }), `new: the whole run passed on linux at ${short(c[1])}, 4 commits back`, "one piece still missing");
  await run(c[4], { pass: ["\tother"], ...piece(1, "g-both") });
  assert.equal(await says(c[5], { fail: [N], ...node }), `new: the whole run passed on linux at ${short(c[4])}, 1 commit back`);
  await p.close();
});

test("not counted: cancelled and timed out runs; a list that is too long says nothing; after 90 days it is forgotten", async () => {
  const p = await pool(3);
  const { c, run, says, short, coord } = p;
  await run(c[1], { pass: [T], status: "timeout" });
  await run(c[1], { pass: [T], status: "cancelled" });
  assert.equal(await says(c[3], { fail: [T] }), undefined);
  await run(c[2], { pass: [T] });
  assert.equal(await says(c[3], { fail: [T] }), `new: it passed on windows at ${short(c[2])}, 1 commit back`);
  const failed = await run(c[3], { fail: [T] });
  assert.deepEqual(coord.c.testHistory.lastGood(failed, "windows", failed.source.headSha, (id) => id === T), { sha: c[2], dirty: false });
  assert.equal(coord.c.testHistory.lastGood(failed, "windows", failed.source.headSha, (id) => id === "\tnever"), undefined);
  coord.c.testHistory.forget(Date.now() + 1000);
  assert.deepEqual([coord.db.prepare("SELECT COUNT(*) n FROM test_runs").get().n, coord.db.prepare("SELECT COUNT(*) n FROM test_results").get().n], [0, 0]);
  assert.equal(await says(c[3], { fail: [T] }), undefined);
  await p.close();
});

test("a problem with the history never costs a result", async () => {
  const p = await pool(2);
  p.coord.db.exec("DROP TABLE test_results");
  const j = await p.run(p.c[2], { fail: [T] });
  assert.deepEqual([j.status, j.summary.failures.length, j.summary.outcomes], ["failed", 1, undefined]);
  await p.close();
});

test("a run of 20,000 tests is stored without holding up the coordinator", async () => {
  const p = await pool(3);
  const names = (n) => Array.from({ length: 20_000 }, (_, i) => `Big.Tests net10.0\tSome.Namespace.Of.Usual.Length.Class${i % 400}.Test_${n}_${i}`);
  // A history that is large already: four other ways of running it, and earlier runs of this one.
  for (let i = 0; i < 4; i++) await p.run(p.c[0], { pass: names(0), args: [`${i}`] });
  for (const c of [0, 1, 2]) await p.run(p.c[c], { pass: names(0) });
  const { testHistory } = p.coord.c;
  const take = testHistory.take.bind(testHistory);
  let ms;
  testHistory.take = (...a) => {
    const at = performance.now();
    const r = take(...a);
    ms = performance.now() - at;
    return r;
  };
  await p.run(p.c[3], { pass: names(0).slice(20), fail: names(0).slice(0, 20) });
  console.log(`stored in ${Math.round(ms)} ms`);
  assert.ok(ms < 5000, `${ms} ms`); // (what it takes on a machine with nothing else to do is well below a second)
  await p.close();
});

const { formatVerdict, formatGroup, formatShards, jobResult } = await import("../../packages/shared/dist/index.js");
const NEW = { state: "new", text: "new: it passed on windows at a1b2c3d, 23 commits back", commit: "a1b2c3d", suspects: 23 };
const failure = (o) => ({ name: "PassRushTests.Sack_ends_play", location: "PassRushTests.cs:41", message: "Expected 3, got 2", history: NEW, ...o });
const failedJob = (o) => ({ jobId: "j-3c4d5e6f7a", repo: "game", task: "dotnet/test", status: "failed", worker: "office-pc", os: "windows", durationSec: 3, failures: [failure()], ...o });
const passedJob = (os) => ({ jobId: `j-${os}`, repo: "game", task: "dotnet/test", status: "passed", worker: os, os, durationSec: 3 });

test("the text under a failure: a job, a run on all systems, a split run, an AI app", () => {
  const all = formatGroup({ groupId: "g-1", jobs: [failedJob(), passedJob("linux"), passedJob("macos")] });
  assert.ok(all.includes(`fails on windows only:
  - PassRushTests.Sack_ends_play (PassRushTests.cs:41): Expected 3, got 2
    new: it passed on windows at a1b2c3d, 23 commits back
    find the commit: maison bisect j-3c4d5e6f7a
`), all);
  const one = formatVerdict(failedJob());
  assert.ok(one.includes("  Expected 3, got 2\n  new: it passed on windows at a1b2c3d, 23 commits back\n  find the commit: maison bisect j-3c4d5e6f7a\n"), one);
  // Your uncommitted changes, or the one commit since: nothing to search.
  const mine = formatVerdict(failedJob({ failures: [failure({ history: { ...NEW, suspects: 1 } })] }));
  assert.ok(mine.includes("new: it passed") && !mine.includes("bisect"), mine);
  assert.ok(!formatVerdict(failedJob({ failures: [failure({ history: { state: "before", text: "failed before: on windows at b2c3d4e, 5 commits back" } })] })).includes("bisect"));
  // Several failures: which one. A name a shell would take apart is given without its arguments, or quoted.
  const two = formatVerdict(failedJob({ failures: [failure(), failure({ name: 'Ns.C.Adds(x: "$1")' }), failure({ name: "adds two numbers" }), failure({ name: "parse(null) throws" })] }));
  for (const t of ['--test "parse(null) throws"\n', "--test PassRushTests.Sack_ends_play\n", "--test Ns.C.Adds\n", '--test "adds two numbers"\n']) assert.ok(two.includes(`maison bisect j-3c4d5e6f7a ${t}`), two);
  // The same failure on two systems: what each knows, and one way on.
  const both = formatGroup({ groupId: "g-1", jobs: [failedJob(), failedJob({ jobId: "j-linux", os: "linux", failures: [failure({ history: { ...NEW, text: "new: it passed on linux at a1b2c3d, 23 commits back" } })] })] });
  assert.equal(both.match(/new: it passed on/g).length, 2);
  assert.equal(both.match(/maison bisect/g).length, 1, both);
  const split = formatShards({ groupId: "g-1", kind: "shards", tests: true, jobs: [0, 1].map((index) => ({ ...(index ? passedJob("windows") : failedJob()), shard: { index, count: 2, label: "1 class", tests: true } })) });
  assert.ok(split.includes("    new: it passed on windows at a1b2c3d, 23 commits back\n    find the commit: maison bisect j-3c4d5e6f7a\n"), split);
  assert.equal(formatVerdict(failedJob(), { bisectHint: (id) => `find the commit: call bisect with job "${id}"` }).match(/find the commit.*/)[0], 'find the commit: call bisect with job "j-3c4d5e6f7a"');
  assert.deepEqual(jobResult(failedJob()).failures[0].history, NEW.text);
});

test("many failures: every one is shown before any gets its history", () => {
  const failures = Array.from({ length: 10 }, (_, i) => failure({ name: `PassRushTests.Test_number_${i}_with_a_long_name_of_its_own`, message: "m".repeat(150) }));
  const plain = failures.map(({ history, ...f }) => f);
  const shown = (t) => t.split("\n").filter((l) => /Test_number_\d+_with.* m|✖|^  - /.test(l)).length;
  const [a, b] = [formatVerdict(failedJob({ failures })), formatVerdict(failedJob({ failures: plain }))];
  assert.equal(shown(a), shown(b));
  const g = (fs) => formatGroup({ groupId: "g-1", jobs: [failedJob({ failures: fs }), passedJob("linux")] });
  assert.equal(shown(g(failures)), shown(g(plain)));
  assert.ok(a.length <= 2000 && g(failures).length <= 4000, `${a.length} ${g(failures).length}`);
});

test("the coordinator's own answer and job page have the history", async () => {
  const p = await pool(3);
  await p.run(p.c[1], { pass: [T] });
  const j = await p.run(p.c[3], { fail: [T] });
  const v = await (await fetch(`${p.coord.url}/api/jobs/${j.id}`)).json();
  assert.equal(v.failures[0].history.text, `new: it passed on windows at ${p.short(p.c[1])}, 2 commits back`);
  await p.close();
});
