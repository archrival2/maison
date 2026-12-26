// A project with a global.json runs with an SDK that it accepts: on a machine that has one (the coordinator reads the
// file from the push), and there with the install that has it, though another one is on PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cliPush, FakeWorker, fakeDotnet, makeRepo, runCli, SLOW, startCoordinator, startRealWorker, systemLog, tmpDir, waitFor, waitJobs } from "../helpers.mjs";
import { chooseInstall, withInstall } from "../../packages/worker/dist/toolchains.js";

const globalJson = (version, rollForward = "latestFeature") => JSON.stringify({ sdk: { version, rollForward } });

function installs() {
  const top = fs.realpathSync(tmpDir("bm-sdk-"));
  const root = (n) => (fs.mkdirSync(path.join(top, n)), path.join(top, n));
  return [
    { root: root("path"), versions: ["10.0.116", "11.0.101"], onPath: true },
    { root: root("ten"), versions: ["10.0.405"] },
    { root: root("nine"), versions: ["9.0.300"] },
  ];
}

test("the install a job gets: PATH's when it fits, else the first that does, else PATH's", () => {
  const all = installs();
  const [, ten, nine] = all;
  const dir = tmpDir("bm-proj-");
  fs.mkdirSync(path.join(dir, "src", "app"), { recursive: true });
  const pick = (text, o = {}, list = all) => {
    fs.rmSync(path.join(dir, "global.json"), { force: true });
    if (text) fs.writeFileSync(path.join(dir, "global.json"), text);
    return chooseInstall(list, { dir: path.join(dir, "src", "app"), root: dir, ...o });
  };
  assert.deepEqual(pick(globalJson("10.0.400")), { install: ten, why: "global.json asks for 10.0.400, latestFeature" }, "found above the job's folder");
  assert.equal(pick(globalJson("11.0.100")), undefined, "PATH's fits");
  assert.equal(pick(undefined), undefined, "asks for nothing");
  assert.equal(pick("{ not json"), undefined);
  assert.equal(pick(globalJson("12.0.100")), undefined, "none fits: .NET says so itself");
  assert.deepEqual(pick(undefined, { version: "9" }), { install: nine, why: "--version 9" });
  assert.deepEqual(pick(globalJson("9.0.100"), { version: "9" }).why, "global.json asks for 9.0.100, latestFeature; --version 9");
  assert.equal(pick(globalJson("10.0.400"), { version: "10.0.116" }), undefined, "one SDK must meet both");
  // Nothing on PATH, and nothing asked: a coordinator that doesn't know of installs yet may send such a .NET job.
  assert.deepEqual(pick(undefined, { dotnetJob: true }, [ten, nine]), { install: ten, why: "none is on PATH" });
  assert.equal(pick(undefined, {}, [ten, nine]), undefined);
  // Uninstalled since the worker looked.
  fs.rmdirSync(ten.root);
  assert.equal(pick(globalJson("10.0.400")), undefined);
});

test("the environment for an install: first on PATH, its DOTNET_ROOT, and no other's", () => {
  const e = withInstall({ Path: "/usr/bin", DOTNET_ROOT: "/old", DOTNET_ROOT_X64: "/old", "DOTNET_ROOT(x86)": "/old", dotnet_root_arm64: "/old", DOTNET_NOLOGO: "1" }, { root: "/new", versions: [] });
  assert.deepEqual(e, { Path: ["/new", "/usr/bin"].join(path.delimiter), DOTNET_ROOT: "/new", DOTNET_NOLOGO: "1" });
});

