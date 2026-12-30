// A few seconds without network, a coordinator that restarts, a laptop that falls asleep in the middle of a send: what
// was being moved goes on afterwards, and nothing cut off is taken for whole.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

process.env.MAISON_UPLOAD_IDLE_MS = "3000"; // (read when the coordinator's code is loaded)
const { CLI, cliPush, FakeWorker, makeRepo, rmQuiet, runCli, shellJob, sleep, startCoordinator, startRealWorker, systemLog, tmpDir, waitFor, waitJobs } = await import("../helpers.mjs");
const { compressor, extraLines, Redactor, tarStream, whileAway } = await import("../../packages/shared/dist/index.js");
const { uploadArtifacts } = await import("../../packages/worker/dist/artifacts.js");
const { ensureSource } = await import("../../packages/worker/dist/git.js");
const { Readable } = await import("node:stream");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

test("trying again: while nobody answers, not after a no, not once cancelled; each step forward starts the time anew", async () => {
  const gone = () => new TypeError("fetch failed");
  let n = 0;
  assert.equal(await whileAway(async () => { if (++n < 3) throw gone(); return "ok"; }), "ok");
  n = 0;
  await assert.rejects(whileAway(async () => { n++; throw Object.assign(new Error("HTTP 404"), { status: 404 }); }), /404/);
  assert.equal(n, 1);
  await assert.rejects(whileAway(async () => { n++; throw new TypeError("x is not a function"); }), /not a function/);
  assert.equal(n, 2);
  await assert.rejects(whileAway(async () => { throw Object.assign(new Error("HTTP 503"), { status: 503 }); }, { forMs: 1200 }), /503/);
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("cancelled")), 200);
  await assert.rejects(whileAway(async () => { throw gone(); }, { signal: ac.signal }), /cancelled/);
  let got = 0;
  assert.equal(await whileAway(async () => { if (++got < 6) throw gone(); return got; }, { forMs: 700, moved: () => got }), 6);
  // The time in which an answer came in isn't time away: a large file, cut off twice.
  n = 0;
  const cut = async () => { await sleep(800); if (++n < 3) throw new TypeError("terminated"); return "ok"; };
  assert.equal(await whileAway(cut, { forMs: 2000 }), "ok");
  // A cancel ends the wait at once.
  const late = new AbortController();
  const t0 = Date.now();
  setTimeout(() => late.abort(new Error("cancelled")), 1700);
  await assert.rejects(whileAway(async () => { throw gone(); }, { signal: late.signal }), /cancelled/);
  assert.ok(Date.now() - t0 < 2500, `${Date.now() - t0} ms`);
});

