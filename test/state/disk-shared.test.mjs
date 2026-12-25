// A job goes only where its inputs and outputs fit beyond the worker's margin, and the refusal names each
// machine's free space; a job may read a file already on a worker (worker:PATH) in place, only inside the folders
// that worker shares, and then runs only there.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, waitJobs, rmQuiet, FakeWorker, makeRepo, shellJob, runCli } from "../helpers.mjs";
import { workerPathInside, normWorkerPath, workerPathOf } from "../../packages/shared/dist/index.js";

const CMD = process.platform === "win32" ? ".cmd" : "";
const FF = path.join(ROOT, "test/fixtures/fake-ffmpeg/ffmpeg" + CMD);
const FP = path.join(ROOT, "test/fixtures/fake-ffmpeg/ffprobe" + CMD);

const cli = (url, home, cwd, ...args) => runCli(args, { url, home, cwd });
const encWorker = (url, workerId, config = {}) =>
  startRealWorker(url, { workerId, maxJobs: 2, env: { FAKE_FFMPEG_MS: "3", FAKE_FFMPEG_ENCODERS: "libx264,aac" }, config: { tools: { ffmpeg: [{ path: FF }], ffprobe: [{ path: FP }] }, findTools: false, jobEnv: { pass: ["FAKE_*"] }, ...config } });
const online = (co, n) => waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === n && [...co.c.workers.values()].every((w) => w.info.tools?.length), { timeoutMs: 30_000, what: `${n} workers` });

test("worker paths: absolute, no '..', inside a shared folder (case-insensitive on Windows and macOS)", () => {
  assert.equal(workerPathOf("worker:D:/Videos/a.mkv"), "D:/Videos/a.mkv");
  assert.equal(workerPathOf("D:/Videos/a.mkv"), undefined);
  assert.equal(normWorkerPath("D:\\Videos\\\\a.mkv"), "D:/Videos/a.mkv");
  assert.equal(normWorkerPath("relative/a.mkv"), undefined);
  assert.equal(normWorkerPath("/srv/media/../etc/passwd"), undefined);
  assert.equal(workerPathInside("d:/videos/Film.mkv", ["D:/Videos"], "windows"), "D:/Videos");
  assert.equal(workerPathInside("D:/Videos2/film.mkv", ["D:/Videos"], "windows"), undefined, "a sibling folder with the same start isn't inside");
  assert.equal(workerPathInside("/srv/Media/a.mkv", ["/srv/media"], "linux"), undefined, "case matters on Linux");
  assert.equal(workerPathInside("/srv/media/a.mkv", ["/srv/media/"], "linux"), "/srv/media/");
});

test("free space: a job goes only where it fits beyond the margin; when none has room the wait names each machine's space", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const src = { kind: "git", url: repo.dir, ref: "main" };
  const shell = [{ type: "shell", actions: ["run"], versions: [] }];
  // roomy: 50 GB free, its own 1 GB margin; tight: 3 GB free, the default 2 GB margin.
  const roomy = new FakeWorker(co.url, "roomy", { runMs: 50, maxJobs: 4, info: { capabilities: shell, diskFreeMB: 50_000, minDiskFreeMB: 1024 } });
  const tight = new FakeWorker(co.url, "tight", { runMs: 50, maxJobs: 4, info: { capabilities: shell, diskFreeMB: 3000 } });
  try {
    await roomy.connect();
    await tight.connect();
    // 5 GB each: only roomy has room.
    const fits = [1, 2, 3, 4].map((i) => co.c.submitJob({ ...shellJob(src, `echo ${i}`), requirements: { minDiskMB: 5000 } }).id);
    await waitJobs(co.c, fits, 20_000);
    assert.deepEqual([...new Set(fits.map((id) => co.c.getJob(id).workerId))], ["roomy"]);
    // 100 GB: nowhere; the wait says why, naming each machine's free space.
    const big = co.c.submitJob({ ...shellJob(src, "echo big"), requirements: { minDiskMB: 100_000 } }).id;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(co.c.getJob(big).status, "queued");
    assert.match(co.c.explainQueued(co.c.getJob(big)), /no machine has room for it: roomy: 49 GB free in its work folder; it needs 98 GB plus its 1\.0 GB margin; tight: 2\.9 GB free in its work folder; it needs 98 GB plus its 2\.0 GB margin/);
    co.c.cancelJob(big, "test");
  } finally {
    roomy.close();
    tight.close();
    await co.close();
    rmQuiet(repo.dir);
  }
});

