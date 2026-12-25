// Artifacts. The worker packs files matching the job's globs (tar + zstd) after the verdict, passed or failed,
// and uploads them; over the cap nothing is uploaded and the job says why; `maison artifacts` unpacks them keeping
// relative paths (one folder per OS for an all-OS group); they expire with the job's retention.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { cliPush, FakeWorker, makeRepo, ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, waitJobs, rmQuiet, runCli } from "../helpers.mjs";
import { compressor, readTar, tarStream } from "../../packages/shared/dist/index.js";
import { globToRegExp } from "../../packages/worker/dist/artifacts.js";

const LONG = `publish/sub/${"a-rather-long-folder-name-".repeat(5)}/notes-${"x".repeat(40)}.txt`;
// A "build" that writes a binary, an executable script and a file at a long path into publish/.
const BUILD = `
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const buf = crypto.randomBytes(Number(process.argv[2]) || 200000);
fs.mkdirSync("publish", { recursive: true });
fs.writeFileSync("publish/app.exe", buf);
fs.writeFileSync("publish/run.sh", "#!/bin/sh\\necho ran\\n", { mode: 0o755 });
fs.mkdirSync(path.dirname(${JSON.stringify(LONG)}), { recursive: true });
fs.writeFileSync(${JSON.stringify(LONG)}, "deep\\n");
fs.writeFileSync("not-wanted.log", "x");
process.exit(Number(process.argv[3]) || 0);
`;

const cli = (url, ...args) => runCli(args, { url, merge: true });

