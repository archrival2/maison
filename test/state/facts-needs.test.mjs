// Worker facts and `needs`. A fact comes from a probe in worker.json (no code change); a job's needs entry
// matches facts by presence, equality ("16" matches 16.2) or >= for versions; a needs no worker meets is refused at
// once, naming the entry and what the closest workers have.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cliPush, FakeWorker, makeRepo, startCoordinator, startRealWorker, waitFor, waitJobs } from "../helpers.mjs";
import { meets, parseNeed, unmetNeeds, factsOf } from "../../packages/shared/dist/index.js";

const post = (url, body) => fetch(`${url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

test("needs entries: presence, equality with version prefixes, >=, OS names, false facts", () => {
  const f = { os: "macos", xcode: "16.2", dotnet: "8.0.404 10.0.100", docker: "true", casesensitive: "false", flavor: "Nightly" };
  const m = (s) => meets(f, parseNeed(s));
  assert.equal(m("xcode"), true);
  assert.equal(m("xcode=16"), true);
  assert.equal(m("xcode=16.2"), true);
  assert.equal(m("xcode=16.20"), false);
  assert.equal(m("xcode=1"), false);
  assert.equal(m("xcode>=16"), true);
  assert.equal(m("xcode>=16.10"), false, "16.2 < 16.10: numeric, not string, comparison");
  assert.equal(m("dotnet>=10"), true, "any installed version counts");
  assert.equal(m("dotnet=8.0"), true);
  assert.equal(m("dotnet=9"), false);
  assert.equal(m("macos"), true);
  assert.equal(m("linux"), false);
  assert.equal(m("casesensitive"), false, "a fact that is 'false' isn't present");
  assert.equal(m("flavor=nightly"), true, "case is ignored");
  assert.equal(m("podman"), false);
  assert.throws(() => parseNeed("xcode >> 16"), /not "name", "name=value", "name>=version" or "tool@install:capability>=version"/);
  // Built-in facts from what every worker reports, old workers included.
  const b = factsOf({ os: { family: "linux", arch: "x64" }, cpuCores: 8, memTotalMB: 16000, capabilities: [{ type: "node", versions: ["24.1.0"], tools: { npm: "11.0.0" } }], labels: ["gpu"] });
  assert.deepEqual(b, { os: "linux", arch: "x64", cores: "8", memorymb: "16000", node: "24.1.0", npm: "11.0.0", gpu: "true" });
});

test("a fact added only in worker.json: jobs that need it land only on that worker", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  // A probe needs no code: a command, and a regex whose first group is the value.
  const probe = { fact: "widget", command: `node -e "console.log('Widget toolkit 3.4.1')"`, regex: "Widget toolkit (\\S+)" };
  const a = startRealWorker(co.url, { workerId: "with-widget", config: { probes: [probe, { fact: "nope", command: "exit 3" }] } });
  const b = startRealWorker(co.url, { workerId: "plain" });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 2, { timeoutMs: 30_000, what: "workers online" });
    const ws = await (await fetch(`${co.url}/api/workers`)).json();
    const facts = Object.fromEntries(ws.map((w) => [w.workerId, w.facts]));
    assert.equal(facts["with-widget"].widget, "3.4.1");
    assert.equal(facts["with-widget"].nope, undefined, "a probe that fails gives no fact");
    assert.equal(facts.plain.widget, undefined);
    assert.match(a.log(), /facts: .*widget=3\.4\.1/);
    assert.match(a.log(), /probe nope: exit 3, so no nope/);
    const { bundleId } = await cliPush(co.url, repo.dir);
    const ids = [];
    for (const needs of [["widget"], ["widget>=3"], ["widget=3.4"], ["widget"], ["widget>=3.4.1"], ["widget"]]) {
      const r = await post(co.url, { bundleId, type: "shell", action: "run", command: "echo hi", requirements: { needs } });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      ids.push(r.body.jobId);
    }
    // Free jobs go to both workers, so placement isn't luck.
    const free = [];
    for (let i = 0; i < 4; i++) free.push((await post(co.url, { bundleId, type: "shell", action: "run", command: "echo hi" })).body.jobId);
    const done = await waitJobs(co.c, [...ids, ...free], 60_000);
    for (const j of done.slice(0, ids.length)) assert.equal(j.workerId, "with-widget", `job ${j.id} needs widget`);
    assert.ok(done.slice(ids.length).some((j) => j.workerId === "plain"), "jobs without needs may run on either");
  } finally {
    await a.stop();
    await b.stop();
    await co.close();
  }
});

test("needs no registered worker meets: refused at once, naming the entry and what the closest workers have", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const shell = [{ type: "shell", versions: ["sh"], actions: ["run"], tools: {} }];
  const mac = new FakeWorker(co.url, "mac", { info: { os: { family: "macos", version: "t", arch: "arm64" }, capabilities: shell, facts: { xcode: "15.4" } } });
  const lin = new FakeWorker(co.url, "lin", { info: { capabilities: shell, facts: { docker: "true" } } });
  const win = new FakeWorker(co.url, "win", { info: { os: { family: "windows", version: "t", arch: "x64" }, capabilities: shell } });
  try {
    for (const w of [mac, lin, win]) await w.connect();
    const { bundleId } = await cliPush(co.url, repo.dir);
    const job = (needs) => post(co.url, { bundleId, type: "shell", action: "run", command: "echo hi", requirements: { needs } });
    let r = await job(["xcode>=16"]);
    assert.equal(r.status, 422);
    assert.equal(r.body.error, 'no worker meets "xcode>=16". Closest: mac has xcode=15.4; lin, win have no xcode');
    r = await job(["linux", "xcode"]);
    assert.equal(r.status, 422);
    assert.match(r.body.error, /^no single worker meets all of "linux", "xcode"\. Closest: /);
    assert.match(r.body.error, /lin has no xcode/);
    assert.match(r.body.error, /mac has os=macos/);
    r = await job(["docker", "gpu"]);
    assert.match(r.body.error, /^no worker meets "gpu"\. Closest: lin has no gpu$/);
    r = await job(["xcode >> 16"]);
    assert.equal(r.status, 400);
    assert.equal(co.c.listJobs(50).length, 0, "nothing was queued");
    // Met: accepted and run where it can be.
    r = await job(["docker", "linux"]);
    assert.equal(r.status, 201);
    const [j] = await waitJobs(co.c, [r.body.jobId], 10_000);
    assert.equal(j.workerId, "lin");
    // unmetNeeds on its own, for the message shape.
    assert.equal(unmetNeeds([parseNeed("a")], [{ workerId: "x", facts: { a: "1" } }]), undefined);
  } finally {
    for (const w of [mac, lin, win]) await w.close();
    await co.close();
  }
});
