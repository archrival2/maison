// Live sessions from the dashboard. A machine's helper starts Claude Code (stream-json with permission
// prompts as control requests), Codex (its app-server) and Copilot CLI (ACP) in a snapshot of a repository; the
// coordinator relays follow-ups, approvals (a timeout denies) and stops; a denied or timed-out approval leaves the
// snapshot unchanged and the user's own checkout is never touched; an idle session the user started is continued
// on a copy; a session over budget is stopped and says why; an agent that can't start says why, and nothing else
// is affected. The agents here are stand-ins that speak each protocol.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { startCoordinator, tmpDir, waitFor, rmQuiet, makeRepo, SLOW } from "../helpers.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { fakeAgents, startHelper } from "../fake-agents.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";
import { ManagedSessions, READS, snapshotFolder } from "../../packages/worker/dist/helper/managed.js";

/** fetch()'s shape over HTTPS with the test coordinator's CA. */
const httpsCall = (ca) => (url, o = {}) =>
  new Promise((resolve, reject) => {
    const r = https.request(url, { method: o.method ?? "GET", headers: o.headers ?? {}, ca }, (res) => {
      let b = "";
      res.on("data", (d) => (b += d));
      res.on("end", () => resolve({ status: res.statusCode, text: async () => b, json: async () => JSON.parse(b), clone() { return this; } }));
    });
    r.on("error", reject);
    r.end(o.body);
  });

test("Claude reads without asking only in the session's folder: a rule without a path would allow every file", () => {
  assert.deepEqual(READS.split(","), ["Read", "Glob", "Grep"].map((t) => `${t}(./**)`));
});

