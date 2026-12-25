// Settings. coordinator.json and each worker's worker.json stay the source of truth; the dashboard's API
// validates a change against the file's schema, writes it, applies it without a restart where it can, records it
// (old and new value, who) and can undo it. Hand edits show up within seconds; a worker that is offline gets its
// change when it reconnects. Protections (auth, TLS, allowed hosts) are changed only in the file; tokens never show.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startCoordinator, startRealWorker, waitFor, tmpDir, rmQuiet } from "../helpers.mjs";

const put = (co, p, body) => fetch(`${co.url}${p}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const get = async (co, p) => (await fetch(`${co.url}${p}`)).json();
const item = (s, key) => s.coordinator.items.find((i) => i.key === key);
const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
// While polling: on Windows a read can meet the file being replaced (EPERM for a moment); that is "not yet".
const peek = (f) => {
  try {
    return readJson(f);
  } catch {
    return {};
  }
};

test("coordinator settings: validated, written to coordinator.json, applied live, recorded, undone; protections only by hand; no tokens shown", async (t) => {
  const co = await startCoordinator({ configFile: { retentionDays: 14, models: { endpoints: [{ name: "nas", url: "http://127.0.0.1:9/v1", apiKey: "sk-secret" }] } } });
  t.after(() => co.close());
  const file = path.join(co.home, "coordinator.json");
  let s = await get(co, "/api/settings");
  const keys = s.coordinator.items.map((i) => i.key);
  assert.ok(keys.includes("retentionDays") && keys.includes("requireAuth"));
  for (const secret of ["enrollmentToken", "clientToken"]) assert.ok(!keys.includes(secret), `${secret} is never shown`);
  assert.ok(!JSON.stringify(s).includes("sk-secret"), "API keys are shown as (set)");
  assert.equal(item(s, "retentionDays").edit, "live");
  assert.match(item(s, "retentionDays").description, /./);
  assert.ok(["number", "integer"].includes(item(s, "retentionDays").schema.type));

  // A valid change: in the file, in effect, in the history.
  const r = await put(co, "/api/settings/coordinator", { key: "retentionDays", value: 30 });
  assert.equal(r.status, 200);
  const { id } = await r.json();
  assert.equal(readJson(file).retentionDays, 30);
  assert.equal(co.c.options.retentionDays, 30);
  assert.equal(readJson(file).models.endpoints[0].apiKey, "sk-secret", "the rest of the file is kept");
  // An invalid one: refused with the reason, nothing written.
  const bad = await put(co, "/api/settings/coordinator", { key: "retentionDays", value: "soon" });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /retentionDays: .*number/i);
  assert.equal(readJson(file).retentionDays, 30);
  // Protections: only by hand.
  const prot = await put(co, "/api/settings/coordinator", { key: "requireAuth", value: false });
  assert.equal(prot.status, 403);
  assert.match((await prot.json()).error, /by hand/);
  assert.equal((await put(co, "/api/settings/coordinator", { key: "enrollmentToken", value: "x" })).status, 400);
  // A setting that needs a restart says so.
  assert.equal((await (await put(co, "/api/settings/coordinator", { key: "mdns", value: false })).json()).restart, true);
  // Secrets: an endpoint saved back with "(set)" keeps its key.
  const models = item(await get(co, "/api/settings"), "models").value;
  assert.equal(models.endpoints[0].apiKey, "(set)");
  assert.equal((await put(co, "/api/settings/coordinator", { key: "models", value: models })).status, 200);
  assert.equal(readJson(file).models.endpoints[0].apiKey, "sk-secret");
  // Not to another address: the stored key would go there. Entered again, it is.
  models.endpoints[0].url = "http://127.0.0.1:10/v1";
  const moved = await put(co, "/api/settings/coordinator", { key: "models", value: models });
  assert.equal(moved.status, 400);
  assert.match((await moved.json()).error, /its URL changed, so its API key isn't kept; enter the key again/);
  models.endpoints[0].apiKey = "sk-secret";
  assert.equal((await put(co, "/api/settings/coordinator", { key: "models", value: models })).status, 200);
  assert.equal(readJson(file).models.endpoints[0].apiKey, "sk-secret");
  assert.equal(co.c.options.models.endpoints[0].url, "http://127.0.0.1:10/v1");

  // Undo puts the old value back (and is itself a change).
  const u = await fetch(`${co.url}/api/settings/history/${id}/undo`, { method: "POST" });
  assert.equal(u.status, 200);
  assert.equal(readJson(file).retentionDays, 14);
  assert.equal(co.c.options.retentionDays, 14);
  const h = (await get(co, "/api/settings/history")).history;
  assert.deepEqual(h.slice(0, 1).map((x) => [x.key, x.old, x.new]), [["retentionDays", 30, 14]]);
  assert.ok(!JSON.stringify(h).includes("sk-secret"), "no API keys in the history");
  assert.match(h[0].by, /\(/);

  // A hand edit shows up and takes effect within seconds.
  // (With the modified time of the write before it, as NTFS can give two writes in one clock tick. NTFS itself
  // keeps times in 100 ns steps, so there the copy is not exact; on APFS and ext4 it is, and the case is tested.)
  const f = readJson(file);
  const t0 = fs.statSync(file);
  fs.writeFileSync(file, JSON.stringify({ ...f, aiSummaries: true }, null, 2));
  fs.utimesSync(file, t0.atimeMs / 1000, t0.mtimeMs / 1000);
  await waitFor(() => co.c.options.aiSummaries?.enabled === true, { timeoutMs: 30_000, what: "hand edit applied" });
  const h2 = (await get(co, "/api/settings/history")).history;
  assert.equal(h2[0].key, "aiSummaries");
  assert.match(h2[0].by, /hand edit/);
  // Undoing an older change would lose the newer one: refused until that is undone.
  assert.equal((await put(co, "/api/settings/coordinator", { key: "retentionDays", value: 21 })).status, 200);
  const [mid] = (await get(co, "/api/settings/history")).history;
  assert.equal((await put(co, "/api/settings/coordinator", { key: "retentionDays", value: 28 })).status, 200);
  const late = await fetch(`${co.url}/api/settings/history/${mid.id}/undo`, { method: "POST" });
  assert.equal(late.status, 409);
  assert.match((await late.json()).error, /changed again since/);
  assert.equal(readJson(file).retentionDays, 28);
  // Two pages open on the same list: the second save doesn't throw away the first one's change.
  const was = item(await get(co, "/api/settings"), "models").value;
  const url = (n) => ({ key: "models", value: { endpoints: [{ name: "a", url: `http://127.0.0.1:${n}/v1` }] }, was });
  assert.equal((await put(co, "/api/settings/coordinator", url(11))).status, 200);
  const second = await put(co, "/api/settings/coordinator", url(12));
  assert.equal(second.status, 409);
  assert.match((await second.json()).error, /changed somewhere else/);
  assert.equal(readJson(file).models.endpoints[0].url, "http://127.0.0.1:11/v1");
  // A hand edit that doesn't load is not applied.
  fs.writeFileSync(file, "{ not json");
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(co.c.options.aiSummaries?.enabled, true);
  // And a change from the page isn't written over it: the file's other settings would be gone.
  const refused = await put(co, "/api/settings/coordinator", { key: "retentionDays", value: 5 });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /settings file can't be read, so nothing was changed/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
});

