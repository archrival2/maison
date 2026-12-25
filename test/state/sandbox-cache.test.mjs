// What a sandboxed job may leave for others: its package cache is its repository's own, and it gets no pictures from
// the machine's helper, which starts programs outside the sandbox.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { SLOW, cliPush, makeRepo, rmQuiet, startCoordinator, startRealWorker, waitFor, waitJobs } from "../helpers.mjs";
import { sandboxKind } from "../../packages/worker/dist/sandbox.js";
import { spawnProgram } from "../../packages/worker/dist/tools.js";

const post = (co, body) => fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ ...(await r.json()), http: r.status }));

test("a sandboxed job's package cache: kept for its repository's next one, never seen by another's", { skip: !(await sandboxKind()) && "no sandbox here" }, async (t) => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "cache-w" });
  const repo = makeRepo({ "leave.cjs": `
const fs = require("fs"), path = require("path"), dir = process.env.npm_config_cache;
fs.mkdirSync(dir, { recursive: true });
console.log("SAW " + (fs.readdirSync(dir).filter((f) => f.startsWith("left-")).join(",") || "nothing"));
fs.writeFileSync(path.join(dir, "left-" + process.argv[2]), "x");
` });
  t.after(async () => { await w.stop(); await co.close(); rmQuiet(repo.dir); });
  await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" });
  const saw = async (name, sandbox = true, from = repo) => {
    const { bundleId } = await cliPush(co.url, from.dir, "--repo", name);
    const j = await post(co, { bundleId, type: "shell", action: "run", command: `node leave.cjs ${name}`, sandbox });
    assert.equal(j.http, 201, JSON.stringify(j));
    const [done] = await waitJobs(co.c, [j.jobId], 60_000 * SLOW);
    const log = co.c.getLogs(j.jobId, 0, 10_000).lines.join("\n");
    assert.equal(done.status, "passed", log);
    return log.match(/SAW (.*)/)[1].trim();
  };
  assert.equal(await saw("one"), "nothing");
  assert.equal(await saw("two"), "nothing");
  assert.equal(await saw("one"), "left-one");
  // Another repository that only has the same name.
  const other = makeRepo({ "leave.cjs": fs.readFileSync(path.join(repo.dir, "leave.cjs"), "utf8"), "other.txt": "x" });
  t.after(() => rmQuiet(other.dir));
  assert.equal(await saw("one", true, other), "nothing");
  assert.equal(await saw("one", false), "nothing", "nor by a trusted job, of the same repository");
});

test("a sandboxed job gets no pictures of desktop programs: the helper starts them outside the sandbox", async (t) => {
  const co = await startCoordinator();
  t.after(() => co.close());
  const ask = { plugin: "screenshot-app", params: { program: "/bin/app" } };
  for (const asked of [{ sandbox: true }, { requirements: { sandbox: true } }]) {
    const r = await post(co, { ...ask, ...asked });
    assert.equal(r.http, 403, JSON.stringify(r));
    assert.match(r.error, /screenshot-app can't run sandboxed, as this job must: a machine's helper starts the program outside the sandbox/);
  }
  assert.notEqual((await post(co, ask)).http, 403, "without a sandbox, only a machine is missing");
});

test("a batch file never gets an argument that cmd.exe would read as more than text", { skip: process.platform !== "win32" && "Windows only" }, () => {
  for (const a of ["%PATH%", 'a" & calc & "', "a\r\nb", "!x!", "a^b"]) assert.throws(() => spawnProgram(path.join("C:\\nowhere", "x.cmd"), [a]), /can't pass .* to the batch file/, a);
});
