// Files of any size sent in pieces, an interrupted send going on from where it stopped; workers reading a
// file while it is still being sent (checked against its hash at the end) or only a slice of it; a send that comes in
// wrong stops the jobs reading it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet } from "../helpers.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AssetStore } from "../../packages/coordinator/dist/assets.js";
import { AssetCache } from "../../packages/worker/dist/assets.js";

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
async function* of(...bufs) {
  for (const b of bufs) yield b;
}
const collect = async (it) => {
  const out = [];
  for await (const c of it) out.push(c);
  return Buffer.concat(out);
};

test("store: pieces in order, how far a send got, read while it comes in, checked at the end, picked up after a restart", async () => {
  const dir = tmpDir("bm-store-");
  try {
    const body = crypto.randomBytes(300_000);
    const h = sha(body);
    let s = new AssetStore(dir);
    assert.deepEqual(await s.putPiece(h, body.length, 0, of(body.subarray(0, 100_000))), { written: 100_000, total: 300_000, done: false, existed: false });
    assert.deepEqual(s.missing([h]), [], "being sent counts as there (a manifest may name it)");
    assert.deepEqual(s.partial([h]), { [h]: { written: 100_000, total: 300_000, busy: false } });
    await assert.rejects(s.putPiece(h, body.length, 150_000, of(Buffer.alloc(1))), (e) => e.status === 409 && e.written === 100_000);
    // A reader of the whole file gets what is there and waits for the rest.
    const reading = collect(s.read(h, 0, body.length - 1));
    // The coordinator restarts mid-send: the next piece goes on from the partial file.
    s = new AssetStore(dir);
    assert.deepEqual(s.partial([h])[h].written, 100_000);
    const reader2 = collect(s.read(h, 250_000, 299_999));
    await s.putPiece(h, body.length, 100_000, of(body.subarray(100_000, 200_000)));
    assert.equal((await s.putPiece(h, body.length, 200_000, of(body.subarray(200_000)))).done, true);
    assert.ok(s.has(h));
    assert.ok((await reader2).equals(body.subarray(250_000)), "a slice read while sending");
    // The first reader was on the old store object (before the "restart"); it sees the bytes through its open file
    // only up to what that store knew, so it is left waiting: that case is a real restart, where it is gone anyway.
    void reading.catch(() => {});
    assert.ok((await collect(s.read(h, 0, body.length - 1))).equals(body));
    // Content that doesn't match its hash: refused at the end; readers and the store are told why.
    const bad = crypto.randomBytes(1000);
    const wrong = sha(Buffer.from("something else"));
    const failed = [];
    s.onFailed = (x, why) => failed.push([x, why]);
    await s.putPiece(wrong, 1000, 0, of(bad.subarray(0, 500)));
    const waiting = collect(s.read(wrong, 0, 999));
    await assert.rejects(s.putPiece(wrong, 1000, 500, of(bad.subarray(500))), /hash is/);
    await assert.rejects(waiting, /the send of this file failed: its content's hash is/);
    assert.equal(failed[0][0], wrong);
    assert.match(s.failure(wrong), /did it change while being sent/);
    assert.equal(s.has(wrong), false);
    assert.equal(s.upload(wrong), undefined);
  } finally {
    rmQuiet(dir);
  }
});

test("HTTP: pieces with offsets, no size cap but free space, ranges (206/416), a file read while it is sent", async () => {
  const co = await startCoordinator();
  try {
    const body = crypto.randomBytes(200_000);
    const h = sha(body);
    const put = (off, part, total = body.length) =>
      fetch(`${co.url}/api/assets/blobs/${h}`, { method: "PUT", headers: { "content-type": "application/octet-stream", "x-maison-bytes": String(total), "x-maison-offset": String(off) }, body: part });
    let r = await put(0, body.subarray(0, 50_000));
    assert.equal(r.status, 202);
    assert.deepEqual(await r.json(), { sha256: h, size: 200_000, written: 50_000, done: false });
    r = await put(70_000, body.subarray(70_000, 80_000));
    assert.equal(r.status, 409);
    assert.equal((await r.json()).written, 50_000);
    const miss = await (await fetch(`${co.url}/api/assets/missing`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hashes: [h] }) })).json();
    assert.deepEqual(miss, { missing: [], partial: { [h]: { written: 50_000, total: 200_000, busy: false } } });
    // A slice that has arrived already, and one that hasn't yet (it comes once the rest is sent).
    r = await fetch(`${co.url}/api/assets/blobs/${h}`, { headers: { range: "bytes=1000-1999" } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("content-range"), "bytes 1000-1999/200000");
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(body.subarray(1000, 2000)));
    const later = fetch(`${co.url}/api/assets/blobs/${h}`, { headers: { range: "bytes=-1000" } }).then(async (x) => [x.status, Buffer.from(await x.arrayBuffer())]);
    const whole = fetch(`${co.url}/api/assets/blobs/${h}`).then(async (x) => [x.status, Buffer.from(await x.arrayBuffer())]);
    await new Promise((res) => setTimeout(res, 200));
    r = await put(50_000, body.subarray(50_000));
    assert.equal(r.status, 201);
    const [ls, lb] = await later;
    assert.equal(ls, 206);
    assert.ok(lb.equals(body.subarray(199_000)));
    const [ws, wb] = await whole;
    assert.equal(ws, 200);
    assert.ok(wb.equals(body));
    r = await fetch(`${co.url}/api/assets/blobs/${h}`, { headers: { range: "bytes=300000-" } });
    assert.equal(r.status, 416);
    // Bigger than the old 16 GB cap: refused only when the coordinator hasn't the space (here: none of us has 4 PB).
    r = await fetch(`${co.url}/api/assets/blobs/${"a".repeat(64)}`, { method: "PUT", headers: { "x-maison-bytes": String(2 ** 52), "x-maison-offset": "0" }, body: "" });
    assert.equal(r.status, 507);
    assert.match((await r.json()).error, /MB free and keeps \d+ MB spare; this file needs \d+ MB more/);
  } finally {
    await co.close();
  }
});