const post = (url, body) => fetch(`${url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
const getJ = (url, p) => fetch(url + p).then((r) => r.json());

test("tar round trip (long and non-ASCII names, modes) and glob matching", async () => {
  const dir = tmpDir("bm-tar-");
  try {
    const files = [
      ["a.txt", "hello\n", 0o644],
      [`deep/${"d".repeat(120)}/b.bin`, crypto.randomBytes(70_000), 0o644],
      ["résumé/ü.txt", "unicode\n", 0o644],
      ["run.sh", "#!/bin/sh\n", 0o755],
      ["empty", "", 0o644],
    ];
    const list = files.map(([rel, data, mode]) => {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, data, { mode });
      const st = fs.statSync(abs);
      return { abs, rel, size: st.size, mode: st.mode, mtimeMs: st.mtimeMs };
    });
    const z = compressor();
    const packed = Readable.from(tarStream(list)).pipe(z.stream);
    const { decompressor } = await import("../../packages/shared/dist/index.js");
    const got = new Map();
    const entries = await readTar(packed.pipe(decompressor(z.encoding)), (e) => {
      const parts = [];
      got.set(e.path, parts);
      return (c) => parts.push(Buffer.from(c));
    });
    assert.equal(z.encoding, "zstd");
    assert.deepEqual(entries.map((e) => e.path), files.map((f) => f[0]));
    for (const [rel, data] of files) assert.deepEqual(Buffer.concat(got.get(rel) ?? []), Buffer.from(data), rel);
    // (Windows files have no mode bits.)
    if (process.platform !== "win32") assert.equal(entries.find((e) => e.path === "run.sh").mode & 0o777, 0o755);
  } finally {
    rmQuiet(dir);
  }
  const m = (g, p) => globToRegExp(g, false).test(p);
  assert.equal(m("**/bin/Release/**", "src/App/bin/Release/net10.0/App.dll"), true);
  assert.equal(m("**/bin/Release/**", "bin/Release/App.dll"), true);
  assert.equal(m("**/bin/Release/**", "src/bin/Debug/App.dll"), false);
  assert.equal(m("*.trx", "results/run 1.trx"), true, "a name without / matches at any depth");
  assert.equal(m("*.trx", "a.trx.txt"), false);
  assert.equal(m("publish/*.exe", "publish/app.exe"), true);
  assert.equal(m("publish/*.exe", "publish/x/app.exe"), false);
  assert.equal(m("out/", "out/a/b.txt"), true);
  assert.equal(globToRegExp("**/Publish/**", true).test("src/publish/a"), true, "case-insensitive on Windows");
});

test("artifacts upload after the verdict; maison artifacts unpacks them with paths and modes; maison job says so", async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "build.js": BUILD });
  const w = startRealWorker(co.url, { workerId: "art-w", env: { MAISON_ARTIFACT_DELAY_MS: "6000" } });
  const out = tmpDir("bm-out-");
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000, what: "worker" });
    const { bundleId } = await cliPush(co.url, repo.dir);
    const sub = await post(co.url, { bundleId, type: "shell", action: "run", command: "node build.js", artifacts: ["**/publish/**", "*.trx"] });
    const [j] = await waitJobs(co.c, [sub.jobId], 30_000);
    assert.equal(j.status, "passed");
    // The verdict is out while the artifacts are still on their way.
    const v = await getJ(co.url, `/api/jobs/${sub.jobId}`);
    assert.equal(v.artifacts.status, "uploading", JSON.stringify(v.artifacts));
    const early = await cli(co.url, "job", sub.jobId);
    assert.match(early.out, /^passed: /);
    assert.match(early.out, new RegExp(`\\nartifacts: uploading \\(maison artifacts ${sub.jobId} -o DIR waits for them\\)\\n`));
    // maison artifacts waits for them, then unpacks.
    const r = await cli(co.url, "artifacts", sub.jobId, "-o", out, "--wait", "30");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`^${sub.jobId}: 3 files, 0\\.2 MB -> `));
    const want = fs.readFileSync(path.join(w.home, "worker", "ws", fs.readdirSync(path.join(w.home, "worker", "ws"))[0], "0", "publish", "app.exe"));
    assert.deepEqual(fs.readFileSync(path.join(out, "publish", "app.exe")), want);
    assert.equal(fs.readFileSync(path.join(out, ...LONG.split("/")), "utf8"), "deep\n");
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(out, "publish", "run.sh")).mode & 0o111, 0o111, "executable bit kept");
    assert.ok(!fs.existsSync(path.join(out, "not-wanted.log")));
    // Listed with sizes; one file on its own; the verdict now says what is stored.
    const list = await cli(co.url, "artifacts", "list", sub.jobId);
    assert.match(list.out, /publish\/app\.exe {2}195\.3 KB/);
    // The old form, artifacts ID --list, works for one release and says what to type instead.
    const old = await cli(co.url, "artifacts", sub.jobId, "--list");
    assert.equal(old.out, `maison: artifacts ID --list is now maison artifacts list ID. The old form works until the next release.\n${list.out}`);
    assert.match(list.out, /download all: http:\/\/127\.0\.0\.1:?\d*\/api\/jobs\/j-\w+\/artifacts\/archive \(tar\.zst\)/);
    const one = await fetch(`${co.url}/api/jobs/${sub.jobId}/artifacts/file?path=${encodeURIComponent("publish/run.sh")}`);
    assert.equal(await one.text(), "#!/bin/sh\necho ran\n");
    const late = await cli(co.url, "job", sub.jobId);
    assert.match(late.out, /\nartifacts: 3 files, 0\.2 MB, kept until \d{4}-\d\d-\d\d \d\d:\d\d UTC; download: maison artifacts j-\w+ -o DIR\n/);
    // The disk figures count them.
    const st = co.c.status();
    assert.ok(st.health.artifactsBytes > 190_000, JSON.stringify(st.health));
  } finally {
    await w.stop();
    rmQuiet(out);
    await co.close();
  }
});

test("over the cap: nothing uploaded, the largest files named, the verdict unaffected; a failed job keeps its artifacts too", async () => {
  const co = await startCoordinator({ core: { artifactMaxMB: 0.1 } });
  const repo = makeRepo({ "build.js": BUILD });
  const w = startRealWorker(co.url, { workerId: "cap-w" });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000, what: "worker" });
    const { bundleId } = await cliPush(co.url, repo.dir);
    const big = await post(co.url, { bundleId, type: "shell", action: "run", command: "node build.js 300000", artifacts: ["**/publish/**"] });
    const small = await post(co.url, { bundleId, type: "shell", action: "run", command: "node build.js 1000 3", artifacts: ["**/publish/**"] });
    const [b, s] = await waitJobs(co.c, [big.jobId, small.jobId], 30_000);
    assert.equal(b.status, "passed", "over-cap artifacts don't change the verdict");
    assert.equal(s.status, "failed");
    await waitFor(() => co.c.getJob(big.jobId).artifactRecord && co.c.getJob(small.jobId).artifactRecord, { timeoutMs: 20_000, what: "artifact reports" });
    const rb = co.c.getJob(big.jobId).artifactRecord;
    assert.equal(rb.status, "over cap");
    assert.match(rb.message, /^artifacts over cap: 0\.3 MB in 3 files \(cap 0\.1 MB\), nothing uploaded; largest: publish\/app\.exe \(0\.3 MB\), /);
    assert.equal(co.c.artifacts.archive(big.jobId), undefined);
    const txt = await cli(co.url, "job", big.jobId);
    assert.match(txt.out, /^passed: /);
    assert.match(txt.out, /\nartifacts over cap: 0\.3 MB in 3 files \(cap 0\.1 MB\), nothing uploaded; largest: /);
    const got = await cli(co.url, "artifacts", big.jobId, "-o", tmpDir("bm-x-"));
    assert.equal(got.code, 2);
    assert.match(got.out, /no artifacts to download: artifacts over cap: 0\.3 MB/);
    assert.doesNotMatch(got.out, /over cap: artifacts over cap/);
    const listed = await cli(co.url, "artifacts", "list", big.jobId);
    assert.equal(listed.code, 2, "--list says there is nothing to fetch");
    assert.match(listed.out, new RegExp(`^${big.jobId}: artifacts over cap: `));
    assert.equal(co.c.getJob(small.jobId).artifactRecord.status, "stored", "failed jobs upload too");
  } finally {
    await w.stop();
    await co.close();
  }
});

/** A fake worker that reports a result, then uploads an archive of `files` (name -> content) itself. */
function uploader(co, id, family, files) {
  return new FakeWorker(co.url, id, {
    features: ["artifacts"],
    info: { os: { family, version: "t", arch: "x64" } },
    onJob: (job, fw) => {
      fw.running.add(job.jobId);
      fw.send({ type: "job_started", jobId: job.jobId });
      setTimeout(async () => {
        fw.running.delete(job.jobId);
        fw.send({ type: "job_done", jobId: job.jobId, status: "passed", exitCode: 0, durationMs: 100, summary: { failures: [], errors: [], steps: [] } });
        const dir = tmpDir("bm-up-");
        const list = Object.entries(files).map(([rel, data]) => {
          fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
          fs.writeFileSync(path.join(dir, rel), data);
          return { abs: path.join(dir, rel), rel, size: Buffer.byteLength(data), mode: 0o644, mtimeMs: Date.now() };
        });
        const z = compressor();
        await fetch(`${co.url}/api/jobs/${job.jobId}/artifacts`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream", "x-maison-encoding": z.encoding, "x-maison-bytes": String(list.reduce((a, f) => a + f.size, 0)) },
          body: Readable.from(tarStream(list)).pipe(z.stream),
          duplex: "half",
        });
      }, 20);
    },
  });
}

test("an all-OS group downloads into one folder per OS; artifacts expire, can be deleted, and a full disk refuses them", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const out = tmpDir("bm-grp-");
  const lin = uploader(co, "lin", "linux", { "bin/app": "linux build\n" });
  const win = uploader(co, "win", "windows", { "bin/app.exe": "windows build\n" });
  try {
    for (const w of [lin, win]) await w.connect();
    const { bundleId } = await cliPush(co.url, repo.dir);
    const g = await post(co.url, { bundleId, type: "shell", action: "run", command: "make", allOs: true, artifacts: ["bin/**"] });
    await waitJobs(co.c, g.jobs.map((j) => j.jobId), 10_000);
    const r = await cli(co.url, "artifacts", g.groupId, "-o", out, "--wait", "20");
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.readFileSync(path.join(out, "linux", "bin", "app"), "utf8"), "linux build\n");
    assert.equal(fs.readFileSync(path.join(out, "windows", "bin", "app.exe"), "utf8"), "windows build\n");
    assert.match(r.out, /\(linux\): 1 file, 0\.0 MB -> .*linux\n.*\(windows\): 1 file,/);
    const gv = await getJ(co.url, `/api/groups/${g.groupId}`);
    assert.match(gv.text, new RegExp(`\\nartifacts: linux 1 file, windows 1 file; download: maison artifacts ${g.groupId} -o DIR \\(a folder per OS\\)\\n`));
    // Expiry, time-compressed: nothing goes before 7 days, everything after.
    const ids = g.jobs.map((j) => j.jobId);
    assert.equal(await co.c.expireArtifacts(Date.now() + 6 * 86400_000), 0);
    assert.equal(await co.c.expireArtifacts(Date.now() + 8 * 86400_000), 2);
    for (const id of ids) {
      assert.equal(co.c.artifacts.archive(id), undefined);
      assert.equal((await getJ(co.url, `/api/jobs/${id}/artifacts`)).status, "expired");
    }
    // forget-artifacts, and a coordinator short of disk.
    const k = await post(co.url, { bundleId, type: "shell", action: "run", command: "make", requirements: { os: "linux" }, artifacts: ["bin/**"] });
    await waitFor(() => co.c.getJob(k.jobId).artifactRecord?.status === "stored", { what: "stored" });
    const f = await cli(co.url, "forget-artifacts", k.jobId);
    assert.match(f.out, new RegExp(`deleted the artifacts of ${k.jobId}`));
    assert.equal(co.c.getJob(k.jobId).artifactRecord.status, "deleted");
    co.c.opts.artifactMinFreeMB = 1e12;
    const d = await post(co.url, { bundleId, type: "shell", action: "run", command: "make", requirements: { os: "linux" }, artifacts: ["bin/**"] });
    await waitFor(() => co.c.getJob(d.jobId).artifactRecord, { what: "refused" });
    assert.equal(co.c.getJob(d.jobId).artifactRecord.status, "refused");
    assert.match(co.c.getJob(d.jobId).artifactRecord.message, /^the coordinator has \d+ MB free and keeps 1000000000000 MB spare/);
  } finally {
    for (const w of [lin, win]) await w.close();
    rmQuiet(out);
    await co.close();
  }
});

test("maintenance leaves a finished job's folder alone while its artifacts are still uploading", async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "build.js": BUILD });
  // The upload waits past the worker's first maintenance pass (3 s after it starts).
  const w = startRealWorker(co.url, { workerId: "race-w", env: { MAISON_ARTIFACT_DELAY_MS: "4500", MAISON_WARM_WORKSPACES: "0" } });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000, what: "worker" });
    const { bundleId } = await cliPush(co.url, repo.dir);
    // Without warm workspaces the checkout is inside the job folder, which is what maintenance sweeps.
    const sub = await post(co.url, { bundleId, type: "shell", action: "run", command: "node build.js 1000", artifacts: ["**/publish/**"] });
    await waitJobs(co.c, [sub.jobId], 30_000);
    await waitFor(() => co.c.getJob(sub.jobId).artifactRecord, { timeoutMs: 30_000, what: "artifact report" });
    assert.match(w.log(), /maintenance \(startup\)[\s\S]*artifacts: uploading/, "maintenance ran before the upload");
    assert.equal(co.c.getJob(sub.jobId).artifactRecord.status, "stored", JSON.stringify(co.c.getJob(sub.jobId).artifactRecord));
    assert.equal(w.p.exitCode, null, "the worker is still running");
  } finally {
    await w.stop();
    await co.close();
  }
});

/** A worker's upload of `size` random bytes for a job; cut: the connection drops halfway. */
async function upload(co, id, size, cut) {
  const f = path.join(tmpDir("bm-up-"), "o.bin");
  fs.writeFileSync(f, crypto.randomBytes(size));
  const z = compressor();
  const parts = [];
  for await (const b of Readable.from(tarStream([{ abs: f, rel: "o.bin", size, mode: 0o644, mtimeMs: 0 }])).pipe(z.stream)) parts.push(b);
  const body = Buffer.concat(parts);
  return new Promise((res) => {
    const headers = { "content-type": "application/octet-stream", "x-maison-encoding": z.encoding, "x-maison-bytes": String(size), "content-length": body.length };
    const q = http.request(`${co.url}/api/jobs/${id}/artifacts`, { method: "POST", headers }, (r) => r.resume().on("end", () => res(r.statusCode)));
    q.on("error", () => res(undefined));
    if (cut) q.write(body.subarray(0, body.length >> 1), () => setTimeout(() => q.destroy(), 100));
    else q.end(body);
  });
}
const passed = (co, id) => co.c.db.prepare("UPDATE jobs SET status='passed', worker_id='w1', started_at=?, finished_at=? WHERE id=?").run(Date.now(), Date.now(), id);

test("a piece's upload cut off and sent again: the pieces are still joined", async () => {
  const co = await startCoordinator();
  try {
    const def = co.c.defs.plugins.get("ffmpeg-encode");
    const plugin = { name: def.name, title: def.name, tool: def.tool, params: {}, key: "k", gpu: false, idempotent: true, timeoutSec: 600 };
    const groupId = "g-aaaaaaaaaa";
    const ids = co.c.submitJobs([0, 1].map((index) => ({ repoName: "r", source: { kind: "assets", manifest: "0".repeat(64) }, type: "plugin", action: "run", groupId, artifacts: ["**"], plugin, shard: { index, count: 2 } }))).map((j) => j.id);
    ids.forEach((id) => passed(co, id));
    const join = () => co.c.groupJobs(groupId).find((j) => j.plugin.stage === "join");
    assert.equal(await upload(co, ids[0], 300_000), 201);
    await upload(co, ids[1], 300_000, true);
    await waitFor(() => co.c.getLogs(ids[1], 0, 100).lines.some((l) => /cut off before it ended/.test(l.data ?? l)), { what: "the cut noticed" });
    assert.notEqual(join()?.status, "error", "not given up on: the worker sends it again");
    assert.equal(await upload(co, ids[1], 300_000), 201);
    await waitFor(() => join()?.status === "queued", { what: "the join waiting for a machine" });
  } finally {
    await co.close();
  }
});

test("a stopped download closes the stored archive", { skip: process.platform !== "linux" && "counts open files in /proc" }, async () => {
  const co = await startCoordinator();
  try {
    const [{ id }] = co.c.submitJobs([{ repoName: "r", source: { kind: "none" }, type: "shell", action: "run", command: "x", artifacts: ["**"] }]);
    passed(co, id);
    assert.equal(await upload(co, id, 20_000_000), 201);
    const open = () => fs.readdirSync("/proc/self/fd").filter((n) => { try { return fs.readlinkSync(`/proc/self/fd/${n}`).includes("archive."); } catch { return false; } }).length;
    for (const p of ["artifacts/file?path=o.bin", "zip"])
      for (let i = 0; i < 3; i++)
        await new Promise((res, rej) => {
          const q = http.get(`${co.url}/api/jobs/${id}/${p}`, (r) => {
            if (r.statusCode !== 200) return rej(new Error(`${p}: ${r.statusCode}`));
            r.once("data", () => (r.pause(), setTimeout(() => (q.destroy(), res()), 50)));
          });
          q.on("error", () => {});
        });
    await waitFor(() => open() === 0, { what: "every archive closed" });
    // A slow reader of a whole one: waiting for it leaves no listeners behind on the response.
    let most = 0;
    const { write } = http.ServerResponse.prototype;
    http.ServerResponse.prototype.write = function (...a) {
      most = Math.max(most, this.listenerCount("close"));
      return write.apply(this, a);
    };
    try {
      const got = await new Promise((res) => http.get(`${co.url}/api/jobs/${id}/artifacts/file?path=o.bin`, (r) => {
        let n = 0;
        r.on("data", (d) => ((n += d.length), r.pause(), setTimeout(() => r.resume(), 1))).on("end", () => res(n));
      }));
      assert.equal(got, 20_000_000);
    } finally {
      http.ServerResponse.prototype.write = write;
    }
    assert.ok(most < 10, `close listeners on the response: at most ${most}`);
  } finally {
    await co.close();
  }
});
