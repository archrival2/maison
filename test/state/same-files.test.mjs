// maison run --all-os --same GLOB: the run passes only when every system wrote the same files. The machines send their
// files' hashes with the result, the coordinator compares them, and the group's one verdict says what it found.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { compareSame, formatGroup, jobResult } from "../../packages/shared/dist/index.js";
import { hashFiles, noteFiles } from "../../packages/worker/dist/artifacts.js";
import { cliPush, FakeWorker, makeRepo, rmQuiet, runCli, startCoordinator, startRealWorker, tmpDir, waitFor } from "../helpers.mjs";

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
  assert.match(formatGroup({ ...group({ linux: [], macos: [] }), same: { state: "failed", head: "h:", lines: ["a: b"] } }), /\nh:\n  - a: b\n/, "a short line is shown too");
  assert.match(formatGroup(group({ linux: [], macos: [] })), /^error: game shell\/run: no file matches tests\/golden\/\*\.txt on any system\n/);
  assert.match(formatGroup(group({ linux: [f("a")], macos: [f("a")] })), /^passed: game shell\/run on linux, macos\n[^]*\nsame files on linux, macos: 1 file matches/);
  assert.match(formatGroup(group({ linux: "failed", macos: [f("a")] })), /^failed: [^]*\nfiles not compared: linux failed\n/);
  const long = (sha) => Array.from({ length: 300 }, (_, i) => f(`${"deep/".repeat(12)}${i}`, sha));
  const big = formatGroup(group({ linux: long("1"), windows: long("2") }));
  assert.ok(big.length <= 2000, `${big.length} characters`);
  assert.match(big, /300 of 300:\n  - tests\/golden\/deep/);
  assert.match(big, /\(\+\d+ more\)/);
  const globs = Array.from({ length: 20 }, (_, i) => `${"folder/".repeat(30)}${i}`);
  const s = systems({ linux: [f("a", "1")], windows: [f("a", "2")] });
  assert.match(formatGroup({ ...group({ linux: [], macos: [] }), same: compareSame(globs, s, []) }), /a\.txt: different on linux, windows/, "long patterns don't push the files out");
  const data = jobResult({ groupId: "g-1", done: true, verdict: "failed", jobs: [{ jobId: "j-1", status: "passed" }], same: compareSame(G, s, []) });
  assert.match(data.error, /^files that differ .*\ntests\/golden\/a\.txt: different on linux, windows$/);
});

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

test("a machine hashes what matches, says which files the run left alone, and how a file reads with \\n line ends", async (t) => {
  const dir = tmpDir("bm-same-");
  t.after(() => rmQuiet(dir));
  const write = (name, text) => (fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }), fs.writeFileSync(path.join(dir, name), text));
  const past = new Date(Date.now() - 60_000);
  for (const n of ["out/left.txt", "out/again.txt", "out/kept.txt"]) write(n, "one\n"), fs.utimesSync(path.join(dir, n), past, past);
  const roots = [{ dir, prefix: "" }];
  const before = noteFiles(roots, ["out/**"]);
  write("out/again.txt", "one\n"); // the same bytes, written by the run
  write("out/kept.txt", "two\n"), fs.utimesSync(path.join(dir, "out/kept.txt"), past, past); // copied over, with its source's time kept
  write("out/deep/new.txt", "a\r\nb\rc\r\n");
  // The \r is the last byte of one read, the \n the first of the next; and a file that ends in a lone \r.
  const big = "x".repeat(1024 * 1024 - 1);
  write("out/cut.txt", `${big}\r\ny\r`);
  write("other.txt", "no");
  if (process.platform !== "win32") fs.symlinkSync(path.join(dir, "other.txt"), path.join(dir, "out", "link.txt"));
  const { files, over } = await hashFiles(roots, ["out/**"], before);
  assert.equal(over, undefined);
  assert.deepEqual(files.map((x) => ({ ...x, size: undefined })), [
    { path: "out/again.txt", size: undefined, sha256: sha("one\n") },
    { path: "out/cut.txt", size: undefined, sha256: sha(`${big}\r\ny\r`), lf: sha(`${big}\ny\r`) },
    { path: "out/deep/new.txt", size: undefined, sha256: sha("a\r\nb\rc\r\n"), lf: sha("a\nb\rc\n") },
    { path: "out/kept.txt", size: undefined, sha256: sha("two\n") },
    { path: "out/left.txt", size: undefined, sha256: sha("one\n"), old: true },
  ]);
  for (let i = 0; i < 1001; i++) write(`many/${i}`, "");
  assert.deepEqual(await hashFiles(roots, ["many/*"], new Map()), { files: [], over: 1001 });
  // A folder it won't read (a link in the place of the results folder): not "nothing there".
  fs.symlinkSync(path.join(dir, "out"), path.join(dir, "link"), "junction");
  await assert.rejects(hashFiles([{ dir: path.join(dir, "link"), prefix: "results/" }], ["**"], new Map()), /could not be read to compare/);
});

