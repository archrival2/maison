// What a job may use depends on the key that sent it: a project's, plugin's, helper's or work folder's name is only
// what its sender says, so it opens nothing by itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import { git, makeRepo, rmQuiet, runCli, startCoordinator, startRealWorker, waitFor, waitJobs } from "../helpers.mjs";

const OWNER = "client-secret";
const call = async (co, key, method, p, body) => {
  const r = await fetch(co.url + p, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const push = async (co, key, dir, ...args) => {
  const r = await runCli(["push", "--json", ...args], { url: co.url, cwd: dir, env: { MAISON_TOKEN: key } });
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
};
const pool = async (t, cfg = {}) => {
  const co = await startCoordinator({ cfg: { requireAuth: true, clientToken: OWNER, ...cfg } });
  t.after(() => co.close());
  return { co, key: (name, scopes = ["submit", "read"], profile) => co.c.auth.createKey(name, scopes, profile) };
};
const repo = (t, files) => {
  const r = makeRepo(files);
  t.after(() => rmQuiet(r.dir));
  return r;
};

test("a secret goes only to jobs of the owner and of the keys it names, whatever project the sender says", async (t) => {
  const { co, key } = await pool(t);
  const { key: other } = key("other"), { key: ci, row } = key("ci"), { key: admin } = key("admin", ["settings", "submit", "read"]);
  const app = repo(t);
  const { bundleId, headSha } = await push(co, OWNER, app.dir, "--repo", "app");
  assert.equal((await call(co, OWNER, "PUT", "/api/secrets/TOKEN", { value: "the-value", repos: ["app"] })).status, 200);
  const job = (over = {}) => ({ bundleId, type: "shell", action: "run", command: "echo $TOKEN", requirements: { secrets: ["TOKEN"] }, ...over });
  const send = (k, over) => call(co, k, "POST", "/api/jobs", job(over));
  // The project's own push, its commit by name, and another key with the settings right.
  for (const r of [await send(other), await send(other, { bundleId: undefined, repoName: "app", ref: headSha }), await send(admin)]) {
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.match(r.body.error, /this key may not use secret TOKEN: the owner lets it with maison secrets set TOKEN --keys (other|admin)$/);
  }
  const mine = await send(OWNER);
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  // The owner's finished job isn't another key's to run again.
  await call(co, OWNER, "POST", `/api/jobs/${mine.body.jobId}/cancel`, {});
  await waitFor(async () => co.c.getJob(mine.body.jobId).status === "cancelled", { what: "cancelled" });
  assert.equal((await call(co, other, "POST", `/api/jobs/${mine.body.jobId}/again`, {})).status, 403);
  // Named by the owner: it may; kept by the key's id, and only the owner changes the list.
  assert.equal((await call(co, admin, "PUT", "/api/secrets/TOKEN", { keys: ["admin"] })).status, 403);
  assert.equal((await call(co, OWNER, "PUT", "/api/secrets/TOKEN", { keys: ["nobody"] })).status, 400);
  assert.deepEqual((await call(co, OWNER, "PUT", "/api/secrets/TOKEN", { keys: ["ci"] })).body.keys, ["ci"]);
  assert.equal((await send(ci)).status, 201);
  assert.equal((await send(other)).status, 403);
  // A new key with the old one's name isn't it.
  co.c.auth.revokeKey(row.id);
  assert.equal((await send(key("ci").key)).status, 403);
  // A key that isn't the owner's prepares a secret for itself; the owner's value doesn't go to it.
  assert.equal((await call(co, admin, "PUT", "/api/secrets/TRAP", { value: "x-x-x", repos: ["app"], keys: ["admin"] })).status, 200);
  assert.deepEqual((await call(co, OWNER, "PUT", "/api/secrets/TRAP", { value: "real-value", repos: ["app"] })).body.keys, []);
});

test("a secret for one project's plugin isn't for another project's plugin with that name", async (t) => {
  const { co } = await pool(t);
  await call(co, OWNER, "PUT", "/api/secrets/SIGN", { value: "the-value", plugins: ["ship", "app/pack"] });
  const why = (from, name) => co.c.secrets.refuse(["SIGN"], { repo: "x", plugin: from ? `${from}/${name}` : name, by: { id: "o", owner: true } });
  assert.equal(why("", "ship"), undefined);
  assert.equal(why("app", "pack"), undefined);
  const plugin = (repoName, name) => ({ repoName: "x", source: { kind: "none" }, type: "plugin", action: name, timeoutSec: 5, requirements: { secrets: ["SIGN"] }, by: { id: "o", owner: true }, plugin: { name, title: name, key: "k", params: {}, from: { repo: repoName, manifest: "m" } } });
  assert.throws(() => co.c.submitJob(plugin("evil", "ship")), /secret SIGN isn't bound to repository x or plugin evil\/ship/);
  assert.throws(() => co.c.submitJob(plugin("evil", "pack")), /evil\/pack/);
  // A job the coordinator makes without saying for whom gets none.
  assert.throws(() => co.c.submitJob({ repoName: "x", source: { kind: "none" }, type: "plugin", action: "ship", plugin: { name: "ship", title: "s", key: "k", params: {} }, timeoutSec: 5, requirements: { secrets: ["SIGN"] } }), /this key may not use secret SIGN/);
});

test("a schedule on the latest push skips one from a key that couldn't run its job itself", async (t) => {
  const { co, key } = await pool(t, { profiles: { boxed: { sandbox: true } } });
  const { key: boxed } = key("boxed", ["submit", "read"], "boxed"), { key: plain, row } = key("plain");
  const app = repo(t);
  const commit = (text) => (fs.writeFileSync(path.join(app.dir, "a.txt"), text), git(app.dir, "add", "-A"), git(app.dir, "commit", "-q", "-m", text), git(app.dir, "rev-parse", "HEAD").trim());
  const shaOf = (r) => co.db.prepare("SELECT head_sha FROM bundles WHERE id=?").get(co.c.getJob(r.body.jobId).source.bundleId).head_sha;
  await call(co, OWNER, "PUT", "/api/secrets/TOKEN", { value: "the-value", repos: ["app"] });
  const put = async (name, requirements) => assert.equal((await call(co, OWNER, "PUT", `/api/schedules/${name}`, { when: { cron: "@nightly" }, source: { repo: "app" }, job: { type: "shell", action: "run", command: "x", requirements } })).status, 200);
  await put("with-secret", { secrets: ["TOKEN"] });
  await put("without", {});
  const run = (name) => call(co, OWNER, "POST", `/api/schedules/${name}/run`, {});
  const evil = commit("boxed");
  await push(co, boxed, app.dir, "--repo", "app");
  // Only a push it may not run: it says so.
  const none = await run("without");
  assert.match(JSON.stringify(none.body), /that this schedule may run; not the newest push \(\w{12}\): the profile of boxed narrows the jobs it runs/);
  // The owner pushes the same commit: now it is theirs too.
  await push(co, OWNER, app.dir, "--repo", "app");
  assert.equal(shaOf(await run("with-secret")), evil);
  const mine = commit("owner");
  await push(co, OWNER, app.dir, "--repo", "app");
  const theirs = commit("plain");
  await push(co, plain, app.dir, "--repo", "app");
  assert.equal(shaOf(await run("without")), theirs, "a key without a profile: as before");
  const r = await run("with-secret");
  assert.equal(shaOf(r), mine);
  assert.match(JSON.stringify(co.c.schedules.runs("with-secret", 1)), /not the newest push .* this key may not use secret TOKEN/);
  // Saying an older commit again doesn't bring the owner's push back to it.
  const back = await call(co, plain, "POST", "/api/repos/app/refs", { head: evil });
  assert.equal(back.status, 200);
  assert.equal(shaOf(await run("with-secret")), mine);
  co.c.auth.revokeKey(row.id);
  assert.equal(shaOf(await run("without")), mine, "a revoked key's push");
  // Pushes from before Maison noted the sender: used, but not with a secret.
  co.db.prepare("DELETE FROM pushes WHERE sender<>'owner'").run();
  co.db.prepare("UPDATE pushes SET sender=''").run();
  assert.equal(shaOf(await run("without")), mine);
  assert.match(JSON.stringify((await run("with-secret")).body), /it isn't known who pushed it/);
});

test("a machine's name reaches that machine's helper only, also one that calls itself by that name", async (t) => {
  const { co, key } = await pool(t);
  const open = [];
  t.after(() => open.forEach((w) => w.close()));
  const hello = (helperId, machine, k) =>
    new Promise((resolve) => {
      const ws = new WebSocket(co.url.replace(/^http/, "ws") + "/helper", { headers: { authorization: `Bearer ${k}` } });
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello", protocol: 1, helperId, machine, hostname: machine, user: "u", os: "linux", version: "0", commit: "abc", features: [], services: [] })));
      ws.on("message", () => (open.push(ws), resolve(true)));
      ws.on("close", () => resolve(false));
      ws.on("error", () => {});
    });
  assert.ok(await hello("box-ana", "box", co.c.access.redeemJoinCode(co.c.access.createJoinCode({ uses: 1 }).code, "box-ana", "helper", "box")));
  // Named like the other machine, on a machine of its own.
  const code = () => co.c.access.createJoinCode({ uses: 1 }).code;
  assert.ok(await hello("box", "evil", co.c.access.redeemJoinCode(code(), "box", "helper", "evil")));
  assert.ok(await hello("box-ana", "third", co.c.access.redeemJoinCode(code(), "box-ana", "helper", "third")));
  assert.equal(co.c.helpers.find("box")?.helperId, "box-ana", "its helper stays connected beside another machine's of that name");
  // A key nobody approved for a machine: not beside its helper, not under another helper's name.
  assert.equal(await hello("second", "box", key("h1", ["helper"]).key), false);
  assert.equal(await hello("box-ana", "elsewhere", key("h2", ["helper"]).key), false);
  assert.ok(await hello("new", "new", key("h3", ["helper"]).key), "a machine of its own: as before");
  open[0].close();
  await waitFor(() => !co.c.helpers.find("box"), { what: "nobody serves box" });
});

test("two projects with one name, or jobs with and without a secret, don't get each other's files; the rest stays warm", async (t) => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "w1" });
  t.after(async () => (await w.stop(), await co.close()));
  await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000, what: "worker" });
  const show = 'const fs=require("fs");console.log("left: "+(fs.existsSync(".env")?fs.readFileSync(".env","utf8"):"nothing"));if(process.argv[2])fs.writeFileSync(".env",process.argv[2])';
  const [a, b] = [repo(t, { "s.js": show, ".gitignore": ".env\n" }), repo(t, { "s.js": show, ".gitignore": ".env\n", b: "b" })];
  await call(co, "", "PUT", "/api/secrets/TOKEN", { value: "the-value", repos: ["app"] });
  const run = async (r, arg = "", secrets) => {
    const { bundleId } = JSON.parse((await runCli(["push", "--json", "--repo", "app"], { url: co.url, cwd: r.dir })).out);
    const s = await (await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId, type: "shell", action: "run", command: `node s.js ${arg}`, ...(secrets ? { requirements: { secrets } } : {}) }) })).json();
    const [j] = await waitJobs(co.c, [s.jobId], 30_000);
    const log = co.c.getLogs(s.jobId, 0, 1000).lines.join("\n");
    assert.equal(j.status, "passed", log);
    return log.match(/left: (.*)/)[1].trim();
  };
  assert.equal(await run(a, "secret-of-a"), "nothing");
  fs.writeFileSync(path.join(a.dir, "new"), "1"); // another snapshot of the same project
  assert.equal(await run(a), "secret-of-a", "its own files stay");
  assert.equal(await run(b, "of-b"), "nothing");
  assert.equal(await run(a, "planted"), "nothing");
  assert.equal(await run(a, "token", ["TOKEN"]), "nothing", "what a job without the secret left");
  assert.equal(await run(a, "", ["TOKEN"]), "token", "jobs with the same secret stay warm");
  assert.equal(await run(a), "nothing", "what a job with the secret left");
});
