// maison bisect: a group that goes on by itself until it knows which commit broke a test, a command or a build. Real
// commits in a real store; the machines are stand-ins that say, per commit, whether the test passes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { builtinAdapters, planAdapter } from "../../packages/worker/dist/adapters.js";
import { ApiError } from "../../packages/coordinator/dist/api.js";
import { jobEnv } from "../../packages/worker/dist/runner.js";
import { FakeWorker, git, makeRepo, rmQuiet, runCli, startCoordinator, tmpDir, waitFor, SLOW } from "../helpers.mjs";
import { findBrowser, launchBrowser } from "../browser.mjs";

const T = "Sim.Tests net10.0\tGame.PassRush.Sack_ends_play";
const CAPS = [{ type: "dotnet", versions: ["10.0.100"], actions: ["build", "test"], tools: {} }, { type: "node", versions: ["24.0.0"], actions: ["test"], tools: {} }];
const FEATURES = ["testShards", "shards", "testNames"];
const short = (sha) => sha.slice(0, 7);

/**
 * Commits c[0..n] and two windows machines and a linux one. `rule(i, job, machine)` is what happens at commit i
 * (Infinity: uncommitted changes): "passed", "failed", "nobuild", "none" (the test isn't there), "hang", "lost", or a
 * number, an exit code. A list: the names that fail. An object: what the machine says.
 */
