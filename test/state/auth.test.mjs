// Keys, scopes and sign-in. Every route refuses a request without a valid key when requireAuth is on;
// each scope allows exactly its routes; the dashboard signs in with a cookie other sites can't use; artifacts can't
// act as pages; a revoked key stops working on every channel within 5 seconds.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawn, execFileSync } from "node:child_process";
import WebSocket from "ws";
import { Db as Database } from "../../packages/coordinator/dist/sqlite.js";
import { startCoordinator, tmpDir, waitFor, shellJob, ROOT, rmQuiet } from "../helpers.mjs";
import { ROUTES } from "../../packages/coordinator/dist/server.js";
import { Auth } from "../../packages/coordinator/dist/auth.js";
import { SCOPES } from "../../packages/shared/dist/index.js";

const PUBLIC = ["/", "/assets/dashboard.css", "/jobs", "/jobs/j-0000000000", "/machines/m", "/signin", "/healthz", "/api/session", "/api/join", "/api/ca"];

const authOn = () => startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });

/** A request to a route's example, with a body of the type the route's guard expects. */
function call(url, method, p, headers = {}) {
  const binary = (method === "POST" && p === "/api/bundles") || (method === "PUT" && (p.startsWith("/api/assets/blobs/") || p.startsWith("/api/releases/")));
  const body = ["POST", "PUT", "PATCH"].includes(method) ? (binary ? "" : "{}") : undefined;
  return fetch(url + p, {
    method,
    redirect: "manual",
    headers: { ...(body !== undefined ? { "content-type": binary ? "application/octet-stream" : "application/json" } : {}), ...headers },
    body,
    signal: AbortSignal.timeout(10_000),
  });
}

const each = () => ROUTES.flatMap((r) => r.methods.map((m) => ({ ...r, method: m })));

test("every route refuses a request with no key or a wrong key when requireAuth is on (route enumeration)", async () => {
  const co = await authOn();
  try {
    assert.deepEqual([...new Set(ROUTES.filter((r) => r.need === "public").map((r) => r.example))].sort(), [...PUBLIC].sort(), "the public routes are exactly these");
    for (const r of ROUTES) assert.ok(r.path.test(r.example), `${r.example} matches its own route`);
    for (const r of each()) {
      if (r.need === "public") continue;
      for (const headers of [{}, { authorization: "Bearer mk_wrong" }, { authorization: "Bearer client-secretX" }, { cookie: "maison_session=forged" }]) {
        const res = await call(co.url, r.method, r.example, headers);
        assert.equal(res.status, 401, `${r.method} ${r.example} with ${JSON.stringify(headers)}: ${res.status} ${await res.text()}`);
      }
    }
    // A path no route names is not served at all, with or without a key.
    for (const p of ["/api/secret", "/api/jobs/j-1/other", "/internal", "/static/index.html"]) {
      assert.equal((await call(co.url, "GET", p, { authorization: "Bearer client-secret" })).status, 404, p);
      assert.equal((await call(co.url, "GET", p)).status, 404, p);
    }
    // The worker socket too.
    const ws = new WebSocket(co.url.replace(/^http/, "ws") + "/ws");
    const code = await new Promise((resolve) => ws.on("unexpected-response", (_q, res) => resolve(res.statusCode)).on("open", () => resolve("open")).on("error", () => {}));
    assert.equal(code, 401);
  } finally {
    await co.close();
  }
});

