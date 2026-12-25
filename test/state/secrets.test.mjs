// The secret store: named, write-only values bound to repositories (or plugins) and optionally machines. A job
// gets one only by naming it, as an environment variable, and its value is replaced by [secret] in the job's logs,
// result and artifacts. Values are never returned by the API, kept in the job's database row, or shown.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cliPush, makeRepo, startCoordinator, startRealWorker, waitFor, waitJobs } from "../helpers.mjs";
import { Redactor } from "../../packages/shared/dist/index.js";

const VALUE = "s3cr3t-Value-42";

test("Redactor: whole values, values split between pieces, nothing held back at the end that isn't a secret", () => {
  const r = new Redactor([VALUE, "xy"]);
  assert.equal(r.redact(`a ${VALUE} b ${VALUE}`), "a [secret] b [secret]");
  assert.equal(r.redact("xy stays: too short to be a secret"), "xy stays: too short to be a secret");
  let out = "";
  for (const piece of ["token=s3c", "r3t-Va", "lue-42 done s3", "cr"]) out += r.push(piece);
  out += r.end();
  assert.equal(out, "token=[secret] done s3cr");
  assert.deepEqual(new Redactor([VALUE]).deep({ a: [`x${VALUE}`], n: 1 }), { a: ["x[secret]"], n: 1 });
});

const put = (co, name, body) => fetch(`${co.url}/api/secrets/${name}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const submit = (co, body) => fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("a bound secret reaches the job as an environment variable and is replaced in its logs, result and artifacts; unbound ones are refused; values never come back", async (t) => {
  const co = await startCoordinator();
  const repo = makeRepo({ "show.js": `const v = process.env.DEPLOY_TOKEN; process.stdout.write("token is " + v.slice(0, 5)); setTimeout(() => { process.stdout.write(v.slice(5) + "\\n"); require("fs").mkdirSync("out", { recursive: true }); require("fs").writeFileSync("out/config.txt", "key=" + v + "\\n"); console.error("len " + v.length); process.exit(v === ${JSON.stringify(VALUE)} ? 0 : 3); }, 400);` });
  const w = startRealWorker(co.url, { workerId: "sec-w" });
  t.after(async () => {
    await w.stop();
    await co.close();
    repo.cleanup?.();
  });
  await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000, what: "worker" });
  const { bundleId } = await cliPush(co.url, repo.dir, "--repo", "deploy-repo");

  // Validation.
  assert.equal((await put(co, "PATH", { value: VALUE, repos: ["deploy-repo"] })).status, 400, "a name that steers the job is refused");
  assert.equal((await put(co, "DEPLOY_TOKEN", { value: "abc", repos: ["deploy-repo"] })).status, 400, "too short to redact");
  assert.equal((await put(co, "DEPLOY_TOKEN", { value: VALUE, repos: ["deploy-repo"] })).status, 200);
  const list = await (await fetch(`${co.url}/api/secrets`)).json();
  assert.deepEqual(list.secrets.map((s) => [s.name, s.repos]), [["DEPLOY_TOKEN", ["deploy-repo"]]]);
  assert.ok(!JSON.stringify(list).includes(VALUE), "never returned");
  // (Windows has no mode bits: the folder's ACL decides.)
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(co.home, "secrets.json")).mode & 0o077, 0, "owner-only file");

  // Another repository can't have it.
  const other = await cliPush(co.url, repo.dir, "--repo", "other-repo");
  const no = await submit(co, { bundleId: other.bundleId, type: "shell", action: "run", command: "true", requirements: { secrets: ["DEPLOY_TOKEN"] } });
  assert.equal(no.status, 403);
  assert.match((await no.json()).error, /isn't bound to repository other-repo/);
  assert.equal((await submit(co, { bundleId, type: "shell", action: "run", command: "true", requirements: { secrets: ["NOPE"] } })).status, 403);

  // The job that names it gets it, and nothing it sends back has it.
  const sub = await (await submit(co, { bundleId, type: "shell", action: "run", command: "node show.js", artifacts: ["out/**"], requirements: { secrets: ["DEPLOY_TOKEN"] } })).json();
  const [j] = await waitJobs(co.c, [sub.jobId], 30_000);
  const logs = co.c.getLogs(sub.jobId, 0, 1000).lines.join("\n");
  assert.equal(j.status, "passed", logs);
  assert.match(logs, /token is \[secret\]/, "split across two writes, still caught");
  assert.ok(!logs.includes(VALUE) && !logs.includes("s3cr3"), logs);
  await waitFor(async () => (await (await fetch(`${co.url}/api/jobs/${sub.jobId}`)).json()).artifacts?.status === "stored", { timeoutMs: 20_000, what: "artifacts stored" });
  const file = await (await fetch(`${co.url}/api/jobs/${sub.jobId}/artifacts/file?path=${encodeURIComponent("out/config.txt")}`)).text();
  assert.equal(file, "key=[secret]\n");
  // Not in the database (job row, logs) nor the settings history.
  const rows = JSON.stringify(co.db.prepare("SELECT * FROM jobs").all()) + JSON.stringify(co.db.prepare("SELECT * FROM settings_history").all());
  assert.ok(!rows.includes(VALUE));
  assert.ok((await (await fetch(`${co.url}/api/settings/history`)).json()).history.some((h) => h.target === "secrets" && h.key === "DEPLOY_TOKEN"));

  // Bound to other machines only: the job waits rather than go to this one.
  assert.equal((await put(co, "DEPLOY_TOKEN", { workers: ["elsewhere"] })).status, 200, "bindings change, value kept");
  const held = await (await submit(co, { bundleId, type: "shell", action: "run", command: "node show.js", requirements: { secrets: ["DEPLOY_TOKEN"] } })).json();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(co.c.getJob(held.jobId).status, "queued");
  await fetch(`${co.url}/api/jobs/${held.jobId}/cancel`, { method: "POST" });
  // Removed: refused.
  assert.equal((await fetch(`${co.url}/api/secrets/DEPLOY_TOKEN`, { method: "DELETE" })).status, 200);
  assert.equal((await submit(co, { bundleId, type: "shell", action: "run", command: "true", requirements: { secrets: ["DEPLOY_TOKEN"] } })).status, 403);
});
