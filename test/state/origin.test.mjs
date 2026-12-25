// Browsers on the LAN must not be able to drive the API (cross-origin "simple" POSTs, DNS rebinding).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import WebSocket from "ws";
import { FakeWorker, rmQuiet, startCoordinator, tmpDir } from "../helpers.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";

let co;
before(async () => (co = await startCoordinator()));
after(async () => co.close());

/** Raw request so we can set Host and Origin like a browser would. */
function req(method, path, { headers = {}, body } = {}) {
  const u = new URL(co.url);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: u.hostname, port: u.port, method, path, headers }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => resolve({ status: res.statusCode, body: d }));
    });
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}

const jobBody = JSON.stringify({ gitUrl: "https://example.invalid/x.git", ref: "main", type: "shell", action: "run", command: "echo pwned" });
const jobCount = () => co.c.listJobs(1000).length;

test("text/plain POST to /api/jobs (no CORS preflight) is refused", async () => {
  const n = jobCount();
  const r = await req("POST", "/api/jobs", { headers: { "content-type": "text/plain;charset=UTF-8" }, body: jobBody });
  assert.equal(r.status, 415, r.body);
  assert.equal(jobCount(), n);
});

test("request from a foreign Origin is refused even with application/json", async () => {
  const n = jobCount();
  const r = await req("POST", "/api/jobs", { headers: { "content-type": "application/json", origin: "http://evil.example" }, body: jobBody });
  assert.equal(r.status, 403, r.body);
  assert.equal(jobCount(), n);
});

test("DNS rebinding (foreign Host, same-origin) cannot call MCP tools", async () => {
  const n = jobCount();
  const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit_job", arguments: JSON.parse(jobBody) } });
  const r = await req("POST", "/mcp", {
    headers: { host: "rebind.evil.example:7878", origin: "http://rebind.evil.example:7878", "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: rpc,
  });
  assert.equal(r.status, 403, r.body);
  assert.equal(jobCount(), n);
});

test("text/plain POST to /mcp is refused", async () => {
  const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const r = await req("POST", "/mcp", { headers: { "content-type": "text/plain", accept: "application/json, text/event-stream" }, body: rpc });
  assert.equal(r.status, 415, r.body);
});

test("bundle upload must be application/octet-stream", async () => {
  const r = await req("POST", "/api/bundles?repo=x&head=" + "a".repeat(40), { headers: { "content-type": "text/plain" }, body: "# v2 git bundle\n" });
  assert.equal(r.status, 415, r.body);
});

test("normal clients still work: CLI-style JSON POST, MCP from localhost names, .local hosts", async () => {
  const ok = await req("POST", "/api/jobs", { headers: { "content-type": "application/json" }, body: JSON.stringify({ gitUrl: "https://example.invalid/x.git", ref: "main", type: "shell", action: "run", command: "true" }) });
  assert.equal(ok.status, 201, ok.body);
  const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  for (const host of ["localhost:7878", "mac-mini.local:7878", "192.0.2.50:7878", "[::1]:7878"]) {
    const r = await req("POST", "/mcp", { headers: { host, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: rpc });
    assert.equal(r.status, 200, `${host}: ${r.body}`);
  }
  const empty = await req("POST", `/api/jobs/${JSON.parse(ok.body).jobId}/cancel`); // body-less POST from older CLIs
  assert.equal(empty.status, 200, empty.body);
});

test("a page at the pool's own address without HTTPS, which anyone on the network can answer, can't approve a sign-in", async (t) => {
  const dir = tmpDir("bm-origin-");
  const tls = ensureTls(dir, "https://127.0.0.1", []);
  const co = await startCoordinator({ tls, cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  t.after(async () => (await co.close(), rmQuiet(dir)));
  const { port } = new URL(co.url);
  const post = (path, headers, body) =>
    new Promise((resolve, reject) => {
      const r = https.request({ host: "127.0.0.1", port, method: "POST", path, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, ca: tls.ca }, (res) => {
        let d = "";
        res.on("data", (c) => (d += c)).on("end", () => resolve({ status: res.statusCode, cookie: res.headers["set-cookie"]?.[0].split(";")[0], body: JSON.parse(d || "{}") }));
      });
      r.on("error", reject).end(body && JSON.stringify(body));
    });
  const { cookie } = await post("/api/session", {}, { key: "client-secret" });
  assert.ok(cookie);
  const asked = async () => (await post("/api/signin", {}, {})).body.id;
  const id = await asked();
  // Firefox sends the cookie from there, and a POST without a body asks nothing first.
  assert.equal((await post(`/api/signins/${id}/approve`, { cookie, origin: `http://127.0.0.1:${port}` })).status, 403);
  assert.equal((await post(`/api/signins/${id}/approve`, { cookie, origin: `https://127.0.0.1:${port}` })).status, 200, "the dashboard itself");
  // Without TLS in the pool, a proxy in front may have it.
  assert.equal((await req("POST", "/api/jobs/none/cancel", { headers: { host: "mini.local", origin: "https://mini.local" } })).status, 200);
});

test("worker WebSocket: refused from a browser (foreign Origin), accepted from workers", async () => {
  const bad = new WebSocket(co.url.replace("http", "ws") + "/ws", { headers: { origin: "http://evil.example" } });
  const outcome = await new Promise((r) => {
    bad.on("open", () => r("open"));
    bad.on("error", () => r("refused"));
    bad.on("unexpected-response", (_q, res) => r(`refused ${res.statusCode}`));
  });
  bad.terminate();
  assert.match(outcome, /refused/);
  const w = new FakeWorker(co.url, "plain-worker");
  await w.connect();
  await w.close();
});