test("worker: a fetch whose connection breaks goes on from the byte it stopped at, checked at the end", async () => {
  const dir = tmpDir("bm-cache-");
  try {
    const body = crypto.randomBytes(500_000);
    const h = sha(body);
    const files = [{ path: "big.bin", sha256: h, size: body.length, mode: 0o644 }];
    const mid = crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
    const ranges = [];
    let broke = 0;
    const fetchApi = async (p, _signal, headers = {}) => {
      if (p.includes("/manifests/")) return new Response(JSON.stringify({ files }));
      const from = Number((headers.range ?? "bytes=0-").match(/bytes=(\d+)-/)[1]);
      ranges.push(from);
      const rest = body.subarray(from);
      // The first two connections break part-way.
      const cut = broke < 2 ? ((broke++, Math.floor(rest.length / 3))) : rest.length;
      let n = 0;
      const stream = new ReadableStream({
        pull(c) {
          if (n++ === 0) return c.enqueue(rest.subarray(0, cut));
          if (cut < rest.length) c.error(new Error("socket hang up"));
          else c.close();
        },
      });
      return new Response(stream, { status: from ? 206 : 200 });
    };
    const cache = new AssetCache(dir);
    const r = await cache.prepare(mid, fetchApi);
    assert.equal(ranges.length, 3);
    assert.equal(ranges[0], 0);
    assert.ok(ranges[1] > 0 && ranges[2] > ranges[1], `went on from where it stopped: ${ranges}`);
    assert.ok(fs.readFileSync(path.join(r.dir, "big.bin")).equals(body));
  } finally {
    rmQuiet(dir);
  }
});

function cli(url, home, cwd, env, ...args) {
  const p = spawn(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), ...args], { cwd, env: { ...process.env, MAISON_URL: url, MAISON_HOME: home, ...env } });
  let out = "";
  let err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  return new Promise((r) => p.on("close", (code) => r({ code, out, err })));
}
const CMD = process.platform === "win32" ? ".cmd" : "";
const FF = path.join(ROOT, "test/fixtures/fake-ffmpeg/ffmpeg" + CMD);
const FP = path.join(ROOT, "test/fixtures/fake-ffmpeg/ffprobe" + CMD);