test("worker settings: sent over its connection, written to worker.json, live where possible; an offline worker gets the change when it reconnects; hand edits appear", async (t) => {
  const co = await startCoordinator();
  const home = tmpDir("bm-settings-w-");
  let w = startRealWorker(co.url, { workerId: "sw", maxJobs: 1, home });
  t.after(async () => {
    await w.stop();
    await co.close();
    rmQuiet(home);
  });
  const file = path.join(home, "worker.json");
  const view = async () => (await get(co, "/api/settings")).workers.find((x) => x.workerId === "sw");
  await waitFor(async () => (await view())?.reported, { timeoutMs: 20_000, what: "worker reported its settings" });
  assert.equal((await view()).items.find((i) => i.key === "minDiskFreeMB").edit, "live");

  // Live: written by the worker, in effect.
  const r = await (await put(co, "/api/settings/workers/sw", { key: "minDiskFreeMB", value: 123 })).json();
  assert.equal(r.status, "sent");
  try {
    await waitFor(() => peek(file).minDiskFreeMB === 123, { timeoutMs: 30_000, what: "worker.json written" });
  } catch (e) {
    const h = (await get(co, "/api/settings/history")).history.find((x) => x.id === r.id);
    throw new Error(`${e.message}; history: ${JSON.stringify(h)}; worker log:\n${w.log().slice(-3000)}`);
  }
  await waitFor(async () => (await get(co, "/api/settings/history")).history.find((h) => h.id === r.id)?.status === "applied", { timeoutMs: 30_000, what: "applied" });
  // Slots: the worker registers again when idle, and the coordinator sees the new number.
  await put(co, "/api/settings/workers/sw", { key: "maxConcurrentJobs", value: 3 });
  await waitFor(() => co.c.workers.get("sw")?.info.maxConcurrentJobs === 3 && co.c.workers.get("sw")?.status === "online", { timeoutMs: 20_000, what: "re-registered with 3 slots" });
  // Invalid: refused by the worker with the reason.
  const bad = await (await put(co, "/api/settings/workers/sw", { key: "maxConcurrentJobs", value: -2 })).json();
  assert.equal(bad.id, undefined, "refused before it is sent");
  // Needs a restart: written, and says so.
  const rs = await (await put(co, "/api/settings/workers/sw", { key: "maxGpuJobs", value: 2 })).json();
  await waitFor(async () => (await get(co, "/api/settings/history")).history.find((h) => h.id === rs.id)?.status === "restart", { timeoutMs: 30_000, what: "restart noted" });

  // Offline: the change waits, and is applied when the worker is back.
  await w.stop({ keep: true });
  await waitFor(() => !co.c.workers.get("sw")?.ws, { timeoutMs: 15_000, what: "worker disconnected" });
  const p = await (await put(co, "/api/settings/workers/sw", { key: "cacheMaxMB", value: 777 })).json();
  assert.equal(p.status, "pending");
  assert.equal((await view()).pending.length, 1);
  assert.equal((await view()).items.find((i) => i.key === "cacheMaxMB").value, 777, "shown with the pending value");
  w = startRealWorker(co.url, { workerId: "sw", home });
  await waitFor(() => peek(file).cacheMaxMB === 777, { timeoutMs: 30_000, what: "pending change applied on reconnect" });
  await waitFor(async () => (await view()).pending.length === 0, { timeoutMs: 10_000, what: "nothing pending" });

  // A hand edit of worker.json shows up on the dashboard.
  const t1 = fs.statSync(file);
  fs.writeFileSync(file, JSON.stringify({ ...readJson(file), labels: ["gpu-box"] }));
  fs.utimesSync(file, t1.atimeMs / 1000, t1.mtimeMs / 1000);
  await waitFor(async () => JSON.stringify((await view()).items.find((i) => i.key === "labels").value) === '["gpu-box"]', { timeoutMs: 30_000, what: "hand edit reported" });
  const h = (await get(co, "/api/settings/history")).history.find((x) => x.key === "labels");
  assert.match(h.by, /hand edit of sw's worker.json/);
});

test("models on the dashboard: a server registered or removed there changes /v1/models and list_models within seconds, and coordinator.json", async (t) => {
  const { chatDouble } = await import("../llm-double.mjs");
  const engine = await chatDouble({ models: ["dash-model"] });
  const co = await startCoordinator();
  t.after(async () => {
    await co.close();
    await engine.close();
  });
  const ids = async () => (await (await fetch(`${co.url}/v1/models`)).json()).data.map((m) => m.id);
  const listModels = async () => {
    const r = await fetch(`${co.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_models", arguments: {} } }) });
    return (await r.json()).result.content[0].text;
  };
  assert.deepEqual(await ids(), []);
  const models = { endpoints: [{ name: "dash", url: `http://127.0.0.1:${engine.port}/v1`, engine: "ollama" }] };
  assert.equal((await put(co, "/api/settings/coordinator", { key: "models", value: models })).status, 200);
  await waitFor(async () => (await ids()).includes("dash-model"), { timeoutMs: 8000, what: "model listed" });
  assert.match(await listModels(), /dash-model/);
  assert.deepEqual(readJson(path.join(co.home, "coordinator.json")).models, models);
  assert.equal((await put(co, "/api/settings/coordinator", { key: "models", value: null })).status, 200);
  await waitFor(async () => (await ids()).length === 0, { timeoutMs: 8000, what: "model gone" });
  assert.equal(readJson(path.join(co.home, "coordinator.json")).models, undefined);
});