async function pool({ n = 24, rule = (i) => (i < 14 ? "passed" : "failed"), files, make, features = {}, max = 1, home, repo = makeRepo(files), names = [T], coordinator = {} } = {}) {
  const coord = await startCoordinator({ home, ...coordinator });
  const c = [repo.head()];
  const p = { coord, repo, c, rule, ran: [], machines: {}, names };
  if (make) await make(p);
  else for (let i = 1; i <= n; i++) repo.git("commit", "-q", "--allow-empty", "-m", `Change ${i}`);
  c.splice(0, c.length, ...repo.git("rev-list", "--first-parent", "--reverse", "main").split("\n"));
  await coord.c.store.ensure("game");
  p.sync = () => git(coord.c.store.dir("game"), "fetch", "-q", repo.dir, "+refs/*:refs/maison/t/*");
  p.sync();
  const reply = (job, fw) => {
    const i = c.includes(job.source.headSha) ? c.indexOf(job.source.headSha) : Infinity;
    p.ran.push({ i, on: fw.workerId, clean: !!job.clean, only: job.only, job });
    const r = p.rule(i, job, fw.workerId);
    fw.send({ type: "job_started", jobId: job.jobId });
    if (r === "hang") return;
    if (r === "lost") return fw.ws.terminate();
    if (r?.summary) return fw.send({ type: "job_done", jobId: job.jobId, durationMs: 5, exitCode: r.status === "passed" ? 0 : 1, ...r, summary: { failures: [], errors: [], steps: [{ name: job.command ? "command" : "test", exitCode: 1, durationMs: 5 }], ...r.summary } });
    const ids = job.command || r === "nobuild" || r === "none" ? [] : p.names;
    const ok = r === "passed" || r === 0 || r?.length === 0 || (r === "none" && !job.command);
    const failed = r === "failed" ? ids : Array.isArray(r) ? r : [];
    fw.send({
      type: "job_done", jobId: job.jobId, durationMs: 5, status: ok ? "passed" : "failed", exitCode: ok ? 0 : typeof r === "number" ? r : 1,
      summary: {
        ...(ids.length ? { tests: { total: ids.length, passed: ids.length - failed.length, failed: failed.length, skipped: 0 } } : r === "none" ? { tests: { total: 3, passed: 3, failed: 0, skipped: 0 } } : {}),
        failures: failed.map((id) => ({ name: id.split("\t")[1], id })), errors: r === "nobuild" ? ["error CS1002"] : [], steps: [{ name: job.command ? "command" : "test", exitCode: ok ? 0 : 1, durationMs: 5 }],
        outcomes: { from: "report", passed: ids.filter((x) => !failed.includes(x)), failed },
      },
    });
  };
  p.connect = async (id, os = "windows") => {
    p.machines[id] = new FakeWorker(coord.url, id, { features: features[id] ?? FEATURES, maxJobs: max, info: { os: { family: os, version: "test", arch: "x64" }, capabilities: CAPS }, onJob: (job, fw) => p.answer(job, fw) });
    await p.machines[id].connect();
  };
  p.answer = reply;
  p.reply = reply;
  for (const id of ["office-pc", "studio-pc"]) await p.connect(id);
  await p.connect("linux-box", "linux");
  p.edited = (sha) => {
    const s = repo.git("commit-tree", `${sha}^{tree}`, "-p", sha, "-m", `maison snapshot of ${sha.slice(0, 12)} with uncommitted changes\n\nedit`);
    repo.git("update-ref", `refs/snap/${s}`, s);
    p.sync();
    return s;
  };
  p.job = async (sha, { on = "office-pc", ...o } = {}) => {
    const b = await coord.c.registerHead("game", sha);
    const j = coord.c.submitJob({ repoName: "game", source: { kind: "bundle", bundleId: b.id, headSha: sha }, type: "dotnet", action: "test", args: [], env: {}, requirements: { workerId: on }, timeoutSec: 60, ...o });
    await waitFor(() => coord.c.getJob(j.id).finishedAt, { what: "the first run to end" });
    p.ran.length = 0;
    return j.id;
  };
  p.ask = async (body, headers = {}) => {
    const r = await fetch(`${coord.url}/api/bisects`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { code: r.status, ...(await r.json()) };
  };
  p.view = async (id) => (await fetch(`${coord.url}/api/groups/${id}`)).json();
  p.end = async (id) => {
    await waitFor(async () => (await p.view(id)).done, { what: "the bisect to end", timeoutMs: 40_000 });
    return p.view(id);
  };
  /** Start it and wait for its end: the lines it says. */
  p.find = async (body) => {
    const g = await p.ask(body);
    assert.equal(g.code, 201, g.error);
    return (await p.end(g.groupId)).text.split("\n");
  };
  p.close = async (o) => {
    for (const w of Object.values(p.machines)) w.ws?.terminate();
    await coord.close(o);
    if (!o?.keep) rmQuiet(repo.dir);
  };
  return p;
}
const said = (sha, subject) => new RegExp(`^broken by ${short(sha)} "${subject}" \\(\\d+ \\w+\\)$`);

test("from a failed job: both ends first, one commit per machine of its system, and the culprit and its parent again", async () => {
  const p = await pool();
  const { c } = p;
  const j = await p.job(c[24], { env: { SEED: "1" }, args: ["-c", "Release"], timeoutSec: 77 });
  const g = await p.ask({ job: j, good: c[1] });
  assert.equal(g.code, 201, g.error);
  assert.equal(g.kind, "bisect");
  assert.equal(g.commits.length, 24);
  assert.match(g.text, new RegExp(`^running: Game.PassRush.Sack_ends_play on windows: 23 commits from ${short(c[1])}`));
  const v = await p.end(g.groupId);
  const lines = v.text.split("\n");
  assert.equal(lines[0], `Game.PassRush.Sack_ends_play on windows: 23 commits from ${short(c[1])} (passed) to ${short(c[24])} (failed)`);
  assert.match(lines[1], said(c[14], "Change 14"));
  assert.equal(lines[2], `  its parent ${short(c[13])} passed 3 of 3 runs, ${short(c[14])} failed 3 of 3, both on office-pc`);
  assert.match(lines[3], /^  tested \d+ of 23 commits in \d rounds$/);
  assert.equal(lines.length, 4);
  // The bad end where it failed; both ends before anything else; nothing on another system.
  assert.deepEqual(p.ran.slice(0, 2).map((r) => r.i).sort((a, b) => a - b), [1, 24]);
  assert.equal(p.ran.find((r) => r.i === 24).on, "office-pc");
  assert.ok(p.ran.every((r) => r.on !== "linux-box"));
  const search = p.ran.filter((r) => !r.clean), sure = p.ran.filter((r) => r.clean);
  assert.equal(new Set(search.map((r) => r.i)).size, search.length, "no commit twice");
  assert.ok(new Set(search.slice(2).map((r) => r.on)).size === 2, "both machines work");
  assert.deepEqual(sure.map((r) => r.i).sort(), [13, 13, 13, 14, 14, 14]);
  assert.equal(new Set(sure.map((r) => r.on)).size, 1);
  // Each one is the failed job at another commit, and only the test's class runs.
  for (const r of p.ran) assert.deepEqual([r.job.args, r.job.env.SEED, r.job.timeoutSec, r.only], [["-c", "Release"], "1", 77, ["Game.PassRush"]]);
  const state = (i) => v.commits[i - 1].state;
  assert.deepEqual([state(1), state(13), state(14), state(24)], ["passed", "passed", "failed", "failed"]);
  assert.ok(v.commits.some((x) => x.state === "skipped"));
  assert.equal(v.commits[13].subject, "Change 14");
  // Finding the commit doesn't mean that the tests pass now; and running one class says nothing about the whole suite's time.
  const home = await (await fetch(`${p.coord.url}/api/home`)).json();
  assert.ok(home.failed.some((e) => e.id === j), "the failure is still there to look at");
  assert.equal(p.coord.db.prepare("SELECT count(*) n FROM history WHERE job_key = (SELECT job_key FROM history ORDER BY finished_at, id LIMIT 1)").get().n, 1);
  // Its runs don't become the test's history, and it has one line in the lists.
  assert.equal(p.coord.db.prepare("SELECT count(*) n FROM test_runs").get().n, 1);
  const jobs = await (await fetch(`${p.coord.url}/api/entries`)).json();
  const e = (jobs.entries ?? jobs).filter((x) => x.kind === "bisect");
  assert.deepEqual(e.map((x) => [x.id, x.state, x.bisect.label, x.bisect.os]), [[g.groupId, "passed", "Game.PassRush.Sack_ends_play", "windows"]]);
  await p.close();
});

test("without a good commit: the last one where the pool saw it pass, or a question", async () => {
  const p = await pool();
  const { c } = p;
  const j = await p.job(c[24]);
  const no = await p.ask({ job: j });
  assert.equal(no.code, 400);
  assert.match(no.error, /no earlier run is known where it passed on windows: name a commit where it worked \(--good\)/);
  await p.job(c[5]);
  assert.match((await p.find({ job: j }))[0], new RegExp(`19 commits from ${short(c[5])} \\(passed\\)`));
  // Not one where another case of the test failed.
  const [A, B] = ["x\tNs.Sum.Adds(x: 1)", "x\tNs.Sum.Adds(x: 2)"];
  p.names.splice(0, 1, A, B);
  p.rule = (i) => [...(i < 14 ? [] : [A]), ...(i < 8 ? [] : [B])];
  for (const i of [6, 10]) await p.job(c[i]);
  assert.match((await p.find({ job: await p.job(c[24]) }))[0], new RegExp(`18 commits from ${short(c[6])} \\(passed\\)`));
  await p.close();
});

test("a wrong end stops it at once, in words that say what to do", async () => {
  const p = await pool({ n: 8, rule: () => "failed" });
  const { c } = p;
  const j = await p.job(c[8]);
  assert.deepEqual((await p.find({ job: j, good: c[2] })).slice(1), [`it fails at ${short(c[2])} too: name an earlier commit where it worked (--good)`]);
  p.rule = () => "passed";
  assert.deepEqual((await p.find({ job: j, good: c[2] })).slice(1), [`it passes now at ${short(c[8])}: there is nothing to look for`, "if it fails only now and then, add --runs 10"]);
  p.rule = (i) => (i === 2 ? "nobuild" : "failed");
  assert.deepEqual((await p.find({ job: j, good: c[2] })).slice(1), [`${short(c[2])} can't be tested: it doesn't build`, "name another commit where it worked (--good)"]);
  await p.close();
});

test("commits that don't build are stepped around, and named when they hide the answer", async () => {
  const p = await pool({ rule: (i) => (i === 11 || i === 12 ? "nobuild" : i < 14 ? "passed" : "failed") });
  const { c } = p;
  const j = await p.job(c[24]);
  assert.match((await p.find({ job: j, good: c[0] }))[1], said(c[14], "Change 14"));
  p.rule = (i) => (i === 12 || i === 13 ? "nobuild" : i < 13 ? "passed" : "failed");
  const lines = await p.find({ job: j, good: c[0] });
  assert.equal(lines[1], "broken by one of these 3 commits; 2 of them can't be tested (it doesn't build):");
  assert.deepEqual(lines.slice(2).map((l) => l.trim().slice(0, 7)), [c[12], c[13], c[14]].map(short));
  await p.close();
});

test("merges: the main line only, how to look inside one, and a good commit from a side branch", async () => {
  const p = await pool({
    rule: (i) => (i < 4 ? "passed" : "failed"),
    make: ({ repo }) => {
      for (let i = 1; i <= 3; i++) repo.git("commit", "-q", "--allow-empty", "-m", `Change ${i}`);
      repo.git("checkout", "-q", "-b", "side", "HEAD~1");
      for (let i = 1; i <= 3; i++) repo.git("commit", "-q", "--allow-empty", "-m", `Side ${i}`);
      repo.git("checkout", "-q", "main");
      repo.git("merge", "-q", "--no-ff", "-m", "Merge the side", "side");
      for (let i = 5; i <= 8; i++) repo.git("commit", "-q", "--allow-empty", "-m", `Change ${i}`);
      repo.git("checkout", "-q", "--orphan", "other");
      repo.git("commit", "-q", "--allow-empty", "-m", "Elsewhere");
      repo.git("checkout", "-q", "main");
    },
  });
  const { c, repo } = p;
  assert.equal(c.length, 9);
  const j = await p.job(c[8]);
  const lines = await p.find({ job: j, good: c[0] });
  assert.match(lines[1], said(c[4], "Merge the side"));
  const side = repo.git("rev-parse", "side");
  assert.deepEqual(lines.slice(3, 6), ["  it's a merge; to look inside it:", `  git switch --detach ${short(side)}`, `  maison bisect --good ${short(c[2])} --os windows --test Game.PassRush.Sack_ends_play`]);
  assert.ok(p.ran.every((r) => r.i !== Infinity), "nothing of the side branch ran");
  assert.match((await p.find({ job: j, good: repo.git("rev-parse", "side~1") }))[0], new RegExp(`: 6 commits from ${short(c[2])} .*came in through a merge, so the search starts at ${short(c[2])}, where its branch began$`));
  const no = await p.ask({ job: j, good: repo.git("rev-parse", "other") });
  assert.deepEqual([no.code, /doesn't come before/.test(no.error)], [400, true], no.error);
  assert.match((await p.ask({ job: j, good: "0123456789" })).error, /the pool doesn't have the commit 0123456789/);
  assert.match((await p.ask({ job: j, good: c[8] })).error, /is the very commit that fails/);
  await p.close();
});

test("a test that fails now and then: unsteady, and with --runs a commit fails if one of its runs does", async () => {
  let k = 0;
  const p = await pool({ n: 6, rule: (i, job) => (i < 3 ? "passed" : job.clean && k++ % 3 === 0 ? "passed" : "failed") });
  const { c } = p;
  const j = await p.job(c[6]);
  const lines = await p.find({ job: j, good: c[0] });
  assert.equal(lines[1], `unsteady: ${short(c[3])} failed 2 of 3 runs; try --runs 10`);
  let n = 0;
  p.rule = (i) => (i >= 3 && n++ % 2 ? "failed" : "passed");
  const many = await p.find({ job: j, good: c[0], runs: 4 });
  assert.match(many[1], said(c[3], "Change 3"));
  assert.match(many[2], new RegExp(`^  its parent ${short(c[2])} failed 0 of 4 runs, ${short(c[3])} failed [1-4] of 4, both on `));
  await p.close();
});

test("your uncommitted changes can be what broke it", async () => {
  const p = await pool({ n: 5, rule: (i) => (i === Infinity ? "failed" : "passed") });
  const { c } = p;
  const s = p.edited(c[5]);
  const j = await p.job(s);
  const g = await p.ask({ job: j, good: c[1] });
  const v = await p.end(g.groupId);
  const lines = v.text.split("\n");
  assert.match(lines[0], new RegExp(`: 5 commits from ${short(c[1])} \\(passed\\) to ${short(c[5])} with your uncommitted changes \\(failed\\)$`));
  assert.equal(lines[1], "broken by your uncommitted changes");
  assert.equal(lines[2], `  ${short(c[5])} passed 3 of 3 runs, with them it failed 3 of 3, both on office-pc`);
  assert.equal(v.commits.at(-1).subject, "Your uncommitted changes");
  await p.close();
});

test("which test, and which system: asked when a job had several", async () => {
  const U = "Sim.Tests net10.0\tGame.PassRush.Other", V = "Sim.Tests net10.0\tGame.Clock.Other";
  const p = await pool({ n: 6, rule: (i) => (i < 3 ? "passed" : "failed"), names: [T, U, V] });
  const { c } = p;
  const j = await p.job(c[6]);
  assert.match((await p.ask({ job: j, good: c[0] })).error, /^3 tests failed in j-\w+: say which with --test, such as Game\.PassRush\.Sack_ends_play/);
  assert.match((await p.ask({ job: j, good: c[0], test: "Other" })).error, /^Other is the name of 2 failed tests: say which with --test, such as Game\.PassRush\.Other, Game\.Clock\.Other/);
  assert.match((await p.find({ job: j, good: c[0], test: "PassRush.Other" }))[0], /^Game\.PassRush\.Other on windows/);
  assert.match((await p.ask({ job: j, good: c[0], test: "x", command: "y" })).error, /not both/);
  // A group that failed on two systems.
  await p.job(c[6], { groupId: "g-00000000aa" });
  await p.job(c[6], { groupId: "g-00000000aa", on: "linux-box" });
  const both = { job: "g-00000000aa", good: c[0], test: "Game.Clock.Other" };
  assert.match((await p.ask(both)).error, /failed on windows and linux: say which with --os/);
  assert.match((await p.find({ ...both, os: "linux" }))[0], /^Game\.Clock\.Other on linux/);
  assert.ok(p.ran.every((r) => r.on === "linux-box"));
  p.rule = () => "passed";
  assert.match((await p.ask({ job: await p.job(c[6]), good: c[0] })).error, /passed: there is no failure to look into/);
  await p.close();
});

test("a title with brackets is a test of its own, and one case of a test can be looked into alone", async () => {
  const [N, X] = ["\tparse(null) throws", "\tparse(text) gives a tree"];
  const p = await pool({ n: 10, names: [N, X], rule: (i) => [...(i < 8 ? [] : [N]), ...(i < 3 ? [] : [X])] });
  const { c } = p;
  const j = await p.job(c[10], { type: "node" });
  assert.match((await p.ask({ job: j, good: c[0] })).error, /^2 tests failed in/);
  const one = await p.find({ job: j, good: c[0], test: "parse(null) throws" });
  assert.match(one[0], /^parse\(null\) throws on windows/);
  assert.match(one[1], said(c[8], "Change 8"));

  const [A, B] = ["x\tNs.Sum.Adds(x: 1)", "x\tNs.Sum.Adds(x: 2)"];
  p.names.splice(0, 2, A, B);
  p.rule = (i) => [...(i < 6 ? [] : [A]), ...(i < 3 ? [] : [B])];
  const k = await p.job(c[10]);
  assert.match((await p.find({ job: k, good: c[0] }))[1], said(c[3], "Change 3"), "any of its cases");
  const alone = await p.find({ job: k, good: c[0], test: "Adds(x: 1)" });
  assert.match(alone[0], /^Ns\.Sum\.Adds\(x: 1\) on windows/);
  assert.match(alone[1], said(c[6], "Change 6"));
  assert.deepEqual(p.ran.at(-1).only, ["Ns.Sum"]);
  await p.close();
});

test("a test that behaves otherwise when only its class runs: the whole suite decides", async () => {
  const p = await pool({ n: 8, rule: (i, job) => (job.only || i < 4 ? "passed" : "failed") });
  const { c } = p;
  const j = await p.job(c[8]);
  assert.match((await p.find({ job: j, good: c[0] }))[1], said(c[4], "Change 4"), "alone it never fails");
  p.rule = (i, job) => (job.only || i >= 4 ? "failed" : "passed");
  assert.match((await p.find({ job: j, good: c[0] }))[1], said(c[4], "Change 4"), "alone it always fails");
  assert.ok(!p.ran.at(-1).only);
  await p.close();
});

test("a runner that names only failures, and a test run that fails without a failed test", async () => {
  const tests = (failed) => ({ total: 3, passed: 3 - failed, failed, skipped: 0 });
  const jest = (i) => (i < 4 ? { status: "passed", summary: { tests: tests(0) } } : { status: "failed", summary: { tests: tests(1), failures: [{ name: "adds", id: "\tadds" }], outcomes: { from: "output", passed: [], failed: ["\tadds"] } } });
  const p = await pool({ n: 8, rule: jest });
  const { c } = p;
  const lines = await p.find({ job: await p.job(c[8], { type: "node" }), good: c[0] });
  assert.match(lines[0], /^adds on windows/);
  assert.match(lines[1], said(c[4], "Change 4"));

  p.rule = (i) => (i === 3 ? "nobuild" : { status: i < 5 ? "passed" : "failed", summary: { tests: tests(0) } });
  const run = await p.find({ job: await p.job(c[8]), good: c[0] });
  assert.match(run[0], /^the dotnet test run on windows/);
  assert.match(run[1], said(c[5], "Change 5"));
  await p.close();
});

test("a command given for a failed job runs as given, without the job's own arguments", async () => {
  const p = await pool({ n: 4, rule: (i, job) => (i < 2 ? (job.command ? 0 : "passed") : job.command ? 1 : "failed") });
  const { c } = p;
  const j = await p.job(c[4], { args: ["-c", "Release"], env: { SEED: "1" } });
  assert.match((await p.find({ job: j, good: c[0], command: "python check.py" }))[1], said(c[2], "Change 2"));
  assert.ok(p.ran.every((r) => r.job.args.length === 0 && r.job.env.SEED === "1"), JSON.stringify(p.ran.map((r) => r.job.args)));
  await p.close();
});

test("runs that can't be queued any more end the search with the reason; a last check that can't run is said once", async () => {
  const p = await pool({ n: 8, rule: (i) => (i < 4 ? "passed" : "failed") });
  const { c, coord } = p;
  const j = await p.job(c[8]);
  const real = coord.c.submitJobs.bind(coord.c);
  let calls = 0;
  coord.c.submitJobs = (jobs) => {
    if (calls++) throw new ApiError(403, "the secret KEY isn't there any more");
    return real(jobs);
  };
  const g = await p.ask({ job: j, good: c[0] });
  const v = await p.end(g.groupId);
  assert.equal(v.verdict, "error");
  assert.match(v.text, /\nit stopped: the secret KEY isn't there any more$/);
  coord.c.submitJobs = real;

  // Nothing may run the last check: not a loop, but an answer that says so.
  const eligible = coord.c.eligible.bind(coord.c);
  coord.c.eligible = (job, w) => !job.clean && eligible(job, w);
  coord.c.bisects.free = () => undefined;
  const lines = await p.find({ job: j, good: c[0] });
  assert.match(lines[1], new RegExp(`^probably broken by ${short(c[4])}`));
  assert.match(lines.at(-1), /in \d rounds?$/);
  await p.close();
});

test("a command, a build, and a test named by hand without an earlier job", async () => {
  const p = await pool({ n: 6, rule: (i) => (i < 3 ? 0 : i === 4 ? 125 : 1) });
  const { c } = p;
  const send = async (sha) => (await p.coord.c.registerHead("game", sha)).id;
  const lines = await p.find({ bundleId: await send(c[6]), good: c[0], type: "dotnet", action: "test", command: "./check.sh", os: "windows" });
  assert.match(lines[0], /^"\.\/check\.sh" on windows/);
  assert.match(lines[1], said(c[3], "Change 3"));
  assert.ok(p.ran.every((r) => r.job.command === "./check.sh" && !r.only));
  assert.match((await p.ask({ bundleId: await send(c[6]), good: c[0], type: "dotnet", action: "test", command: "x" })).error, /say on which system: --os windows or --os linux/);
  assert.match((await p.ask({ bundleId: await send(c[6]), good: c[0], type: "dotnet", action: "test", os: "windows" })).error, /say what to test/);

  p.rule = (i) => (i < 3 ? "passed" : "failed");
  p.ran.length = 0;
  const named = await p.find({ bundleId: await send(c[6]), good: c[0], type: "dotnet", action: "test", test: "Sack_ends_play", os: "windows" });
  assert.match(named[0], /^Game\.PassRush\.Sack_ends_play on windows/, "its full name, once a run has said it");
  assert.match(named[1], said(c[3], "Change 3"));
  assert.deepEqual(p.ran.at(-1).only, ["Game.PassRush"], "from then on only its class");

  p.rule = (i) => (i < 3 ? "passed" : "nobuild");
  const j = await p.job(c[6], { action: "build" });
  const build = await p.find({ job: j, good: c[0] });
  assert.match(build[0], /^the dotnet build on windows/);
  assert.match(build[1], said(c[3], "Change 3"));
  await p.close();
});

test("cancelled in a round or between two, it stays cancelled", async () => {
  const p = await pool({ rule: (i) => (i === 0 ? "passed" : i === 24 ? "failed" : "hang") });
  const { c, coord } = p;
  const j = await p.job(c[24]);
  const cancel = async (id) => (await fetch(`${coord.url}/api/groups/${id}/cancel`, { method: "POST" })).json();
  const g = await p.ask({ job: j, good: c[0] });
  await waitFor(() => p.ran.length >= 4, { what: "the first round" });
  const listed = await (await fetch(`${coord.url}/api/entries`)).json();
  assert.equal(listed.entries.find((e) => e.id === g.groupId).state, "running");
  assert.equal((await cancel(g.groupId)).cancelled, 2);
  assert.equal((await p.end(g.groupId)).text.split("\n")[1], "cancelled");
  for (const r of p.ran.slice(2)) p.machines[r.on].send({ type: "job_done", jobId: r.job.jobId, durationMs: 5, status: "cancelled", exitCode: null, summary: { failures: [], errors: [], steps: [] } });

  // Between two: the next round's commits are being made ready, and no job is open.
  const real = coord.c.registerHead.bind(coord.c);
  let go, waiting = false;
  const hold = new Promise((r) => (go = r));
  coord.c.registerHead = async (repo, sha) => (sha !== c[0] && sha !== c[24] && ((waiting = true), await hold), real(repo, sha));
  p.rule = (i) => (i < 14 ? "passed" : "failed");
  p.ran.length = 0;
  const h = await p.ask({ job: j, good: c[0] });
  await waitFor(() => waiting, { what: "the next round" });
  assert.equal((await cancel(h.groupId)).cancelled, 1);
  go();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(p.ran.length, 2, "nothing new was started");
  assert.equal((await p.view(h.groupId)).text.split("\n")[1], "cancelled");
  assert.equal((await cancel(h.groupId)).cancelled, 0);
  await p.close();
});

test("a restarted coordinator goes on where it was", async () => {
  const p = await pool();
  const { c, repo } = p;
  const j = await p.job(c[24]);
  let held = 0;
  p.answer = (job, fw) => (p.ran.length >= 4 ? (held++, fw.send({ type: "job_started", jobId: job.jobId })) : p.reply(job, fw));
  const g = await p.ask({ job: j, good: c[0] });
  await waitFor(() => held >= 2, { what: "a round to be running" });
  await p.close({ keep: true });
  const q = await pool({ home: p.coord.home, repo, make: () => {} });
  q.coord.c.bisects.sweep();
  const v = await q.end(g.groupId);
  assert.match(v.text.split("\n")[1], said(c[14], "Change 14"));
  await q.close();
});

test("a machine that goes away costs no commit, and a commit nobody can run is only that one", async () => {
  let once = true;
  const p = await pool({ rule: (i, job, on) => (on === "studio-pc" && once && i > 0 && i < 24 ? ((once = false), "lost") : i < 14 ? "passed" : "failed") });
  const { c } = p;
  const j = await p.job(c[24]);
  const g = await p.ask({ job: j, good: c[0] });
  await waitFor(() => !once, { what: "the machine to go away" });
  await p.connect("studio-pc");
  assert.match((await p.end(g.groupId)).text.split("\n")[1], said(c[14], "Change 14"));
  await p.close();
});

test("each commit is checked like a job of its own: its global.json, the machines' versions", async () => {
  const p = await pool({
    rule: (i) => (i < 5 ? "passed" : "failed"),
    files: { "global.json": JSON.stringify({ sdk: { version: "10.0.100" } }) },
    make: ({ repo }) => {
      for (let i = 1; i <= 8; i++) {
        fs.writeFileSync(path.join(repo.dir, "global.json"), JSON.stringify({ sdk: { version: i === 4 ? "9.0.100" : "10.0.100" }, i }));
        repo.git("commit", "-qam", `Change ${i}`);
      }
    },
  });
  const { c } = p;
  const j = await p.job(c[8]);
  const lines = await p.find({ job: j, good: c[0] });
  assert.match(lines[1], /^broken by one of these 2 commits; 1 of them can't be tested \(no windows machine has the \.NET SDK that global\.json asks for/);
  assert.ok(p.ran.every((r) => r.i !== 4));
  await p.close();

  const old = await pool({ n: 4, rule: (i) => (i < 2 ? "passed" : "failed"), features: { "office-pc": ["testShards", "shards"], "studio-pc": ["testShards", "shards"] } });
  const no = await old.ask({ job: await old.job(old.c[4]), good: old.c[0] });
  assert.equal(no.code, 422);
  assert.match(no.error, /office-pc and studio-pc run an older Maison that doesn't say which tests passed: update them/);
  await old.close();
});

test("Git LFS files and submodules are named in the first line", async () => {
  const p = await pool({ n: 3, rule: (i) => (i < 2 ? "passed" : "failed"), files: { ".gitattributes": "*.png filter=lfs diff=lfs merge=lfs -text\n", ".gitmodules": "" } });
  const lines = await p.find({ job: await p.job(p.c[3]), good: p.c[0] });
  assert.match(lines[0], /; earlier commits get only the placeholders of Git LFS files; earlier commits get empty submodule folders$/);
  await p.close();
});

test("only the test's class, file or package runs, as a split run's piece would; the whole suite when that can't be told", () => {
  const adapters = builtinAdapters();
  const plan = (type, files, only, { args = [], base = {} } = {}) => {
    const dir = tmpDir("bm-only-");
    for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), t);
    return planAdapter(adapters.get(type), { action: "test", args, only }, dir, dir, { resultsDir: "/r", ...base }).map((s) => s.cmd).join(" ; ").replace(/["']/g, "");
  };
  assert.match(plan("dotnet", {}, ["Ns.A"]), /--filter FullyQualifiedName~Ns\.A\.$/);
  const mtp = { "global.json": JSON.stringify({ test: { runner: "Microsoft.Testing.Platform" } }) };
  assert.match(plan("dotnet", mtp, ["Ns.A"], { args: ["--filter-not-trait", "Slow=1"] }), /--filter-class Ns\.A --filter-not-trait Slow=1$/);
  assert.match(plan("java", { "build.gradle": "" }, ["a.A"], { base: { "tool.gradle": "9" } }), /-Pmaison\.classes=a\.A$/);
  assert.match(plan("swift", {}, ["M.Suite"]), /--filter \^M\.Suite\[\/\(\]/);
  assert.match(plan("python", {}, ["tests/test_a.py"]), / tests\/test_a\.py$/);
  assert.equal(plan("go", {}, ["ex/a"]), "go test ex/a -v");
  const node = (script) => ({ "package.json": JSON.stringify({ scripts: { test: script } }) });
  assert.match(plan("node", node("node --test test/*.test.mjs"), ["test/a.test.mjs"]), / test\/a\.test\.mjs$/);
  assert.doesNotMatch(plan("node", node("jest"), ["test/a.test.mjs"]), /a\.test\.mjs/, "a runner Maison can't take apart runs everything");
  assert.equal(jobEnv("/c", { jobId: "j-1", type: "dotnet", action: "test", args: [], only: ["Ns.A"] }).TESTINGPLATFORM_EXITCODE_IGNORE, "8", "the other test projects are empty then");
});

test("maison bisect: anywhere with a job's id, a tag only this computer has, and the exit codes", async () => {
  const p = await pool({ n: 8, rule: (i) => (i < 5 ? "passed" : "failed") });
  const { c, repo, coord } = p;
  const j = await p.job(c[8]);
  const away = tmpDir("bm-away-");
  const bisect = (args, cwd = away) => runCli(["bisect", ...args], { url: coord.url, cwd });
  const found = await bisect([j, "--good", c[1].slice(0, 12), "--wait", "30"]);
  assert.equal(found.code, 0, found.err);
  assert.match(found.out.split("\n")[1], said(c[5], "Change 5"));
  // The tag is made after the push: the pool never saw it.
  repo.git("tag", "v0.9", c[2]);
  const tagged = await bisect([j, "--good", "v0.9", "--wait", "30", "--json"], repo.dir);
  assert.equal(tagged.code, 0, tagged.err);
  const v = JSON.parse(tagged.out);
  assert.deepEqual([v.verdict, v.exitCode, v.bisect.commits.length, v.bisect.commits[0].sha], ["passed", 0, 7, c[2]]);
  const no = await bisect([j, "--good", "v0.8"], repo.dir);
  assert.deepEqual([no.code, /v0\.8/.test(no.err)], [2, true], no.err);

  p.rule = (i) => (i === 4 ? "nobuild" : i < 4 ? "passed" : "failed");
  const listed = await bisect([j, "--good", c[1], "--wait", "30"]);
  assert.equal(listed.code, 1, listed.out + listed.err);
  assert.match(listed.out, /one of these 2 commits/);
  p.rule = () => "passed";
  const now = await bisect([j, "--good", c[1], "--wait", "30"]);
  assert.equal(now.code, 2);
  assert.match(now.out, /it passes now/);
  p.rule = () => "hang";
  const open = await bisect([j, "--good", c[1], "--wait", "0"]);
  assert.equal(open.code, 3, open.err);
  const id = /maison job (g-[0-9a-f]+) --wait \d+/.exec(open.out)[1];
  assert.equal((await runCli(["cancel", id], { url: coord.url, cwd: away })).code, 0);
  assert.equal((await runCli(["job", id], { url: coord.url, cwd: away })).code, 2, "cancelled");

  for (const [args, why] of [[[j, "--test", "a", "--command", "b"], /--test or --command, not both/], [[j, "--runs", "0"], /--runs/], [["x-1"], /not a job/], [["--good", c[1]], /what to test/]]) {
    const r = await bisect(args);
    assert.deepEqual([r.code, why.test(r.err)], [2, true], r.err);
  }
  await p.close();
});

test("maison bisect in a folder: its files as they are, with a test or a command", async () => {
  const p = await pool({ n: 4, files: { "package.json": JSON.stringify({ scripts: { test: "node --test" } }) }, rule: (i, job) => (i < 2 ? (job.command ? 0 : "passed") : job.command ? 1 : "failed") });
  const { c, repo, coord } = p;
  fs.writeFileSync(path.join(repo.dir, "new.txt"), "x");
  const run = (...args) => runCli(["bisect", ...args, "--good", "HEAD~3", "--os", "windows", "--repo", "game", "--wait", "30"], { url: coord.url, cwd: repo.dir });
  const byName = await run("--test", "Sack_ends_play");
  assert.equal(byName.code, 0, byName.out + byName.err);
  assert.match(byName.out.split("\n")[0], /: 4 commits from .* with your uncommitted changes \(failed\)/);
  assert.match(byName.out.split("\n")[1], said(c[2], "Change 2"));
  assert.equal(p.ran[0].job.type, "node", "worked out from the folder, as maison run does");
  p.ran.length = 0;
  const byCommand = await run("--command", "node check.mjs", "--type", "node", "--action", "test");
  assert.equal(byCommand.code, 0, byCommand.out + byCommand.err);
  assert.ok(p.ran.every((r) => r.job.command === "node check.mjs"));
  await p.close();
});

test("its page gets the commits, each with its state and its jobs", async () => {
  const p = await pool({ n: 6, rule: (i) => (i < 3 ? "passed" : "failed") });
  const g = await p.ask({ job: await p.job(p.c[6]), good: p.c[0] });
  await p.end(g.groupId);
  const v = await (await fetch(`${p.coord.url}/api/groups/${g.groupId}?page=1`)).json();
  assert.equal(v.page.kind, "bisect");
  assert.match(v.text.split("\n")[1], said(p.c[3], "Change 3"));
  assert.deepEqual([v.commits[3].state, v.commits[3].jobs.length, v.commits[3].subject], ["failed", 4, "Change 3"]);
  await p.close();
});

test("the page: what was found, and each commit with its state and a link to its run", { timeout: 60_000 * SLOW, skip: findBrowser() ? false : "no Chrome, Edge or Chromium on this machine" }, async (t) => {
  const p = await pool({ rule: (i) => (i === 12 ? "nobuild" : i < 14 ? "passed" : "failed") });
  const { c } = p;
  const b = await launchBrowser({ width: 1200, height: 900 });
  t.after(async () => (await b.close(), await p.close()));
  const shot = (n) => process.env.MAISON_TEST_SHOTS && b.screenshot(path.join(process.env.MAISON_TEST_SHOTS, `bisect-${n}.png`), { full: true });
  const text = () => b.eval(`document.querySelector("main").innerText`);
  const j = await p.job(c[24]);
  p.rule = ((was) => (i, ...x) => (i > 1 && i < 24 ? "hang" : was(i, ...x)))(p.rule);
  const g = await p.ask({ job: j, good: c[1] });
  await waitFor(() => p.ran.length >= 4, { what: "the first round" });
  await b.open(`${p.coord.url}/groups/${g.groupId}`);
  await waitFor(async () => /Looking for what broke Game\.PassRush\.Sack_ends_play/.test(await text()), { timeoutMs: 20_000 * SLOW, what: "the page" });
  assert.match(await text(), /23 commits on Windows, .* so far\./);
  assert.match(await text(), /Running/);
  await shot("running");
  await fetch(`${p.coord.url}/api/groups/${g.groupId}/cancel`, { method: "POST" });
  for (const r of p.ran.filter((x) => x.i > 1 && x.i < 24)) p.machines[r.on].send({ type: "job_done", jobId: r.job.jobId, durationMs: 5, status: "cancelled", exitCode: null, summary: { failures: [], errors: [], steps: [] } });

  p.rule = (i) => (i === 12 ? "nobuild" : i < 14 ? "passed" : "failed");
  const h = await p.ask({ job: j, good: c[1] });
  await p.end(h.groupId);
  await b.open(`${p.coord.url}/groups/${h.groupId}`);
  await waitFor(async () => /Found what broke/.test(await text()), { timeoutMs: 20_000 * SLOW, what: "the result" });
  const said = await text();
  assert.match(said, new RegExp(`Broken by ${short(c[14])} "Change 14"`));
  assert.match(said, new RegExp(`${short(c[14])}\\s+Change 14\\s+Failed, 4 runs`));
  assert.match(said, /Not needed/);
  assert.equal(await b.eval(`document.querySelectorAll(".pieces > a").length`), 24);
  assert.match(await b.eval(`[...document.querySelectorAll(".pieces > a")].find((a) => a.innerText.includes("Change 14")).getAttribute("href")`), /^\/jobs\/j-/);
  await shot("found");
  await b.open(`${p.coord.url}/jobs`);
  await waitFor(async () => /Which commit broke Game/.test(await text()), { timeoutMs: 20_000 * SLOW, what: "the list" });
  assert.match(await text(), /Found\n/);
  await shot("list");
});
