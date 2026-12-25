// The read-only sessions view. The helper reads each agent's own session store (Claude Code, Codex,
// Copilot CLI) as its user and reports only the sessions in project folders the user opted in; the dashboard lists
// them within seconds and follows one live; a corrupt or unknown file is skipped; Claude Code's hooks give the exact
// state; nothing is shared until the user turns it on.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { startCoordinator, tmpDir, waitFor, ROOT, rmQuiet, track, running } from "../helpers.mjs";

const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);

const HELPER = path.join(ROOT, "packages/worker/dist/helper/index.js");
const { parseLine, SessionWatcher } = await imp("packages/worker/dist/helper/sessions.js");
const { sessionsText } = await imp("packages/shared/dist/index.js");

const iso = (ms) => new Date(ms).toISOString();
const jl = (...o) => o.map((x) => JSON.stringify(x)).join("\n") + "\n";

/** Session files as each agent writes them (the fields the watcher reads; real files have many more). */
function claudeSession(dir, project, id, { done = true, extra = [] } = {}) {
  const d = path.join(dir, "projects", project.replace(/[^A-Za-z0-9]/g, "-"));
  fs.mkdirSync(d, { recursive: true });
  const t = Date.now();
  const f = path.join(d, `${id}.jsonl`);
  fs.writeFileSync(
    f,
    jl(
      { type: "queue-operation", operation: "enqueue", sessionId: id },
      { type: "user", cwd: project, sessionId: id, timestamp: iso(t - 5000), message: { role: "user", content: "Fix the flaky test" } },
      { type: "assistant", cwd: project, sessionId: id, timestamp: iso(t - 4000), message: { id: "m1", role: "assistant", content: [{ type: "tool_use", name: "Read", input: { file_path: "a.ts" } }], stop_reason: "tool_use" } },
      { type: "user", cwd: project, sessionId: id, timestamp: iso(t - 3000), message: { role: "user", content: [{ type: "tool_result", content: "..." }] } },
      { type: "assistant", cwd: project, sessionId: id, timestamp: iso(t - 2000), message: { id: "m2", role: "assistant", content: [{ type: "text", text: "Fixed: the timeout was too short." }], stop_reason: done ? "end_turn" : null } },
      ...extra,
    ),
  );
  return f;
}
function codexSession(dir, project, id, { finished = false } = {}) {
  const d = path.join(dir, "sessions", "2026", "12", "16");
  fs.mkdirSync(d, { recursive: true });
  const t = Date.now();
  const f = path.join(d, `rollout-2026-12-16T10-00-00-${id}.jsonl`);
  fs.writeFileSync(
    f,
    jl(
      { timestamp: iso(t - 9000), type: "session_meta", payload: { id, cwd: project, timestamp: iso(t - 9000) } },
      { timestamp: iso(t - 8000), type: "event_msg", payload: { type: "task_started" } },
      { timestamp: iso(t - 8000), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
      { timestamp: iso(t - 8000), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Add a README" }] } },
      { timestamp: iso(t - 7000), type: "response_item", payload: { type: "function_call", name: "shell", arguments: '{"cmd":"ls"}' } },
      { timestamp: iso(t - 1000), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Writing it now." }] } },
      ...(finished ? [{ timestamp: iso(t), type: "event_msg", payload: { type: "task_complete" } }] : []),
    ),
  );
  return f;
}
function copilotSession(dir, project, id) {
  const d = path.join(dir, "session-state", id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "workspace.yaml"), `id: ${id}\ncwd: ${project}\nname: Tidy imports\n`);
  const t = Date.now();
  const f = path.join(d, "events.jsonl");
  fs.writeFileSync(
    f,
    jl(
      { type: "session.start", data: { sessionId: id, startTime: iso(t - 9000) }, id: "1", timestamp: iso(t - 9000) },
      { type: "user.message", data: { content: "Tidy the imports" }, id: "2", timestamp: iso(t - 8000) },
      { type: "assistant.turn_start", data: {}, id: "3", timestamp: iso(t - 8000) },
      { type: "assistant.message", data: { content: "Done.", toolRequests: [] }, id: "4", timestamp: iso(t - 7000) },
      { type: "assistant.turn_end", data: {}, id: "5", timestamp: iso(t - 7000) },
      { type: "session.shutdown", data: {}, id: "6", timestamp: iso(t - 6000) },
    ),
  );
  return f;
}

test("session files: each agent's format read line by line; what isn't understood is skipped", () => {
  assert.equal(parseLine("claude", "not json"), undefined);
  assert.deepEqual(parseLine("claude", JSON.stringify({ type: "user", cwd: "/p", sessionId: "s", message: { content: "hi" } }))[0].msg, { role: "user", text: "hi", at: undefined });
  assert.equal(parseLine("codex", JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] } }))[0].msg, undefined, "Codex's own additions are not the user's words");
  assert.equal(parseLine("copilot", JSON.stringify({ type: "session.shutdown", data: {} }))[0].finished, true);
  assert.deepEqual(parseLine("copilot", JSON.stringify({ type: "some.future.event", data: { x: 1 } })), [{ at: undefined }], "an unknown record: no message, no error");
  assert.match(sessionsText([]), /No shared agent sessions/);
});

