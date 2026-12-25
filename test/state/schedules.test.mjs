// Scheduled and triggered jobs. A schedule runs a job on the latest pushed snapshot or on a branch fetched from a
// trusted remote: at a cron time, when the branch gets a commit (polled), or when its webhook is called. A due run
// waits while the machines it needs are busy with other programs, in quiet hours, or (onlyWhenIdle) while someone
// uses them, gives up after deferMaxMin, and every outcome is kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseCron, nextCron, inQuietHours, ScheduleDef } from "@maison/shared";
import { parseQuser, quserIdleMin, readPresence } from "../../packages/worker/dist/presence.js";
import { ROOT, FakeWorker, cliPush, makeRepo, startCoordinator, tmpDir, waitFor, rmQuiet, runCli, CLI } from "../helpers.mjs";

const at = (s) => new Date(s).getTime(); // local time, as cron reads it

const cli = (url, ...args) => runCli(args, { url });
const put = (url, name, body, headers = {}) => fetch(`${url}/api/schedules/${name}`, { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const runsOf = async (url, name) => (await (await fetch(`${url}/api/schedules/${name}/runs`)).json()).runs;

test("cron, quiet hours and Windows' idle time are read right", () => {
  assert.equal(nextCron("0 2 * * *", at("2026-12-16T01:59:30")), at("2026-12-16T02:00:00"));
  assert.equal(nextCron("@nightly", at("2026-12-16T02:00:00")), at("2026-12-17T02:00:00"));
  assert.equal(nextCron("*/15 9-17 * * 1-5", at("2026-12-18T17:50:00")), at("2026-12-21T09:00:00"), "Friday evening -> Monday 09:00");
  assert.equal(nextCron("0 0 1 * 7", at("2026-12-16T00:00:00")), at("2026-12-20T00:00:00"), "day of month or Sunday (7 = 0), as cron does");
  assert.throws(() => parseCron("61 * * * *"), /minute "61" is outside 0-59/);
  assert.throws(() => parseCron("* * *"), /5 fields/);
  assert.deepEqual(inQuietHours("22:00-07:00", at("2026-12-16T23:30:00")), { quiet: true, until: at("2026-12-17T07:00:00") });
  assert.equal(inQuietHours("22:00-07:00", at("2026-12-16T12:00:00")).quiet, false);
  assert.equal(inQuietHours("08:00-18:00", at("2026-12-16T08:00:00")).quiet, true);
  assert.equal(quserIdleMin("."), 0);
  assert.equal(quserIdleMin("1:05"), 65);
  assert.equal(quserIdleMin("2+03:04"), 2 * 1440 + 184);
  const q = " USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME\n>owner                 console             1  Active      1:05  12/16/2026 9:00 AM\n other                                     2  Disc        none  12/16/2026 9:00 AM\n";
  assert.deepEqual(parseQuser(q), { idleSec: 65 * 60, source: "quser" });
  assert.equal(parseQuser(" USERNAME  SESSIONNAME  ID  STATE  IDLE TIME  LOGON TIME\n bob  2  Disc  none  1/1/2026\n").source, "quser: nobody signed in");
  assert.equal(ScheduleDef.safeParse({ name: "x", when: {}, source: { repo: "r" }, job: { type: "shell", action: "run" } }).success, false, "say when");
});

test("someone at a Windows machine: nobody only when quser says so, not when it is missing or refused", { skip: process.platform === "win32" && "a stand-in for quser" }, async (t) => {
  const bin = tmpDir("bm-quser-");
  const was = process.env.PATH;
  t.after(() => ((process.env.PATH = was), rmQuiet(bin)));
  const quser = (script) => fs.writeFileSync(path.join(bin, "quser"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  process.env.PATH = bin;
  assert.equal(await readPresence("win32"), undefined, "Windows Home has no quser");
  quser('echo "No User exists for *" >&2; exit 1');
  assert.equal((await readPresence("win32")).source, "quser: nobody signed in");
  quser('echo "Error 0x00000005 enumerating sessionnames" >&2; echo "Error [5]:Access is denied." >&2; exit 1');
  assert.equal(await readPresence("win32"), undefined);
});

test("a nightly schedule runs on the latest push, waits while its machine is busy or in use, and keeps every outcome", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "box", { runMs: 20 });
  try {
    await w.connect();
    const repo = makeRepo({ "README.md": "v1\n" });
    const pushed = await cliPush(co.url, repo.dir, "--repo", "app");
    const sch = co.c.schedules;
    let now = at("2026-12-16T01:00:00");
    sch.now = () => now;
    // Nothing pushed under that name: refused when it runs, recorded as an error.
    const job = { type: "shell", action: "run", command: "npm test" };
    let r = await put(co.url, "nightly", { when: { cron: "0 2 * * *" }, source: { repo: "app" }, job, rules: { onlyWhenIdle: 30, deferMaxMin: 120 } });
    assert.equal(r.status, 200, await r.clone().text());
    const view = await r.json();
    assert.equal(view.nextAt, new Date(at("2026-12-16T02:00:00")).toISOString());
    assert.equal(view.createdBy, "anyone (auth is off) (open)");

    // 02:00: due. Its machine is busy with another program: deferred, naming it.
    w.heartbeat({ busy: { cpu: "CPU 90% busy with other programs (average over 60 s): game.exe (pid 9, 90%)" } });
    await waitFor(() => co.c.workers.get("box").busy);
    now = at("2026-12-16T02:00:10");
    await sch.tick();
    let runs = await runsOf(co.url, "nightly");
    assert.equal(runs.length, 1);
    assert.equal(runs[0].outcome, "deferred");
    assert.match(runs[0].reason, /box CPU 90% busy with other programs.*game\.exe/);
    // Calm, but someone used it 5 minutes ago and it waits for 30: still deferred, the same row with the new reason.
    w.heartbeat({ presence: { idleSec: 300, source: "test" } });
    await waitFor(() => !co.c.workers.get("box").busy && co.c.workers.get("box").presence);
    now = at("2026-12-16T02:05:00");
    await sch.tick();
    runs = await runsOf(co.url, "nightly");
    assert.equal(runs.length, 1, JSON.stringify(runs));
    assert.match(runs[0].reason, /box in use \(last input 5 min ago, waiting for 30 min\)/);
    const list = (await (await fetch(`${co.url}/api/schedules`)).json()).schedules;
    assert.match(list[0].pending.waiting, /in use/);
    // Nobody for 40 minutes: it runs, on the pushed snapshot, and says what it waited for.
    w.heartbeat({ presence: { idleSec: 2400, source: "test" } });
    await waitFor(() => co.c.workers.get("box").presence.idleSec === 2400);
    now = at("2026-12-16T02:40:00");
    await sch.tick();
    runs = await runsOf(co.url, "nightly");
    assert.equal(runs.length, 1);
    assert.equal(runs[0].outcome, "submitted");
    assert.equal(runs[0].sha, pushed.head ?? repo.head());
    assert.match(runs[0].reason, /^waited: box in use/);
    assert.ok(runs[0].jobId);
    await waitFor(async () => (await runsOf(co.url, "nightly"))[0].result === "passed", { what: "the scheduled job passed" });
    assert.equal(co.c.getJob(runs[0].jobId).command, "npm test");
    // Not again the same night: the next is tomorrow 02:00.
    await sch.tick();
    assert.equal((await runsOf(co.url, "nightly")).length, 1);

    // The next night the machine stays busy past deferMaxMin: skipped, with why.
    w.heartbeat({ busy: { gpu: "GPU 100% busy with other programs (average over 60 s)" }, presence: { idleSec: 9999, source: "test" } });
    await waitFor(() => co.c.workers.get("box").busy);
    now = at("2026-12-17T02:00:30");
    await sch.tick();
    now = at("2026-12-17T04:01:00");
    await sch.tick();
    runs = await runsOf(co.url, "nightly");
    assert.equal(runs.length, 2);
    assert.equal(runs[0].outcome, "skipped");
    assert.match(runs[0].reason, /^still waiting after 120 min: box GPU 100% busy/);

    // Quiet hours (the schedule's own) keep a manual run waiting too; the digest sums up the day.
    w.heartbeat({ presence: { idleSec: 9999, source: "test" } });
    await waitFor(() => !co.c.workers.get("box").busy);
    r = await put(co.url, "nightly", { when: { cron: "0 2 * * *" }, source: { repo: "app" }, job, rules: { quietHours: "08:00-18:00" } });
    assert.equal(r.status, 200);
    now = at("2026-12-17T09:00:00");
    const fired = await (await fetch(`${co.url}/api/schedules/nightly/run`, { method: "POST" })).json();
    assert.equal(fired.outcome, "deferred");
    assert.match(fired.reason, /quiet hours 08:00-18:00 \(until 18:00\)/);
    assert.match(fired.cause, /^run by anyone/);
    const digest = (await (await fetch(`${co.url}/api/schedules/digest`)).json()).digest;
    // Failures first, with what failed; then the rest.
    // (The first night's run is more than 24 h before 09:00 the next day.)
    assert.match(digest, /^Scheduled runs in the last 24 h: 0 ran, 0 passed, 1 FAILED or not run, 1 still going or waiting\.\n/);
    assert.match(digest, /^! nightly at 04:01: skipped: still waiting after 120 min: box GPU 100% busy/m);
    assert.match(digest, /^- nightly: deferred: quiet hours 08:00-18:00/m);
    // A failed run leads the digest with its verdict and first failure.
    const fail = new FakeWorker(co.url, "box2", { onJob: (j, fw) => { fw.send({ type: "job_started", jobId: j.jobId }); fw.send({ type: "job_done", jobId: j.jobId, status: "failed", exitCode: 1, durationMs: 5, summary: { failures: [{ name: "adds numbers", location: "test/a.test.js:3" }], errors: [], steps: [] } }); } });
    await fail.connect();
    await w.close();
    r = await put(co.url, "red", { when: { webhook: true }, source: { repo: "app" }, job });
    assert.equal(r.status, 200);
    now = at("2026-12-17T19:00:00");
    const red = await (await fetch(`${co.url}/api/schedules/red/run`, { method: "POST" })).json();
    assert.equal(red.outcome, "submitted", JSON.stringify(red));
    await waitFor(async () => (await runsOf(co.url, "red"))[0].result === "failed", { what: "the red run failed" });
    // The dashboard shows the same reason under the run (review item 5).
    assert.equal((await runsOf(co.url, "red"))[0].why, "failed on box2; first failure: adds numbers (test/a.test.js:3)");
    const d2 = (await (await fetch(`${co.url}/api/schedules/digest`)).json()).digest;
    assert.match(d2, /^! red at 19:00: failed \(j-[0-9a-f]+ on [0-9a-f]{7}\): failed on box2; first failure: adds numbers \(test\/a\.test\.js:3\)$/m, d2);
    await fail.close();
  } finally {
    await w.close();
    await co.close();
  }
});

test("an all-OS schedule waits for every OS it runs on; a schedule on a remote branch runs once per commit, only from a trusted repository", async () => {
  const co = await startCoordinator({ core: { sandbox: { untrustedRepos: "sandbox", trustedRepos: ["lib"] } } });
  const lin = new FakeWorker(co.url, "lin", { runMs: 20 });
  const win = new FakeWorker(co.url, "win", { runMs: 20, info: { os: { family: "windows", version: "test", arch: "x64" } } });
  const remote = makeRepo({ "a.txt": "1\n" });
  try {
    await lin.connect();
    await win.connect();
    const sch = co.c.schedules;
    // Untrusted repositories are never fetched or run by a schedule.
    let r = await put(co.url, "watch", { when: { pollMin: 5 }, source: { url: remote.dir, repo: "other" }, job: { type: "shell", action: "run", command: "make", allOs: true } });
    assert.equal(r.status, 403);
    assert.match((await r.json()).error, /repository other isn't among the trusted ones/);
    r = await put(co.url, "watch", { when: { pollMin: 5, webhook: true }, source: { url: remote.dir, repo: "lib" }, job: { type: "shell", action: "run", command: "make", allOs: true } });
    assert.equal(r.status, 200, await r.clone().text());

    // The first poll sees the branch: it runs. Windows is busy, so the run waits, naming that OS only.
    win.heartbeat({ busy: { cpu: "CPU 80% busy with other programs (average over 60 s)" } });
    await waitFor(() => co.c.workers.get("win").busy);
    let now = Date.now();
    sch.now = () => now;
    await sch.tick();
    let runs = await runsOf(co.url, "watch");
    assert.equal(runs[0].outcome, "deferred", JSON.stringify(runs));
    assert.equal(runs[0].reason, "windows: win CPU 80% busy with other programs (average over 60 s)");
    win.heartbeat({});
    await waitFor(() => !co.c.workers.get("win").busy);
    await sch.tick();
    runs = await runsOf(co.url, "watch");
    assert.equal(runs.length, 1);
    assert.equal(runs[0].outcome, "submitted");
    assert.equal(runs[0].sha, remote.head());
    assert.ok(runs[0].groupId, "an all-OS run is a group");
    await waitFor(async () => (await runsOf(co.url, "watch"))[0].result === "passed", { what: "both OSes passed" });

    // No new commit: the next poll and the webhook run nothing.
    now += 6 * 60_000;
    await sch.tick();
    assert.equal((await runsOf(co.url, "watch")).length, 1);
    const hook = await (await fetch(`${co.url}/api/schedules/watch/hook`, { method: "POST" })).json();
    assert.match(hook.waiting, /^no new commit on main/);
    // A commit, then the webhook: it runs at once, on the new commit.
    remote.git("commit", "-q", "--allow-empty", "-m", "two");
    const fired = await (await fetch(`${co.url}/api/schedules/watch/hook`, { method: "POST" })).json();
    assert.equal(fired.outcome, "submitted", JSON.stringify(fired));
    assert.equal(fired.cause, "webhook");
    assert.equal(fired.sha, remote.head());
    // A poll after that sees nothing new.
    now += 6 * 60_000;
    await sch.tick();
    assert.equal((await runsOf(co.url, "watch")).length, 2);
  } finally {
    await lin.close();
    await win.close();
    await co.close();
    rmQuiet(remote.dir);
  }
});

test("schedules go through the key check: reading needs read, adding needs settings, running needs submit; the CLI adds and lists them", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  try {
    const owner = { authorization: "Bearer client-secret" };
    const mk = async (scopes) => (await (await fetch(`${co.url}/api/keys`, { method: "POST", headers: { ...owner, "content-type": "application/json" }, body: JSON.stringify({ name: scopes, scopes }) })).json()).key;
    const reader = { authorization: `Bearer ${await mk("read")}` };
    const submitter = { authorization: `Bearer ${await mk("submit")}` };
    const def = { when: { cron: "@nightly" }, source: { repo: "app" }, job: { type: "shell", action: "run", command: "true" } };
    assert.equal((await fetch(`${co.url}/api/schedules`)).status, 401);
    assert.equal((await put(co.url, "n", def, reader)).status, 403);
    assert.equal((await put(co.url, "n", def, submitter)).status, 403);
    assert.equal((await put(co.url, "n", def, owner)).status, 200);
    assert.equal((await fetch(`${co.url}/api/schedules`, { headers: reader })).status, 200);
    assert.equal((await fetch(`${co.url}/api/schedules/n/run`, { method: "POST", headers: reader })).status, 403);
    const ran = await fetch(`${co.url}/api/schedules/n/run`, { method: "POST", headers: submitter });
    assert.equal(ran.status, 200);
    assert.match((await ran.json()).reason, /no snapshot of app on the coordinator: push it once/);
    assert.equal((await fetch(`${co.url}/api/schedules/n`, { method: "DELETE", headers: submitter })).status, 403);
    // A bad cron is refused with what is wrong.
    const bad = await put(co.url, "n2", { ...def, when: { cron: "0 25 * * *" } }, owner);
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /hour "25" is outside 0-23/);
  } finally {
    await co.close();
  }
  // The CLI (auth off).
  const open = await startCoordinator();
  try {
    let r = await cli(open.url, "schedule", "add", "tests", "--cron", "30 1 * * *", "--repo", "app", "--command", "npm test", "--all-os", "--idle", "20", "--quiet", "08:00-18:00");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^tests saved: cron 30 1 \* \* \*; on latest push of app; next /);
    r = await cli(open.url, "schedule");
    assert.match(r.out, /^tests: cron 30 1 \* \* \*; on latest push of app; next /);
    r = await cli(open.url, "schedule", "show", "tests");
    assert.match(r.out, /runs: shell run: npm test on every OS/);
    assert.match(r.out, /rules: quiet 08:00-18:00; only when idle 20 min; gives up after 360 min/);
    r = await cli(open.url, "schedule", "add", "bad", "--repo", "app", "--command", "x");
    assert.notEqual(r.code, 0);
    assert.match(r.err, /say when: cron, pollMin or webhook/);
    r = await cli(open.url, "schedule", "rm", "tests");
    assert.match(r.out, /tests removed/);
  } finally {
    await open.close();
  }
});

