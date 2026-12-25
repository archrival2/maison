// A sandboxed job can't reach this machine's own services: the helper's local hook (127.0.0.1, a random port)
// stands for them. Not directly (macOS: only its proxy's port; Linux: its own network namespace) and not through its
// egress proxy, which refuses this machine by address and by any name that resolves to it, unless the owner named
// that exact host:port.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { startCoordinator, startRealWorker, makeRepo, cliPush, waitFor, waitJobs, rmQuiet, SLOW } from "../helpers.mjs";
import { startEgress } from "../../packages/worker/dist/egress.js";
import { sandboxKind } from "../../packages/worker/dist/sandbox.js";

const connectVia = (proxyPort, target) =>
  new Promise((resolve) => {
    const r = http.request({ host: "127.0.0.1", port: proxyPort, method: "CONNECT", path: target });
    r.on("connect", (res, sock) => (sock.destroy(), resolve(res.statusCode)));
    r.on("response", (res) => resolve(res.statusCode));
    r.on("error", (e) => resolve(e.code));
    r.end();
  });

test("egress proxy: this machine is refused by address or by a name resolving to it; an exact host:port the owner named works", async (t) => {
  const local = http.createServer((_q, s) => s.end("local\n"));
  await new Promise((r) => local.listen(0, "127.0.0.1", r));
  const port = local.address().port;
  const logs = [];
  const eg = await startEgress({ allow: ["localhost", "127.0.0.1", `localhost:${port}`], log: (l) => logs.push(l) });
  t.after(async () => {
    await eg.close?.();
    local.close();
  });
  const proxyPort = Number(eg.address.split(":").pop());
  assert.equal(await connectVia(proxyPort, "127.0.0.1:443"), 403, "a loopback address, even on an allowed port");
  assert.equal(await connectVia(proxyPort, "[::1]:443"), 403);
  const viaName = await connectVia(proxyPort, "localhost:443");
  assert.notEqual(viaName, 200, "a name that resolves to this machine");
  assert.ok(logs.some((l) => /localhost \(this machine\)|localhost:443/.test(l)), logs.join("\n"));
  assert.equal(await connectVia(proxyPort, `localhost:${port}`), 200, "the exact host:port the owner named");
});

const skip = !(await sandboxKind()) && "no sandbox on this machine";

test("a sandboxed job reaches no local service (the helper's hook stands in): not directly, not through its proxy", { skip }, async () => {
  let hits = 0;
  const hook = http.createServer((_q, s) => (hits++, s.end("ok\n")));
  await new Promise((r) => hook.listen(0, "127.0.0.1", r));
  const hookPort = hook.address().port;
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "sb-local" });
  const repo = makeRepo({
    "probe.cjs": `
const net = require("net"), http = require("http");
const HOOK = Number(process.env.HOOK);
const proxy = new URL(process.env.HTTPS_PROXY);
const r = {};
const direct = () => new Promise((res) => { const s = net.connect(HOOK, "127.0.0.1"); s.on("connect", () => (s.destroy(), res("connected"))); s.on("error", (e) => res(e.code)); setTimeout(() => res("timeout"), 5000); });
const via = (target) => new Promise((res) => { const q = http.request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: target }); q.on("connect", (x, s) => (s.destroy(), res(x.statusCode))); q.on("response", (x) => res(x.statusCode)); q.on("error", (e) => res(e.code)); q.end(); setTimeout(() => res("timeout"), 5000); });
const get = (url) => new Promise((res) => { const q = http.request({ host: proxy.hostname, port: proxy.port, path: url, headers: { host: new URL(url).host } }, (x) => res(x.statusCode)); q.on("error", (e) => res(e.code)); q.end(); setTimeout(() => res("timeout"), 5000); });
(async () => {
  r.direct = await direct();
  r.connect = await via("127.0.0.1:" + HOOK);
  r.connectName = await via("localhost:" + HOOK);
  r.get = await get("http://127.0.0.1:" + HOOK + "/hook");
  console.log("RESULT " + JSON.stringify(r));
})();
`,
  });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" });
    const { bundleId } = await cliPush(co.url, repo.dir);
    const res = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId, type: "shell", action: "run", command: "node probe.cjs", sandbox: true, env: { HOOK: String(hookPort) } }) });
    const j = await res.json();
    assert.equal(res.status, 201, JSON.stringify(j));
    const [done] = await waitJobs(co.c, [j.jobId], 60_000 * SLOW);
    const log = co.c.getLogs(j.jobId, 0, 10_000).lines.join("\n");
    assert.equal(done.status, "passed", log);
    const r = JSON.parse(log.match(/RESULT (.*)/)[1]);
    assert.notEqual(r.direct, "connected", `directly: ${JSON.stringify(r)}`);
    for (const k of ["connect", "connectName", "get"]) assert.notEqual(r[k], 200, `${k} through the proxy: ${JSON.stringify(r)}`);
    assert.equal(hits, 0, "the hook never saw a request");
  } finally {
    await w.stop();
    await co.close();
    hook.close();
    rmQuiet(repo.dir);
  }
});
