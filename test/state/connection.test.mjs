// A message that makes the coordinator throw must not take it down.
// A refused WebSocket handshake must lead to a retry, not an idle worker.
// A coordinator that goes silent (no pings) must be dropped and reconnected.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { WebSocketServer } from "ws";
import { FakeWorker, startCoordinator, startRealWorker, sleep, waitFor } from "../helpers.mjs";

test("a worker message whose handler throws is logged and dropped; the coordinator keeps serving", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "poison");
  const orig = co.c.jobLog.bind(co.c);
  co.c.jobLog = () => {
    throw new Error("simulated SQLite failure");
  };
  let crashed;
  const onUncaught = (e) => (crashed = e);
  process.prependListener("uncaughtException", onUncaught);
  try {
    await w.connect();
    w.send({ type: "log", jobId: "j-x", stream: "stdout", data: "boom\n" });
    await sleep(100);
    assert.equal(crashed, undefined, `coordinator threw out of the message handler: ${crashed}`);
    co.c.jobLog = orig;
    w.heartbeat({ problem: "still here", healthy: false });
    await waitFor(() => co.c.workers.get("poison")?.problem === "still here", { what: "next message processed" });
  } finally {
    process.removeListener("uncaughtException", onUncaught);
    await w.close();
    await co.close();
  }
});

test("worker retries after the coordinator refuses the WebSocket handshake", async () => {
  let attempts = 0;
  const s = http.createServer((_q, r) => r.end("not a coordinator"));
  s.on("upgrade", (_req, sock) => {
    attempts++;
    sock.end("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const rw = startRealWorker(`http://127.0.0.1:${s.address().port}`, { workerId: "refused" });
  try {
    await waitFor(() => attempts >= 3, { timeoutMs: 20_000, what: `3 handshake attempts (got ${attempts})\n${rw.log()}` });
  } finally {
    await rw.stop();
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

test("worker drops a coordinator connection that has gone silent and reconnects", async () => {
  let connections = 0;
  const s = http.createServer();
  const wss = new WebSocketServer({ server: s, path: "/ws" });
  wss.on("connection", (ws) => {
    connections++;
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "register") ws.send(JSON.stringify({ type: "registered", workerId: m.info.workerId, heartbeatIntervalMs: 10000 }));
    });
    // then: silence. No pings, no messages; the TCP connection stays up (like a coordinator that lost power behind a NAT).
    ws.pause?.();
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const rw = startRealWorker(`http://127.0.0.1:${s.address().port}`, { workerId: "silent", env: { MAISON_LIVENESS_MS: "2000" } });
  try {
    await waitFor(() => connections >= 2, { timeoutMs: 20_000, what: `reconnect after silence (connections ${connections})\n${rw.log()}` });
  } finally {
    await rw.stop();
    for (const c of wss.clients) c.terminate();
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