test("the network drops for 3 s while a job fetches its source and its input files: the job runs", async () => {
  const co = await startCoordinator();
  let up = true;
  const cut = new Set();
  const socks = new Set();
  const line = net.createServer((a) => {
    if (!up) return a.destroy();
    const b = net.connect(co.port, "127.0.0.1");
    for (const s of [a, b]) socks.add(s), s.on("error", () => {}).on("close", () => (a.destroy(), b.destroy()));
    a.on("data", (d) => {
      const what = /\/(bundles\/[^/ ]+\/fetch|assets\/manifests|assets\/blobs)/.exec(d.toString("latin1"))?.[1].split("/")[1];
      const kind = what && (d.includes("/fetch") ? "source" : what);
      if (kind && !cut.has(kind)) {
        cut.add(kind);
        up = false;
        for (const s of socks) s.destroy();
        setTimeout(() => (up = true), 3000);
        return;
      }
      b.write(d);
    });
    b.pipe(a);
  });
  await new Promise((r) => line.listen(0, "127.0.0.1", r));
  const repo = makeRepo({ "f.txt": "x" });
  const w = startRealWorker(`http://127.0.0.1:${line.address().port}`, { workerId: "wifi" });
  try {
    const p = await cliPush(co.url, repo.dir);
    const body = crypto.randomBytes(200_000);
    await co.c.assets.putPiece(sha(body), body.length, 0, [body]);
    const m = await (await fetch(`${co.url}/api/assets/manifests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files: [{ path: "in.bin", sha256: sha(body), size: body.length, mode: 0o644 }] }) })).json();
    await waitFor(() => co.c.workers.get("wifi")?.status === "online", { timeoutMs: 30_000, what: "the worker" });
    const one = co.c.submitJob(shellJob({ kind: "bundle", bundleId: p.bundleId, headSha: repo.head(), prereqs: [] }, "echo hi")).id;
    const [a] = await waitJobs(co.c, [one], 40_000);
    assert.equal(a.status, "passed", JSON.stringify(a));
    const two = co.c.submitJob(shellJob({ kind: "assets", manifest: m.manifestId }, "echo hi")).id;
    const [b] = await waitJobs(co.c, [two], 40_000);
    assert.equal(b.status, "passed", JSON.stringify(b));
    assert.deepEqual([...cut].sort(), ["blobs", "manifests", "source"], "the line was cut in each of them");
  } finally {
    await w.stop();
    line.close();
    await co.close();
    rmQuiet(repo.dir);
  }
});

test("while one job waits for the coordinator, another one whose commit is already here goes on", async () => {
  const dir = tmpDir("bm-lock-");
  const repo = makeRepo({ "a.txt": "x\n" });
  const ac = new AbortController();
  try {
    execFileSync("git", ["clone", "-q", "--bare", repo.dir, path.join(dir, "r.git")]);
    const f = { baseUrl: "http://127.0.0.1:9" };
    const waits = ensureSource(dir, "r", { kind: "bundle", bundleId: "x", headSha: "0".repeat(40) }, f, () => {}, ac.signal);
    waits.catch(() => {});
    await sleep(1000);
    const t0 = Date.now();
    assert.equal((await ensureSource(dir, "r", { kind: "bundle", bundleId: "y", headSha: repo.head() }, f, () => {})).sha, repo.head());
    // (With the lock still held it would wait for minutes; git alone can take seconds on a busy Windows machine.)
    assert.ok(Date.now() - t0 < 20_000, `${Date.now() - t0} ms`);
    ac.abort(new Error("cancelled"));
    await assert.rejects(waits, /cancelled/);
  } finally {
    rmQuiet(dir);
    rmQuiet(repo.dir);
  }
});

test("a sender that vanishes in the middle of an input file: the next one waits a moment and sends the rest", async () => {
  const co = await startCoordinator();
  const dir = tmpDir("bm-vanish-");
  const body = crypto.randomBytes(400_000);
  fs.writeFileSync(path.join(dir, "scene.bin"), body);
  const gone = net.connect(co.port, "127.0.0.1", () => {
    gone.write(`PUT /api/assets/blobs/${sha(body)} HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-type: application/octet-stream\r\nx-maison-bytes: ${body.length}\r\ncontent-length: ${body.length}\r\n\r\n`);
    gone.write(body.subarray(0, 100_000));
  });
  gone.on("error", () => {});
  const home = tmpDir("bm-home-");
  try {
    await waitFor(() => co.c.assets.partial([sha(body)])[sha(body)]?.written === 100_000, { what: "the first quarter" });
    assert.equal(co.c.assets.partial([sha(body)])[sha(body)].busy, true);
    // One of its questions gets no answer: it asks again.
    let asked = 0;
    co.server.prependListener("request", (q) => q.url === "/api/assets/missing" && ++asked === 2 && q.socket.destroy());
    const code = `const { sendAssets } = await import(${JSON.stringify(new URL("../../packages/cli/dist/plugin.js", import.meta.url).href)}); await (await sendAssets(${JSON.stringify(dir)}, [], undefined, undefined, { early: true })).rest;`;
    const p = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, MAISON_URL: co.url, HOME: home, USERPROFILE: home, MAISON_HOME: home }, stdio: ["ignore", "inherit", "inherit"] });
    assert.equal(await new Promise((r) => p.once("exit", r)), 0);
    assert.ok(asked >= 3, `asked ${asked} times`);
    assert.equal(co.c.assets.missing([sha(body)]).length, 0);
    assert.deepEqual(co.c.assets.partial([sha(body)]), {}, "all of it is there");
    // A steady but slow one isn't cut off, however long it takes (http's own limit for a request is off).
    const slow = crypto.randomBytes(5000);
    const r = await new Promise((resolve, reject) => {
      const q = http.request(`${co.url}/api/assets/blobs/${sha(slow)}`, { method: "PUT", headers: { "content-type": "application/octet-stream", "x-maison-bytes": "5000", "content-length": "5000" } }, (x) => (x.resume(), resolve(x.statusCode))).on("error", reject);
      let at = 0;
      const t = setInterval(() => (q.write(slow.subarray(at, (at += 1000))), at >= 5000 && (clearInterval(t), q.end())), 600);
    });
    assert.equal(r, 201);
    assert.deepEqual([co.server.requestTimeout, co.server.headersTimeout], [0, 60_000]);
  } finally {
    gone.destroy();
    await co.close();
    rmQuiet(home);
    rmQuiet(dir);
  }
});

/** A stand-in coordinator whose archive download is cut off half way, `cuts` times. */
async function cutting(cuts, meanwhile) {
  const dir = tmpDir("bm-cut-");
  const files = ["a.bin", "b.bin"].map((rel) => {
    const abs = path.join(dir, rel);
    fs.writeFileSync(abs, crypto.randomBytes(1_000_000));
    return { rel, abs, size: 1_000_000, mode: 0o644, mtimeMs: Date.now() };
  });
  const z = compressor();
  const parts = [];
  for await (const c of Readable.from(tarStream(files)).pipe(z.stream)) parts.push(c);
  const whole = Buffer.concat(parts);
  let asked = 0;
  const srv = http.createServer((q, s) => {
    if (!q.url.includes("/archive")) return s.setHeader("content-type", "application/json").end(JSON.stringify(q.url.includes("/artifacts") ? { status: "stored", bytes: 2e6 } : { status: "passed", jobId: "j-0123456789" }));
    s.writeHead(200, { "x-maison-encoding": z.encoding, "content-length": whole.length });
    if (++asked > cuts && !meanwhile) return s.end(whole);
    s.write(whole.subarray(0, Math.round(whole.length * 0.75)));
    if (meanwhile) return void setTimeout(() => (meanwhile(), s.end(whole.subarray(Math.round(whole.length * 0.75)))), 500);
    setTimeout(() => s.destroy(), 300);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}`, files, dir, asked: () => asked, close: () => (srv.closeAllConnections(), srv.close(), rmQuiet(dir)) };
}

test("a download that is cut off starts again and brings every file whole", async () => {
  const s = await cutting(2);
  const out = path.join(s.dir, "out");
  try {
    const r = await runCli(["artifacts", "j-0123456789", "-o", out], { url: s.url, merge: true });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /2 files, 1\.9 MB/);
    assert.equal(s.asked(), 3);
    assert.deepEqual(fs.readdirSync(out).sort(), ["a.bin", "b.bin"]);
    for (const f of s.files) assert.ok(fs.readFileSync(path.join(out, f.rel)).equals(fs.readFileSync(f.abs)), f.rel);
  } finally {
    s.close();
  }
});

test("a file that is saved under the same name during the download stays, unless forced", async () => {
  let out;
  const s = await cutting(0, () => fs.writeFileSync(path.join(out, "b.bin"), "mine"));
  try {
    out = path.join(s.dir, "out");
    const r = await runCli(["artifacts", "j-0123456789", "-o", out], { url: s.url, merge: true });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /b\.bin/);
    assert.equal(fs.readFileSync(path.join(out, "b.bin"), "utf8"), "mine");
    assert.deepEqual(fs.readdirSync(out).sort(), ["a.bin", "b.bin"]);
    assert.equal((await runCli(["artifacts", "j-0123456789", "-o", out, "--force"], { url: s.url, merge: true })).code, 0);
    assert.equal(fs.statSync(path.join(out, "b.bin")).size, 1_000_000);
  } finally {
    s.close();
  }
});

test("a download that is cut off each time: an error, no half file, and the AI app's connection goes on", async () => {
  const s = await cutting(Infinity);
  const out = path.join(s.dir, "out");
  const home = tmpDir("bm-mcp-");
  const client = new Client({ name: "t", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], env: { ...process.env, MAISON_URL: s.url, HOME: home, USERPROFILE: home, MAISON_HOME: home }, stderr: "ignore" }));
    const r = await client.callTool({ name: "fetch_artifacts", arguments: { id: "j-0123456789", out } }, undefined, { timeout: 60_000 });
    assert.equal(r.isError, true, JSON.stringify(r));
    assert.deepEqual(fs.readdirSync(out), ["a.bin"], "the one that came whole, and nothing of the other");
    assert.ok((await client.listTools()).tools.length > 3, "still there");
  } finally {
    await client.close().catch(() => {});
    s.close();
    rmQuiet(home);
  }
});

