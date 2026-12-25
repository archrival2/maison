// A key's profile narrows every route, not only MCP, /v1 and /api/jobs. Each route in the table says which MCP
// tools it stands for; this walks the whole table and the MCP tool list with a narrowed owner key, and checks that
// the profile is what refuses (and that a profile with the route's tool isn't refused by it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startCoordinator } from "../helpers.mjs";
import { ROUTES } from "../../packages/coordinator/dist/server.js";
import { MCP_TOOLS } from "../../packages/shared/dist/index.js";

const PROFILE_MSG = /this client's profile \(\w+\) (doesn't include|lists the tools it may use)/;

test("every route checks the key's profile; every MCP tool is offered only to profiles that list it", async (t) => {
  const tools = [...new Set(MCP_TOOLS.map((x) => x.name))];
  const remote = new Set(MCP_TOOLS.filter((x) => !x.local).map((x) => x.name)); // the rest run in the CLI's own MCP server
  const profiles = { nothing: { tools: ["no_such_tool"] }, sandboxed: { sandbox: true, maxTimeoutSec: 60 } };
  for (const n of tools) profiles[`only_${n}`] = { tools: [n] };
  const co = await startCoordinator({ configFile: { profiles }, cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  t.after(() => co.close());
  const nothing = co.c.auth.createKey("nothing", ["owner"], "nothing").key;
  const keyFor = new Map(tools.map((n) => [n, co.c.auth.createKey(`k-${n}`, ["owner"], `only_${n}`).key]));
  const call = (method, p, key) =>
    fetch(`${co.url}${p}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": /^\/api\/(bundles$|assets\/blobs)/.test(p) || (method === "PUT" && p.startsWith("/api/releases/")) ? "application/octet-stream" : "application/json", origin: co.url }, ...(["POST", "PUT", "PATCH", "DELETE"].includes(method) ? { body: "{}" } : {}) }).then(async (r) => ({ status: r.status, text: await r.text() }));

  let checked = 0;
  for (const r of ROUTES) {
    assert.ok(r.tools === "any" || r.tools === "none" || (Array.isArray(r.tools) && r.tools.length), `${r.example}: says which tools it stands for`);
    if (Array.isArray(r.tools)) for (const n of r.tools) assert.ok(tools.includes(n), `${r.example}: ${n} is an MCP tool`);
    if (r.need === "public" || r.tools === "any" || ["/ws", "/helper", "/mcp"].includes(r.example)) continue;
    for (const method of r.methods.filter((m) => m !== "HEAD" && m !== "OPTIONS")) {
      const refused = await call(method, r.example, nothing);
      assert.equal(refused.status, 403, `${method} ${r.example} with a profile that lists no tool of it: ${refused.text.slice(0, 200)}`);
      assert.match(refused.text, PROFILE_MSG, `${method} ${r.example}: refused by the profile`);
      checked++;
      if (Array.isArray(r.tools)) {
        const allowed = await call(method, r.example, keyFor.get(r.tools[0]));
        assert.doesNotMatch(allowed.text, PROFILE_MSG, `${method} ${r.example} with ${r.tools[0]} in the profile isn't refused by it`);
      }
    }
  }
  assert.ok(checked > 40, `${checked} route checks`);

  // MCP: a profile's key sees exactly its tool, and calling another is refused.
  for (const n of remote) {
    const client = new Client({ name: "profile-walk", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${co.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${keyFor.get(n)}` } } }));
    try {
      assert.deepEqual((await client.listTools()).tools.map((x) => x.name), [n], `profile only_${n}`);
      const other = n === "workers" ? "list_jobs" : "workers";
      const r = await client.callTool({ name: other, arguments: {} }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
      assert.equal(r.isError, true, `only_${n} can't call ${other}`);
    } finally {
      await client.close();
    }
  }
});

test("a sandboxed profile can't run a schedule now or re-run a job that ran outside its sandbox", async (t) => {
  const co = await startCoordinator({ configFile: { profiles: { sandboxed: { sandbox: true, maxTimeoutSec: 60 } } }, cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  t.after(() => co.close());
  const key = co.c.auth.createKey("sb", ["submit", "settings"], "sandboxed").key;
  const post = (p) => fetch(`${co.url}${p}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", origin: co.url }, body: "{}" });
  const s = await post("/api/schedules/nightly/run");
  assert.equal(s.status, 403);
  assert.match((await s.json()).error, /narrows the jobs it runs, and a schedule runs its jobs as its definition says/);
  // Nor by writing one, whose jobs would run without its limits.
  const put = await fetch(`${co.url}/api/schedules/mine`, { method: "PUT", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ when: { cron: "@daily" }, source: { repo: "r" }, job: { type: "shell", action: "run", command: "id" } }) });
  assert.equal(put.status, 403);
  // A finished job that ran unsandboxed, with no timeout cap.
  const j = co.c.submitJob({ repoName: "r", source: { kind: "path", path: "/nowhere" }, type: "node", action: "test", args: [], requirements: {}, timeoutSec: 3600 });
  co.c.cancelJob(j.id);
  const a = await post(`/api/jobs/${j.id}/again`);
  assert.equal(a.status, 403);
  assert.match((await a.json()).error, /ran outside what this client's profile \(sandboxed\) allows .*submit it again instead/);
});
