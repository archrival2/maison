// Updating every machine from the dashboard (packages/coordinator/src/updates.ts): the order, waiting for jobs, the
// test job, what happens when a machine fails, and that all of it goes on after the coordinator's own restart. The
// machines are stand-ins; test/state/update-installed.test.mjs updates real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startCoordinator, waitFor } from "../helpers.mjs";
import { OLD, NEW, ID, addRelease, pool } from "../update-pool.mjs";

test("every machine is updated, the pool's first, each with a test job; then all of them go back, the pool last", () =>
  pool(async (p) => {
    await p.add("desk");
    await p.add("attic", { off: true });
    const v = await p.api();
    assert.equal(v.phase, "ready");
    assert.equal(v.to, "0.3.0");
    assert.deepEqual(v.news, ["Something `--new`."], "only what came after this version");
    assert.deepEqual(v.machines.map((m) => [m.id, m.step, !!m.pool]), [["hub", "ready", true], ["desk", "ready", false], ["attic", "offline", false]].slice(0, v.machines.length));
    assert.equal((await (await fetch(`${p.co.url}/api/home`)).json()).update.state, "ready");
    assert.equal((await p.api({ do: "start" })).phase, "running");
    assert.equal((await p.api({ do: "start" })).status, 409, "one at a time");
    const done = await p.until("done");
    assert.deepEqual(p.asked, ["hub 0.3.0-bbbbbbb", `desk ${ID}`]);
    assert.ok(fs.existsSync(path.join(p.home, "before-update", "maison.db")), "a copy of the pool from before");
    assert.deepEqual(done.machines.filter((m) => m.step === "done").map((m) => [m.id, m.version]), [["hub", "0.3.0"], ["desk", "0.3.0"]]);
    const jobs = p.co.db.prepare("SELECT worker_id w, status s FROM jobs WHERE repo_name='maison' ORDER BY created_at").all();
    assert.deepEqual(jobs.map((j) => `${j.w} ${j.s}`), ["hub passed", "desk passed"]);
    assert.equal(done.canGoBack.losesJobs, false);
    assert.equal(p.co.c.holds.size, 0, "they all take jobs again");

    p.asked = [];
    await p.api({ do: "back" });
    await p.until("ready");
    assert.deepEqual(p.asked, ["desk back", "hub back"]);
    assert.equal(p.restored, false);
    assert.deepEqual((await p.api()).past.map((x) => [x.from, x.to, !!x.back]), [["0.3.0", "0.2.0", true], ["0.2.0", "0.3.0", false]]);
  }));

test("a machine that is busy finishes first and takes nothing new; it can be left out, and updated later", () =>
  pool(async (p) => {
    let end;
    await p.add("desk", { o: { onJob: (j, w) => (j.command === "render" ? (w.running.add(j.jobId), (end = () => (w.running.delete(j.jobId), w.done(j.jobId)))) : w.defaultJob(j)) } });
    await p.add("den");
    const submit = (command) => p.co.c.submitJob({ repoName: "t", source: { kind: "none" }, type: "shell", action: "run", command, requirements: { workerId: "desk" } }).id;
    submit("render");
    await waitFor(() => end);
    await p.api({ do: "start" });
    await waitFor(async () => (await p.steps().catch(() => ({}))).desk === "finishing", { what: "desk to finish its job" });
    assert.deepEqual(p.asked, [`hub ${ID}`, `den ${ID}`], "the free one goes before the busy one");
    const row = (await p.api()).machines.find((m) => m.id === "desk");
    assert.equal(row.doing.command, "render");
    const next = submit("echo later");
    assert.equal(p.co.c.getJob(next).status, "queued");
    await p.api({ do: "skip", machine: "desk" });
    const done = await p.until("done");
    assert.equal(done.machines.find((m) => m.id === "desk").step, "skipped");
    end();
    await waitFor(() => p.co.c.getJob(next).status === "passed", { what: "the job that was held back" });
    // "Update remaining machines" belongs to the same update.
    await p.api({ do: "start" });
    const all = await waitFor(async () => { const v = await p.api(); return v.phase === "done" && v.machines.every((m) => m.step === "done") && v; }, { what: "the rest" });
    assert.equal(all.machines.length, 3);
    assert.equal(all.canGoBack.name, "0.2.0");
  }));

test("a machine whose finished job is still sending its files is updated once they are in", () =>
  pool(async (p) => {
    await p.add("desk");
    const id = p.co.c.submitJob({ repoName: "t", source: { kind: "none" }, type: "shell", action: "run", command: "x", requirements: { workerId: "desk" } }).id;
    await waitFor(() => p.co.c.getJob(id).status === "passed");
    p.co.db.prepare("UPDATE jobs SET artifact_globs='[\"out/**\"]' WHERE id=?").run(id); // (stand-ins send no files)
    await p.api({ do: "start" });
    await waitFor(async () => (await p.steps().catch(() => ({}))).desk === "finishing", { what: "desk to wait" });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(p.asked, [`hub ${ID}`]);
    p.co.c.setArtifacts(id, { status: "failed", message: "x" });
    await p.until("done");
    assert.deepEqual(p.asked, [`hub ${ID}`, `desk ${ID}`]);
  }));