test("maison ffmpeg with a big input: sent in pieces, the job submitted once the send is open, the result back", async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "enc", maxJobs: 2, env: { FAKE_FFMPEG_MS: "3", FAKE_FFMPEG_ENCODERS: "libx264,aac" }, config: { tools: { ffmpeg: [{ path: FF }], ffprobe: [{ path: FP }] }, findTools: false, jobEnv: { pass: ["FAKE_*"] } } });
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-src-");
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1 && [...co.c.workers.values()].every((x) => x.info.tools?.length), { timeoutMs: 30_000, what: "worker" });
    fs.writeFileSync(path.join(src, "clip.mov"), JSON.stringify({ video: { seconds: 4, fps: 25, gop: 2 } }) + " ".repeat(3_000_000));
    // Watch the order: the job must exist before the last piece arrives.
    const seen = [];
    const put = co.c.assets.putPiece.bind(co.c.assets);
    co.c.assets.putPiece = async (h, total, off, body) => {
      const r = await put(h, total, off, body);
      seen.push(`piece ${off}->${r.written} jobs=${co.c.listJobs(10).length}`);
      return r;
    };
    const r = await cli(co.url, home, src, { MAISON_SEND_PIECE_BYTES: "1000000", MAISON_SEND_EARLY_BYTES: "1000000" }, "ffmpeg", "-i", "clip.mov", "-c:v", "libx264", "out/o.mkv");
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.err, /all sent \(2\.9 MB\)/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(src, "out", "o.mkv"), "utf8")).segment.frames, 100);
    assert.equal(seen[0], "piece 0->0 jobs=0", "the send opened with an empty piece");
    assert.ok(seen.slice(1).some((l) => /jobs=1$/.test(l)), `pieces after the job was submitted: ${seen.join("; ")}`);
    assert.ok(seen.length >= 4, "three pieces of 1 MB (and the opening)");

    // From maison mcp: the answer comes when the wait is over, with the job's ID, and the send goes on.
    fs.writeFileSync(path.join(src, "clip.mov"), JSON.stringify({ video: { seconds: 5, fps: 25, gop: 2 } }) + " ".repeat(3_000_000));
    let go;
    const held = new Promise((r) => (go = r));
    co.c.assets.putPiece = async (h, total, off, body) => {
      if (off) await held;
      return put(h, total, off, body);
    };
    const client = new Client({ name: "test-agent", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, "packages/cli/dist/index.js"), "mcp"], cwd: src, env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home, MAISON_SEND_PIECE_BYTES: "1000000", MAISON_SEND_EARLY_BYTES: "1000000" }, stderr: "pipe" }));
    try {
      const a = await client.callTool({ name: "ffmpeg", arguments: { args: ["-i", "clip.mov", "-c:v", "libx264", "o.mkv"], wait: 1 } }, undefined, { timeout: 15_000 });
      const text = a.content.map((c) => c.text).join("\n");
      assert.match(text, /still sending 1 file\(s\) \(2\.9 MB\), which the job needs/);
      const id = text.match(/j-[0-9a-f]{10}/)[0];
      go();
      await waitFor(() => co.c.getJob(id).status === "passed", { timeoutMs: 20_000, what: "the job to get its file and pass" });
    } finally {
      go();
      await client.close();
    }
  } finally {
    await w.stop();
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("a send that comes in wrong cancels the jobs reading it, naming the file", async () => {
  const co = await startCoordinator();
  try {
    const good = Buffer.alloc(4000, 1);
    const h = sha(good);
    const put = (off, part) => fetch(`${co.url}/api/assets/blobs/${h}`, { method: "PUT", headers: { "content-type": "application/octet-stream", "x-maison-bytes": "4000", "x-maison-offset": String(off) }, body: part });
    const first = await put(0, good.subarray(0, 2000));
    assert.equal(first.status, 202, await first.text());
    const m = await (await fetch(`${co.url}/api/assets/manifests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files: [{ path: "in/clip.mov", sha256: h, size: 4000 }] }) })).json();
    assert.ok(m.manifestId, JSON.stringify(m));
    const job = co.c.submitJob({ repoName: "clip", source: { kind: "assets", manifest: m.manifestId }, type: "shell", action: "run", command: "echo", requirements: {} });
    const r = await put(2000, Buffer.alloc(2000, 2)); // not what was hashed
    assert.equal(r.status, 400);
    await waitFor(() => co.c.getJob(job.id).status === "cancelled", { what: "cancelled" });
    assert.match(co.c.getJob(job.id).summary.note ?? JSON.stringify(co.c.getJob(job.id).summary), /the send of in\/clip\.mov failed: its content's hash is/);
    const g = await fetch(`${co.url}/api/assets/blobs/${h}`);
    assert.equal(g.status, 410);
  } finally {
    await co.close();
  }
});

test("a streamed encode: pieces start while the source is still being sent, read only their slices; the join reads it on the coordinator's machine; ~1x moved", async () => {
  // Placement assumes 1 MB/s here, so the 8 MB test file weighs as a big one does on a LAN.
  const co = await startCoordinator({ core: { lanBytesPerMs: 1000 } });
  const enc = (id, env = {}) =>
    startRealWorker(co.url, { workerId: id, maxJobs: 2, env: { FAKE_FFMPEG_MS: "20", FAKE_FFMPEG_ENCODERS: "libx264,aac", MAISON_STREAM_MIN_BYTES: "1000000", ...env }, config: { tools: { ffmpeg: [{ path: FF }], ffprobe: [{ path: FP }] }, findTools: false, jobEnv: { pass: ["FAKE_*"] } } });
  // "here" shares the coordinator's machine; a and b stand for other machines.
  const ws = [enc("here"), enc("far-a", { MAISON_NO_LOCAL_ASSETS: "1" }), enc("far-b", { MAISON_NO_LOCAL_ASSETS: "1" })];
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-src-");
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 3 && [...co.c.workers.values()].every((x) => x.info.tools?.length && x.assetsHere !== undefined || x.info.workerId !== "here"), { timeoutMs: 30_000, what: "workers" });
    await waitFor(() => co.c.workers.get("here").assetsHere === true, { what: "here reads the store" });
    assert.notEqual(co.c.workers.get("far-a").assetsHere, true);
    const header = JSON.stringify({ video: { seconds: 120, fps: 25, gop: 2 } });
    fs.writeFileSync(path.join(src, "film.mkv"), header + " ".repeat(8_000_000 - header.length));
    // A slow send: each 1 MB piece takes 400 ms. Note whether a piece of the encode was running before the last.
    const put = co.c.assets.putPiece.bind(co.c.assets);
    const during = [];
    co.c.assets.putPiece = async (h, total, off, body) => {
      const r = await put(h, total, off, body);
      if (off > 0) await new Promise((res) => setTimeout(res, 400));
      const started = () => co.c.listJobs(50).filter((j) => j.shard && j.startedAt);
      // The last one is held until a piece runs: on a busy machine that takes a while.
      if (r.written < total && r.written >= total - 1_000_000) await waitFor(() => started().length, { timeoutMs: 20_000 }).catch(() => {});
      const pieces = started();
      during.push({ off, written: r.written, total, piecesStarted: pieces.length });
      return r;
    };
    const r = await cli(co.url, home, src, { MAISON_SEND_PIECE_BYTES: "1000000", MAISON_SEND_EARLY_BYTES: "1000000" }, "encode", "film.mkv", "--codec", "libx264", "--out", path.join(home, "out"));
    assert.equal(r.code, 0, r.out + r.err);
    const joined = JSON.parse(fs.readFileSync(path.join(home, "out", "encoded.mkv"), "utf8")).joined;
    assert.equal(joined.frames, 3000);
    const beforeEnd = during.filter((d) => d.written < d.total && d.piecesStarted > 0);
    assert.ok(beforeEnd.length, `a piece started before the send ended: ${JSON.stringify(during)}`);
    const gid = co.c.listJobs(50).find((j) => j.groupId)?.groupId;
    const g = await (await fetch(`${co.url}/api/groups/${gid}`)).json();
    const m = g.moved;
    assert.ok(m && m.inputBytes === 8_000_000, JSON.stringify(m));
    assert.ok(m.fetchedBytes <= 1.2 * m.inputBytes, `moved ${m.fetchedBytes} of ${m.inputBytes} (${(m.fetchedBytes / m.inputBytes).toFixed(2)}x): ${g.text}`);
    assert.ok(m.fetchedBytes >= 0.5 * m.inputBytes, "the far pieces read their slices over the network");
    const join = g.stages.find((s) => s.stage === "join");
    assert.equal(join.worker, "here", "the join went where the source already is");
    assert.match(g.text, /fetched over the network [\d.]+ MB \((0|1)\.\d\dx\)/);
  } finally {
    await Promise.all(ws.map((w) => w.stop()));
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("a streamed read ahead of the send (FFmpeg reads a NUT file's index at its end first) waits for those bytes, past HTTP's timeouts, and gets them right", async () => {
  const { StreamProxy } = await import("../../packages/worker/dist/stream.js");
  const co = await startCoordinator();
  try {
    const body = crypto.randomBytes(3_000_000);
    const h = sha(body);
    const put = (off, part) => fetch(`${co.url}/api/assets/blobs/${h}`, { method: "PUT", headers: { "content-type": "application/octet-stream", "x-maison-bytes": String(body.length), "x-maison-offset": String(off) }, body: part });
    assert.equal((await put(0, body.subarray(0, 1_000_000))).status, 202, "a piece taken, more to come");
    // The coordinator's headers come at once, before the bytes asked for exist.
    const ac = new AbortController();
    const t0 = Date.now();
    const early = await fetch(`${co.url}/api/assets/blobs/${h}`, { headers: { range: "bytes=2900000-" }, signal: ac.signal });
    assert.equal(early.status, 206);
    assert.ok(Date.now() - t0 < 2000, "headers at once");
    ac.abort();
    const proxy = new StreamProxy((p, signal, headers = {}) => fetch(`${co.url}${p}`, { headers, signal }));
    const grant = proxy.open(new AbortController().signal);
    const url = await proxy.where(grant.token, h, body.length, "big.nut");
    let done = false;
    const tail = fetch(url, { headers: { range: "bytes=-100000" } }).then(async (r) => ((done = true), { status: r.status, bytes: Buffer.from(await r.arrayBuffer()) }));
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal(done, false, "waits for the end of the file");
    assert.ok([200, 201].includes((await put(1_000_000, body.subarray(1_000_000))).status));
    const got = await tail;
    assert.equal(got.status, 206);
    assert.ok(got.bytes.equals(body.subarray(body.length - 100000)));
    // A slow reader of the whole file: the socket fills again and again, and no listener is left behind.
    let most = 0;
    const http = await import("node:http");
    const orig = http.ServerResponse.prototype.write;
    http.ServerResponse.prototype.write = function (...a) {
      most = Math.max(most, this.listenerCount("close"));
      return orig.apply(this, a);
    };
    try {
      const all = await new Promise((resolve, reject) =>
        http.get(url, (r) => {
          const parts = [];
          r.on("data", (c) => (parts.push(c), r.pause(), setTimeout(() => r.resume(), 1)));
          r.on("end", () => resolve(Buffer.concat(parts)));
          r.on("error", reject);
        }),
      );
      assert.ok(all.equals(body));
    } finally {
      http.ServerResponse.prototype.write = orig;
    }
    assert.ok(most < 10, `close listeners on the response: at most ${most}`);
    grant.end();
  } finally {
    await co.close();
  }
});

test("worker cache: a full disk while an input file comes in fails that download, not the worker, and leaves nothing", async (t) => {
  const dir = tmpDir("bm-cache-full-");
  try {
    const body = crypto.randomBytes(400_000);
    const files = [{ path: "big.bin", sha256: sha(body), size: body.length }];
    let gets = 0;
    const fetchApi = async (p) => (p.includes("/manifests/") ? new Response(JSON.stringify({ files })) : (gets++, new Response(new Blob([body]).stream())));
    const create = fs.createWriteStream;
    t.mock.method(fs, "createWriteStream", (f, o) => {
      const out = create(f, o);
      out._write = (_c, _e, cb) => setImmediate(() => cb(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })));
      out._writev = undefined;
      return out;
    });
    await assert.rejects(new AssetCache(dir).prepare(sha(JSON.stringify(files)), fetchApi), /big\.bin: ENOSPC/);
    assert.equal(gets, 1, "asking again doesn't make room");
    assert.deepEqual(fs.readdirSync(path.join(dir, "blobs")), []);
  } finally {
    rmQuiet(dir);
  }
});

test("store: a full disk while a file comes in refuses that send, not the coordinator; sent again from the start once there is room", async (t) => {
  const dir = tmpDir("bm-store-full-");
  try {
    const body = crypto.randomBytes(400_000);
    const s = new AssetStore(dir);
    const create = fs.createWriteStream;
    const m = t.mock.method(fs, "createWriteStream", (f, o) => {
      const out = create(f, o);
      out._write = (_c, _e, cb) => setImmediate(() => cb(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })));
      out._writev = undefined;
      return out;
    });
    await assert.rejects(s.putPiece(sha(body), body.length, 0, of(body)), (e) => e.status === 507 && /couldn't store it: ENOSPC/.test(e.message));
    m.mock.restore();
    assert.deepEqual(await s.putPiece(sha(body), body.length, 0, of(body)), { written: body.length, total: body.length, done: true, existed: false });
    assert.ok(fs.readFileSync(s.blobPath(sha(body))).equals(body));
  } finally {
    rmQuiet(dir);
  }
});

test("a nearly full disk: the worker's input files go, the ones unused longest first, until there is room; never what a job uses or fetches", async () => {
  const dir = tmpDir("bm-low-");
  const cache = new AssetCache(dir);
  const DAY = 86_400_000;
  const names = ["old", "mid", "new"];
  const body = Object.fromEntries([...names, "next"].map((n) => [n, Buffer.from(`${n} `.repeat(1000))]));
  const files = (n) => [{ path: `in/${n}`, sha256: sha(body[n]), size: body[n].length, mode: 0o644 }];
  let atBlob; // called with each file's hash while it is fetched
  const api = async (p) => {
    const n = Object.keys(body).find((k) => p.endsWith(p.includes("/manifests/") ? sha(JSON.stringify(files(k))) : sha(body[k])));
    if (p.includes("/manifests/")) return Response.json({ files: files(n) });
    await atBlob?.(n);
    return new Response(body[n]);
  };
  const prepare = (n) => cache.prepare(sha(JSON.stringify(files(n))), api);
  let room = 0; // how many may go until the disk has room
  const lines = [];
  const sweep = (over = {}) => cache.sweep({ now: Date.now(), sceneMaxAgeMs: DAY, blobMaxAgeMs: 14 * DAY, maxBytes: 1e9, low: () => room > lines.length, log: (l) => lines.push(l), ...over });
  const scenes = () => names.filter((n) => fs.existsSync(path.join(at[n], "in", n)));
  const blobs = () => names.filter((n) => fs.existsSync(path.join(cache.blobs, sha(body[n]))));
  const at = {};
  try {
    for (const [i, n] of names.entries()) {
      at[n] = (await prepare(n)).dir;
      const t = new Date(Date.now() - (3 - i) * 3600_000);
      for (const p of [path.join(at[n], ".complete"), path.join(cache.blobs, sha(body[n]))]) fs.utimesSync(p, t, t);
    }
    await sweep();
    assert.deepEqual([scenes(), blobs()], [names, names], "room enough: all stay");
    // "old" is a running job's; "mid" and "new" have ended, and a job left a read-only folder in "mid".
    cache.release(at.mid);
    cache.release(at.new);
    fs.mkdirSync(path.join(at.mid, "ro"));
    fs.writeFileSync(path.join(at.mid, "ro", "x"), "x");
    if (process.platform !== "win32") fs.chmodSync(path.join(at.mid, "ro"), 0o555);
    room = 1;
    await sweep();
    assert.deepEqual([scenes(), blobs()], [["old", "new"], names], lines.join("\n"));
    room = 1e9;
    // A job that is just getting its files: neither the one it has, nor the folder it is making, goes under it.
    atBlob = () => sweep();
    const next = await prepare("next");
    atBlob = undefined;
    assert.deepEqual([scenes(), blobs()], [["old"], []], lines.join("\n"));
    assert.ok(fs.readFileSync(path.join(next.dir, "in", "next")).equals(body.next));
    await sweep();
    assert.deepEqual(fs.readdirSync(cache.scenes).sort(), [at.old, next.dir].map((d) => path.basename(d)).sort());
    // Two jobs on one folder: it goes when both are done, and comes back when it is needed again.
    await prepare("old");
    cache.release(at.old);
    await sweep();
    assert.deepEqual(scenes(), ["old"]);
    cache.release(at.old);
    await sweep();
    assert.deepEqual(scenes(), []);
    assert.equal((await prepare("old")).fetched, 1);
    // A fetch that failed holds nothing.
    atBlob = () => Promise.reject(new Error("gone"));
    await assert.rejects(prepare("mid"), /gone/);
    assert.equal([...cache.held.keys()].filter((p) => p === at.mid || p.endsWith(sha(body.mid))).length, 0);
  } finally {
    rmQuiet(dir);
  }
});