test("a file with a secret that can't be cleaned isn't sent, and the job says which one", async () => {
  const job = tmpDir("bm-secret-");
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "w1", { features: ["artifacts"], runMs: 50 });
  try {
    fs.mkdirSync(path.join(job, "results"));
    fs.writeFileSync(path.join(job, "results", "log.txt"), "token=hunter2-secret\n");
    fs.writeFileSync(path.join(job, "results", "dump é.bin"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("hunter2-secret")]));
    await w.connect();
    const id = co.c.submitJob({ ...shellJob({ kind: "git", url: "x", ref: "main" }), artifacts: ["results/**"] }).id;
    await waitJobs(co.c, [id], 10_000);
    const said = [];
    const send = (globs) =>
      uploadArtifacts({
        roots: [{ dir: path.join(job, "results"), prefix: "results/" }],
        globs,
        maxMB: 100,
        tmp: path.join(job, "tmp"),
        redact: new Redactor(["hunter2-secret"]),
        log: (l) => said.push(l),
        post: async (b) => {
          const at = { "x-maison-worker": "w1", "x-maison-attempt": "1" };
          const r = await fetch(`${co.url}/api/jobs/${id}/artifacts`, "json" in b ? { method: "POST", headers: { ...at, "content-type": "application/json" }, body: JSON.stringify(b.json) } : { method: "POST", headers: { ...at, "content-type": "application/octet-stream", ...b.headers }, body: b.stream, duplex: "half" });
          return { ok: r.ok, status: r.status, text: await r.text() };
        },
      });
    const none = await send(["results/*.bin"]);
    assert.equal(none.status, "none");
    assert.match(co.c.getJob(id).artifactRecord.message, /not sent, because a secret is in it .*dump é\.bin/);
    assert.equal((await send(["results/**"])).status, "stored");
    assert.ok(said.some((l) => /secrets replaced in 1 file/.test(l)), said.join("\n"));
    assert.ok(said.some((l) => /not sent, because a secret is in it .*results\/dump é\.bin/.test(l)));
    const rec = co.c.getJob(id).artifactRecord;
    assert.equal(rec.files, 1);
    assert.match(extraLines({ jobId: id, status: "passed", artifacts: rec }).join("\n"), /artifacts: 1 file, .*\n +not sent, because a secret is in it .*dump é\.bin/);
    assert.ok(systemLog(co.c, id).some((l) => /^\[maison\] artifacts: not sent, because a secret is in it .*dump é\.bin/.test(l)), "in the job's log too");
    // Long names of emoji, cut in the middle of one; and a name that holds the secret itself.
    for (const n of [0, 1]) {
      co.db.prepare("UPDATE jobs SET artifacts=NULL WHERE id=?").run(id);
      fs.rmSync(path.join(job, "results"), { recursive: true });
      fs.mkdirSync(path.join(job, "results"));
      fs.writeFileSync(path.join(job, "results", "log.txt"), "fine\n");
      for (let i = 0; i < 5; i++) {
        const at = path.join(job, "results", `${i}${"a".repeat(n)}${"😀".repeat(50)}`, `${"😀".repeat(50)}`);
        fs.mkdirSync(at, { recursive: true });
        fs.writeFileSync(path.join(at, i ? "x.bin" : "hunter2-secret.bin"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("hunter2-secret")]));
      }
      const sent = await send(["results/**"]);
      assert.equal(sent.status, "stored", sent.message);
      assert.match(co.c.getJob(id).artifactRecord.leftOut, /^not sent, because a secret is in them/);
      assert.doesNotMatch(JSON.stringify(co.c.getJob(id).artifactRecord) + systemLog(co.c, id).join("\n"), /hunter2/);
    }
  } finally {
    await w.close();
    await co.close();
    rmQuiet(job);
  }
});