test("a job on a machine whose fitting SDK isn't on PATH runs with it, whatever starts dotnet, and says so once", { timeout: 120_000 * SLOW }, async () => {
  const top = fs.realpathSync(tmpDir("bm-sdk-"));
  fakeDotnet(path.join(top, "on path"), ["11.0.101"]);
  const ten = fakeDotnet(path.join(top, "ten"), ["10.0.405"]);
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "sdk-w", config: { findTools: false, tools: { dotnet: [{ path: ten }] } }, env: { MAISON_TOOL_CHECK_MS: "300", PATH: `${path.join(top, "on path")}${path.delimiter}${process.env.PATH}` } });
  const start = "require('child_process').spawnSync('dotnet', ['x'], { stdio: 'inherit', shell: process.platform === 'win32' })";
  const pinned = makeRepo({ "global.json": globalJson("10.0.400"), "src/run.cjs": start });
  const free = makeRepo({ "src/run.cjs": start });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" });
    const run = async (repo, o) => {
      const { bundleId } = await cliPush(co.url, repo.dir);
      const r = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId, cwd: "src", ...o }) });
      const j = await r.json();
      assert.equal(r.status, 201, JSON.stringify(j));
      await waitJobs(co.c, [j.jobId], 60_000 * SLOW);
      const lines = co.c.getLogs(j.jobId, 0, 10_000).lines;
      return { ran: lines.filter((l) => /^RAN /.test(l)), said: systemLog(co.c, j.jobId).filter((l) => l.includes("using .NET")) };
    };
    const chosen = { ran: [`RAN 10.0.405 DOTNET_ROOT=${path.join(top, "ten")}.`], said: [`[maison] using .NET from ${path.join(top, "ten")} (global.json asks for 10.0.400, latestFeature)`] };
    for (const o of [{ type: "dotnet", action: "build" }, { type: "shell", action: "run", command: "dotnet x" }, { type: "node", action: "run", command: "node run.cjs" }])
      assert.deepEqual(await run(pinned, o), chosen, JSON.stringify(o));
    const plain = await run(free, { type: "dotnet", action: "build" });
    assert.match(plain.ran[0], /^RAN 11\.0\.101 /);
    assert.deepEqual(plain.said, []);
    assert.match((await run(free, { type: "dotnet", action: "build", requirements: { version: "10.0" } })).said[0], /\(--version 10\.0\)$/);
    // A PATH or DOTNET_ROOT that the job gives itself is what it gets.
    assert.deepEqual((await run(pinned, { type: "shell", action: "run", command: "dotnet x", env: { DOTNET_ROOT: "/mine" } })).ran, ["RAN 11.0.101 DOTNET_ROOT=/mine."]);
    // An SDK installed while the worker runs: seen without a restart.
    fakeDotnet(path.join(top, "ten"), ["10.0.405", "12.0.100"]);
    fs.mkdirSync(path.join(top, "ten", "sdk", "12.0.100"));
    await waitFor(() => co.c.workers.get("sdk-w")?.info.capabilities.some((c) => c.installs?.some((i) => i.versions.includes("12.0.100"))), { timeoutMs: 20_000 * SLOW, what: "the new SDK" });
  } finally {
    await w.stop();
    await co.close();
  }
});

/** Three machines: `plain` (the fastest) with the wrong SDKs, `ten` with the right one outside PATH, `old` on an older Maison. */
async function pool(t) {
  const co = await startCoordinator();
  const cap = (o) => [{ type: "dotnet", versions: [], actions: ["build", "test", "run"], ...o }, { type: "node", versions: ["22.1.0"], actions: ["test"] }, { type: "shell", versions: ["sh"], actions: ["run"] }];
  const add = (id, family, benchScore, caps, over = {}) => new FakeWorker(co.url, id, { info: { os: { family, version: "test", arch: "x64" }, benchScore, maxConcurrentJobs: 4, capabilities: caps, ...over } });
  const all = {
    plain: add("plain", "linux", 9000, cap({ versions: ["10.0.116", "11.0.101"], installs: [{ root: "/usr/lib/dotnet", versions: ["10.0.116", "11.0.101"], onPath: true }] })),
    ten: add("ten", "windows", 100, cap({ installs: [{ root: "/ten", versions: ["10.0.405"] }] })),
    old: add("old", "macos", 1000, cap({ versions: ["11.0.101"] })),
  };
  t.after(async () => {
    for (const w of Object.values(all)) await w.close();
    await co.close();
  });
  for (const w of Object.values(all)) await w.connect();
  const post = (body) => fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ ...(await r.json()), http: r.status }));
  const on = async (body) => {
    const j = await post(body);
    assert.equal(j.http, 201, JSON.stringify(j));
    return (await waitJobs(co.c, [j.jobId], 20_000 * SLOW))[0].workerId;
  };
  return { co, ...all, post, on };
}

