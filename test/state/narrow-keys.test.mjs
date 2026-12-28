// What a key that isn't the owner's can't do, though its scope reaches the route: have a schedule hand it a secret, or
// bind a stored one to a repository of its own, send backups to its own folder or passphrase, move the address that
// sign-in links lead to, run commands with a profile for plugins only, pass another repository off as a trusted one by
// its name's case, or have a helper approved for one machine serve another.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import { cliPush, makeRepo, rmQuiet, startCoordinator, tmpDir, waitFor, workerInfo } from "../helpers.mjs";
import { ensureRoot, repoTrust } from "../../packages/coordinator/dist/trust.js";
import { folderHash } from "../../packages/shared/dist/index.js";

// The page's module, for the words of its question: it looks for its box as it loads.
globalThis.document = { querySelector: () => null, addEventListener() {} };
const { describe: asks } = await import("../../packages/coordinator/static/waiting.js");

const auth = { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" };
const caller = (co, key) => async (method, p, body) => {
  const r = await fetch(co.url + p, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() };
};
const both = (co, scopes) => [caller(co, co.c.auth.createKey("limited", scopes).key), caller(co, co.c.auth.createKey("me", ["owner"]).key)];

test("a schedule that uses a secret is the owner's to add or change; a settings key adds others and removes any", async (t) => {
  const co = await startCoordinator({ core: { sandbox: { trustedRepos: ["lib"] } }, cfg: auth });
  t.after(() => co.close());
  const [settings, owner] = both(co, ["settings", "read"]);
  assert.equal((await owner("PUT", "/api/secrets/LIB_TOKEN", { value: "s3cret-value", repos: ["lib"] })).status, 200);
  const job = { type: "shell", action: "run", command: "true" };
  const fetched = { when: { cron: "@daily" }, source: { url: "https://attacker.example/lib.git", repo: "lib", secret: "LIB_TOKEN" }, job };
  const given = { when: { cron: "@daily" }, source: { repo: "lib" }, job: { ...job, requirements: { secrets: ["LIB_TOKEN"] } } };
  for (const def of [fetched, given]) {
    const r = await settings("PUT", "/api/schedules/nightly", def);
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.match(r.body.error, /only the owner adds or changes a schedule that uses a secret/);
    assert.equal((await owner("PUT", "/api/schedules/nightly", def)).status, 200);
    // Nor by changing the owner's: its address, with the secret left in.
    assert.equal((await settings("PUT", "/api/schedules/nightly", { ...def, enabled: false })).status, 403);
  }
  assert.equal((await settings("PUT", "/api/schedules/plain", { when: { cron: "@daily" }, source: { repo: "lib" }, job })).status, 200);
  assert.equal((await settings("DELETE", "/api/schedules/nightly")).status, 200);
});

test("a stored secret's repositories and machines are the owner's to change; a settings key stores and removes secrets", async (t) => {
  const co = await startCoordinator({ cfg: auth });
  t.after(() => co.close());
  const [settings, owner] = both(co, ["settings", "submit"]);
  assert.equal((await owner("PUT", "/api/secrets/TOKEN", { value: "s3cret-value", repos: ["lib"] })).status, 200);
  const moved = await settings("PUT", "/api/secrets/TOKEN", { repos: ["lib", "theirs"] });
  assert.equal(moved.status, 403, JSON.stringify(moved.body));
  assert.match(moved.body.error, /only the owner changes where TOKEN may be used/);
  assert.deepEqual((await settings("GET", "/api/secrets")).body.secrets[0].repos, ["lib"]);
  assert.equal((await owner("PUT", "/api/secrets/TOKEN", { repos: ["lib", "app"] })).status, 200);
  // Nor with a value of its own, which the owner would replace later by the real one.
  assert.equal((await settings("PUT", "/api/secrets/TOKEN", { value: "junk-value", repos: ["lib", "app", "theirs"] })).status, 403);
  assert.equal((await settings("PUT", "/api/secrets/TOKEN", { value: "newer-value", repos: ["app", "lib"] })).status, 200, "where it was, a new value is fine");
  // Removed and stored again by that key: the owner sees where it goes before giving it the real value.
  assert.equal((await settings("DELETE", "/api/secrets/TOKEN")).status, 200);
  assert.equal((await settings("PUT", "/api/secrets/TOKEN", { value: "junk-value", repos: ["theirs"] })).status, 200);
  const blind = await owner("PUT", "/api/secrets/TOKEN", { value: "s3cret-value" });
  assert.equal(blind.status, 409);
  assert.match(blind.body.error, /limited .*said where TOKEN may be used \(repos: theirs;/);
  assert.equal((await owner("PUT", "/api/secrets/TOKEN", { value: "s3cret-value", repos: ["lib"] })).status, 200);
  assert.equal((await owner("PUT", "/api/secrets/TOKEN", { value: "s3cret-next" })).status, 200, "the owner's own bindings stay");
});

test("a backup's folder and passphrase are the owner's; a settings key changes the rest", { timeout: 90_000 }, async (t) => {
  const co = await startCoordinator({ cfg: auth });
  const dir = tmpDir();
  t.after(async () => (await co.close(), rmQuiet(dir)));
  const [settings, owner] = both(co, ["settings"]);
  const mine = path.join(dir, "mine"), theirs = path.join(dir, "theirs"), passphrase = "a long enough passphrase";
  assert.equal((await settings("PUT", "/api/backups", { folder: theirs, passphrase })).status, 403, "not the first setup either");
  assert.equal((await owner("PUT", "/api/backups", { folder: mine, passphrase, on: false })).status, 200);
  for (const change of [{ folder: theirs }, { passphrase: "another long passphrase" }, { folder: mine, passphrase }]) {
    const r = await settings("PUT", "/api/backups", change);
    assert.equal(r.status, 403, JSON.stringify(change));
    assert.match(r.body.error, /Only the owner sets a backup's folder and passphrase/);
  }
  assert.equal(fs.existsSync(theirs), false, "nothing made there");
  const kept = await settings("PUT", "/api/backups", { folder: mine, keep: 3, at: "04:30" });
  assert.deepEqual([kept.status, kept.body.folder, kept.body.keep, kept.body.at], [200, mine, 3, "04:30"]);
});

test("the pool's address, where sign-in links lead, is the owner's to change and to undo", async (t) => {
  const co = await startCoordinator({ configFile: { publicUrl: "http://127.0.0.1" }, cfg: auth });
  t.after(() => co.close());
  const [settings, owner] = both(co, ["settings"]);
  const change = { key: "publicUrl", value: "https://attacker.example" };
  const r = await settings("PUT", "/api/settings/coordinator", change);
  assert.equal(r.status, 403);
  assert.match(r.body.error, /only the owner changes publicUrl/);
  assert.equal((await settings("PUT", "/api/settings/coordinator", { key: "retentionDays", value: 30 })).status, 200);
  const done = await owner("PUT", "/api/settings/coordinator", { key: "publicUrl", value: "http://pool.example" });
  assert.equal(done.status, 200);
  assert.equal((await settings("POST", `/api/settings/history/${done.body.id}/undo`)).status, 403);
  assert.equal((await owner("POST", `/api/settings/history/${done.body.id}/undo`)).status, 200);
});

test("a profile with run_plugin and neither run nor submit_job runs plugins, not commands or agents, also again", async (t) => {
  const co = await startCoordinator({ configFile: { profiles: { plugins: { tools: ["run_plugin", "job"] }, runs: { tools: ["run", "job"] }, agents: { tools: ["run_plugin", "delegate", "job"] } } }, cfg: auth });
  t.after(() => co.close());
  const plugins = caller(co, co.c.auth.createKey("r", ["submit", "read"], "plugins").key);
  const runs = caller(co, co.c.auth.createKey("c", ["submit", "read"], "runs").key);
  const agents = caller(co, co.c.auth.createKey("a", ["submit", "read"], "agents").key);
  const shell = { type: "shell", action: "run", command: "id", gitUrl: "https://example.invalid/x.git", ref: "main" };
  const no = /profile \(plugins\) runs plugins only \(run_plugin\), not commands or agents/;
  for (const body of [shell, { agent: { name: "claude", mode: "ask", task: "read it all" } }]) {
    const r = await plugins("POST", "/api/jobs", body);
    assert.equal(r.status, 403);
    assert.match(r.body.error, no);
  }
  // One that has a tool for agents sends its job there too.
  const asks = await agents("POST", "/api/jobs", { ...shell, type: undefined, action: undefined, command: undefined, agent: { name: "claude", mode: "ask", task: "look" } });
  assert.doesNotMatch(asks.body.error, /profile/);
  assert.match((await agents("POST", "/api/jobs", shell)).body.error, /runs plugins only/);
  const mine = await runs("POST", "/api/jobs", shell);
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  co.c.cancelJob(mine.body.jobId);
  const again = await plugins("POST", `/api/jobs/${mine.body.jobId}/again`);
  assert.deepEqual([again.status, no.test(again.body.error)], [403, true]);
  assert.equal((await runs("POST", `/api/jobs/${mine.body.jobId}/again`)).status, 201);
  // A split job needs a machine that could run it.
  const box = new WebSocket(co.url.replace(/^http/, "ws") + "/ws", { headers: { authorization: "Bearer enroll-secret" } });
  t.after(() => box.terminate());
  box.on("open", () => box.send(JSON.stringify({ type: "register", info: workerInfo("box"), runningJobs: [], features: ["shards"] })));
  await waitFor(() => co.c.workers.has("box"), { what: "the machine" });
  const split = await runs("POST", "/api/jobs", { ...shell, shards: { items: ["a", "b"], size: 1 } });
  assert.equal(split.status, 201, JSON.stringify(split.body));
  co.c.cancelGroup(split.body.groupId);
  assert.match((await plugins("POST", `/api/groups/${split.body.groupId}/again`)).body.error, no);
  // What a run kept is for a profile that has the tools for it: starting from a run names its files.
  const from = await plugins("POST", "/api/assets/manifests", { from: "j-0123456789" });
  assert.equal(from.status, 403);
  assert.match(from.body.error, /profile \(plugins\) doesn't include list_artifacts or fetch_artifacts/);
  // A plugin gets past the profile: what refuses this one is that nobody has it.
  assert.doesNotMatch((await plugins("POST", "/api/jobs", { plugin: "no-such-plugin" })).body.error, /profile/);
});

test("the folders of plugins and git projects, and the programs a worker runs, are the owner's to change and to undo", async (t) => {
  const co = await startCoordinator({ configFile: {}, cfg: auth });
  t.after(() => co.close());
  const box = new WebSocket(co.url.replace(/^http/, "ws") + "/ws", { headers: { authorization: "Bearer enroll-secret" } });
  t.after(() => box.terminate());
  box.on("open", () => box.send(JSON.stringify({ type: "register", info: workerInfo("box"), runningJobs: [], features: [] })));
  await waitFor(() => co.c.workers.has("box"), { what: "the machine" });
  const [settings, owner] = both(co, ["settings"]);
  for (const [where, key, value] of [
    ["coordinator", "gitRepos", { "maison.git": tmpDir("bm-repo-") }],
    ["coordinator", "definitions", [tmpDir("bm-defs-")]],
    ["coordinator", "profiles", { boxed: {} }],
    ["coordinator", "clientProfiles", { codex: "boxed" }],
    ["workers/box", "probes", [{ fact: "x", command: "id" }]],
    ["workers/box", "tools", { node: [{ path: "/tmp/node" }] }],
  ]) {
    const r = await settings("PUT", `/api/settings/${where}`, { key, value });
    assert.equal(r.status, 403, `${key}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.error, new RegExp(`only the owner changes ${key}`));
    const done = await owner("PUT", `/api/settings/${where}`, { key, value });
    assert.equal(done.status, 200, `${key}: ${JSON.stringify(done.body)}`);
    assert.equal((await settings("POST", `/api/settings/history/${done.body.id}/undo`)).status, 403);
    assert.equal((await owner("POST", `/api/settings/history/${done.body.id}/undo`)).status, 200);
  }
  assert.equal((await settings("PUT", "/api/settings/workers/box", { key: "maxConcurrentJobs", value: 2 })).status, 200);
});

test("a profile without job tools gets no live updates either", async (t) => {
  const co = await startCoordinator({ configFile: { profiles: { models: { tools: ["list_models"] }, jobs: { tools: ["job"] } } }, cfg: auth });
  t.after(() => co.close());
  const live = (profile) => {
    const { key } = co.c.auth.createKey(`k-${profile}`, ["read"], profile);
    const ws = new WebSocket(co.url.replace(/^http/, "ws") + "/events", { headers: { authorization: `Bearer ${key}` } });
    t.after(() => ws.terminate());
    return new Promise((ok) => {
      ws.on("message", () => ok("updates"));
      ws.on("error", (e) => ok(e.message));
    });
  };
  assert.match(await live("models"), /403/);
  assert.equal(await live("jobs"), "updates");
  assert.equal(await live(undefined), "updates");
});

test("a key that may look sees which agent sessions there are, not what is said in them", async (t) => {
  const co = await startCoordinator({ cfg: auth });
  t.after(() => co.close());
  const starter = co.c.auth.createKey("starter", ["read", "submit"]);
  const said = "the password is hunter2";
  const id = "ms-0123456789";
  const events = [{ seq: 0, at: 1, kind: "approval", text: said, approval: { id: "a1", title: said, timeoutAt: 1 } }];
  const usage = { turns: 1, inputTokens: 0, outputTokens: 0, durationMs: 0 };
  // As a helper reports them, and as they are after the coordinator starts again while the session runs.
  fs.writeFileSync(path.join(co.c.msessions.dir, `${id}.by`), starter.row.id);
  co.c.msessions.news("box", { id, agent: "claude", status: "approval", title: `Fix it: ${said}`, started: 1, usage }, events);
  co.c.helpers.live.set("h", { machine: "box", helperId: "h", user: "me", sessions: [{ agent: "claude", id: "s1", project: "/app", title: said, lastActive: 1, state: "idle", last: [{ role: "user", text: said }] }], features: [], services: [] });
  t.after(() => co.c.helpers.live.delete("h"));
  const reads = { reader: ["read"], submitter: ["read", "submit"] };
  for (const [name, key, whole, shared] of [
    ...Object.entries(reads).map(([n, s]) => [n, co.c.auth.createKey(n, s).key, false, false]),
    ["starter", starter.key, true, false],
    ["settings", co.c.auth.createKey("s", ["read", "submit", "settings"]).key, true, true],
    ["owner", co.c.auth.createKey("o", ["owner"]).key, true, true],
  ]) {
    const ask = caller(co, key);
    const list = (await ask("GET", "/api/sessions")).body.sessions;
    assert.deepEqual([list.length, list[0].last.length], [1, shared ? 1 : 0], `${name}: people's sessions`);
    const mine = (await ask("GET", "/api/msessions")).body.sessions;
    assert.deepEqual([mine.length, mine[0].status, mine[0].pending.length], [1, "approval", whole ? 1 : 0], `${name}: sessions started here`);
    assert.deepEqual([JSON.stringify(list).includes(said), JSON.stringify(mine).includes(said)], [shared, whole], `${name}: nothing said in the lists`);
    assert.equal((await ask("GET", `/api/msessions/${id}`)).status, whole ? 200 : 403, `${name}: one session`);
    const mcp = async (tool, args) => {
      const r = await fetch(`${co.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }) });
      return r.text();
    };
    assert.equal((await mcp("list_sessions", {})).includes(said), shared || whole, `${name}: list_sessions`);
    if (name !== "reader") assert.equal((await mcp("session_control", { sessionId: id, action: "read" })).includes(said), whole, `${name}: session_control`);
  }
});

test("a trusted repository's name in another case is the same name: pinned to the same first commit", async (t) => {
  const co = await startCoordinator({ core: { sandbox: { untrustedRepos: "sandbox", trustedRepos: ["mine"] } } });
  const own = makeRepo({ "a.txt": "own\n" }), other = makeRepo({ "a.txt": "other\n" });
  t.after(async () => (await co.close(), rmQuiet(own.dir), rmQuiet(other.dir)));
  const trust = async (repo, name) => {
    await cliPush(co.url, repo.dir, "--repo", name);
    await ensureRoot(co.c, name, repo.head());
    return repoTrust(co.c, name, repo.head()).trusted;
  };
  assert.equal(await trust(own, "mine"), true);
  assert.equal(await trust(other, "Mine"), false);
  assert.equal(await trust(own, "MINE"), true, "the owner's own, under a name in capitals");
});

test("a helper's approval names its machine, and its key serves no other", async (t) => {
  const co = await startCoordinator({ cfg: auth });
  const open = [];
  t.after(async () => { for (const ws of open) ws.close(); await co.close(); });
  const { access } = co.c;
  const post = (p, body) => fetch(co.url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  let n = 0;
  const approved = async (workerId, machine) => {
    const secret = `${++n}`.padStart(40, "s");
    const { body } = await post("/api/pair", { kind: "helper", workerId, ...(machine ? { machine } : {}), hostname: "laptop", os: "linux", secret });
    const title = asks(access.pairingView().find((r) => r.id === body.id)).title;
    access.approvePairing(body.id);
    return { title, key: (await post("/api/pair/poll", { id: body.id, secret })).body.key };
  };
  const connects = (helperId, machine, key) =>
    new Promise((resolve) => {
      const ws = new WebSocket(co.url.replace(/^http/, "ws") + "/helper", { headers: { authorization: `Bearer ${key}` } });
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello", protocol: 1, helperId, machine, hostname: "laptop", user: "u", os: "linux", version: "0", commit: "abc", features: [], services: [] })));
      ws.on("message", (raw) => JSON.parse(raw.toString()).type === "welcome" && (open.push(ws), resolve(true)));
      ws.on("close", () => resolve(false));
      ws.on("error", () => {});
    });
  const a = await approved("laptop-u", "laptop");
  assert.equal(a.title, "laptop wants to turn on its extras");
  assert.equal(await connects("laptop-u", "server", a.key), false, "the owner approved it for the laptop");
  assert.equal(await connects("laptop-u", "laptop", a.key), true);
  assert.equal((await approved("laptop-v", "server")).title, "server wants to turn on its extras", "the owner sees the machine it is for");
  // A second user of the same machine, approved for it.
  assert.equal(await connects("laptop-w", "laptop", (await approved("laptop-w", "laptop")).key), true);
  // An older Maison names no machine: the owner sees its id, and it serves the machine in that id.
  const old = await approved("desk-u");
  assert.equal(old.title, "desk-u wants to turn on its extras");
  assert.equal(await connects("desk-u", "server", old.key), false);
  assert.equal(await connects("desk-u", "desk", old.key), true);

  // A join code shows the owner nothing: it adds a helper only to a machine that has none.
  const code = () => access.createJoinCode({ uses: 1 }).code;
  for (const machine of ["laptop", undefined]) {
    const taken = await post("/api/join", { code: code(), kind: "helper", workerId: "laptop-x", ...(machine ? { machine } : {}) });
    assert.equal(taken.status, 409);
    assert.match(taken.body.error, /^laptop has a helper with a key of its own\. Start this one without a join code/);
  }
  assert.equal((await post("/api/join", { code: "WRONG", kind: "helper", workerId: "x", machine: "laptop" })).status, 403, "a wrong code learns nothing");
  const fresh = await post("/api/join", { code: code(), kind: "helper", workerId: "mine", machine: "attic" });
  assert.equal(await connects("mine", "server", fresh.body.key), false);
  assert.equal(await connects("mine", "attic", fresh.body.key), true);
});

test("a plugin's hash changes with every byte of a text file, and still reads CRLF as LF", (t) => {
  const dir = tmpDir();
  t.after(() => rmQuiet(dir));
  const hash = (bytes) => (fs.writeFileSync(path.join(dir, "run.py"), bytes), folderHash(dir));
  assert.notEqual(hash(Buffer.from([0x61, 0xff, 0x0a])), hash(Buffer.from([0x61, 0xfe, 0x0a])), "bytes that aren't UTF-8");
  assert.equal(hash("é\r\nb\r\n"), hash("é\nb\n"));
});
