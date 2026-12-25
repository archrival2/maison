// Profiles: a profile names the MCP tools and models a client gets, default needs and a timeout cap. A client
// gets one from its key, from a profile address (/mcp/p/<name>, /v1/p/<name>/...) or from its own MCP name
// (clientProfiles). Profiles only narrow: with auth on, a claimed name never gets more than the key allows.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startCoordinator, waitFor, tmpDir, rmQuiet, ROOT } from "../helpers.mjs";
import { chatDouble } from "../llm-double.mjs";
import { applyProfiles, applyToJob } from "../../packages/coordinator/dist/profiles.js";

const PROFILES = {
  gone: { models: ["m-z"] },
  small: { tools: ["workers", "job", "list_models", "ask_local_model", "get_answer"], models: ["m-a"] },
  big: { description: "no limits of its own" },
  linux: { needs: { os: "linux", labels: ["ci"] }, maxTimeoutSec: 60 },
};

async function tools(url, o = {}) {
  const client = new Client({ name: o.name ?? "profile-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { ...(o.key ? { authorization: `Bearer ${o.key}` } : {}), "user-agent": o.ua ?? "profile-test" } } }));
  try {
    return client.getServerCapabilities()?.tools ? (await client.listTools()).tools.map((t) => t.name).sort() : [];
  } finally {
    await client.close();
  }
}
const models = async (url, key) => (await (await fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {} })).json()).data.map((m) => m.id).sort();