test("a plugin job: its space need comes from the files sent; too big for every machine is refused at once, naming each machine's space", async () => {
  const co = await startCoordinator();
  const a = encWorker(co.url, "enc-a");
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-clip-");
  try {
    await online(co, 1);
    fs.mkdirSync(path.join(src, "in"));
    fs.writeFileSync(path.join(src, "in", "clip.mov"), JSON.stringify({ video: { seconds: 2, fps: 25, gop: 2 } }) + " ".repeat(3 << 20));
    const r = await cli(co.url, home, src, "ffmpeg", "-i", "in/clip.mov", "-c:v", "libx264", "out/o.mkv");
    assert.equal(r.code, 0, r.out + r.err);
    const job = co.c.getJob(co.c.db.prepare("SELECT id FROM jobs ORDER BY created_at DESC LIMIT 1").get().id);
    assert.equal(job.requirements.minDiskMB, 7, "3 MB in, as much out (rounded up): 7 MB");
    // A need no machine has room for: refused before anything is queued.
    const res = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plugin: "ffmpeg", params: { args: JSON.stringify(["-version"]) }, requirements: { minDiskMB: 50_000_000 } }) });
    const body = await res.json();
    assert.equal(res.status, 409, JSON.stringify(body));
    assert.match(body.error, /enc-a: no room: [\d.]+ (GB|MB) free in its work folder; it needs 48828 GB plus its 0 MB margin/);
  } finally {
    await a.stop();
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("worker:PATH: read in place inside a shared folder, nothing uploaded, pinned there; outside, '..' or unshared is refused naming the folders", async () => {
  const co = await startCoordinator();
  const media = tmpDir("bm-media-");
  const elsewhere = tmpDir("bm-else-");
  fs.writeFileSync(path.join(media, "film.mov"), JSON.stringify({ video: { seconds: 4, fps: 25, gop: 2 } }));
  fs.writeFileSync(path.join(elsewhere, "secret.mov"), JSON.stringify({ video: { seconds: 4, fps: 25, gop: 2 } }));
  const a = encWorker(co.url, "share-a", { sharedFolders: [media] });
  const b = encWorker(co.url, "share-b");
  const home = tmpDir("bm-cli-");
  const cwd = tmpDir("bm-cwd-");
  const fwd = (p) => p.replace(/\\/g, "/");
  try {
    await online(co, 2);
    assert.deepEqual(co.c.workers.get("share-a").info.sharedFolders, [path.resolve(media)]);
    // No --worker: the one machine sharing that folder is chosen.
    const r = await cli(co.url, home, cwd, "ffmpeg", "-i", `worker:${fwd(path.join(media, "film.mov"))}`, "-c:v", "libx264", "out/film.mkv");
    assert.equal(r.code, 0, r.out + r.err);
    assert.doesNotMatch(r.err, /sent \d+ file/, "nothing uploaded");
    assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, "out", "film.mkv"), "utf8")).segment.frames, 100);
    const last = co.c.getJob(co.c.db.prepare("SELECT id FROM jobs ORDER BY created_at DESC LIMIT 1").get().id);
    assert.equal(last.workerId, "share-a");
    assert.equal(last.requirements.workerId, "share-a", "pinned there");
    // Outside the shared folder, pinned: refused naming that worker's folders.
    const out = await cli(co.url, home, cwd, "ffmpeg", "--worker", "share-a", "-i", `worker:${fwd(path.join(elsewhere, "secret.mov"))}`, "-c:v", "libx264", "out/x.mkv");
    assert.notEqual(out.code, 0);
    assert.match(out.out + out.err, new RegExp(`is not inside a folder share-a shares \\(worker\\.json sharedFolders: ${path.resolve(media).replace(/[\\\\^$.*+?()[\]{}|]/g, "\\$&")}\\)`));
    // Pinned to a worker that shares nothing.
    const unshared = await cli(co.url, home, cwd, "ffmpeg", "--worker", "share-b", "-i", `worker:${fwd(path.join(media, "film.mov"))}`, "-c:v", "libx264", "out/y.mkv");
    assert.match(unshared.out + unshared.err, /share-b shares \(worker\.json sharedFolders: none listed\)/);
    // '..' and unshared everywhere.
    const dots = await cli(co.url, home, cwd, "ffmpeg", "-i", `worker:${fwd(media)}/../${path.basename(elsewhere)}/secret.mov`, "out/z.mkv");
    assert.match(dots.out + dots.err, /without "\.\."/);
    const none = await cli(co.url, home, cwd, "ffmpeg", "-i", `worker:${fwd(path.join(elsewhere, "secret.mov"))}`, "out/z.mkv");
    assert.match(none.out + none.err, /no worker shares a folder with worker:.*share-a: .*; share-b: none listed/);
    // A link inside the shared folder that leads out of it: the worker refuses it.
    if (process.platform !== "win32") {
      fs.symlinkSync(path.join(elsewhere, "secret.mov"), path.join(media, "link.mov"));
      const link = await cli(co.url, home, cwd, "ffmpeg", "-i", `worker:${fwd(path.join(media, "link.mov"))}`, "-c:v", "libx264", "out/l.mkv");
      assert.notEqual(link.code, 0);
      assert.match(link.out + link.err, /leads outside the shared folders/);
    }
  } finally {
    await a.stop();
    await b.stop();
    await co.close();
    for (const d of [media, elsewhere, home, cwd]) rmQuiet(d);
  }
});