const post = async (url, body) => (await fetch(`${url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
const get = async (url, p) => (await fetch(url + p)).json();
const shell = [{ type: "shell", versions: ["sh"], actions: ["run"], tools: {} }];
/** A machine of this OS whose job passes and reports `files` (undefined: an older Maison), once `until` lets it. */
const machine = (co, os, files, until = Promise.resolve(), capabilities = shell) =>
  new FakeWorker(co.url, `${os}-w`, {
    features: ["artifacts", "jobAck"],
    info: { os: { family: os, version: "t", arch: "x64" }, capabilities },
    onJob: async (job, w) => {
      w.running.add(job.jobId);
      w.send({ type: "job_started", jobId: job.jobId });
      await until;
      w.running.delete(job.jobId);
      const same = typeof files === "function" ? files(job) : files;
      w.send({ type: "job_done", jobId: job.jobId, status: "passed", exitCode: 0, durationMs: 5, summary: { failures: [], errors: [], steps: [], ...(same ? { same: { files: same } } : {}) } });
    },
  });
const run = { type: "shell", action: "run", command: "make", allOs: true, same: G };

test("the run's verdict is the comparison's, everywhere it is shown, and doesn't change when machines come and go", async (t) => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const all = [];
  t.after(async () => { for (const w of all) w.close?.(); await co.close(); rmQuiet(repo.dir); });
  const on = async (...ws) => { all.push(...ws); for (const w of ws) await w.connect(); };
  const { bundleId } = await cliPush(co.url, repo.dir, "--repo", "game");
  let mac = [f("a", "1")];
  let go;
  let wait = Promise.resolve();
  await on(machine(co, "linux", () => [f("a", "1")]), machine(co, "macos", () => mac, { then: (r) => wait.then(r) }));
  const done = async (body = run) => get(co.url, `/api/groups/${(await post(co.url, { ...body, bundleId })).groupId}?wait=20`);

  assert.match((await post(co.url, { ...run, allOs: undefined, bundleId })).error, /same compares the systems of an all-OS run: add allOs \(--all-os\)/);

  const ok = await done({ ...run, artifacts: ["log.txt"] });
  assert.equal(ok.verdict, "passed");
  assert.match(ok.text, /\nsame files on linux, macos: 1 file matches/);
  assert.deepEqual(ok.jobs[0].artifacts.globs, ["log.txt", ...G], "the files are kept as well");

  mac = [f("a", "2")];
  wait = new Promise((r) => (go = r));
  const { groupId } = await post(co.url, { ...run, bundleId });
  await waitFor(async () => (await get(co.url, `/api/groups/${groupId}`)).jobs.some((j) => j.status === "passed"));
  const half = await get(co.url, `/api/groups/${groupId}`);
  assert.equal(half.verdict, "running");
  assert.equal(half.same, undefined);
  go();
  const bad = await get(co.url, `/api/groups/${groupId}?wait=20`);
  assert.equal(bad.verdict, "failed");
  assert.match(bad.text, /^failed: game .* wrote different files\n/);
  const failed = (await get(co.url, "/api/entries?state=failed")).entries;
  assert.deepEqual(failed.map((e) => [e.id, e.state]), [[groupId, "failed"]]);
  assert.deepEqual(failed[0].error, { text: "files that differ (tests/golden/*.txt), 1 of 1:", detail: "tests/golden/a.txt: different on linux, macos" });

  // A schedule's run is as good as its files are the same.
  await fetch(`${co.url}/api/schedules/golden`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ when: { webhook: true }, source: { repo: "game" }, job: run }) });
  await fetch(`${co.url}/api/schedules/golden/run`, { method: "POST" });
  await waitFor(async () => (await get(co.url, "/api/schedules/golden/runs")).runs[0]?.result === "failed", { what: "the schedule's failed run" });

  // Windows joins after the run: what passed on the two systems there were stays passed. Then it can't run the job.
  mac = [f("a", "1")];
  const win = machine(co, "windows", undefined);
  await on(win);
  assert.equal((await get(co.url, `/api/groups/${ok.groupId}`)).verdict, "passed");
  assert.equal((await get(co.url, `/api/groups/${ok.groupId}`)).notRun, undefined);
  const older = await done();
  assert.equal(older.verdict, "error");
  assert.match(older.text, /^error: [^\n]*: windows-w runs an older Maison that can't compare files: update it\n/);
  await win.close();
  await on(machine(co, "windows", undefined, undefined, []));
  const left = await done();
  assert.equal(left.verdict, "error");
  assert.match(left.text, /same on linux and macos; not compared on windows, where no machine could run it/);
  await on(machine(co, "windows", [f("a", "1")]));
  assert.equal((await get(co.url, `/api/groups/${left.groupId}`)).verdict, "error", "it wasn't there for that run");
});

test("maison run --all-os --same: a real machine's files against another system's, in the exit code and the text", { timeout: 180_000 }, async (t) => {
  const co = await startCoordinator();
  const repo = makeRepo({ "w.js": "const fs=require('fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/a.txt',process.argv[2]);fs.writeFileSync('out/a.log','x')", "out/sent.txt": "sent\n" });
  const mine = { win32: "windows", darwin: "macos" }[process.platform] ?? "linux";
  const other = mine === "linux" ? "windows" : "linux";
  let files;
  const w = startRealWorker(co.url);
  const fake = machine(co, other, () => files);
  t.after(async () => { fake.close?.(); await w.stop(); await co.close(); rmQuiet(repo.dir); });
  await fake.connect();
  await waitFor(() => co.c.workers.get("real-worker")?.status === "online", { timeoutMs: 60_000, what: "the worker" });
  const same = (...args) => runCli(["run", "--type", "shell", "--all-os", "--wait", "50", ...args], { url: co.url, cwd: repo.dir });
  files = [{ path: "out/a.txt", size: 2, sha256: sha("hi") }];
  const ok = await same("--command", "node w.js hi", "--same", "out/*.txt", "--same", "out/*.log,none/*");
  assert.equal(ok.code, 1, ok.out); // the .log is on one of them only
  assert.match(ok.out, new RegExp(`out/a\\.log: not on ${other}`));
  const passed = await same("--command", "node w.js hi", "--same", "out/*.txt");
  assert.equal(passed.code, 0, passed.out);
  assert.match(passed.out, /same files on [a-z]+, [a-z]+: 1 file matches out\/\*\.txt; 1 that this run didn't write left out/);
  const bad = await same("--command", "node w.js ho", "--same", "out/*.txt");
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /out\/a\.txt: different on [a-z]+, [a-z]+\n/);
  files = [];
  const none = await same("--command", "node w.js hi", "--same", "nothing/*");
  assert.equal(none.code, 2, none.out);
  assert.match(none.out, /no file matches nothing\/\* on any system/);
  const alone = await runCli(["run", "--type", "shell", "--command", "true", "--same", "out/*"], { url: co.url, cwd: repo.dir, merge: true });
  assert.equal(alone.code, 2);
  assert.match(alone.out, /--same compares the systems of an all-OS run: add --all-os/);
  const add = await runCli(["schedule", "add", "g", "--webhook", "--repo", "game", "--command", "make", "--all-os", "--same", "out/*.txt"], { url: co.url });
  assert.equal(add.code, 0, add.out);
  assert.deepEqual((await get(co.url, "/api/schedules/g")).job.same, ["out/*.txt"]);

  // A coordinator from before --same leaves out what it doesn't know: that must not read as "the same".
  const old = http.createServer(async (req, res) => {
    const parts = [];
    for await (const b of req) parts.push(b);
    let body = Buffer.concat(parts);
    if (/^\/api\/(jobs|schedules\/\w+)$/.test(req.url) && body.length) body = Buffer.from(JSON.stringify(JSON.parse(body), (k, v) => (k === "same" ? undefined : v)));
    const { host, "content-length": _, "transfer-encoding": __, connection, ...headers } = req.headers;
    const r = await fetch(co.url + req.url, { method: req.method, headers, ...(body.length ? { body } : {}) });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "text/plain" }).end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((r) => old.listen(0, "127.0.0.1", r));
  t.after(() => old.close());
  const url = `http://127.0.0.1:${old.address().port}`;
  const said = /the coordinator runs an older Maison that can't compare files: update it/;
  for (const args of [["run", "--type", "shell", "--all-os", "--wait", "50", "--command", "node w.js hi", "--same", "out/*.txt"], ["schedule", "add", "h", "--webhook", "--repo", "game", "--command", "make", "--all-os", "--same", "out/*.txt"]]) {
    const r = await runCli(args, { url, cwd: repo.dir, merge: true });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, said);
  }
});