test("a machine that doesn't start on the new version stops the update; it can be tried again or left out", () =>
  pool(async (p) => {
    const reason = "Maison's worker didn't start.", line = "Error: Cannot find module";
    let bad = true;
    await p.add("desk", { then: (to) => (bad && to !== "back" ? { version: OLD, result: { ok: false, reason, line } } : { version: to === "back" ? OLD : NEW }) });
    await p.add("den", { info: { benchScore: 1 } });
    await p.api({ do: "start" });
    const f = await p.until("failed");
    assert.deepEqual(f.failed, { machine: "desk", back: true, reason, line });
    assert.equal(f.machines.find((m) => m.id === "den").step, "waiting");
    const home = await (await fetch(`${p.co.url}/api/home`)).json();
    assert.deepEqual(home.update.failed, { machine: "desk", back: true });
    await p.api({ do: "retry" });
    assert.equal((await p.until("failed")).failed.machine, "desk");
    await p.api({ do: "skip", machine: "desk" });
    const done = await p.until("done");
    assert.deepEqual(done.machines.map((m) => [m.id, m.step]).sort(), [["den", "done"], ["desk", "skipped"], ["hub", "done"]]);
    bad = false;
    await p.api({ do: "start" });
    await waitFor(async () => (await p.steps()).desk === "done", { what: "desk, once it can" });
  }));

test("the pool's own computer fails: the version before says why, and the others weren't touched", () =>
  pool(async (p) => {
    await p.add("desk");
    p.hub = () => ({ version: OLD, left: { ok: false, reason: "Maison's coordinator didn't start.", line: "boom" } });
    await p.api({ do: "start" });
    const f = await p.until("failed");
    assert.equal(f.failed.machine, "hub");
    assert.equal(f.failed.line, "boom");
    assert.deepEqual(p.asked, [`hub ${ID}`]);
    assert.equal((await p.api({ do: "skip", machine: "hub" })).status, 409, "the others can't go on without the pool");
    p.hub = () => ({ version: NEW });
    await p.api({ do: "retry" });
    await p.until("done");
  }));

test("a failed test job sends the machine back to the version before", () =>
  pool(async (p) => {
    await p.add("desk", { o: { onJob: (j, w) => w.send({ type: "job_done", jobId: j.jobId, status: "failed", exitCode: 1, durationMs: 5, summary: { failures: [], errors: ["no such program"], steps: [], tail: [] } }) } });
    await p.api({ do: "start" });
    const f = await p.until("failed");
    assert.deepEqual(f.failed, { machine: "desk", back: true, reason: "The new version started, but the test job failed.", line: "no such program" });
    assert.deepEqual(p.asked, [`hub ${ID}`, `desk ${ID}`, "desk back"]);
    assert.equal(f.machines.find((m) => m.id === "desk").version, "0.2.0");
  }));

test("a machine that was off is updated when it is back; one from before all this needs its installer", () =>
  pool(async (p) => {
    await p.add("attic");
    await p.add("old", { features: ["shards"] });
    p.boxes.get("attic").w.close();
    p.boxes.get("attic").off = true;
    await waitFor(async () => (await p.steps()).attic === "offline");
    assert.equal((await p.steps()).old, "installer");
    await p.api({ do: "start" });
    const done = await p.until("done");
    assert.deepEqual(done.machines.map((m) => [m.id, m.step]).sort(), [["attic", "offline"], ["hub", "done"], ["old", "installer"]]);
    await p.connect("attic");
    await waitFor(async () => (await p.steps()).attic === "done", { what: "attic's update" });
  }));

test("a machine that connects late after the pool's own restart isn't taken for one that is off", () =>
  pool(async (p) => {
    await p.add("desk", { late: 1500 });
    await p.api({ do: "start" });
    const done = await p.until("done");
    assert.deepEqual(done.machines.map((m) => [m.id, m.step]).sort(), [["desk", "done"], ["hub", "done"]]);
  }));

