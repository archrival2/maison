// maison doctor checks this machine's setup and the pool's health and says what to fix, problems first, and
// changes nothing. The machine is a data folder made here, with a fake service manager; the pool is a coordinator in
// this process.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { lintText } from "../../scripts/lint-prose.mjs";
import { FakeWorker, ROOT, rmQuiet, shellJob, startCoordinator, tmpDir, waitFor } from "../helpers.mjs";

const home = tmpDir("bm-doctor-cli-");
process.env.MAISON_HOME = home; // this CLI's own config: none, so nothing of the real pool's is used
delete process.env.MAISON_TOKEN;
delete process.env.MAISON_TOKEN_FILE;
const { erroringWorkers, machineChecks, poolChecks, doctorText } = await import("../../packages/cli/dist/doctor.js");

/** A Linux service manager that says every unit is inactive. */
const io = (home) => ({ probe: { platform: "linux" }, home, run: () => ({ status: 3, stdout: "inactive\n", stderr: "" }), say: () => {}, out: () => {}, env: {} });

/** What a check says in the terminal, without the setup page's words for it. */
const said = ({ plain: _, ...c }) => c;
/** Every problem has words for the setup page, which has no commands and says pool and machine. */
function plainWords(checks, data) {
  const bad = checks.filter((c) => c.status !== "ok");
  assert.ok(bad.length);
  for (const c of bad) {
    assert.ok(c.plain, c.what);
    const text = `${c.plain.what} ${c.plain.fix ?? ""}`.replaceAll(data, "FOLDER").replace(/FOLDER[^ ]*[^ .]/g, "FILE");
    assert.deepEqual(lintText(text).errors, [], text);
    assert.doesNotMatch(text, /coordinator|worker\b|maison [a-z]/, "no terminal words");
  }
}

/** Every file under `dir` with its size and content hash, to show nothing changed. */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.statSync(p).size + ":" + fs.readFileSync(p).subarray(0, 4096).toString("base64");
    }
  };
  walk(dir);
  return out;
}