test("each scope allows exactly its routes; a models key can't run jobs; MCP shows a key only its tools", async () => {
  const co = await authOn();
  try {
    const keys = Object.fromEntries(SCOPES.map((s) => [s, co.c.auth.createKey(`k-${s}`, [s]).key]));
    for (const r of each()) {
      if (r.need === "public") continue;
      for (const s of SCOPES) {
        const res = await call(co.url, r.method, r.example, { authorization: `Bearer ${keys[s]}` });
        const allowed = Auth.ok({ scopes: [s] }, r.need);
        if (allowed) assert.ok(![401, 403].includes(res.status), `${s} key: ${r.method} ${r.example} refused (${res.status})`);
        else assert.equal(res.status, 403, `${s} key: ${r.method} ${r.example} gave ${res.status}`);
        await res.body?.cancel();
      }
    }
    // The point of the models scope: the gateway yes, jobs no.
    const models = { authorization: `Bearer ${keys.models}` };
    assert.equal((await call(co.url, "GET", "/v1/models", models)).status, 200);
    const sub = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { ...models, "content-type": "application/json" }, body: JSON.stringify({ repoName: "t", source: { kind: "git", url: "x", ref: "main" }, type: "shell", action: "run", command: "echo" }) });
    assert.equal(sub.status, 403);
    assert.match((await sub.json()).error, /may not do this; it has: models/);
    // MCP over HTTP: tools/list holds only what the key allows.
    const tools = async (key) => {
      const r = await fetch(`${co.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
      return (await r.json()).result.tools.map((t) => t.name).sort();
    };
    assert.deepEqual(await tools(keys.models), ["ask_local_model", "get_answer", "list_models"]);
    assert.ok(!(await tools(keys.read)).includes("submit_job"));
    assert.ok((await tools(keys.submit)).includes("submit_job"));
    assert.ok((await tools(keys.owner)).includes("rebench_worker"));
    // Keys are stored hashed: the database never holds one.
    // (Through node:sqlite: the sqlite3 command is only on macOS by default.)
    const kdb = new Database(path.join(co.home, "db", "maison.db"), { readonly: true });
    const raw = JSON.stringify(kdb.prepare("SELECT * FROM keys").all());
    kdb.close();
    for (const k of Object.values(keys)) assert.ok(!raw.includes(k.slice(3, 20)), "a key in the database");
  } finally {
    await co.close();
  }
});

test("dashboard sign-in: a pasted key or a one-time link gives an HttpOnly SameSite=Strict cookie other sites can't use", async () => {
  const co = await authOn();
  try {
    const { key } = co.c.auth.createKey("viewer", ["read"]);
    const bad = await fetch(`${co.url}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "mk_nope" }) });
    assert.equal(bad.status, 401);
    const r = await fetch(`${co.url}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) });
    assert.equal(r.status, 200);
    const setCookie = r.headers.get("set-cookie");
    assert.match(setCookie, /^maison_session=[\w-]{40,}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000/);
    const cookie = setCookie.split(";")[0];
    assert.equal((await fetch(`${co.url}/api/status`, { headers: { cookie } })).status, 200, "the cookie reads");
    assert.equal((await call(co.url, "POST", "/api/jobs", { cookie })).status, 403, "a read key's session can't submit");
    // Another site's page: refused by origin, cookie or not (and SameSite=Strict keeps the browser from sending it).
    const cross = await fetch(`${co.url}/api/status`, { headers: { cookie, origin: "https://evil.example" } });
    assert.equal(cross.status, 403);
    // Another site can't sign a browser in either (form posts aren't JSON; foreign origins are refused).
    const form = await fetch(`${co.url}/api/session`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `key=${key}` });
    assert.equal(form.status, 415);
    // Signing out ends that session only.
    await fetch(`${co.url}/api/session`, { method: "DELETE", headers: { cookie } });
    assert.equal((await fetch(`${co.url}/api/status`, { headers: { cookie } })).status, 401);

    // One-time link, made by a CLI key: works once, then never; an expired one never.
    const mk = await fetch(`${co.url}/api/signin-links`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: "{}" });
    const { url } = await mk.json();
    assert.match(url, /\/signin#link=[\w-]{40,}$/, "the secret is in the fragment, never sent to a server");
    const link = url.split("#link=")[1];
    const use = () => fetch(`${co.url}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ link }) });
    const first = await use();
    assert.equal(first.status, 200);
    assert.deepEqual((await first.json()).scopes, ["read"], "the session has the link-maker's scopes, no more");
    assert.equal((await use()).status, 401, "used twice");
    const old = co.c.auth.createSigninLink({ keyId: co.c.auth.listKeys()[0].id });
    co.db.prepare("UPDATE signin_links SET expires_at=?").run(Date.now() - 1);
    assert.equal((await fetch(`${co.url}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ link: old.secret }) })).status, 401, "expired");
    // The sign-in page is served (it has no data), and the dashboard's data needs the cookie.
    assert.equal((await fetch(`${co.url}/signin`)).status, 200);
    assert.equal((await fetch(`${co.url}/api/status`)).status, 401);
  } finally {
    await co.close();
  }
});

test("job output can't act as a dashboard page: artifacts download as attachments under a sandboxing CSP", async () => {
  const co = await authOn();
  const dir = tmpDir("bm-art-");
  try {
    const { key } = co.c.auth.createKey("reader", ["read"]);
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "echo", { artifacts: ["*.html"] })).id;
    fs.writeFileSync(path.join(dir, "evil.html"), "<script>fetch('/api/keys',{method:'POST'})</script>");
    fs.writeFileSync(path.join(dir, "evil.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const tgz = execFileSync("tar", ["czf", "-", "-C", dir, "evil.html", "evil.svg"]);
    const r = await co.c.artifacts.receive(id, [tgz], { encoding: "gzip", maxBytes: 1 << 20, maxArchiveBytes: 1 << 20 });
    co.c.setArtifacts(id, { status: "stored", files: r.files.length, bytes: r.bytes, archiveBytes: r.archiveBytes, encoding: "gzip", storedAt: Date.now(), message: "" });
    for (const f of ["evil.html", "evil.svg"]) {
      const res = await fetch(`${co.url}/api/jobs/${id}/artifacts/file?path=${f}`, { headers: { authorization: `Bearer ${key}` } });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/octet-stream");
      assert.match(res.headers.get("content-disposition"), /^attachment;/);
      assert.match(res.headers.get("content-security-policy"), /\bsandbox\b/);
      assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      await res.body?.cancel();
    }
    // Logs and every other API answer carry the same headers.
    const logs = await fetch(`${co.url}/api/jobs/${id}/logs`, { headers: { authorization: `Bearer ${key}` } });
    assert.match(logs.headers.get("content-security-policy"), /\bsandbox\b/);
  } finally {
    rmQuiet(dir);
    await co.close();
  }
});

test("a revoked key stops working within 5 seconds everywhere: requests, waiting requests, sessions, worker sockets", async () => {
  const co = await authOn();
  try {
    const owner = co.c.auth.createKey("owner", ["owner"]).key;
    const reader = co.c.auth.createKey("reader", ["read"]);
    const worker = co.c.auth.createKey("worker-1", ["worker"]);
    const hdr = (k) => ({ authorization: `Bearer ${k}` });

    // A dashboard session and a waiting request of the reader; a worker socket of the worker key.
    const s = await fetch(`${co.url}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: reader.key }) });
    const cookie = s.headers.get("set-cookie").split(";")[0];
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" })).id;
    const waiting = fetch(`${co.url}/api/jobs/${id}?wait=60`, { headers: hdr(reader.key) }).then((r) => r.text()).then(() => "answered", () => "dropped");
    const ws = new WebSocket(co.url.replace(/^http/, "ws") + "/ws", { headers: hdr(worker.key) });
    await new Promise((res, rej) => ws.on("open", res).on("error", rej));
    const wsClosed = new Promise((res) => ws.on("close", (code) => res({ code, at: Date.now() })));

    // A worker key reads a job's input files: the manifest (the list) as well as the blobs (was "read" only).
    const blob = "0".repeat(64);
    assert.notEqual((await fetch(`${co.url}/api/assets/manifests/${blob}`, { headers: hdr(worker.key) })).status, 403);
    assert.notEqual((await fetch(`${co.url}/api/assets/blobs/${blob}`, { headers: hdr(worker.key) })).status, 403);
    assert.equal((await fetch(`${co.url}/api/assets/manifests`, { method: "POST", headers: hdr(worker.key) })).status, 403);

    // Revoked through the API: requests and its session stop at once, the waiting request is dropped.
    let t0 = Date.now();
    assert.equal((await fetch(`${co.url}/api/keys/${reader.row.id}`, { method: "DELETE", headers: hdr(owner) })).status, 200);
    assert.equal((await fetch(`${co.url}/api/status`, { headers: hdr(reader.key) })).status, 401);
    assert.equal((await fetch(`${co.url}/api/status`, { headers: { cookie } })).status, 401);
    assert.equal(await waiting, "dropped");
    assert.ok(Date.now() - t0 < 5000);

    // Revoked from outside the server (the local command writes the database): the socket closes within 5 s.
    t0 = Date.now();
    co.db.prepare("UPDATE keys SET revoked_at=? WHERE id=?").run(Date.now(), worker.row.id);
    const closed = await wsClosed;
    assert.ok(closed.at - t0 < 5000, `closed after ${closed.at - t0} ms`);
    assert.equal(closed.code, 4003);
    co.c.cancelJob(id);
  } finally {
    await co.close();
  }
});