test("maison schedule runs prints columns under a header", async () => {
  const { runsTable } = await import("../../packages/shared/dist/report.js");
  const t = runsTable(
    [
      { at: "A", cause: "cron", outcome: "ran", result: "passed", jobId: "j-1", sha: "abcdef1234" },
      { at: "B", cause: "webhook push", outcome: "skipped", reason: "quiet hours" },
    ],
    (iso) => `t${iso}`,
  );
  assert.equal(
    t,
    ["WHEN  CAUSE         OUTCOME     JOB  COMMIT   WHY", "tA    cron          ran passed  j-1  abcdef1", "tB    webhook push  skipped     -    -        quiet hours"].join("\n"),
  );
});

test("an address that looks like a git option is an address, for the coordinator and for a worker", async () => {
  const { ensureSource } = await import("../../packages/worker/dist/git.js");
  const co = await startCoordinator();
  const dir = tmpDir("bm-gitopt-");
  try {
    const ran = path.join(dir, "ran");
    const url = `--upload-pack=touch '${ran.replaceAll("\\", "/")}'; :`;
    await assert.rejects(co.c.schedules.remoteHead({ name: "x", when: { pollMin: 1 }, source: { repo: "r", url }, job: {} }), /git ls-remote/);
    await assert.rejects(ensureSource(path.join(dir, "repos"), "r", { kind: "git", url, ref: "refs/heads/main" }, { baseUrl: co.url }, () => {}), /git fetch failed/);
    assert.ok(!fs.existsSync(ran), "the command in it ran");
  } finally {
    await co.close();
    rmQuiet(dir);
  }
});

test("a git server that accepts the connection and never answers holds up its own schedule only, and is named", async () => {
  const open = [];
  const srv = net.createServer((s) => (open.push(s), s.on("error", () => {})));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const co = await startCoordinator({ core: { sandbox: { trustedRepos: ["r"] } } });
  try {
    const s = co.c.schedules;
    s.remoteMs = 500;
    s.put({ name: "a-poll", source: { url: `http://127.0.0.1:${srv.address().port}/r.git`, repo: "r" }, when: { pollMin: 5 }, job: { type: "shell", action: "run", command: "x" } }, "me", true);
    s.put({ name: "nightly", source: { repo: "other" }, when: { cron: "* * * * *" }, job: { type: "shell", action: "run", command: "x" } }, "me", true);
    const now = Date.now();
    s.now = () => now + 3600_000;
    await s.tick();
    assert.match(s.runs("a-poll")[0].reason, /no answer within 0\.5 s/);
    assert.equal(s.runs("nightly").length, 1, "the next one had its turn");
  } finally {
    for (const c of open) c.destroy();
    srv.close();
    await co.close();
  }
});