test("managed sessions: three agents, follow-ups, approvals (allow, deny, timeout), budgets, continue, and an agent that can't start", async () => {
  const root = tmpDir("bm-msess-");
  const repo = makeRepo({ "a.txt": "hello\n" }).dir;
  const repos = repo;
  fs.writeFileSync(path.join(repo, "wip.txt"), "uncommitted\n");
  const stores = { claude: path.join(root, "claude") };
  const fakes = fakeAgents(path.join(root, "bin"));
  const co = await startCoordinator();
  const h1 = startHelper(co.url, "box1", { features: { agentStart: { enabled: true, allowWithoutAuth: true, folders: [repos], approvalTimeoutSec: 2, agents: fakes }, agentSessions: { enabled: true, folders: [repos], stores } } }, { CLAUDE_CONFIG_DIR: stores.claude });
  // box2: claude turned off, codex missing: their start options say why; copilot works.
  const h2 = startHelper(co.url, "box2", { features: { agentStart: { enabled: true, allowWithoutAuth: true, folders: [repos], agents: { claude: false, codex: path.join(root, "no-such-codex"), copilot: fakes.copilot } } } });
  // box3: the same agents, but its user didn't opt in: on this coordinator without keys it starts none.
  const h3 = startHelper(co.url, "box3", { features: { agentStart: { enabled: true, folders: [repos], agents: fakes } } });
  const get = async (p) => (await fetch(co.url + p)).json();
  const post = async (p, b) => {
    const r = await fetch(co.url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b ?? {}) });
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(`${r.status} ${j.error}`), { status: r.status });
    return j;
  };
  const session = (id) => get(`/api/msessions/${id}`);
  const until = async (id, pred, what) => {
    let v;
    await waitFor(async () => pred((v = await session(id))), { timeoutMs: 20_000 * SLOW, what }).catch((e) => {
      throw new Error(`${e.message}: ${JSON.stringify(v).slice(-1500)}`);
    });
    return v;
  };
  const said = (v) => v.events.filter((e) => e.kind === "assistant").map((e) => e.text);
  const statusIs = (s) => (v) => v.session.status === s;
  const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" });
  try {
    await inner();
  } catch (e) {
    e.message += `\n${e.stack}\n--- box1 helper:\n${h1.log().slice(-3000)}`;
    throw e;
  } finally {
    await h1.stop();
    await h2.stop();
    await h3.stop();
    await co.close();
    rmQuiet(root);
    rmQuiet(repo);
  }
  async function inner() {
    await waitFor(async () => (await get("/api/msessions/options")).options.every((o) => o.machines.some((m) => m.machine === "box1") && (o.agent !== "copilot" || o.machines.some((m) => m.machine === "box2"))), { timeoutMs: 20_000 * SLOW, what: "all three agents startable on box1, copilot on box2" }).catch((e) => {
      throw new Error(`${e.message}\n${h1.log()}`);
    });
    const opts = (await get("/api/msessions/options")).options;
    const byAgent = Object.fromEntries(opts.map((o) => [o.agent, o]));
    assert.deepEqual(byAgent.copilot.machines.map((m) => m.machine).sort(), ["box1", "box2"]);
    assert.ok(!byAgent.codex.machines.some((m) => m.machine === "box2"));
    assert.ok(byAgent.codex.notes.some((n) => n.machine === "box2"), "box2 says why codex can't start there");
    // Without keys, a helper whose user didn't opt in starts nothing and says why; the opted-in ones are marked.
    await waitFor(async () => (await get("/api/msessions/options")).options.every((o) => o.notes.some((n) => n.machine === "box3" && /without keys/.test(n.why))), { timeoutMs: 20_000 * SLOW, what: "box3 says why" });
    for (const o of (await get("/api/msessions/options")).options) {
      assert.ok(!o.machines.some((m) => m.machine === "box3"), `${o.agent} not startable on box3`);
      assert.match(o.notes.find((n) => n.machine === "box3").why, /runs without keys.*switches over to keys.*agentStart\.allowWithoutAuth/);
      assert.ok(o.machines.every((m) => m.withoutAuth), `${o.agent}: box1 and box2 are marked without keys`);
    }
    await assert.rejects(post("/api/msessions", { agent: "codex", prompt: "hi", path: repo, machine: "box3" }), /409 codex can't be started on box3: the coordinator runs without keys/);
    await assert.rejects(post("/api/msessions", { agent: "claude", prompt: "hi", path: repo, machine: "box2" }), /claude can't be started on box2/);

    for (const agent of ["claude", "codex", "copilot"]) {
      const { session: s, machine } = await post("/api/msessions", { agent, prompt: "hello", path: repo, machine: "box1" });
      assert.equal(machine, "box1");
      await until(s.id, (v) => v.session.status === "waiting" && said(v).length === 1, `${agent}: first answer`);
      assert.ok(!fs.existsSync(path.join(repo, "x.txt")));
      // Follow-up 1: allowed edit.
      await post(`/api/msessions/${s.id}/send`, { text: "EDIT allowed" });
      let v = await until(s.id, statusIs("approval"), `${agent}: approval asked`);
      const ap = v.events.find((e) => e.approval).approval;
      assert.match(ap.title, /allowed|edit|Write/i);
      assert.equal((await get("/api/msessions")).sessions.find((x) => x.id === s.id).pending.length, 1, "the pending approval is listed");
      await post(`/api/msessions/${s.id}/approve`, { approvalId: ap.id, allow: true });
      v = await until(s.id, (v) => said(v).some((t) => t === "wrote allowed.txt") && v.session.status === "waiting", `${agent}: allowed edit done`);
      const d1 = (await get(`/api/msessions/${s.id}/diff`)).diff;
      assert.match(d1, /allowed\.txt/);
      assert.doesNotMatch(d1, /wip\.txt/, "the uncommitted file is part of the snapshot, not of the session's change");
      // Follow-up 2: denied; the snapshot stays as it was.
      await post(`/api/msessions/${s.id}/send`, { text: "EDIT denied" });
      v = await until(s.id, (v) => v.events.filter((e) => e.approval).length === 2, `${agent}: second approval`);
      await post(`/api/msessions/${s.id}/approve`, { approvalId: v.events.filter((e) => e.approval)[1].approval.id, allow: false });
      await until(s.id, (v) => said(v).includes("not allowed to write denied.txt") && v.session.status === "waiting", `${agent}: denied`);
      // A third: nobody answers; the timeout denies.
      await post(`/api/msessions/${s.id}/send`, { text: "EDIT late" });
      v = await until(s.id, (v) => said(v).includes("not allowed to write late.txt"), `${agent}: timed out`);
      assert.equal(v.events.filter((e) => e.decision).at(-1).decision.by, "timeout");
      assert.equal((await get(`/api/msessions/${s.id}/diff`)).diff, d1, "denied and timed-out edits left the snapshot unchanged");
      assert.ok(v.session.usage.turns >= 4, `${agent}: usage counted (${JSON.stringify(v.session.usage)})`);
      await post(`/api/msessions/${s.id}/stop`);
      v = await until(s.id, statusIs("stopped"), `${agent}: stopped`);
      await assert.rejects(post(`/api/msessions/${s.id}/send`, { text: "more" }), /409/);
      await waitFor(() => fs.existsSync(path.join(co.home, "msessions", `${s.id}.diff`)) || fs.readdirSync(co.home, { recursive: true }).some((f) => String(f).endsWith(`${s.id}.diff`)), { what: `${agent}: diff kept` });
    }
    // The user's checkout: untouched.
    assert.equal(execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }), head);
    assert.deepEqual(fs.readdirSync(repo).sort(), [".git", "a.txt", "wip.txt"]);

    // Over budget: stopped and reported.
    const { session: b } = await post("/api/msessions", { agent: "claude", prompt: "one", path: repo, budget: { turns: 1 } });
    await until(b.id, statusIs("waiting"), "budget session answered");
    await post(`/api/msessions/${b.id}/send`, { text: "two" });
    const over = await until(b.id, statusIs("failed"), "stopped over budget");
    assert.match(over.session.stopped, /over its turn budget \(1\)/);
    // A path outside the folders is refused.
    await assert.rejects(post("/api/msessions", { agent: "codex", prompt: "x", path: root, machine: "box1" }), /not inside the folders/);
    // No machine named: one that can, here copilot on either box.
    const { machine: picked } = await post("/api/msessions", { agent: "copilot", prompt: "anywhere", path: repo });
    assert.ok(["box1", "box2"].includes(picked));

    // Continue an idle Claude Code session on a copy; an open one is refused.
    const proj = path.join(stores.claude, "projects", repo.replace(/[^A-Za-z0-9]/g, "-"));
    fs.mkdirSync(proj, { recursive: true });
    const now = Date.now();
    const line = (o) => JSON.stringify(o) + "\n";
    const idle = path.join(proj, "11111111-aaaa-bbbb-cccc-000000000001.jsonl");
    fs.writeFileSync(idle, line({ type: "user", cwd: repo, sessionId: "11111111-aaaa-bbbb-cccc-000000000001", timestamp: new Date(now - 7200_000).toISOString(), message: { role: "user", content: "old work" } }) + line({ type: "assistant", cwd: repo, sessionId: "11111111-aaaa-bbbb-cccc-000000000001", timestamp: new Date(now - 7100_000).toISOString(), message: { id: "x", content: [{ type: "text", text: "done" }], stop_reason: "end_turn" } }));
    fs.utimesSync(idle, new Date(now - 3600_000), new Date(now - 3600_000));
    const open = path.join(proj, "11111111-aaaa-bbbb-cccc-000000000002.jsonl");
    fs.writeFileSync(open, line({ type: "user", cwd: repo, sessionId: "11111111-aaaa-bbbb-cccc-000000000002", timestamp: new Date().toISOString(), message: { role: "user", content: "busy" } }));
    const hash = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
    const before = hash(idle);
    await waitFor(async () => (await get("/api/sessions")).sessions.length === 2, { timeoutMs: 15_000 * SLOW, what: "the user's sessions listed" });
    await assert.rejects(post("/api/sessions/box1/claude/11111111-aaaa-bbbb-cccc-000000000002/continue", { prompt: "go on" }), /never writes into a session that is open.*Remote Control/);
    const { session: c } = await post("/api/sessions/box1/claude/11111111-aaaa-bbbb-cccc-000000000001/continue", { prompt: "go on" });
    const cv = await until(c.id, (v) => said(v).includes("resumed 11111111-aaaa-bbbb-cccc-000000000001"), "continued");
    assert.equal(cv.session.from.id, "11111111-aaaa-bbbb-cccc-000000000001");
    assert.equal(cv.session.agentSessionId, "fork-of-11111111-aaaa-bbbb-cccc-000000000001", "a fork: a new id");
    assert.equal(hash(idle), before, "the original session file is unchanged");
    // Over MCP: a follow-up, its approval answered, the diff, list_sessions, stop.
    const mcp = async (name, args) => {
      const r = await fetch(`${co.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      const t = await r.text();
      const j = JSON.parse(t.includes("data:") ? t.split("\n").find((l) => l.startsWith("data:")).slice(5) : t);
      if (j.error) throw new Error(JSON.stringify(j.error));
      return j.result.content.map((x) => x.text).join("\n");
    };
    const { session: m } = await post("/api/msessions", { agent: "codex", prompt: "start", path: repo, machine: "box1" });
    await until(m.id, statusIs("waiting"), "mcp session ready");
    const asked = await mcp("session_send", { sessionId: m.id, text: "EDIT viamcp", wait: 20 });
    assert.match(asked, /WAITING FOR AN APPROVAL/);
    const apId = asked.match(/APPROVAL (ap-[0-9a-f]+)/)[1];
    const answered = await mcp("session_control", { sessionId: m.id, action: "approve", approvalId: apId, wait: 20 });
    assert.match(answered, /wrote viamcp\.txt/);
    assert.match(await mcp("session_control", { sessionId: m.id, action: "diff" }), /viamcp\.txt/);
    const listed = await mcp("list_sessions", {});
    assert.match(listed, new RegExp(`${m.id}: codex on box1`));
    assert.match(listed, /codex: box1 \(9\.9\.9[^)]*, without keys\); not on .*box2: /);
    assert.match(listed, /WARNING: live sessions \(start_session\) start agents on box1, box2 although this coordinator runs without keys/);
    assert.match(await mcp("list_agents", {}), /WARNING: live sessions/);
    assert.match(await mcp("session_control", { sessionId: m.id, action: "stop" }), /ended/);
    const page = await fetch(`${co.url}/live?id=${m.id}`);
    assert.equal(page.status, 200);
    assert.equal(page.url, `${co.url}/sessions?id=${m.id}`, "the old address leads to the new page");
    assert.match(await page.text(), /sessions\.js/);
    // One that has ended goes on in a new session: it resumes the agent's own session, keeps the changes made so far,
    // and its diff counts them too.
    await assert.rejects(post(`/api/msessions/${m.id}/continue`, { prompt: " " }), /400 a prompt is needed/);
    const { session: r2, machine: r2on } = await post(`/api/msessions/${m.id}/continue`, { prompt: "EDIT second" });
    assert.equal(r2on, "box1");
    const again = await until(r2.id, statusIs("approval"), "the continued session asks");
    assert.equal(again.session.agentSessionId, "fork-of-th-1");
    assert.equal(again.session.repo, path.basename(repo), "named after the project, not after its copy");
    await assert.rejects(post(`/api/msessions/${r2.id}/continue`, { prompt: "x" }), /409 .*still running/);
    await post(`/api/msessions/${r2.id}/approve`, { approvalId: again.events.find((e) => e.approval).approval.id, allow: true });
    await until(r2.id, statusIs("waiting"), "the continued session's edit");
    const both = (await get(`/api/msessions/${r2.id}/diff`)).diff;
    assert.match(both, /viamcp\.txt/, "the first session's change");
    assert.match(both, /second\.txt/, "and its own");
    // The projects a machine offers, and looking again on request.
    const offer = await post("/api/msessions/check");
    assert.deepEqual(offer.folders.find((f) => f.machine === "box1").projects, [repo]);
    assert.deepEqual(offer.budget, { turns: 50, minutes: 60 });
    // The list says what runs where.
    const list = (await get("/api/msessions")).sessions;
    assert.ok(list.length >= 6 && list.every((x) => x.machine && x.usage));
  }
});

test("with keys required (over HTTPS, its key pinned), a helper starts agents without opting in, and an unkeyed start is refused", async () => {
  const root = tmpDir("bm-msess-auth-");
  const repo = makeRepo({ "a.txt": "hello\n" }).dir;
  const fakes = fakeAgents(path.join(root, "bin"));
  const t = ensureTls(path.join(root, "tls"), "https://127.0.0.1");
  const co = await startCoordinator({ tls: t, cfg: { publicUrl: "https://127.0.0.1", requireAuth: true, enrollmentToken: "e", clientToken: "c" } });
  const { key } = co.c.auth.createKey("helper box1-me", ["helper"]);
  const { key: owner } = co.c.auth.createKey("owner", ["owner"]);
  const h = startHelper(co.url, "box1", { key, features: { agentStart: { enabled: true, folders: [repo], agents: fakes } } });
  const fetch = httpsCall(t.ca);
  const call = (p, b, k) => fetch(co.url + p, { method: b ? "POST" : "GET", headers: { "content-type": "application/json", ...(k ? { authorization: `Bearer ${k}` } : {}) }, ...(b ? { body: JSON.stringify(b) } : {}) });
  try {
    await waitFor(async () => (await (await call("/api/msessions/options", undefined, owner)).json()).options.every((o) => o.machines.some((m) => m.machine === "box1")), { timeoutMs: 20_000 * SLOW, what: "agents startable" }).catch((e) => {
      throw new Error(`${e.message}\n${h.log()}`);
    });
    const opts = (await (await call("/api/msessions/options", undefined, owner)).json()).options;
    assert.ok(opts.every((o) => o.machines.every((m) => !m.withoutAuth)), "not marked: keys are required");
    assert.equal((await call("/api/msessions", { agent: "codex", prompt: "hi", path: repo })).status, 401, "no key: refused");
    const r = await call("/api/msessions", { agent: "codex", prompt: "hi", path: repo }, owner);
    assert.equal(r.status, 201, await r.clone().text());
    const id = (await r.json()).session.id;
    assert.equal((await call(`/api/msessions/${id}/send`, { text: "x" })).status, 401, "steering without a key: refused");
    assert.equal((await call(`/api/msessions/${id}/stop`, {}, owner)).status, 200);
  } finally {
    await h.stop();
    await co.close();
    rmQuiet(root);
    rmQuiet(repo);
  }
});

test("a helper that reloads helper.json keeps its agents startable while it checks them again", async () => {
  // The helper says hello again on the same connection when helper.json changes (it also writes its key and the
  // coordinator's pin there). The coordinator used to forget the agents until the new check came back, so a start
  // in between was refused with "still checking which agents it can start".
  const root = tmpDir("bm-msess-reload-");
  const repo = makeRepo({ "a.txt": "hello\n" }).dir;
  const fakes = fakeAgents(path.join(root, "bin"));
  const co = await startCoordinator();
  const features = { agentStart: { enabled: true, allowWithoutAuth: true, folders: [repo], agents: fakes } };
  const h = startHelper(co.url, "box1", { features });
  const ready = async () => (await (await fetch(co.url + "/api/msessions/options")).json()).options.every((o) => o.machines.some((m) => m.machine === "box1"));
  try {
    await waitFor(ready, { timeoutMs: 20_000 * SLOW, what: "agents startable" });
    const file = path.join(h.home, "helper.json");
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...cfg, features: { ...features, agentStart: { ...features.agentStart, approvalTimeoutSec: 7 } } }));
    let misses = 0;
    let checks = 0;
    const end = Date.now() + 3000 * SLOW;
    while (Date.now() < end) {
      checks++;
      if (!(await ready())) misses++;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.match(h.log(), /helper\.json changed; settings reloaded/, "the reload happened");
    assert.equal(misses, 0, `agents weren't startable in ${misses} of ${checks} checks during the reload`);
  } finally {
    await h.stop();
    await co.close();
    rmQuiet(root);
    rmQuiet(repo);
  }
});