test("a .NET job goes to a machine with an SDK that the nearest global.json accepts; a command that runs dotnet prefers one", { timeout: 120_000 * SLOW }, async (t) => {
  const { co, ten, post, on } = await pool(t);
  const repo = makeRepo({ "global.json": `\ufeff// ours\n${globalJson("10.0.400")}`, "src/new/global.json": globalJson("11.0.100"), "src/new/a.txt": "", "src/old/b.txt": "" });
  const { bundleId } = await cliPush(co.url, repo.dir);
  const build = { bundleId, type: "dotnet", action: "build" };
  assert.equal(await on(build), "ten");
  assert.equal(await on({ ...build, cwd: "src/old" }), "ten", "the one at the top");
  assert.equal(await on({ ...build, cwd: "src\\new" }), "plain", "the nearest");
  assert.equal(await on({ bundleId, type: "shell", action: "run", command: "cd src && dotnet run" }), "ten");
  assert.equal(await on({ bundleId, type: "node", action: "test" }), "plain", "not a .NET job: the fastest");
  assert.equal(await on({ ...build, requirements: { version: "10.0.405" } }), "ten");

  // No global.json: never the machine that has .NET only outside PATH, unless the job asks for its version.
  const free = (await cliPush(co.url, makeRepo().dir)).bundleId;
  assert.equal(await on({ ...build, bundleId: free }), "plain");
  assert.equal((await post({ ...build, bundleId: free, requirements: { version: "9" } })).noMatchingWorker, true);
  assert.equal(await on({ ...build, bundleId: free, requirements: { version: "10.0.405" } }), "ten");
  assert.equal((await post({ ...build, bundleId: free, requirements: { workerId: "ten" } })).noMatchingWorker, true);

  // The client can't say what global.json asks for.
  assert.equal((await post({ ...build, requirements: { sdk: { version: "1.0.100" } } })).http, 400);

  // Just refused a job (no slot after all), it is left alone for a moment: the command still waits for it.
  const it = co.c.workers.get("ten");
  it.backoffUntil = Date.now() + 60_000;
  const held = await post({ bundleId, type: "shell", action: "run", command: "dotnet run" });
  assert.equal(co.c.getJob(held.jobId).status, "queued");
  co.c.cancelJob(held.jobId);
  it.backoffUntil = undefined;

  // The machine with the SDK takes no jobs now: a command goes on at once, a plain .NET job waits for it.
  const command = { bundleId, type: "shell", action: "run", command: "dotnet run" };
  for (const placement of ["on-request", "paused", undefined]) {
    await ten.close();
    if (!placement) break; // away
    ten.o.info.placement = placement;
    await ten.connect();
    assert.equal(await on(command), "plain", placement);
  }
  assert.equal(await on(command), "plain", "away");
  const waits = await post(build);
  assert.equal(co.c.getJob(waits.jobId).status, "queued");
  assert.notEqual(waits.noMatchingWorker, true);
});

test("no machine has the SDK: refused with what is asked and what each has; an all-OS run says why it left an OS out", { timeout: 120_000 * SLOW }, async (t) => {
  const { co, post } = await pool(t);
  const twelve = makeRepo({ "global.json": globalJson("12.0.100") });
  const { bundleId } = await cliPush(co.url, twelve.dir);
  const j = await post({ bundleId, type: "dotnet", action: "build" });
  assert.equal(j.noMatchingWorker, true);
  const has = "ten has 10.0.405; old has 11.0.101; after installing one, run maison worker rescan all";
  // Its own dotnet: whatever that is, the job's sender chose it.
  for (const env of [{ PATH: "/opt/twelve" }, { dotnet_root: "/opt/twelve" }]) assert.notEqual((await post({ bundleId, type: "dotnet", action: "build", env })).noMatchingWorker, true, JSON.stringify(env));
  for (const x of ["no registered worker satisfies the type/action/requirements: no machine has the .NET SDK that global.json asks for (12.0.100, latestFeature). ", "plain has 10.0.116, 11.0.101", ...has.split("; ")]) assert.ok(j.waitingBecause.includes(x), j.waitingBecause);
  assert.match((await post({ bundleId, type: "dotnet", action: "build", requirements: { workerId: "old" } })).waitingBecause, /: old doesn't have the \.NET SDK that global\.json asks for \(12\.0\.100, latestFeature\)\. old has 11\.0\.101; after/);
  assert.match((await post({ bundleId, type: "dotnet", action: "build", allOs: true })).error, /no machine has the \.NET SDK that global\.json asks for \(12\.0\.100/);
  const cli = await runCli(["run", "--type", "dotnet", "--action", "build"], { url: co.url, cwd: twelve.dir });
  assert.equal(cli.code, 2, cli.out + cli.err);

  const ten = await cliPush(co.url, makeRepo({ "global.json": globalJson("10.0.400") }).dir);
  const g = await post({ bundleId: ten.bundleId, type: "dotnet", action: "build", allOs: true });
  assert.ok(g.text.includes("not run on linux, macos (no machine there has the .NET SDK that global.json asks for: 10.0.400, latestFeature)"), g.text);
});