test("maison doctor on a machine: a broken config, a stopped service and an old huge log, each with what to do; nothing changes", async () => {
  const dir = tmpDir("bm-doctor-");
  try {
    const data = path.join(dir, "data");
    fs.mkdirSync(path.join(data, "config"), { recursive: true });
    fs.mkdirSync(path.join(data, "logs"), { recursive: true });
    fs.writeFileSync(path.join(data, "config", "worker.json"), '{ "workerId": "pc-1", ');
    fs.writeFileSync(path.join(data, "config", "coordinator.json"), JSON.stringify({ schemaVersion: 999, port: 7878 }));
    fs.writeFileSync(path.join(data, "logs", "worker.log"), "fine\n");
    fs.truncateSync(path.join(data, "logs", "worker.log"), 0);
    const old = path.join(data, "logs", "old-thing.log");
    fs.writeFileSync(old, "");
    fs.truncateSync(old, 60 * 1024 * 1024);
    const units = path.join(dir, "home", ".config", "systemd", "user");
    fs.mkdirSync(units, { recursive: true });
    fs.writeFileSync(path.join(units, "maison-worker.service"), "[Service]\n");
    const before = snapshot(dir);

    const checks = await machineChecks(io(path.join(dir, "home")), data);
    const find = (re) => checks.find((c) => re.test(c.what));
    assert.equal(find(/worker\.json/).status, "fail");
    assert.match(find(/worker\.json/).what, /worker\.json isn't valid JSON/);
    assert.match(find(/worker\.json/).fix, /restore the copy beside it/);
    assert.match(find(/coordinator\.json/).what, /is from a newer Maison \(schemaVersion 999; this one reads up to \d+\)/);
    assert.deepEqual(said(find(/the worker service/)), { area: "machine", status: "fail", what: "the worker service (maison-worker.service) isn't running: inactive", fix: `start it with maison setup service --role worker --start, and read ${path.join(data, "logs", "worker.log")} if it stops again` });
    assert.deepEqual(said(find(/the coordinator service/)), { area: "machine", status: "fail", what: "the coordinator service isn't installed", fix: "maison setup service --role coordinator --start" });
    assert.equal(find(/old-thing\.log/).status, "warn");
    assert.match(find(/old-thing\.log/).what, /is 60 MB, more than Maison keeps of any log/);
    assert.equal(find(/^Node /).status, "ok");
    assert.ok(find(/data folder's disk/), "free space is checked");

    plainWords(checks, data);
    assert.deepEqual(find(/the worker service/).plain, { what: "Maison isn't running.", fix: "Choose Repair." });

    const text = doctorText(checks);
    assert.match(text, /^4 problems to fix, 1 to check\.\n\nproblem  /);
    assert.ok(text.indexOf("problem") < text.indexOf("check  ") && text.indexOf("check  ") < text.indexOf("ok     "), "problems first, then checks, then what is fine");
    assert.match(text, /\n {9}fix: maison setup service --role coordinator --start\n/);
    assert.deepEqual(snapshot(dir), before, "doctor changed nothing");
  } finally {
    rmQuiet(dir);
  }
});

test("maison doctor on a machine that isn't set up says to run maison setup", async () => {
  const dir = tmpDir("bm-doctor-");
  try {
    const checks = await machineChecks(io(dir), path.join(dir, "nothing-here"));
    assert.deepEqual(
      checks.filter((c) => c.status !== "ok").map(said),
      [{ area: "machine", status: "warn", what: `this machine isn't set up: there is no data folder at ${path.join(dir, "nothing-here")}`, fix: "run maison setup" }],
    );
    plainWords(checks, dir);
  } finally {
    rmQuiet(dir);
  }
});

test("maison doctor looks in the folder that setup was given, without --data", () => {
  const dir = tmpDir("bm-doctor-");
  try {
    const data = path.join(dir, "Other Disk");
    fs.mkdirSync(path.join(data, "config"), { recursive: true });
    fs.writeFileSync(path.join(data, "config", "worker.json"), "{}");
    fs.mkdirSync(path.join(dir, "maison"));
    fs.writeFileSync(path.join(dir, "maison", "cli.json"), JSON.stringify({ data }));
    const { MAISON_HOME: _, ...env } = process.env;
    const r = spawnSync(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "doctor", "--machine", "--json"], { encoding: "utf8", env: { ...env, XDG_CONFIG_HOME: dir, APPDATA: dir } });
    const found = JSON.parse(r.stdout).checks.map((c) => c.what);
    assert.ok(found.includes("worker.json reads"), found.join("\n"));
    assert.ok(found.some((w) => w.includes(`the data folder's disk (${data})`)), found.join("\n"));
  } finally {
    rmQuiet(dir);
  }
});

test("maison doctor on the pool: the coordinator's storage problem, an offline worker, a job that waits too long", async () => {
  const co = await startCoordinator({ core: { offlineAfterMs: 500, sweepMs: 100 } });
  process.env.MAISON_URL = co.url;
  const fw = new FakeWorker(co.url, "pc-1");
  try {
    await fw.connect();
    await fw.close();
    await waitFor(() => co.c.workers.get("pc-1")?.status === "offline", { what: "pc-1 offline" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "true", { requirements: { workerId: "pc-1" } })).id;
    co.db.prepare("UPDATE jobs SET created_at=? WHERE id=?").run(Date.now() - 20 * 60_000, id);
    co.c.noteStorage("the coordinator's disk is full (maison.db): free some space on it. Nothing was lost; Maison carries on once there is room.");

    const checks = await poolChecks();
    const find = (re) => checks.find((c) => re.test(c.what));
    assert.equal(find(/answers/).status, "ok");
    assert.equal(find(/disk is full/).status, "fail");
    assert.deepEqual(find(/workers are online/), { area: "pool", status: "fail", what: "0 of 1 workers are online", fix: "start a worker's service: maison setup service --role worker --start" });
    assert.match(find(/^pc-1 is offline/).fix, /maison doctor there\), or forget it with maison worker forget pc-1$/);
    const stuck = find(new RegExp(`^job ${id} has waited more than 10 minutes`));
    assert.equal(stuck.status, "warn", JSON.stringify(checks));
    assert.match(stuck.what, /: .*pc-1/, "with why it waits");
    assert.equal(stuck.fix, `cancel it with maison cancel ${id}, or bring up a worker that can take it`);
  } finally {
    delete process.env.MAISON_URL;
    await co.close();
  }
});

test("a pool that doesn't answer has words for the setup page too", async () => {
  process.env.MAISON_URL = "http://127.0.0.1:9";
  try {
    const checks = await poolChecks();
    plainWords(checks, "-");
    assert.equal(checks[0].plain.what, "The pool isn't responding.");
  } finally {
    delete process.env.MAISON_URL;
  }
});

test("maison doctor: exit 1 for a problem, its report on stdout, and --json", () => {
  const dir = tmpDir("bm-doctor-");
  try {
    const cli = (...a) => spawnSync(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "doctor", "--machine", "--data", path.join(dir, "none"), ...a], { encoding: "utf8", env: { ...process.env, MAISON_HOME: home } });
    const r = cli();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Nothing broken; 1 to check\.\n/);
    const j = JSON.parse(cli("--json").stdout);
    assert.equal(j.ok, true);
    assert.ok(j.checks.some((c) => c.fix === "run maison setup"));
    assert.ok(!j.checks.some((c) => "plain" in c), "the page's words stay out");
    fs.mkdirSync(path.join(dir, "bad", "config"), { recursive: true });
    fs.writeFileSync(path.join(dir, "bad", "config", "worker.json"), "{");
    const bad = spawnSync(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "doctor", "--machine", "--data", path.join(dir, "bad")], { encoding: "utf8", env: { ...process.env, MAISON_HOME: home } });
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /^\d+ problems? to fix/);
  } finally {
    rmQuiet(dir);
  }
});

test("maison doctor: an online worker whose recent jobs mostly ended in error is one to check, with the error seen most", () => {
  const now = Date.now();
  const job = (worker, i, status, error) => ({ workerId: worker, status, finishedAt: now - i * 60_000, ...(error ? { summary: { errors: [error, "more"] } } : {}) });
  const eagain = "Error: spawn /usr/local/bin/node EAGAIN";
  const jobs = [
    // arm: 9 of its last 10 couldn't start a process (failed or error); an older one passed.
    ...Array.from({ length: 9 }, (_, i) => job("arm", i, i % 2 ? "error" : "failed", eagain)),
    job("arm", 9, "passed"),
    job("arm", 30, "passed"),
    // pc-1: its jobs ran and failed (the code, not the machine): nothing to say.
    ...Array.from({ length: 10 }, (_, i) => job("pc-1", i, "failed", "AssertionError: expected 1 to equal 2")),
    // old: errors, but more than a day ago.
    ...Array.from({ length: 5 }, (_, i) => job("old", 2000 + i, "error", eagain)),
    // few: too few jobs to tell.
    job("few", 1, "error", eagain),
    job("few", 2, "error", eagain),
  ];
  assert.deepEqual(erroringWorkers(jobs, now), [{ worker: "arm", errors: 9, of: 10, first: eagain }]);
});

test.after(() => rmQuiet(home));