test("over plain HTTP, a coordinator saying keys are required isn't believed: the helper starts no agents", async () => {
  const root = tmpDir("bm-msess-spoof-");
  const repo = makeRepo({ "a.txt": "hello\n" }).dir;
  const fakes = fakeAgents(path.join(root, "bin"));
  // As a machine on the network posing as the coordinator would: plain HTTP, "keys required".
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "c" } });
  const { key } = co.c.auth.createKey("helper box1-me", ["helper"]);
  const { key: owner } = co.c.auth.createKey("owner", ["owner"]);
  const h = startHelper(co.url, "box1", { key, features: { agentStart: { enabled: true, folders: [repo], agents: fakes } } });
  const options = async () => (await (await fetch(`${co.url}/api/msessions/options`, { headers: { authorization: `Bearer ${owner}` } })).json()).options;
  try {
    await waitFor(async () => (await options()).some((o) => o.notes?.some((n) => n.machine === "box1" && /plain HTTP/.test(n.why))), { timeoutMs: 20_000 * SLOW, what: "box1's notes" }).catch((e) => {
      throw new Error(`${e.message}\n${h.log()}`);
    });
    const opts = await options();
    assert.ok(opts.every((o) => !o.machines.some((m) => m.machine === "box1")), "no agent startable on box1");
    assert.match(opts.flatMap((o) => o.notes ?? []).find((n) => n.machine === "box1").why, /says it requires keys, but this helper reaches it over plain HTTP without its pinned key/);
    assert.match(h.log(), /it says it requires keys, which can't be checked over plain HTTP/);
  } finally {
    await h.stop();
    await co.close();
    rmQuiet(root);
    rmQuiet(repo);
  }
});