test("a machine's sign-in link, as its icon opens one, leaves a browser that is signed in as the owner as it is", async () => {
  const co = await authOn();
  try {
    const { auth } = co.c;
    const owner = auth.createKey("me", ["owner"]);
    const machine = auth.createKey("a machine", ["submit", "read"]);
    const session = (body, cookie) => fetch(`${co.url}/api/session`, { method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    const link = (k) => auth.createSigninLink({ keyId: k.row.id }).secret;
    const cookieOf = (r) => r.headers.get("set-cookie")?.split(";")[0];

    const mine = cookieOf(await session({ key: owner.key }));
    const secret = link(machine);
    const r = await session({ link: secret }, mine);
    assert.equal(r.status, 200);
    assert.equal(cookieOf(r), undefined, "the owner's sign-in is not replaced");
    assert.deepEqual((await r.json()).scopes, ["owner"]);
    assert.equal((await fetch(`${co.url}/api/browsers`, { headers: { cookie: mine } })).status, 200, "still the owner");
    assert.equal((await session({ link: secret })).status, 401, "the link is used up all the same");

    // Every other browser is signed in by the link: a new one, one that was signed out, and one with fewer rights.
    const theirs = cookieOf(await session({ link: link(machine) }));
    assert.ok(theirs);
    assert.ok(cookieOf(await session({ link: link(owner) }, theirs)), "the owner's link raises a machine's sign-in");
    assert.ok(cookieOf(await session({ link: link(owner) }, mine)), "and renews the owner's");
    assert.ok(cookieOf(await session({ key: machine.key }, mine)), "a key typed in is a choice");
    await fetch(`${co.url}/api/session`, { method: "DELETE", headers: { cookie: mine } });
    assert.ok(cookieOf(await session({ link: link(machine) }, mine)), "signed out");
  } finally {
    await co.close();
  }
});

test("maison keys / whoami / dashboard link from the CLI; a new key is printed once, alone on stdout", async () => {
  const co = await authOn();
  const home = tmpDir("bm-cli-");
  const cli = (token, ...args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), ...args], { env: { ...process.env, MAISON_URL: co.url, MAISON_TOKEN: token, MAISON_HOME: home } });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("close", (code) => resolve({ code, out, err }));
    });
  try {
    const owner = co.c.auth.createKey("owner", ["owner"]).key;
    const made = await cli(owner, "keys", "create", "laptop", "--scopes", "submit,read");
    assert.equal(made.code, 0, made.err);
    assert.match(made.out, /^mk_[\w-]{43}\n$/, "only the key on stdout");
    assert.match(made.err, /created key k-[0-9a-f]+ \(laptop\): submit, read/);
    const key = made.out.trim();
    const who = await cli(key, "whoami");
    assert.equal(who.out.trim(), "laptop: submit, read");
    assert.match((await cli(owner, "keys")).out, /laptop\s+submit,read/);
    assert.equal((await cli(key, "keys")).code, 2, "a non-owner key can't list keys");
    const link = await cli(key, "dashboard", "link");
    assert.match(link.out, /\/signin#link=[\w-]{40,}\n\(valid 5 minutes, once\)/);
    assert.equal((await cli(owner, "keys", "revoke", "laptop")).code, 0);
    const after = await cli(key, "whoami");
    assert.equal(after.code, 2);
    assert.match(after.err, /needs a key for this/);
  } finally {
    rmQuiet(home);
    await co.close();
  }
});