test("extras that stay on the version before: the page says so, and restarts them once", () =>
  pool(async (p) => {
    const home = async () => (await (await fetch(`${p.co.url}/api/home`)).json()).extras;
    const extras = async (id) => (await p.api()).machines.find((m) => m.id === id).extras;
    await p.add("desk");
    await p.add("den");
    await p.api({ do: "start" });
    await p.until("done");
    await p.extras("hub", NEW);
    await p.extras("desk", OLD);
    await p.extras("den", OLD, { restarts: false });
    assert.equal(await home(), undefined, "one that restarts by itself in time is never shown");
    await waitFor(async () => (await home())?.length === 2, { what: "the extras that stayed behind" });
    assert.deepEqual(await home(), ["den", "desk"]);
    assert.deepEqual(await extras("desk"), { version: "0.2.0", can: true, sessions: 0 });
    assert.deepEqual(await extras("den"), { version: "0.2.0", can: false, sessions: 0 });
    assert.equal(await extras("hub"), undefined);
    assert.match((await p.api({ do: "restart-extras", machine: "den" })).error, /can't be restarted from here\. Sign out of that machine/);
    assert.match((await p.api({ do: "restart-extras", machine: "hub" })).error, /already up to date/);
    const v = await p.api({ do: "restart-extras", machine: "desk" });
    assert.equal(v.machines.find((m) => m.id === "desk").extras.restarting, true);
    await waitFor(async () => !(await extras("desk")), { what: "desk's extras on the new version" });
    assert.deepEqual(await home(), ["den"]);
    assert.ok(p.asked.includes("desk restart"));
    p.boxes.get("den").w.close();
    await waitFor(async () => !(await home()), { what: "nothing about the extras of a machine that is off" });
  }));

test("stopping: after the machine that is being updated, and going on from there; back takes only those that have it", () =>
  pool(async (p) => {
    let go;
    await p.add("desk", { o: { onJob: (j, w) => (go = () => w.defaultJob(j)) } });
    await p.add("den", { info: { benchScore: 1 } });
    await p.api({ do: "start" });
    await waitFor(() => go);
    assert.equal((await p.api({ do: "stop" })).stopping, true);
    go();
    const s = await p.until("stopped");
    assert.deepEqual(s.machines.map((m) => m.step), ["done", "done", "waiting"]);
    p.schema = { schema: 1, copy: true };
    assert.deepEqual((await p.api()).canGoBack, { name: "0.2.0", losesJobs: true });
    p.schema = { schema: 1, copy: false };
    assert.equal((await p.api()).canGoBack, undefined);
    p.schema = { schema: 1, copy: true };
    p.asked = [];
    p.boxes.get("desk").o = {};
    go = undefined;
    const t = setInterval(() => go?.(), 20);
    await p.api({ do: "back" });
    await p.until("ready");
    clearInterval(t);
    assert.deepEqual(p.asked, ["desk back", "hub back"]);
    assert.equal(p.restored, true, "the database from before comes back with the version that can read it");
  }));

test("an update asks for the settings right, and a pool from source says how it is updated", async () => {
  const co = await startCoordinator();
  try {
    addRelease(co.home, { ...NEW, builtAt: "2999-01-01T00:00:00.000Z" });
    const v = await (await fetch(`${co.url}/api/updates`)).json();
    assert.equal(v.phase, "current");
    assert.match(v.cannot, /runs from source code/);
    assert.equal((await (await fetch(`${co.url}/api/home`)).json()).update, undefined, "nothing on the main page that can't be done");
    const r = await fetch(`${co.url}/api/updates`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ do: "start" }) });
    assert.equal(r.status, 409);
  } finally {
    await co.close();
  }
});

test("a coordinator that stops while it copies its data stops the copy too, and makes it again at its next start", () =>
  pool(async (p) => {
    await p.api({ do: "start" });
    await waitFor(() => fs.existsSync(path.join(p.home, "before-update")), { what: "the copy to start" });
    const ended = p.co.close({ keep: true });
    await new Promise((r) => setTimeout(r, 1500));
    await ended;
    const { run } = JSON.parse(fs.readFileSync(path.join(p.home, "coordinator", "updates.json"), "utf8"));
    assert.deepEqual([run.state, run.machines[0].step], ["running", "backup"]);
    assert.deepEqual(fs.readdirSync(path.join(p.home, "before-update")), []);
    await p.restart("hub", "back");
    await p.until("done");
    assert.ok(fs.existsSync(path.join(p.home, "before-update", "maison.db")));
  }));

test("no copy of the pool's data, no update: it says why, the earlier copy stays, and it can be started again", () =>
  pool(async (p) => {
    const copy = path.join(p.home, "before-update", "maison.db");
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, "the earlier copy");
    // The copy is made by a process of its own, which gets this name.
    const db = p.co.c.db, name = db.name;
    db.name = path.join(p.home, "gone.db");
    await p.api({ do: "start" });
    const v = await p.until("failed");
    assert.match(v.failed.reason, /couldn't be backed up: unable to open database file: .*gone\.db does not exist\. Nothing was updated/);
    assert.deepEqual(p.asked, []);
    assert.equal(fs.readFileSync(copy, "utf8"), "the earlier copy");
    db.name = name;
    await p.api({ do: "start" });
    await p.until("done");
    assert.notEqual(fs.readFileSync(copy, "latin1"), "the earlier copy");
  }));