test("the watcher: opted-in folders only; states from the file; a corrupt file skipped; messages read on request", async () => {
  const root = tmpDir("bm-stores-");
  const stores = { claude: path.join(root, "claude"), codex: path.join(root, "codex"), copilot: path.join(root, "copilot") };
  const shared = path.join(root, "work", "shared-proj");
  const other = path.join(root, "work", "private-proj");
  try {
    claudeSession(stores.claude, shared, "c-1");
    claudeSession(stores.claude, other, "c-2");
    codexSession(stores.codex, shared, "019a0000-0000-7000-8000-000000000001");
    copilotSession(stores.copilot, shared, "11111111-2222-3333-4444-555555555555");
    // Corrupt, and a format nobody knows: skipped without breaking the rest.
    fs.writeFileSync(path.join(stores.claude, "projects", shared.replace(/[^A-Za-z0-9]/g, "-"), "bad.jsonl"), "\u0000\u0001garbage\n{not json\n");
    fs.writeFileSync(path.join(stores.claude, "projects", shared.replace(/[^A-Za-z0-9]/g, "-"), "alien.jsonl"), jl({ v: 99, rec: "x" }, { v: 99, rec: "y" }));
    let folders = [];
    const w = new SessionWatcher({ stores: () => stores, folders: () => folders });
    assert.deepEqual(w.scan(), [], "nothing is shared until a folder is opted in");
    folders = [path.join(root, "work", "shared-proj")];
    const list = w.scan();
    assert.deepEqual(list.map((s) => `${s.agent}:${s.id}:${s.state}`).sort(), ["claude:c-1:waiting", "codex:019a0000-0000-7000-8000-000000000001:active", "copilot:11111111-2222-3333-4444-555555555555:finished"]);
    const c = list.find((s) => s.agent === "claude");
    assert.equal(c.project, shared);
    assert.deepEqual(c.last.map((m) => m.role), ["user", "tool", "tool", "assistant"]);
    assert.equal(list.find((s) => s.agent === "copilot").title, "Tidy imports");
    assert.ok(!list.some((s) => s.project === other), "a project not opted in never appears");
    // Following: all messages, then only new ones.
    const r1 = await w.read("claude", "c-1");
    assert.equal(r1.messages.length, 4);
    fs.appendFileSync(path.join(stores.claude, "projects", shared.replace(/[^A-Za-z0-9]/g, "-"), "c-1.jsonl"), jl({ type: "user", cwd: shared, sessionId: "c-1", timestamp: iso(Date.now()), message: { content: "Now run the tests" } }));
    const r2 = await w.read("claude", "c-1", r1.next);
    assert.deepEqual(r2.messages.map((m) => m.text), ["Now run the tests"]);
    assert.equal(r2.session.state, "active", "a new prompt: a turn in progress");
    assert.equal((await w.read("claude", "c-2")).ok, false, "a session outside the shared folders can't be read either");
  } finally {
    rmQuiet(root);
  }
});

function startHelper(url, config, env = {}) {
  const home = tmpDir("bm-helper-");
  fs.writeFileSync(path.join(home, "helper.json"), JSON.stringify({ schemaVersion: 1, machine: "box1", helperId: "box1-me", ...config }));
  const e = { ...process.env, MAISON_HELPER_HOME: home, MAISON_HOME: path.join(home, "no-worker"), MAISON_URL: url, ...env };
  delete e.NODE_TEST_CONTEXT;
  const p = track(spawn(process.execPath, [HELPER, "serve"], { env: e, stdio: ["ignore", "pipe", "pipe"] }));
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return {
    home,
    log: () => out,
    async stop() {
      if (running(p)) {
        p.kill("SIGTERM");
        await new Promise((r) => p.once("exit", r));
      }
      rmQuiet(home);
    },
  };
}