test("a session is its starter's; allowing an agent's request is the owner's alone (REST, MCP, dashboard); continuing needs settings; profiles hold", async () => {
  const root = tmpDir("bm-msess-own-");
  const repo = makeRepo({ "a.txt": "hello\n" }).dir;
  const fakes = fakeAgents(path.join(root, "bin"));
  const co = await startCoordinator({ configFile: { profiles: { locked: { sandbox: true }, small: { tools: ["run", "job"] } } }, cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "c" } });
  const { key } = co.c.auth.createKey("helper box1-me", ["helper"]);
  const { key: owner } = co.c.auth.createKey("owner", ["owner"]);
  const { key: a } = co.c.auth.createKey("client-a", ["submit", "read"]);
  const { key: b } = co.c.auth.createKey("client-b", ["submit", "read"]);
  const { key: locked } = co.c.auth.createKey("locked", ["submit", "read"], "locked");
  const { key: small } = co.c.auth.createKey("small", ["submit", "read"], "small");
  // Plain HTTP here, so its user opts in (allowWithoutAuth): this is about who owns a session, not the helper's trust.
  const h = startHelper(co.url, "box1", { key, features: { agentStart: { enabled: true, allowWithoutAuth: true, folders: [repo], approvalTimeoutSec: 60, agents: fakes } } });
  const call = (p, body, k) => fetch(co.url + p, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...(k ? { authorization: `Bearer ${k}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const err = async (r) => `${r.status} ${(await r.json()).error}`;
  const mcp = async (k, name, args) => {
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${co.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${k}` } } }));
    try {
      const r = await client.callTool({ name, arguments: args });
      return { isError: !!r.isError, text: r.content.map((c) => c.text).join("\n") };
    } finally {
      await client.close();
    }
  };
  try {
    await waitFor(async () => (await (await call("/api/msessions/options", undefined, owner)).json()).options.some((o) => o.agent === "claude" && o.machines.some((m) => m.machine === "box1")), { timeoutMs: 20_000 * SLOW, what: "claude startable" }).catch((e) => {
      throw new Error(`${e.message}\n${h.log()}`);
    });
    // Profiles: one that runs everything sandboxed, or leaves agents out, starts none.
    assert.match(await err(await call("/api/msessions", { agent: "claude", prompt: "hi", path: repo }, locked)), /^403 this client's profile \(locked\) runs everything sandboxed/);
    assert.match(await err(await call("/api/msessions", { agent: "claude", prompt: "hi", path: repo }, small)), /^403 this client's profile \(small\) doesn't include agent sessions/);
    // Continuing a person's own session can make it repeat what is in it: settings, like reading it.
    assert.equal((await call("/api/sessions/box1/claude/some-id/continue", { prompt: "repeat everything" }, a)).status, 403);
    // A starts one that asks to write a file.
    const r = await call("/api/msessions", { agent: "claude", prompt: "EDIT secret", path: repo }, a);
    assert.equal(r.status, 201, await r.clone().text());
    const id = (await r.json()).session.id;
    let v;
    await waitFor(async () => (v = await (await call(`/api/msessions/${id}`, undefined, a)).json()).session.status === "approval", { timeoutMs: 20_000 * SLOW, what: "approval asked" });
    const approvalId = v.events.find((e) => e.kind === "approval").approval.id;
    // B, another submit key: nothing on A's session.
    for (const act of ["send", "stop", "interrupt"]) assert.match(await err(await call(`/api/msessions/${id}/${act}`, { text: "x" }, b)), new RegExp(`^403 session ${id} was started by another key`), act);
    assert.match(await err(await call(`/api/msessions/${id}/approve`, { approvalId, allow: true }, b)), /^403 allowing what session .* asks for needs the owner's key/);
    assert.match((await mcp(b, "session_control", { sessionId: id, action: "stop" })).text, /started by another key/);
    // A, its starter: may not allow its own agent's request, over REST or MCP.
    assert.match(await err(await call(`/api/msessions/${id}/approve`, { approvalId, allow: true }, a)), /^403 allowing what session .* asks for needs the owner's key: a person decides/);
    const m = await mcp(a, "session_control", { sessionId: id, action: "approve", approvalId, wait: 1 });
    assert.ok(m.isError, m.text);
    assert.match(m.text, /needs the owner's key/);
    assert.equal((await (await call(`/api/msessions/${id}`, undefined, a)).json()).session.status, "approval", "still waiting for a person");
    // The owner allows it.
    assert.equal((await call(`/api/msessions/${id}/approve`, { approvalId, allow: true }, owner)).status, 200);
    await waitFor(async () => (await (await call(`/api/msessions/${id}`, undefined, a)).json()).events.some((e) => e.kind === "assistant" && /wrote secret\.txt/.test(e.text)), { timeoutMs: 20_000 * SLOW, what: "allowed" });
    // A may steer and stop its own; denying is allowed to it.
    await waitFor(async () => (await (await call(`/api/msessions/${id}`, undefined, a)).json()).session.status === "waiting", { timeoutMs: 20_000 * SLOW, what: "idle" });
    assert.equal((await call(`/api/msessions/${id}/send`, { text: "EDIT again" }, a)).status, 200);
    await waitFor(async () => (v = await (await call(`/api/msessions/${id}`, undefined, a)).json()).session.status === "approval", { timeoutMs: 20_000 * SLOW, what: "second approval" });
    const second = v.events.filter((e) => e.kind === "approval").at(-1).approval.id;
    assert.equal((await call(`/api/msessions/${id}/approve`, { approvalId: second, allow: false }, a)).status, 200, "the starter may deny");
    assert.equal((await call(`/api/msessions/${id}/stop`, {}, a)).status, 200);
    // Another key can't go on with it either; its starter can.
    assert.match(await err(await call(`/api/msessions/${id}/continue`, { prompt: "x" }, b)), /^403 session .* started by another key/);
    assert.equal((await call(`/api/msessions/${id}/continue`, { prompt: "go on" }, a)).status, 201);
  } finally {
    await h.stop();
    await co.close();
    rmQuiet(root);
    rmQuiet(repo);
  }
});

test("at most KEEP_SESSIONS managed sessions are kept in memory; the oldest ended ones go, a live one stays", async () => {
  const { MSessions, KEEP_SESSIONS } = await import("../../packages/coordinator/dist/msessions.js");
  const dir = tmpDir("bm-ms-keep-");
  try {
    fs.mkdirSync(path.join(dir, "artifacts"));
    const helpers = { msession: async () => ({ ok: false }) };
    const ms = new MSessions({ artifacts: { dir: path.join(dir, "artifacts") } }, helpers);
    const state = (i, status) => ({ id: `ms-${String(i).padStart(10, "0")}`, agent: "claude", status, started: 1_000 + i });
    helpers.onMsession("m", state(0, "running"), []);
    for (let i = 1; i <= KEEP_SESSIONS + 20; i++) helpers.onMsession("m", state(i, "stopped"), []);
    const ids = ms.list({}).length;
    assert.equal(ms.rows.size, KEEP_SESSIONS);
    assert.ok(ms.rows.has(state(0).id), "the live one, though it is the oldest");
    assert.ok(!ms.rows.has(state(1).id) && ms.rows.has(state(KEEP_SESSIONS + 20).id), "the oldest ended ones went");
    assert.ok(ids <= 200, "the list is still at most 200");
    assert.ok(fs.existsSync(path.join(dir, "msessions", `${state(1).id}.json`)), "each is still in its file");
    // What was said since it started is written down when the coordinator stops.
    const said = (n) => Array.from({ length: n }, (_, seq) => ({ seq, at: 1, kind: "assistant", text: `t${seq}` }));
    const file = () => JSON.parse(fs.readFileSync(path.join(dir, "msessions", `${state(0).id}.json`), "utf8"));
    helpers.onMsession("m", state(0, "running"), said(4), "me");
    ms.saveRunning();
    assert.equal(file().events.length, 4);
    // Stopped while its helper is away: when it is back, what was said meanwhile isn't lost, and the end stays the end.
    helpers.find = () => undefined;
    await ms.act(state(0).id, "msession.stop");
    helpers.onMsession("m", state(0, "running"), said(7), "me");
    helpers.onMsession("m", state(0, "stopped"), said(9), "me");
    assert.deepEqual(ms.get(state(0).id).events.map((e) => e.seq), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  } finally {
    rmQuiet(dir);
  }
});

test("of more sessions on disk than are kept in memory, the newest come back", async () => {
  const { MSessions, KEEP_SESSIONS } = await import("../../packages/coordinator/dist/msessions.js");
  const dir = tmpDir("bm-ms-back-");
  try {
    fs.mkdirSync(path.join(dir, "msessions"));
    // The newest have the lowest ids.
    for (let i = 0; i < KEEP_SESSIONS + 20; i++) {
      const id = `ms-${String(i).padStart(10, "0")}`, f = path.join(dir, "msessions", `${id}.json`);
      fs.writeFileSync(f, JSON.stringify({ machine: "m", at: 1, events: [], state: { id, agent: "claude", status: "stopped", started: 1 } }));
      fs.utimesSync(f, 1e9 - i, 1e9 - i);
    }
    const ms = new MSessions({ artifacts: { dir: path.join(dir, "artifacts") } }, {});
    assert.equal(ms.rows.size, KEEP_SESSIONS);
    assert.ok(ms.rows.has("ms-0000000000"));
  } finally {
    rmQuiet(dir);
  }
});

test("a session ends with its helper and says why, and goes on with Continue; a lost connection alone ends none", async () => {
  const root = tmpDir("bm-mend-"), home = tmpDir("bm-mend-h-"), repo = makeRepo({ "a.txt": "hello\n" }).dir;
  const build = path.join(root, "build-info.json");
  fs.writeFileSync(build, JSON.stringify({ commit: "aaaaaaa" }));
  let co = await startCoordinator();
  const { port } = co;
  const cfg = { features: { agentStart: { enabled: true, allowWithoutAuth: true, folders: [repo], agents: fakeAgents(path.join(root, "bin")) } } };
  const up = (cmd = "serve") => startHelper(co.url, "box1", cfg, { MAISON_HELPER_BUILD_INFO: build }, { cmd, home });
  const call = async (method, p, b) => {
    const r = await fetch(co.url + p, { method, headers: { connection: "close", "content-type": "application/json" }, ...(b ? { body: JSON.stringify(b) } : {}) });
    const j = await r.json();
    if (!r.ok) throw new Error(`${r.status} ${j.error}`);
    return j;
  };
  const get = async (id) => (await call("GET", `/api/msessions/${id}`)).session;
  const until = (id, status) => waitFor(async () => (await get(id)).status === status, { timeoutMs: 20_000 * SLOW, what: `${id} ${status}` }).catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify(await call("GET", `/api/msessions/${id}`))}`); });
  const ready = () => waitFor(async () => (await call("GET", "/api/msessions/options")).options.find((o) => o.agent === "codex").machines.length, { timeoutMs: 30_000 * SLOW, what: "codex" });
  const start = async (b = { agent: "codex", prompt: "hello", path: repo }, to = "/api/msessions") => {
    const id = (await call("POST", to, b)).session.id;
    await until(id, "waiting");
    return id;
  };
  const gone = async (h) => {
    h.p.kill("SIGKILL");
    await waitFor(() => !co.c.helpers.find("box1"), { what: "the helper gone" });
  };
  let h = up();
  try {
    await ready();
    const a = await start();
    // The connection breaks and comes back: the same helper, the same session.
    const ws = co.c.helpers.find("box1").ws;
    ws.terminate();
    await waitFor(() => { const n = co.c.helpers.find("box1"); return n && n.ws !== ws; }, { timeoutMs: 20_000 * SLOW, what: "the helper back" });
    await call("POST", `/api/msessions/${a}/send`, { text: "EDIT done" });
    await until(a, "approval");
    const asked = (await call("GET", "/api/msessions")).sessions.find((s) => s.id === a).pending[0];
    await call("POST", `/api/msessions/${a}/approve`, { approvalId: asked.id, allow: true });
    await until(a, "waiting");
    await call("POST", `/api/msessions/${a}/send`, { text: "EDIT x" });
    await until(a, "approval");
    // Its helper dies under it.
    await gone(h);
    h = up();
    await until(a, "failed");
    assert.match((await get(a)).stopped, /helper on this machine was restarted/);
    assert.deepEqual((await call("GET", "/api/msessions")).sessions.find((s) => s.id === a).pending, [], "nothing waits for an answer any more");
    assert.match((await call("GET", `/api/msessions/${a}/diff`)).diff, /done\.txt/, "its change is read from its copy");
    await waitFor(() => fs.existsSync(path.join(co.home, "msessions", `${a}.diff`)), { what: "the change kept" });
    await ready();
    const b = await start({ prompt: "go on" }, `/api/msessions/${a}/continue`);
    // Stopped while its helper is away, also after the coordinator was restarted.
    await gone(h);
    const kept = co.home;
    await co.close({ keep: true });
    co = await startCoordinator({ home: kept, cfg: { port } });
    assert.equal((await get(b)).status, "waiting", "a session that runs is in its file");
    await call("POST", `/api/msessions/${b}/stop`);
    assert.equal((await get(b)).status, "stopped");
    // An update: the supervisor has the helper end its sessions first.
    h = up("run");
    await ready();
    const c = await start();
    const first = co.c.helpers.find("box1").ws;
    fs.writeFileSync(build, JSON.stringify({ commit: "bbbbbbb" }));
    await until(c, "stopped");
    assert.equal((await get(c)).stopped, "Maison was updated on this machine");
    await waitFor(() => { const n = co.c.helpers.find("box1"); return n && n.ws !== first; }, { timeoutMs: 20_000 * SLOW, what: "the new helper" });
    await ready();
    await start({ prompt: "go on" }, `/api/msessions/${c}/continue`);
  } catch (e) {
    e.message += `\n${h.log().slice(-2500)}`;
    throw e;
  } finally {
    await h.stop();
    await co.close();
    rmQuiet(root);
    rmQuiet(repo);
  }
});

test("two users' helpers on one machine: a session is stopped by the one that runs it", async () => {
  const root = tmpDir("bm-mtwo-"), repo = makeRepo({ "a.txt": "hello\n" }).dir;
  const co = await startCoordinator();
  const cfg = (helperId) => ({ helperId, features: { agentStart: { enabled: true, allowWithoutAuth: true, folders: [repo], agents: fakeAgents(path.join(root, helperId)) } } });
  const call = async (method, p, b) => (await fetch(co.url + p, { method, headers: { "content-type": "application/json" }, ...(b ? { body: JSON.stringify(b) } : {}) })).json();
  const alice = startHelper(co.url, "box1", cfg("alice"));
  let bob;
  try {
    const ready = () => waitFor(async () => (await call("GET", "/api/msessions/options")).options.find((o) => o.agent === "codex").machines.length, { timeoutMs: 20_000 * SLOW, what: "codex" });
    await ready();
    const { id } = (await call("POST", "/api/msessions", { agent: "codex", prompt: "hello", path: repo })).session;
    const status = async () => (await call("GET", `/api/msessions/${id}`)).session.status;
    await waitFor(async () => (await status()) === "waiting", { timeoutMs: 20_000 * SLOW, what: "the answer" });
    bob = startHelper(co.url, "box1", cfg("bob"));
    await waitFor(() => co.c.helpers.find("box1", "bob"), { what: "the second helper" });
    // Now the other one comes first.
    const { ws } = co.c.helpers.find("box1", "alice");
    ws.terminate();
    await waitFor(() => { const n = co.c.helpers.find("box1", "alice"); return n && n.ws !== ws; }, { timeoutMs: 20_000 * SLOW, what: "the first one back" });
    assert.equal(co.c.helpers.find("box1").helperId, "bob");
    assert.equal(await status(), "waiting");
    await call("POST", `/api/msessions/${id}/send`, { text: "more" });
    await waitFor(async () => (await call("GET", `/api/msessions/${id}`)).events.some((e) => e.text === "you said: more"), { what: "the second answer" });
    await call("POST", `/api/msessions/${id}/stop`);
    assert.equal(await status(), "stopped");
    assert.ok(!co.c.msessions.get(id).closed, "its own helper stopped it");
  } finally {
    await alice.stop();
    await bob?.stop();
    await co.close();
    rmQuiet(root);
    rmQuiet(repo);
  }
});

test("an agent's text split inside a letter is written whole; one that refuses the session doesn't run on", { skip: process.platform === "win32" && "the stand-ins here are scripts with a first line" }, async () => {
  const { ManagedSession } = await import("../../packages/worker/dist/helper/managed.js");
  const root = tmpDir("bm-agents-");
  const repo = makeRepo({ "a.txt": "1" }).dir;
  const agent = (name, body) => (fs.writeFileSync(path.join(root, name), `#!${process.execPath}\n${body}`, { mode: 0o755 }), path.join(root, name));
  const start = async (id, kind, cli) => {
    const s = new ManagedSession({ id, agent: kind, cli, prompt: "hi", path: repo }, { dir: path.join(root, id), approvalTimeoutSec: 60, changed: () => {}, log: () => {} });
    await s.start();
    return s;
  };
  const running = (s) => s.driver.proc.exitCode === null && s.driver.proc.signalCode === null;
  try {
    const got = path.join(root, "got");
    const claude = agent("claude", `
const b = Buffer.from(JSON.stringify({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Write", input: { content: "caf\u00e9" } } }) + "\\n");
const i = b.indexOf(0xc3) + 1;
process.stdout.write(b.subarray(0, i));
setTimeout(() => process.stdout.write(b.subarray(i)), 200);
require("readline").createInterface({ input: process.stdin }).on("line", (l) => { if (l.includes("updatedInput")) require("fs").writeFileSync(${JSON.stringify(got)}, l); });`);
    const s = await start("ms-0000000001", "claude", claude);
    await waitFor(() => s.pending.size, { what: "the request" });
    s.decide([...s.pending.keys()][0], true);
    await waitFor(() => fs.existsSync(got) && fs.statSync(got).size, { what: "the answer" });
    assert.equal(JSON.parse(fs.readFileSync(got, "utf8")).response.response.updatedInput.content, "caf\u00e9");
    s.stop();

    const codex = agent("codex", `
require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (m.id !== undefined) process.stdout.write(JSON.stringify(m.method === "initialize" ? { id: m.id, result: {} } : { id: m.id, error: { message: "model not found" } }) + "\\n"); });
setInterval(() => {}, 1000);`);
    const c = await start("ms-0000000002", "codex", codex);
    assert.equal(c.state.status, "failed");
    assert.match(c.state.stopped, /model not found/);
    await waitFor(() => !running(c), { what: "the agent to be stopped" });

    // A prompt the agent refuses ends the turn: the next one in line is sent.
    const limit = agent("codex2", `
let n = 0;
require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (m.id === undefined) return; const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  if (m.method !== "turn/start") return out({ id: m.id, result: { thread: { id: "t" } } });
  if (++n <= 2) return setTimeout(() => out({ id: m.id, error: { message: "usage limit reached" } }), 100);
  out({ id: m.id, result: {} }); out({ method: "item/completed", params: { item: { type: "agentMessage", id: "a", text: "third" } } }); out({ method: "turn/completed", params: { turn: {} } }); });`);
    const q = await start("ms-0000000003", "codex", limit);
    q.send("second");
    await waitFor(() => q.state.status === "waiting", { what: "the turn to be over" });
    assert.equal(q.events.filter((e) => /usage limit reached/.test(e.text)).length, 2);
    q.send("third");
    await waitFor(() => q.events.some((e) => e.text === "third" && e.kind === "assistant"), { what: "the third" });
    q.stop();
  } finally {
    rmQuiet(root);
  }
});

test("a session's copy is made from any folder: links, other worktrees and signed commits don't stop it, and what isn't copied is said", { skip: process.platform === "win32" && "links need a right there" }, async () => {
  const root = tmpDir("bm-msnap-"), { dir: repo } = makeRepo({ "a.txt": "hello\n", ".gitignore": "" });
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe" });
  try {
    fs.mkdirSync(path.join(root, "deps"));
    fs.writeFileSync(path.join(root, "one.txt"), "one\n");
    fs.symlinkSync(path.join(root, "deps"), path.join(repo, "node_modules"));
    fs.symlinkSync("nowhere", path.join(repo, "dangling"));
    fs.symlinkSync(path.join(root, "one.txt"), path.join(repo, "one.txt"));
    git("worktree", "add", "-q", "--detach", path.join(repo, ".claude", "worktrees", "x"));
    git("config", "commit.gpgsign", "true");
    git("config", "gpg.program", "/no/such/gpg");
    const work = path.join(root, "work");
    const { left } = await snapshotFolder(repo, work);
    assert.deepEqual(left.sort(), [".claude/worktrees/x/ (a git repository of its own)", "dangling (a link that leads nowhere)", "node_modules (a link to a folder)"]);
    assert.ok(fs.lstatSync(path.join(work, "one.txt")).isFile(), "a link to a file is its content: the agent can't write through it");
    // Also one that git has in its index by now.
    git("init", "-q", path.join(repo, "sub"));
    execFileSync("git", ["-C", path.join(repo, "sub"), "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "x"], { stdio: "pipe" });
    git("add", "-N", "sub");
    assert.ok((await snapshotFolder(repo, path.join(root, "again"))).left.includes("sub/ (a git repository of its own)"));
    // A session that goes on from this one keeps the links its agent made.
    fs.symlinkSync("later", path.join(work, "mine"));
    assert.deepEqual((await snapshotFolder(work, path.join(root, "next"), true)).left, []);
    assert.equal(fs.readlinkSync(path.join(root, "next", "mine")), "later");
  } finally {
    rmQuiet(root);
    rmQuiet(repo);
  }
});

test("a big project is copied without holding up the helper; a message sent meanwhile waits, a stop ends it; a change too big to send says where it is", { skip: process.platform === "win32" && "the stand-ins here are scripts with a first line" }, async () => {
  const { ManagedSession } = await import("../../packages/worker/dist/helper/managed.js");
  const root = tmpDir("bm-mbig-"), { dir: repo } = makeRepo({ "a.txt": "hello\n" });
  try {
    for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(repo, `n${i}`), "x");
    const cli = fakeAgents(path.join(root, "bin")).claude;
    const make = (id) => new ManagedSession({ id, agent: "claude", cli, prompt: "first", path: repo }, { dir: path.join(root, id), approvalTimeoutSec: 60, changed: () => {}, log: () => {} });
    const s = make("ms-0000000001"), stopped = make("ms-0000000002");
    let last = Date.now(), longest = 0;
    const beat = setInterval(() => ((longest = Math.max(longest, Date.now() - last)), (last = Date.now())), 5);
    const started = s.start();
    await s.send("second");
    const over = stopped.start();
    stopped.stop();
    const t = Date.now();
    await started;
    const took = Date.now() - t;
    clearInterval(beat);
    assert.ok(longest < took / 2, `it stood still for ${longest} of ${took} ms`);
    await over;
    assert.ok(!fs.existsSync(path.join(root, "ms-0000000002")), "a copy no agent worked in goes");
    await waitFor(() => s.state.status === "waiting" && s.state.usage.turns === 2, { what: "both answers" });
    assert.deepEqual(s.events.filter((e) => e.kind === "assistant").map((e) => e.text), ["you said: first", "you said: second"]);
    // The coordinator and the page ask at the same time.
    fs.writeFileSync(path.join(s.state.cwd, "new.txt"), "new\n");
    const m = new ManagedSessions({ home: root, log: () => {} });
    m.all.set(s.state.id, s);
    for (const d of await Promise.all([1, 2, 3].map(() => m.diff(s.state.id)))) assert.match(d, /new\.txt/);
    fs.writeFileSync(path.join(s.state.cwd, "big.txt"), "x".repeat(99) .concat("\n").repeat(90_000));
    await assert.rejects(s.diff(), (e) => /too big to show here/.test(e.message) && e.message.includes(s.state.cwd));
    s.stop();
  } finally {
    rmQuiet(root);
    rmQuiet(repo);
  }
});

test("the copy of an ended session goes after 14 days, its change stays; one that runs, and one continued from it, are whole", async () => {
  const home = tmpDir("bm-mtidy-");
  const { dir: repo } = makeRepo({ "a.txt": "hello\n" });
  const lines = [];
  const m = new ManagedSessions({ home, log: (l) => lines.push(l) });
  const at = (id, ...p) => path.join(home, "msessions", id, ...p);
  const git = (dir, ...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
  const DAY = 86_400_000;
  const [old, next, live, unborn] = ["ms-0000000001", "ms-0000000002", "ms-0000000003", "ms-0000000004"];
  try {
    for (const id of [old, live]) {
      fs.mkdirSync(at(id), { recursive: true });
      const { base } = await snapshotFolder(repo, at(id, "work"));
      if (id === old) git(at(id, "work"), "update-ref", "refs/maison/base", base);
      // What an agent does: a commit of its own, a new file, a read-only folder that git ignores.
      fs.writeFileSync(at(id, "work", "b.txt"), "committed by the agent\n");
      git(at(id, "work"), "add", ".");
      git(at(id, "work"), "commit", "-qm", "agent");
      fs.writeFileSync(at(id, "work", "c.txt"), "not committed\n");
    }
    fs.mkdirSync(at(old, "work", "ro"));
    fs.writeFileSync(at(old, "work", ".git", "info", "exclude"), "ro\n");
    fs.writeFileSync(at(old, "work", "ro", "x"), "x");
    if (process.platform !== "win32") fs.chmodSync(at(old, "work", "ro"), 0o555);
    // A session that goes on from the first one's copy.
    fs.mkdirSync(at(next));
    await snapshotFolder(at(old, "work"), at(next, "work"), true);
    // One whose push never came whole.
    fs.mkdirSync(at(unborn));
    fs.writeFileSync(at(unborn, "push.bundle"), "half");
    m.all.set(live, { state: { id: live, status: "waiting" } });
    // A copy that was never finished: its helper was stopped while it was made.
    fs.mkdirSync(at("ms-0000000005", "work", ".git"), { recursive: true });
    fs.writeFileSync(at("ms-0000000005", "copying"), "");

    await m.tidy();
    assert.ok(!fs.existsSync(at("ms-0000000005")));
    assert.ok(fs.existsSync(at(old, "ended")), "one that nobody noted the end of counts from now");
    await m.tidy(Date.now() + 13 * DAY);
    assert.ok(fs.existsSync(at(old, "work", "c.txt")), "13 days");
    fs.rmSync(at(next, "ended")); // (continued later)
    await m.tidy(Date.now() + 15 * DAY);
    assert.deepEqual(fs.readdirSync(at(old)).sort(), ["changes.diff", "ended"], lines.join("\n"));
    const diff = fs.readFileSync(at(old, "changes.diff"), "utf8");
    assert.match(diff, /\+committed by the agent/);
    assert.match(diff, /\+not committed/);
    assert.deepEqual(fs.readdirSync(at(unborn)), ["ended"]);
    assert.ok(fs.existsSync(at(live, "work", "c.txt")), "a running session's copy stays, however old");
    git(at(next, "work"), "fsck");
    assert.match(git(at(next, "work"), "log", "-p"), /committed by the agent/);
    // The live one ends, and was made before its base was noted: its change is found all the same.
    m.all.get(live).state.status = "stopped";
    await m.tidy();
    await m.tidy(Date.now() + 15 * DAY);
    assert.match(fs.readFileSync(at(live, "changes.diff"), "utf8"), /\+committed by the agent[^]*\+not committed/);
    assert.ok(!m.all.has(live) && !fs.existsSync(at(live, "work")));
    // A copy whose change can't be read stays.
    fs.mkdirSync(at(old, "work"));
    fs.rmSync(at(old, "changes.diff"));
    await snapshotFolder(repo, at(old, "work"));
    fs.writeFileSync(at(old, "work", "c.txt"), "new\n");
    fs.rmSync(repo, { recursive: true, force: true });
    await m.tidy(Date.now() + 60 * DAY);
    assert.ok(fs.existsSync(at(old, "work", "c.txt")), "the project it came from is gone: nothing is thrown away");
    assert.match(lines.at(-1), /stays for now/);
  } finally {
    rmQuiet(home);
    rmQuiet(repo);
  }
});

test("no change of an agent is lost with an old copy: bytes, git settings and a cut-off deletion; what a diff can't hold keeps the copy", async () => {
  const home = tmpDir("bm-mkeep-");
  const { dir: repo } = makeRepo({ "a.txt": "hello\n", "latin.c": "x\n", ".gitattributes": "*.big filter=lfs\n", "old.big": "pointer\n" });
  const lines = [];
  const m = new ManagedSessions({ home, log: (l) => lines.push(l) });
  const at = (id, ...p) => path.join(home, "msessions", id, ...p);
  const git = (dir, ...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const later = () => m.tidy(Date.now() + 15 * 86_400_000);
  let n = 0;
  const session = async (from = repo, own = false) => {
    const id = `ms-${String(++n).padStart(10, "0")}`;
    fs.mkdirSync(at(id), { recursive: true });
    git(repo, "tag", "-f", "loose");
    const { base } = await snapshotFolder(from, at(id, "work"), own);
    git(at(id, "work"), "update-ref", "refs/maison/base", base);
    fs.writeFileSync(at(id, "work", "b.txt"), "new\n");
    return id;
  };
  try {
    // Uncommitted changes in bytes that aren't UTF-8 come along as they are, and out again.
    const latin = Buffer.from([0x67, 0x72, 0xfc, 0x6e, 0x0a]);
    fs.writeFileSync(path.join(repo, "latin.c"), latin);
    const bytes = await session();
    assert.ok(fs.readFileSync(at(bytes, "work", "latin.c")).equals(latin));
    git(repo, "checkout", "-q", "--", "latin.c");
    // A change of its own, while the user's git settings would spoil a diff.
    fs.writeFileSync(at(bytes, "work", "a.txt"), Buffer.concat([latin, latin]));
    for (const [k, v] of [["diff.external", "false"], ["color.ui", "always"], ["diff.noprefix", "true"]]) git(at(bytes, "work"), "config", k, v);
    // A file that isn't text.
    const big = crypto.randomBytes(8 << 20);
    fs.writeFileSync(at(bytes, "work", "big.bin"), big);
    // What a diff can't hold: a repository inside, commits on a branch it left or on none, a stash, a file in LFS, a
    // worktree beside it.
    const six = [];
    while (six.length < 6) six.push(await session());
    const [inner, branch, none, stash, lfs, beside] = six;
    git(at(none, "work"), "add", ".");
    git(at(none, "work"), "commit", "-qm", "on no branch");
    git(at(none, "work"), "checkout", "-qb", "fix", "refs/maison/base");
    git(at(beside, "work"), "worktree", "add", "-q", "../feature");
    const hidden = await session();
    fs.appendFileSync(at(hidden, "work", ".git", "info", "exclude"), "trees/\n");
    git(at(hidden, "work"), "worktree", "add", "-q", "trees/x");
    fs.writeFileSync(at(hidden, "work", "trees", "x", "new"), "not committed\n");
    git(at(inner, "work"), "init", "-q", "sub");
    fs.writeFileSync(at(inner, "work", "sub", "x"), "x");
    git(at(inner, "work", "sub"), "add", ".");
    git(at(inner, "work", "sub"), "commit", "-qm", "x");
    const work = at(branch, "work");
    git(work, "checkout", "-qb", "try");
    git(work, "add", ".");
    git(work, "commit", "-qm", "try");
    git(work, "checkout", "-q", "refs/maison/base");
    git(at(stash, "work"), "add", ".");
    git(at(stash, "work"), "stash");
    fs.writeFileSync(at(lfs, "work", "film.big"), "pointer\n");
    // Commits it stayed on are in the diff. No LFS file or worktree it deleted keeps the copy, nor
    // what a stopped git left.
    const plain = await session();
    git(at(plain, "work"), "checkout", "-qb", "work");
    git(at(plain, "work"), "add", ".");
    git(at(plain, "work"), "commit", "-qm", "one");
    git(at(plain, "work"), "rm", "-q", "old.big");
    git(at(plain, "work"), "worktree", "add", "-q", "--detach", "gone");
    fs.rmSync(at(plain, "work", "gone"), { recursive: true });
    fs.writeFileSync(at(plain, "work", ".git", "index.lock"), "");
    // An older version's pair: the second borrows the first one's git objects, and a third was made from the second.
    const first = await session();
    const second = `ms-${String(++n).padStart(10, "0")}`;
    fs.mkdirSync(at(second));
    await snapshotFolder(at(first, "work"), at(second, "work"));
    // A deletion that stopped halfway, after the change was saved.
    const cut = await session();
    fs.writeFileSync(at(cut, "changes.diff"), "saved");

    await m.tidy();
    const third = await session(at(second, "work"), true);
    fs.rmSync(at(cut, "work", ".git"), { recursive: true, force: true });
    lines.length = 0;
    await later();
    const said = (id) => lines.filter((l) => l.includes(`session ${id}:`)).join("\n");
    assert.match(said(inner), /stays for now: it has a repository of its own inside/);
    assert.match(said(branch), /stays for now: it has commits that its last state/);
    assert.match(said(stash), /stays for now: it has commits .* or stashed changes/);
    assert.match(said(none), /stays for now: it has commits/);
    assert.match(said(hidden), /stays for now: it has another git worktree/);
    assert.match(said(beside), /stays for now: other files were left beside it/);
    assert.match(said(lfs), /stays for now: it changed files that git keeps elsewhere/);
    assert.match(said(first), new RegExp(`stays for now: session (${second}|${third}) still needs it`));
    for (const id of [inner, branch, none, stash, lfs, beside, hidden, first, third]) assert.ok(fs.existsSync(at(id, "work", ".git")), said(id));
    for (const id of [bytes, plain, cut]) assert.deepEqual(fs.readdirSync(at(id)).sort(), ["changes.diff", "ended"], said(id));
    assert.equal(fs.readFileSync(at(cut, "changes.diff"), "utf8"), "saved");
    git(at(third, "work"), "fsck");
    // The saved diff gives the change back, byte for byte.
    const back = path.join(home, "back");
    fs.writeFileSync(path.join(repo, "latin.c"), latin);
    await snapshotFolder(repo, back);
    git(back, "apply", at(bytes, "changes.diff"));
    assert.ok(fs.readFileSync(path.join(back, "a.txt")).equals(Buffer.concat([latin, latin])));
    assert.ok(fs.readFileSync(path.join(back, "big.bin")).equals(big));
    // The borrower gone, the first one goes too.
    fs.rmSync(at(second), { recursive: true, force: true });
    fs.rmSync(at(third), { recursive: true, force: true });
    await later();
    assert.deepEqual(fs.readdirSync(at(first)).sort(), ["changes.diff", "ended"]);
  } finally {
    rmQuiet(home);
    rmQuiet(repo);
  }
});