test("the coordinator's disk is full while a job's files arrive: they are sent again; when it stays full, that there are none is said once it can be written down", async (t) => {
  const dir = tmpDir("bm-full-");
  fs.writeFileSync(path.join(dir, "a.txt"), "x");
  const full = { ok: false, status: 507, text: "the coordinator's disk is full" };
  const send = (answers) => {
    const got = [];
    const post = async (b) => {
      got.push("json" in b ? b.json.status : "files");
      b.stream?.resume();
      return answers(got.length);
    };
    return uploadArtifacts({ jobId: "j-1", roots: [{ dir, prefix: "" }], globs: ["*"], maxMB: 100, tmp: `${dir}.tmp`, log: () => {}, post }).then((r) => [r.status, got]);
  };
  try {
    assert.deepEqual(await send((n) => (n < 2 ? full : { ok: true, status: 201, text: "" })), ["stored", ["files", "files"]]);
    // Six minutes go by at the first answer.
    const now = Date.now;
    let late = 0;
    t.mock.method(Date, "now", () => now() + late);
    const long = send((n) => (n > 3 ? { ok: true, status: 200, text: "" } : full));
    await sleep(200);
    late = 6 * 60_000;
    assert.deepEqual(await long, ["failed", ["files", "files", "failed", "failed"]]);
    assert.deepEqual(await send(() => ({ ok: false, status: 507, text: "coordinator disk low" })), ["failed", ["files"]], "the coordinator wrote that one down itself");
  } finally {
    rmQuiet(dir);
  }
});