test("sessions on the dashboard: listed within seconds, followed live, hooks give the exact state; list_sessions", async () => {
  const root = tmpDir("bm-stores-");
  const stores = { claude: path.join(root, "claude"), codex: path.join(root, "codex"), copilot: path.join(root, "copilot") };
  const shared = path.join(root, "work", "app");
  const co = await startCoordinator();
  const h = startHelper(co.url, { features: { agentSessions: { enabled: true, folders: [shared], stores } } });
  const get = async (p) => (await fetch(co.url + p)).json();
  try {
    await waitFor(async () => (await get("/api/helpers")).helpers.length === 1, { what: "helper connected" });
    assert.equal((await get("/api/sessions")).sessions.length, 0);
    // A session appears within 10 s of being written.
    const t0 = Date.now();
    const f = claudeSession(stores.claude, shared, "live-1", { done: false });
    await waitFor(async () => (await get("/api/sessions")).sessions.some((s) => s.id === "live-1"), { timeoutMs: 10_000, what: "the session listed" });
    assert.ok(Date.now() - t0 < 10_000);
    const row = (await get("/api/sessions")).sessions.find((s) => s.id === "live-1");
    assert.deepEqual([row.agent, row.machine, row.project, row.state], ["claude", "box1", shared, "active"]);
    assert.equal((await get("/api/sessions?state=finished")).sessions.length, 0, "filter by state");
    assert.equal((await get("/api/sessions?machine=box1&agent=claude")).sessions.length, 1);
    // Following it: new messages within 5 s.
    const first = await get(`/api/sessions/box1/claude/live-1`);
    assert.equal(first.messages.length, 4);
    fs.appendFileSync(f, jl({ type: "assistant", cwd: shared, sessionId: "live-1", timestamp: iso(Date.now()), message: { id: "m3", content: [{ type: "text", text: "All green now." }], stop_reason: "end_turn" } }));
    const t1 = Date.now();
    let got;
    await waitFor(async () => (got = await get(`/api/sessions/box1/claude/live-1?after=${first.next}`)).messages.length > 0, { timeoutMs: 5000, what: "the new message" });
    assert.ok(Date.now() - t1 < 5000);
    assert.deepEqual(got.messages.map((m) => m.text), ["All green now."]);
    await waitFor(async () => (await get("/api/sessions")).sessions.find((s) => s.id === "live-1")?.state === "waiting", { timeoutMs: 10_000, what: "waiting for you" });
    // A project not shared never appears; reading one is refused.
    claudeSession(stores.claude, path.join(root, "work", "secret-proj"), "hidden-1");
    await new Promise((r) => setTimeout(r, 2500));
    assert.ok(!(await get("/api/sessions")).sessions.some((s) => s.id === "hidden-1"));
    assert.equal((await fetch(`${co.url}/api/sessions/box1/claude/hidden-1`)).status, 404);
    // Claude Code's hooks: installed into its settings only by the user's command, posting to the helper.
    const settings = path.join(root, "claude", "settings.json");
    fs.writeFileSync(settings, JSON.stringify({ model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } }));
    const env = { ...process.env, MAISON_HELPER_HOME: h.home };
    delete env.NODE_TEST_CONTEXT;
    const inst = spawnSync(process.execPath, [HELPER, "hooks", "install", "--settings", settings], { env, encoding: "utf8" });
    assert.equal(inst.status, 0, inst.stdout + inst.stderr);
    const s1 = JSON.parse(fs.readFileSync(settings, "utf8"));
    assert.equal(s1.model, "x");
    assert.deepEqual(Object.keys(s1.hooks).sort(), ["Notification", "PostToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"]);
    assert.equal(s1.hooks.Stop.length, 2, "the user's own hook kept");
    assert.ok(!JSON.stringify(s1).includes("mk_"), "no key in the agent's config");
    const hook = (ev) => spawnSync(s1.hooks.Notification[0].hooks[0].command, { shell: true, input: JSON.stringify(ev), env, encoding: "utf8" });
    assert.equal(hook({ session_id: "live-1", hook_event_name: "UserPromptSubmit", cwd: shared }).status, 0);
    await waitFor(async () => {
      const s = (await get("/api/sessions")).sessions.find((x) => x.id === "live-1");
      return s?.state === "active" && s.stateFrom === "hooks";
    }, { timeoutMs: 5000, what: "state from the hook" });
    hook({ session_id: "live-1", hook_event_name: "Notification" });
    await waitFor(async () => (await get("/api/sessions")).sessions.find((x) => x.id === "live-1")?.state === "waiting", { timeoutMs: 5000, what: "waiting (a permission prompt)" });
    assert.equal(hook({ garbage: true }).status, 0, "a hook never fails the agent");
    assert.equal(spawnSync(process.execPath, [HELPER, "hooks", "remove", "--settings", settings], { env }).status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), { model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } }, "removed: back as it was");
    // MCP list_sessions and the dashboard's page.
    const mcp = await fetch(`${co.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sessions", arguments: {} } }) });
    const body = await mcp.text();
    assert.match(body, /claude on box1: .*app.*\(live-1\): waiting for you/);
    assert.equal((await fetch(`${co.url}/session?m=box1&a=claude&id=live-1`)).status, 200);
    // Turned off: gone from the list.
    fs.writeFileSync(path.join(h.home, "helper.json"), JSON.stringify({ schemaVersion: 1, machine: "box1", helperId: "box1-me", features: { agentSessions: { enabled: false, folders: [shared], stores } } }));
    await waitFor(async () => (await get("/api/sessions")).sessions.length === 0, { timeoutMs: 10_000, what: "nothing shared once turned off" });
  } finally {
    await h.stop();
    await co.close();
    rmQuiet(root);
  }
});
