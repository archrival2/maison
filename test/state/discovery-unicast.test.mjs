// Discovery that survives Wi-Fi and avahi: queries with the QU bit from an ephemeral port (legacy unicast,
// RFC 6762 5.4/6.7) retransmitted at 0, 1, 2, 4 s; answers read from a response's SRV/A records or its source
// address; the coordinator's bonjour-service responder also answers by unicast. The end-to-end part runs on Linux
// only (never a test responder on the Mac's network) under a type of its own, so no real worker ever sees it.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { Bonjour } from "bonjour-service";
import { queryPacket, answersFromResponse, unicastReply, answerUnicast, discoverCoordinator, QUERY_AT } from "@maison/shared";

const require = createRequire(import.meta.url);
const dnsPacket = require("dns-packet");
const S = "_maison._tcp.local";
const INST = "maison on box._maison._tcp.local";
const records = {
  PTR: [{ name: S, type: "PTR", ttl: 4500, data: INST }],
  SRV: [{ name: INST, type: "SRV", ttl: 120, data: { port: 7878, target: "maison-box.local" } }],
  TXT: [{ name: INST, type: "TXT", ttl: 4500, data: ["v=1"] }],
  A: [{ name: "maison-box.local", type: "A", ttl: 120, data: "192.168.1.5" }],
};
const recordsFor = (name, type) => (records[type] ?? []).filter((r) => r.name.toLowerCase() === name.toLowerCase());

test("mDNS: the query asks for a unicast answer (QU) about _maison._tcp; retransmitted at 0, 1, 2 and 4 s", () => {
  const buf = queryPacket(7);
  assert.equal(buf.readUInt16BE(buf.length - 2), 0x8001, "QU bit and class IN");
  const p = dnsPacket.decode(buf);
  assert.equal(p.type, "query");
  assert.equal(p.id, 7);
  assert.deepEqual(p.questions.map((q) => [q.name, q.type]), [[S, "PTR"]]);
  assert.deepEqual(QUERY_AT, [0, 1000, 2000, 4000]);
});

test("mDNS: answers come from SRV and A records, plus the address the response came from", () => {
  const full = { answers: records.PTR, additionals: [...records.SRV, ...records.TXT, ...records.A] };
  assert.deepEqual(answersFromResponse(full, "192.168.1.5"), [{ port: 7878, host: "maison-box.local", addresses: ["192.168.1.5"] }]);
  // A responder that sends PTR and SRV only: the source address is the coordinator's.
  assert.deepEqual(answersFromResponse({ answers: [...records.PTR, ...records.SRV] }, "10.0.0.9"), [{ port: 7878, host: "maison-box.local", addresses: ["10.0.0.9"] }]);
  // Someone else's service, or no SRV: nothing.
  assert.deepEqual(answersFromResponse({ answers: [{ name: "_http._tcp.local", type: "PTR", data: "x._http._tcp.local" }] }, "10.0.0.9"), []);
  assert.deepEqual(answersFromResponse({ answers: records.PTR }, "10.0.0.9"), []);
});

test("mDNS: the coordinator's unicast reply: legacy (another port) echoes id and question with TTLs of 10 s; from 5353 a plain answer; nothing for others' names", () => {
  const q = { id: 42, questions: [{ name: S, type: "PTR" }] };
  const legacy = dnsPacket.decode(dnsPacket.encode(unicastReply(recordsFor, q, 53124)));
  assert.equal(legacy.type, "response");
  assert.equal(legacy.id, 42);
  assert.deepEqual(legacy.questions.map((x) => x.name), [S]);
  assert.ok([...legacy.answers, ...legacy.additionals].every((r) => r.ttl <= 10));
  assert.deepEqual(answersFromResponse(legacy, "192.168.1.5"), [{ port: 7878, host: "maison-box.local", addresses: ["192.168.1.5"] }]);
  const qu = dnsPacket.decode(dnsPacket.encode(unicastReply(recordsFor, q, 5353)));
  assert.equal(qu.id, 0);
  assert.equal(qu.questions.length, 0);
  assert.equal(qu.answers[0].ttl, 4500);
  assert.equal(unicastReply(recordsFor, { id: 1, questions: [{ name: "_http._tcp.local", type: "PTR" }] }, 53124), undefined);
});

test("mDNS: a bonjour-service responder with answerUnicast is found by the unicast queries alone", { skip: process.platform !== "linux" && "a test responder runs on Linux only" }, async (t) => {
  const type = `maisontest${process.pid}`;
  const s = http.createServer((req, res) => res.end(req.url === "/healthz" ? "ok" : ""));
  await new Promise((r) => s.listen(0, r));
  const b = new Bonjour({}, () => {});
  t.after(() => {
    s.close();
    b.unpublishAll(() => b.destroy());
  });
  b.publish({ name: `stand-in ${process.pid}`, type, port: s.address().port, host: `maison-standin${process.pid}.local`, probe: false });
  answerUnicast(b);
  await new Promise((r) => setTimeout(r, 300));
  const started = Date.now();
  const url = await discoverCoordinator(5000, { type, avahi: false, multicastBrowse: false });
  assert.ok(url && url.endsWith(`:${s.address().port}`), `found ${url}`);
  assert.ok(Date.now() - started < 4000, "answered within the window");
  // Asked for by name (the announcement's is maison-NAME.local, or NAME.local from a Mac), and not for another machine's.
  const named = (name) => discoverCoordinator(1500, { type, avahi: false, multicastBrowse: false, name });
  assert.equal(await named(`Standin${process.pid}.local`), url);
  assert.equal(await named("other.local"), undefined);
});