test("maison-coordinator key create/list/revoke work locally on the coordinator's data folder", () => {
  const home = tmpDir("bm-home-");
  try {
    const run = (...args) => execFileSync(process.execPath, [path.join(ROOT, "packages/coordinator/dist/index.js"), "key", ...args], { env: { ...process.env, MAISON_HOME: home }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    // Without a coordinator config, nothing is made there (a worker's folder must not become a coordinator).
    assert.throws(() => run("list"), /does not exist[\s\S]*maison-coordinator init/);
    execFileSync(process.execPath, [path.join(ROOT, "packages/coordinator/dist/index.js"), "init"], { env: { ...process.env, MAISON_HOME: home } });
    const key = run("create", "owner-laptop", "--scopes", "owner").trim();
    assert.match(key, /^mk_[\w-]{43}$/);
    assert.match(run("list"), /owner-laptop\s+owner\s+never used/);
    assert.match(run("revoke", "owner-laptop"), /revoked k-/);
    assert.match(run("list"), /revoked/);
  } finally {
    rmQuiet(home);
  }
});

test("both MCP surfaces offer one tool set per scope: maison mcp = the coordinator's /mcp plus the tools that need the client's files", async (t) => {
  const co = await authOn();
  const home = tmpDir("bm-mcp-scopes-");
  t.after(async () => {
    await co.close();
    rmQuiet(home);
  });
  const { MCP_TOOLS } = await import("../../packages/shared/dist/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const httpTools = async (key) => {
    const r = await fetch(`${co.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    // A key with no tools (worker): the server has no tools/list at all.
    return (await r.json()).result?.tools ?? [];
  };
  const pluginCommands = co.c.pluginsView().plugins.filter((r) => r.expose).map((r) => r.expose.command.replace(/-/g, "_"));
  for (const s of SCOPES) {
    const key = co.c.auth.createKey(`k-${s}`, [s]).key;
    const client = new Client({ name: "scope-test", version: "0" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, "packages/cli/dist/index.js"), "mcp"], cwd: home, env: { ...process.env, MAISON_URL: co.url, MAISON_TOKEN: key, MAISON_HOME: home }, stderr: "pipe" });
    await client.connect(transport);
    try {
      const stdio = client.getServerCapabilities()?.tools ? (await client.listTools()).tools : [];
      const http = await httpTools(key);
      const local = MCP_TOOLS.filter((x) => x.local && Auth.ok({ scopes: [s] }, x.scope)).map((x) => x.name);
      // A plugin command needs the plugin list (read) and starts work (submit).
      const extra = Auth.ok({ scopes: [s] }, "submit") && Auth.ok({ scopes: [s] }, "read") ? pluginCommands : [];
      assert.deepEqual(stdio.map((x) => x.name).sort(), [...http.map((x) => x.name), ...local, ...extra].sort(), `${s} key`);
      // Same name, same schema and description on both.
      for (const h of http) assert.deepEqual(stdio.find((x) => x.name === h.name)?.inputSchema, h.inputSchema, `${s}: ${h.name} schema`);
      if (s === "models") {
        assert.deepEqual(stdio.map((x) => x.name).sort(), ["ask_local_model", "get_answer", "list_models"]);
        // Forwarded to the coordinator, with the key's rights.
        const r = await client.callTool({ name: "list_models", arguments: {} });
        assert.ok(!r.isError, r.content[0].text);
        assert.match(r.content[0].text, /No local models can answer now/);
      }
      if (s === "read") {
        const r = await client.callTool({ name: "workers", arguments: {} });
        assert.ok(!r.isError, r.content[0].text);
      }
    } finally {
      await Promise.race([client.close(), new Promise((r) => setTimeout(r, 5000))]);
      try {
        if (transport.pid) process.kill(transport.pid, "SIGKILL");
      } catch {}
    }
  }
});

test("auth off (a trusted LAN): everything works without a key, as before", async () => {
  const co = await startCoordinator();
  try {
    assert.equal((await fetch(`${co.url}/api/status`)).status, 200);
    assert.equal((await fetch(`${co.url}/api/whoami`)).status, 200);
    assert.equal((await fetch(`${co.url}/v1/models`)).status, 200);
  } finally {
    await co.close();
  }
});

test("an address no URL can be made of (GET //) is refused, as a page and as a socket, and the coordinator stays up", async () => {
  const co = await authOn();
  const raw = (head) =>
    new Promise((res) => {
      let out = "";
      const s = net.connect(co.port, "127.0.0.1", () => s.write(`GET // HTTP/1.1\r\nHost: x\r\nConnection: ${head}\r\n\r\n`));
      s.on("data", (d) => (out += d)).on("error", () => {}).on("close", () => res(out));
    });
  try {
    assert.match(await raw("close"), /^HTTP\/1\.1 400 [^]*bad address/);
    assert.equal(await raw("Upgrade\r\nUpgrade: websocket"), "", "a socket is just closed");
    assert.equal((await fetch(`${co.url}/healthz`)).status, 200);
  } finally {
    await co.close();
  }
});