test("auth off: a profile address gives that profile's tools and models; a client's own name picks its profile; an unknown profile is refused", async (t) => {
  const engine = await chatDouble({ models: ["m-a", "m-b"] });
  const co = await startCoordinator({
    configFile: { profiles: PROFILES, clientProfiles: { "codex-like": "small" } },
    core: { models: { endpoints: [{ name: "double", url: `http://127.0.0.1:${engine.port}/v1`, engine: "ollama" }] } },
  });
  t.after(async () => {
    await co.close();
    await engine.close();
  });
  await waitFor(() => co.c.gateway.models().length === 2, { timeoutMs: 10_000, what: "both models usable" });

  const all = await tools(`${co.url}/mcp`);
  assert.ok(all.includes("submit_job") && all.includes("cancel"));
  assert.deepEqual(await tools(`${co.url}/mcp/p/small`), ["ask_local_model", "get_answer", "job", "list_models", "workers"]);
  assert.deepEqual(await tools(`${co.url}/mcp/p/big`), all);
  // Two clients, two lists: one says its name, the other doesn't.
  assert.deepEqual(await tools(`${co.url}/mcp`, { name: "codex-like", ua: "codex-like/1" }), ["ask_local_model", "get_answer", "job", "list_models", "workers"]);
  assert.deepEqual(await tools(`${co.url}/mcp`, { name: "other", ua: "other/1" }), all);

  assert.deepEqual(await models(`${co.url}/v1/models`), ["m-a", "m-b"]);
  assert.deepEqual(await models(`${co.url}/v1/p/small/models`), ["m-a"]);
  const refused = await fetch(`${co.url}/v1/p/small/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m-b", messages: [{ role: "user", content: "hi" }] }) });
  assert.equal(refused.status, 404);
  assert.equal((await refused.json()).error.code, "model_not_found");
  const ok = await fetch(`${co.url}/v1/p/small/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
  assert.equal(ok.status, 200, "no model named: the profile's first");
  assert.equal((await ok.json()).model, "m-a");
  // Anything but a name is no model named to the gateway: not a way around the profile.
  for (const model of [["m-a"], { id: "m-a" }, 0, null, ""]) {
    const r = await fetch(`${co.url}/v1/p/small/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }) });
    assert.equal(r.status, 404, JSON.stringify(model));
  }
  const image = await fetch(`${co.url}/v1/p/small/images/generations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "a house" }) });
  assert.equal(image.status, 403, await image.text());
  // None of the profile's models is there: refused, not answered by another.
  for (const [p, body] of [["chat/completions", { messages: [{ role: "user", content: "hi" }] }], ["messages", { max_tokens: 9, messages: [{ role: "user", content: "hi" }] }], ["responses", { input: "hi" }]]) {
    const none = await fetch(`${co.url}/v1/p/gone/${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(none.status, 404, `${p}: ${await none.text()}`);
  }

  const unknown = await fetch(`${co.url}/v1/p/nope/models`);
  assert.equal(unknown.status, 404);
  assert.match((await unknown.json()).error, /no profile "nope"/);

  // The dashboard's recent clients.
  const cl = (await (await fetch(`${co.url}/api/clients`)).json()).clients;
  assert.ok(cl.some((c) => c.name === "codex-like" && c.profile === "small" && c.via === "mcp"));
  assert.ok(cl.some((c) => c.via === "v1" && c.profile === "small"));

  // Changing a profile on the dashboard takes effect at once.
  const put = await fetch(`${co.url}/api/settings/coordinator`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "profiles", value: { ...PROFILES, small: { ...PROFILES.small, models: ["m-b"] } } }) });
  assert.equal(put.status, 200);
  assert.deepEqual(await models(`${co.url}/v1/p/small/models`), ["m-b"]);
});

test("auth on: the key's profile applies wherever it connects; a claimed profile or client name never adds to the key", async (t) => {
  const co = await startCoordinator({ configFile: { profiles: PROFILES, clientProfiles: { "codex-like": "big" } }, cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  const home = tmpDir("bm-prof-cli-");
  t.after(async () => {
    await co.close();
    rmQuiet(home);
  });
  const reader = co.c.auth.createKey("reader", ["read"]).key;
  const narrowed = co.c.auth.createKey("narrowed", ["owner"], "small").key;
  const readTools = await tools(`${co.url}/mcp`, { key: reader });
  assert.ok(!readTools.includes("submit_job"));
  assert.deepEqual(await tools(`${co.url}/mcp/p/big`, { key: reader }), readTools, "a profile address adds nothing");
  assert.deepEqual(await tools(`${co.url}/mcp`, { key: reader, name: "codex-like", ua: "codex-like/2" }), readTools, "nor does a client's name");
  // An owner key with profile small: small's tools, even at big's address.
  assert.deepEqual(await tools(`${co.url}/mcp`, { key: narrowed }), ["ask_local_model", "get_answer", "job", "list_models", "workers"]);
  assert.deepEqual(await tools(`${co.url}/mcp/p/big`, { key: narrowed }), ["ask_local_model", "get_answer", "job", "list_models", "workers"]);
  // Without a key, a profile address is no way in.
  assert.equal((await fetch(`${co.url}/v1/p/big/models`)).status, 401);

  // The stdio server (maison mcp) offers the same: from whoami, which reports the profile.
  const who = await (await fetch(`${co.url}/api/whoami`, { headers: { authorization: `Bearer ${narrowed}` } })).json();
  assert.deepEqual(who.profile, ["small"]);
  const client = new Client({ name: "stdio", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, "packages/cli/dist/index.js"), "mcp", "--profile", "big"], cwd: home, env: { ...process.env, MAISON_URL: co.url, MAISON_TOKEN: narrowed, MAISON_HOME: home }, stderr: "pipe" }));
  try {
    assert.deepEqual((await client.listTools()).tools.map((x) => x.name).sort(), ["ask_local_model", "get_answer", "job", "list_models", "workers"]);
    const r = await client.callTool({ name: "workers", arguments: {} });
    assert.ok(!r.isError, r.content[0].text);
  } finally {
    await client.close();
  }
});

test("a profile's needs and timeout cap apply to the jobs its client submits", async (t) => {
  const prof = applyProfiles(PROFILES, { address: "linux" });
  const j = applyToJob(prof, { requirements: { labels: ["mine"] } }, 600);
  assert.deepEqual(j.requirements, { labels: ["mine"], os: "linux" }, "what the job sets wins");
  assert.equal(j.timeoutSec, 60, "the default timeout is capped");
  assert.throws(() => applyToJob(prof, { timeoutSec: 120 }, 600), /over this client's limit of 60 s/);
  assert.deepEqual(applyToJob(applyProfiles(PROFILES, {}), { timeoutSec: 9999 }, 600), { timeoutSec: 9999 }, "no profile: unchanged");
  // Over HTTP: /api/jobs?profile= (what maison run uses with MAISON_PROFILE).
  const co = await startCoordinator({ configFile: { profiles: PROFILES } });
  t.after(() => co.close());
  const r = await fetch(`${co.url}/api/jobs?profile=linux`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId: "0".repeat(40), type: "shell", action: "run", command: "true", timeoutSec: 120 }) });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /limit of 60 s/);
});
