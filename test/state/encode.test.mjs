// Audio and video encoding as plugins. A video is split by time: the input is measured first (its length,
// frames and keyframes), cut into segments that start on keyframes, encoded across the pool with one build, joined
// without re-encoding, and the result is checked against the input. A folder of audio files is transcoded file by
// file across the pool, several formats at once. `maison ffmpeg` runs one command where every encoder it names
// passed a test encode; one no machine has is refused, naming it. FFmpeg and FFprobe are stand-ins (test/fixtures).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli } from "../helpers.mjs";
import { builtinDefinitionsDir, expand, factsOf, fill, formatShards, loadDefinitions, meets, parseNeed, timeShards } from "../../packages/shared/dist/index.js";
import { askedCaps, checkParams, resolveOn, usesGpu } from "../../packages/coordinator/dist/plugins.js";
import { lengthMismatch } from "../../packages/coordinator/dist/stages.js";
import { readLength } from "../../packages/worker/dist/plugin.js";

const CMD = process.platform === "win32" ? ".cmd" : "";
const FF = path.join(ROOT, "test/fixtures/fake-ffmpeg/ffmpeg" + CMD);
const FP = path.join(ROOT, "test/fixtures/fake-ffmpeg/ffprobe" + CMD);
const FF_MJS = path.join(ROOT, "test/fixtures/fake-ffmpeg/ffmpeg.mjs");
const SMI = path.join(ROOT, "test/fixtures/fake-nvidia-smi/nvidia-smi" + CMD);

const cli = (url, home, cwd, ...args) => runCli(args, { url, home, cwd });

/** A second FFmpeg build: the stand-in with another configuration (so another fingerprint). */
function ffmpegBuild(config) {
  const dir = tmpDir("bm-ffbuild-");
  const exe = path.join(dir, "ffmpeg" + CMD);
  if (CMD) fs.writeFileSync(exe, `@set FAKE_FFMPEG_BUILD=${config}\r\n@node "${FF_MJS}" %*\r\n`);
  else fs.writeFileSync(exe, `#!/bin/sh\nFAKE_FFMPEG_BUILD='${config}' exec node "${FF_MJS}" "$@"\n`, { mode: 0o755 });
  return { exe, dir };
}

/** A worker whose only installs are the stand-in FFmpeg and FFprobe; FAKE_* settings reach its probes and jobs. */
const encWorker = (url, workerId, env = {}, config = {}, ffmpeg = [{ path: FF }]) =>
  startRealWorker(url, { workerId, maxJobs: 2, env: { FAKE_FFMPEG_MS: "3", ...env }, config: { tools: { ffmpeg, ffprobe: [{ path: FP }] }, findTools: false, jobEnv: { pass: ["FAKE_*"] }, ...config } });

const online = (co, n) => waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === n && [...co.c.workers.values()].every((w) => w.info.tools?.length), { timeoutMs: 30_000, what: `${n} workers` });
const getJ = (url, p) => fetch(url + p).then((r) => r.json());

test("definitions: FFmpeg, FFprobe, the standalone encoders and the three plugins load; templates, list values, encoders named in arguments", () => {
  const d = loadDefinitions([builtinDefinitionsDir()]);
  assert.deepEqual(d.problems, []);
  for (const t of ["ffmpeg", "ffprobe", "lame", "flac", "opusenc", "oggenc", "x264", "x265", "svt-av1", "rav1e", "aomenc", "sox", "mkvmerge", "mp4box", "handbrake"]) assert.ok(d.tools.get(t), t);
  const ff = d.tools.get("ffmpeg");
  assert.ok(ff.inventory && ff.capabilities.hevc_nvenc.gpu && ff.capabilities.prores_videotoolbox.gpu && !ff.capabilities.libx265.gpu);
  assert.equal(ff.capabilities.libx265.provides, "x265");
  for (const r of ["ffmpeg", "ffmpeg-encode", "audio-transcode"]) assert.ok(d.plugins.get(r), r);
  assert.equal(d.plugins.get("ffmpeg").expose.passthrough, "args");
  assert.equal(d.plugins.get("ffmpeg-encode").expose.command, "encode");
  assert.equal(d.plugins.get("audio-transcode").expose.command, "transcode-audio");

  // Templates: "if ... is" on a value or a list of values; a value named with its format.
  assert.deepEqual(expand([{ if: "formats", is: "mp3", then: ["m"] }, { if: "formats", is: "flac", then: ["f"] }, { if: "formats", is: "ogg", then: ["o"] }], { formats: "flac,mp3" }), ["m", "f"]);
  assert.equal(fill("-i {list:concat}", { list: "/a.txt", "list:concat": "/c.txt" }), "-i /c.txt");
  assert.deepEqual(expand([{ split: { time: ["-ss", "{start}"], none: [] } }, "x"], { start: "8" }, "time"), ["-ss", "8", "x"]);

  // Parameters: a list of enum values; pass-through arguments, with files sent and an output name marked.
  const audio = d.plugins.get("audio-transcode");
  assert.equal(checkParams(audio, { formats: "FLAC, mp3" }).formats, "flac,mp3");
  assert.throws(() => checkParams(audio, { formats: "flac,wma" }), /a list of flac, mp3.*not: wma/);
  const ffr = d.plugins.get("ffmpeg");
  const p = checkParams(ffr, { args: JSON.stringify(["-i", "maison-in:a.mov", "-c:v", "hevc_nvenc", "-c:a", "copy", "-acodec", "libopus", "maison-out:o.mkv"]) }, new Set(["a.mov"]));
  assert.throws(() => checkParams(ffr, { args: JSON.stringify(["-i", "maison-in:b.mov"]) }, new Set(["a.mov"])), /b\.mov is not among the files sent/);
  assert.throws(() => checkParams(ffr, { args: JSON.stringify(["maison-out:../x"]) }), /a plain file name/);
  // The encoders the arguments name (copy is none); a GPU one makes it a GPU job.
  assert.deepEqual(askedCaps(ffr, p).map((c) => c.cap), ["hevc_nvenc", "libopus"]);
  const inst = (caps) => ({ tool: "ffmpeg", name: "ffmpeg@7.1", path: "/f", version: "7.1", fingerprint: "7.1+x", caps });
  assert.match(resolveOn(ffr, { params: p }, [inst({ hevc_nvenc: { ok: false, detail: "not built in" }, libopus: { ok: true } })]).why, /ffmpeg@7\.1 has no hevc_nvenc \(not built in\), which args asks for/);
  assert.ok(!("why" in resolveOn(ffr, { params: p }, [inst({ hevc_nvenc: { ok: true }, libopus: { ok: true } })])));
  // One a list value needs.
  assert.match(resolveOn(audio, { params: { formats: "flac,mp3" } }, [inst({ flac: { ok: true }, libmp3lame: { ok: false, detail: "not built in" } })]).why, /can't do formats=mp3 \(libmp3lame: not built in\)/);
  assert.equal(usesGpu(d.plugins.get("ffmpeg-encode"), { codec: "hevc_nvenc" }), true);
  assert.equal(usesGpu(d.plugins.get("ffmpeg-encode"), { codec: "libx265" }), false);

  // An encoder built into FFmpeg stands for the standalone one's fact, unless the machine has that program.
  const w = { os: { family: "linux", arch: "x64" }, cpuCores: 8, memTotalMB: 1, capabilities: [], labels: [], tools: [{ ...inst({}), provides: { x265: "3.6" } }] };
  assert.equal(factsOf(w).x265, "3.6");
  assert.equal(meets(factsOf(w), parseNeed("x265>=3.5"), w.tools), true);
  assert.equal(meets(factsOf(w), parseNeed("x265>=4"), w.tools), false);

  // Segments start on the keyframe nearest each planned cut; cuts landing on one keyframe merge; the last runs to the end.
  assert.deepEqual(timeShards(60, [15, 15, 15, 15], [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56]).map((s) => [s.time.start, s.time.end]), [[0, 16], [16, 28], [28, 44], [44, 60]]);
  assert.deepEqual(timeShards(10, [3, 3, 4], [0, 9]).map((s) => [s.time.start, s.time.end]), [[0, 9], [9, 10]]);
  assert.deepEqual(timeShards(10, [5, 5]).map((s) => s.time), [{ start: 0, end: 5 }, { start: 5, end: 10 }]);

  // The length step's output; the check's verdict.
  const enc = d.plugins.get("ffmpeg-encode");
  assert.deepEqual(readLength(enc, "pts_time=0.000000\npts_time=4.000000\nnb_read_packets=1500\nduration=60.000000\n"), { seconds: 60, count: 1500, keyframes: [0, 4] });
  // H.264/HEVC segments are MPEG-TS (decode times and parameter sets travel with each); AV1 and ProRes Matroska.
  const segOut = (codec) => expand(enc.command, { codec, quality: 23, start: 0, duration: 8, input: "i", out: "o", shard: 1 }, "time").at(-1);
  assert.deepEqual(["hevc_nvenc", "libx264", "libsvtav1", "av1_nvenc", "prores_videotoolbox"].map(segOut), ["o/seg_00001.ts", "o/seg_00001.ts", "o/seg_00001.mkv", "o/seg_00001.mkv", "o/seg_00001.mkv"]);
  // Quick Sync and AMF: their constant-quality options; AV1 in Matroska like the others.
  assert.deepEqual(["h264_qsv", "hevc_amf", "av1_qsv", "av1_amf"].map(segOut), ["o/seg_00001.ts", "o/seg_00001.ts", "o/seg_00001.mkv", "o/seg_00001.mkv"]);
  const args = (codec) => expand(enc.command, { codec, quality: 23, start: 0, duration: 8, input: "i", out: "o", shard: 1 }, "time").join(" ");
  assert.match(args("hevc_qsv"), /-c:v hevc_qsv -global_quality 23/);
  assert.match(args("h264_amf"), /-c:v h264_amf -rc cqp -qp_i 23 -qp_p 23/);
  assert.ok(enc.params.codec.gpu.includes("av1_amf") && enc.params.codec.needs.h264_qsv === "h264_qsv");
  // The Mac's encoders on Apple silicon: lower is better there too (they count from 1 to 100, the best).
  const mac = (codec, quality = 23, arch = "arm64") => expand(enc.command, { codec, quality, arch, start: 0, duration: 8, input: "i", out: "o", shard: 1 }, "time").join(" ");
  for (const c of ["hevc_videotoolbox", "h264_videotoolbox"]) assert.ok(mac(c, 18).includes(`-c:v ${c} -flags:v +qscale -global_quality:v clip(100-1.75*18,1,100)*118 `));
  for (const other of [mac("hevc_videotoolbox", 23, "x64"), mac("prores_videotoolbox"), mac("libx265")]) assert.doesNotMatch(other, /quality/);
  assert.equal(readLength(enc, "nothing"), undefined);
  // A film whose every frame is a keyframe (ProRes): it can be cut anywhere up to its end.
  const all = readLength(enc, `${Array.from({ length: 172_800 }, (_, i) => `pts_time=${(i / 24).toFixed(6)}`).join("\n")}\nnb_read_packets=172800\nduration=7200.000000\n`);
  assert.ok(all.keyframes.length <= 100_000 && all.keyframes.at(-1) > 7199, `${all.keyframes.length} up to ${all.keyframes.at(-1)} s`);
  assert.equal(lengthMismatch({ seconds: 60, count: 1500 }, { seconds: 60.021, count: 1500 }), undefined);
  assert.match(lengthMismatch({ seconds: 60, count: 1500 }, { seconds: 59.96, count: 1499 }), /1499.*1500/);
  assert.match(lengthMismatch({ seconds: 60 }, { seconds: 52 }), /52\.000 s long, the input 60\.000 s/);

  // The group text with stages.
  const txt = formatShards({
    groupId: "g-1",
    kind: "shards",
    what: "ffmpeg-encode film.mov",
    units: "seconds",
    jobs: [{ jobId: "j-1", status: "passed", worker: "a", shard: { index: 0, count: 1, label: "0:00-1:00" }, frames: { done: 60, total: 60 } }],
    stages: [
      { jobId: "j-0", stage: "length", status: "passed", worker: "a" },
      { jobId: "j-2", stage: "join", status: "passed", worker: "a", artifacts: { status: "stored", files: 1 } },
      { jobId: "j-3", stage: "check", status: "failed", worker: "b", summary: { note: "the joined result doesn't match the input: x" } },
    ],
    result: "j-2",
  });
  assert.match(txt, /^failed: ffmpeg-encode film\.mov: checking the joined result failed on b/);
  assert.match(txt, /  join {4}passed on a {2}j-2/);
});

test("a video split by time: measured first, cut on keyframes, encoded on both machines with one build, joined, checked; a custom build is reported and runs only when named", async () => {
  const co = await startCoordinator();
  const alt = ffmpegBuild("--enable-gpl --enable-libx265 --custom-tuned");
  const a = encWorker(co.url, "enc-a");
  const b = encWorker(co.url, "enc-b");
  // enc-c has only another build of FFmpeg (added by path with a name): never mixed into a's and b's pieces.
  const c = encWorker(co.url, "enc-c", {}, {}, [{ path: alt.exe, name: "ffmpeg@tuned" }]);
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-video-");
  try {
    await online(co, 3);
    fs.writeFileSync(path.join(src, "film.mov"), JSON.stringify({ video: { seconds: 120, fps: 25, gop: 4 } }));
    fs.writeFileSync(path.join(src, "unrelated.bin"), "not sent: the plugin sends only its input");
    const [ta, tc] = [co.c.workers.get("enc-a").info.tools.find((t) => t.tool === "ffmpeg"), co.c.workers.get("enc-c").info.tools.find((t) => t.tool === "ffmpeg")];
    assert.match(ta.fingerprint, /^7\.1\.1\+7\.1\.1\+[0-9a-f]{12}$/);
    assert.equal(tc.name, "ffmpeg@tuned");
    assert.equal(tc.custom, true);
    assert.notEqual(tc.fingerprint, ta.fingerprint);
    assert.equal(ta.caps.libx265.ok, true);
    assert.deepEqual(ta.caps.hevc_nvenc, { ok: false, detail: "not built in" });

    const out = path.join(home, "encoded");
    const r = await cli(co.url, home, src, "encode", "film.mov", "--codec", "libx265", "--out", out);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.err, /measuring the input first/);
    assert.match(r.err, /sent 1 file\(s\)/);
    assert.match(r.out, /^passed: ffmpeg-encode film\.mov: 120 seconds in \d+ pieces .*joined and checked/m);
    const gid = r.out.match(/group (g-[0-9a-f]+)/)[1];
    const g = await getJ(co.url, `/api/groups/${gid}`);
    assert.deepEqual(g.stages.map((s) => [s.stage, s.status]), [["length", "passed"], ["join", "passed"], ["check", "passed"]]);
    // Pieces start on keyframes (every 4 s) and cover the whole input, in order.
    const segs = g.jobs.map((j) => co.c.getJob(j.jobId).shard).sort((x, y) => x.index - y.index).map((s) => s.time);
    assert.ok(segs.length >= 4, `${segs.length} pieces`);
    assert.equal(segs[0].start, 0);
    assert.equal(segs.at(-1).end, 120);
    for (const [i, s] of segs.entries()) {
      assert.equal(s.start % 4, 0, `piece ${i + 1} starts on a keyframe`);
      if (i) assert.equal(s.start, segs[i - 1].end);
    }
    // Both machines with the stock build took pieces; the other build was not used, and said so.
    const by = new Set(g.jobs.map((j) => j.worker));
    assert.deepEqual([...by].sort(), ["enc-a", "enc-b"]);
    // The named build is compared whole, not by its x265.
    assert.match(g.text, /not used: enc-c \(ffmpeg@tuned: another encoder than the other pieces' \(libx265=3\.6; here a build of its own name, compared whole\)\)/);
    // The result: every frame, from segments in order, one encoder.
    const result = JSON.parse(fs.readFileSync(path.join(out, "encoded.mkv"), "utf8")).joined;
    assert.equal(result.frames, 3000);
    assert.deepEqual(result.parts, segs.map((s) => s.start));
    assert.deepEqual(result.codecs, ["libx265"]);
    assert.deepEqual(fs.readdirSync(out), ["encoded.mkv"]);
    // A plugin's outputs are its result: their own cap, not the build artifacts' 500 MB.
    assert.equal(co.c.artifactCapMB(co.c.getJob(g.result)), 20480);
    assert.equal(co.c.artifactCapMB({}), 500);

    // The copies made for the join and the check go with the pieces' own files; what the user sent stays its 30 days,
    // also when a copy has the same content; nothing goes that a job still to run needs.
    const DAY = 86400_000;
    const film = crypto.createHash("sha256").update(fs.readFileSync(path.join(src, "film.mov"))).digest("hex");
    const sent = co.c.getJob(g.jobs[0].jobId).source.manifest;
    const later = ["join", "check"].map((s) => co.c.getJob(g.stages.find((x) => x.stage === s).jobId).source.manifest);
    const piece = co.c.assets.manifest(later[0]).find((f) => f.path.startsWith(".parts/00001/"));
    const { path: _p, ...same } = piece;
    const also = co.c.assets.putManifest([{ path: "mine.mkv", ...same }]).id;
    assert.equal((await co.c.expireAssets(Date.now() + 6 * DAY)).manifests, 0);
    const update = (s) => co.db.prepare("UPDATE jobs SET status=? WHERE id=?").run(s, g.stages.find((x) => x.stage === "check").jobId);
    update("queued");
    await co.c.expireAssets(Date.now() + 8 * DAY);
    assert.deepEqual(later.map((m) => !!co.c.assets.manifest(m)), [false, true]);
    assert.ok(co.c.assets.manifest(later[1]).every((f) => co.c.assets.has(f.sha256)));
    update("passed");
    const [sentFiles, onlyCopies] = [co.c.assets.manifest(sent), co.c.assets.manifest(later[1]).filter((f) => f.path.startsWith(".result/"))];
    await co.c.expireAssets(Date.now() + 8 * DAY);
    assert.deepEqual(sentFiles.map((f) => f.sha256), [film]);
    assert.ok(co.c.assets.has(film) && co.c.assets.has(piece.sha256) && co.c.assets.manifest(sent) && co.c.assets.manifest(also));
    assert.ok(onlyCopies.length && !onlyCopies.some((f) => co.c.assets.has(f.sha256)));
    assert.deepEqual(fs.readdirSync(co.c.assets.manifests).sort(), [`${sent}.json`, `${also}.json`].sort());
    assert.deepEqual(fs.readdirSync(co.c.assets.blobs).sort(), [film, piece.sha256].sort());

    // No room to unpack the pieces beside the database: the join says so, and nothing is written.
    co.c.opts.artifactMinFreeMB = 1;
    const { freeBytes } = co.c.artifacts;
    let low = false;
    co.c.artifacts.freeBytes = () => (low ? 1048576 : 1e12);
    const { setArtifacts } = co.c;
    co.c.setArtifacts = (id, rec) => {
      // (only once the last piece is in: the pieces themselves still fit)
      low = co.c.groupJobs(co.c.getJob(id).groupId).every((j) => j.id === id || j.artifactRecord || j.plugin?.stage);
      setArtifacts.call(co.c, id, rec);
    };
    const full = await cli(co.url, home, src, "encode", "film.mov", "--codec", "libx265", "--quality", "30", "--out", path.join(home, "full"));
    Object.assign(co.c.artifacts, { freeBytes });
    co.c.setArtifacts = setArtifacts;
    co.c.opts.artifactMinFreeMB = 0;
    assert.equal(full.code, 2, full.out + full.err);
    assert.match(full.out, /the coordinator has 1 MB free and keeps 1 MB spare; this step needs 0 MB there/);
    assert.deepEqual(fs.readdirSync(co.c.assets.blobs).sort(), [film, piece.sha256].sort());

    // A job naming the custom build runs only there, every stage included.
    const t = await cli(co.url, home, src, "plugin", "run", "ffmpeg-encode", "--param", "input=film.mov", "--param", "segment=30", "--needs", "ffmpeg@tuned", "--timeout", "5000", "--out", path.join(home, "tuned"));
    assert.equal(t.code, 0, t.out + t.err);
    const tg = await getJ(co.url, `/api/groups/${t.out.match(/group (g-[0-9a-f]+)/)[1]}`);
    assert.deepEqual([...new Set([...tg.jobs, ...tg.stages].map((j) => j.worker))], ["enc-c"]);
    assert.ok(tg.jobs.every((j) => co.c.getJob(j.jobId).summary.ran.install === "ffmpeg@tuned"));

    // The check decodes the whole result: its time limit grows with the film, and with --timeout (and 30 min for the seams).
    const limit = (x) => co.c.getJob(x.stages.find((s) => s.stage === "check").jobId).timeoutSec;
    assert.deepEqual([limit(g), limit(tg)], [1800 + 1800, 5000 + 1800]);
    fs.writeFileSync(path.join(src, "long.mov"), JSON.stringify({ video: { seconds: 4000, fps: 1, gop: 100 } }));
    const l = await cli(co.url, home, src, "encode", "long.mov", "--codec", "libx265", "--segment", "1000", "--out", path.join(home, "long"));
    assert.equal(l.code, 0, l.out + l.err);
    assert.equal(limit(await getJ(co.url, `/api/groups/${l.out.match(/group (g-[0-9a-f]+)/)[1]}`)), 2 * 4000 + 1800);
  } finally {
    await Promise.all([a.stop(), b.stop(), c.stop()]);
    rmQuiet(alt.dir);
    rmQuiet(home);
    rmQuiet(src);
    await co.close();
  }
});

test("the check decodes the joined result: segments whose streams don't fit together fail it, though every frame is there", async () => {
  const co = await startCoordinator();
  // Two machines with one FFmpeg build whose encoders write different parameter sets (two GPU generations).
  const a = encWorker(co.url, "gen-a", { FAKE_FFMPEG_PARAMS: "ampere", FAKE_FFMPEG_MS: "20" });
  const b = encWorker(co.url, "gen-b", { FAKE_FFMPEG_PARAMS: "ada", FAKE_FFMPEG_MS: "20" });
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-video-");
  try {
    await online(co, 2);
    fs.writeFileSync(path.join(src, "film.mov"), JSON.stringify({ video: { seconds: 240, fps: 25, gop: 2 } }));
    const r = await cli(co.url, home, src, "encode", "film.mov", "--out", path.join(home, "o"));
    const gid = r.out.match(/group (g-[0-9a-f]+)/)[1];
    const g = await getJ(co.url, `/api/groups/${gid}`);
    assert.deepEqual([...new Set(g.jobs.map((j) => j.worker))].sort(), ["gen-a", "gen-b"]);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /^failed: ffmpeg-encode film\.mov: checking the joined result failed on gen-[ab]: the joined result doesn't decode cleanly: \[hevc @ 0x7540dd1c00\] The cu_qp_delta/m);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    rmQuiet(home);
    rmQuiet(src);
    await co.close();
  }
});

test("a join that loses a frame fails the check; a length step that prints nothing fails before any piece", async () => {
  const co = await startCoordinator();
  const a = encWorker(co.url, "drop-a", { FAKE_FFMPEG_DROP: "1" });
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-video-");
  try {
    await online(co, 1);
    fs.writeFileSync(path.join(src, "film.mov"), JSON.stringify({ video: { seconds: 20, fps: 25, gop: 2 } }));
    const r = await cli(co.url, home, src, "encode", "film.mov", "--out", path.join(home, "o"));
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /^failed: ffmpeg-encode film\.mov: checking the joined result failed on drop-a: the joined result doesn't match the input: the result has 499, the input 500 \(count\)/m);
    // Not a video at all: FFprobe can't read it, and nothing else runs.
    fs.writeFileSync(path.join(src, "bad.mov"), "garbage");
    const b = await cli(co.url, home, src, "encode", "bad.mov", "--out", path.join(home, "o2"));
    assert.equal(b.code, 1, b.out + b.err);
    assert.match(b.out, /^failed: ffmpeg-encode bad\.mov: measuring the input failed on drop-a/m);
    const gid = b.out.match(/group (g-[0-9a-f]+)/)[1];
    assert.equal(co.c.groupJobs(gid).length, 1);
  } finally {
    await a.stop();
    rmQuiet(home);
    rmQuiet(src);
    await co.close();
  }
});

test("maison ffmpeg: input files sent, the output named by the last argument, run where the encoder passed its test; GPU encoders wait for encoder sessions; an encoder no machine has is refused by name", async () => {
  const co = await startCoordinator();
  const smiFile = path.join(tmpDir("bm-smi-"), "state.json");
  const smi = (enc) => fs.writeFileSync(smiFile, JSON.stringify({ util: 0, memUsed: 1000, memTotal: 24576, enc, apps: [] }));
  smi(8);
  // gpu-box: NVENC passes its test encode; cpu-box lists hevc_nvenc but its test encode fails (no NVIDIA GPU).
  const gpu = encWorker(co.url, "gpu-box", { FAKE_FFMPEG_ENCODERS: "libx264,libx265,hevc_nvenc,aac", MAISON_NVIDIA_SMI: SMI, FAKE_SMI_STATE: smiFile, FAKE_SMI_MS: "150" });
  const cpu = encWorker(co.url, "cpu-box", { FAKE_FFMPEG_ENCODERS: "libx264,libx265,hevc_nvenc,aac", FAKE_FFMPEG_BROKEN: "hevc_nvenc" });
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-clip-");
  try {
    await online(co, 2);
    assert.match(co.c.workers.get("cpu-box").info.tools.find((t) => t.tool === "ffmpeg").caps.hevc_nvenc.detail, /OpenEncodeSessionEx failed/);
    fs.mkdirSync(path.join(src, "in"));
    fs.writeFileSync(path.join(src, "in", "clip.mov"), JSON.stringify({ video: { seconds: 6, fps: 25, gop: 2 } }));
    fs.writeFileSync(path.join(src, "in", "big-unrelated.bin"), Buffer.alloc(1 << 20));
    // A CPU encoder: either machine; only the named file is sent; the output lands where the last argument points.
    const r = await cli(co.url, home, src, "ffmpeg", "-i", "in/clip.mov", "-c:v", "libx264", "-c:a", "copy", "out/small.mkv");
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.err, /sent 1 file\(s\)/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(src, "out", "small.mkv"), "utf8")).segment.frames, 150);
    // Run again: the file is there now, and still the output, not an input.
    const again = await cli(co.url, home, src, "ffmpeg", "-i", "in/clip.mov", "-c:v", "libx264", "-c:a", "copy", "out/small.mkv");
    assert.notEqual(again.code, 0, again.out + again.err);
    assert.match(again.out + again.err, /small\.mkv/);
    assert.match(again.out + again.err, /--force/);
    assert.match(co.c.listJobs(1)[0].plugin.params.args, /"maison-out:small\.mkv"\]$/);
    // NVENC on the GPU machine only, and only once its GPU has an encoder session free (8 of 8 open now).
    const n = cli(co.url, home, src, "ffmpeg", "--wait", "60", "-i", "in/clip.mov", "-c:v", "hevc_nvenc", "out/gpu.mkv");
    let jid;
    await waitFor(() => (jid = co.c.listJobs(5).find((j) => j.plugin?.params.args?.includes("hevc_nvenc"))?.id), { what: "nvenc job" });
    const j = co.c.getJob(jid);
    assert.equal(j.plugin.gpu, true);
    await waitFor(() => /8 of 8 video encoder sessions open/.test(co.c.waitingWhy(co.c.getJob(jid)) ?? ""), { timeoutMs: 10_000, what: "waiting for a session" });
    assert.equal(co.c.getJob(jid).status, "queued");
    smi(2);
    const nr = await n;
    assert.equal(nr.code, 0, nr.out + nr.err);
    assert.equal(co.c.getJob(jid).workerId, "gpu-box");
    // An encoder no machine has: refused, naming it.
    const x = await cli(co.url, home, src, "ffmpeg", "-i", "in/clip.mov", "-c:a", "libfdk_aac", "out/a.m4a");
    assert.equal(x.code, 2, x.out + x.err);
    assert.match(x.err, /no registered worker can run ffmpeg: .*has no libfdk_aac \(not built in\), which args asks for/);
  } finally {
    await Promise.all([gpu.stop(), cpu.stop()]);
    rmQuiet(home);
    rmQuiet(src);
    await co.close();
  }
});

test("a folder of audio files into FLAC, MP3 and Opus in one command: spread over both machines (two builds of FFmpeg: each file stands alone), each gets only its files, the FLACs match their sources", async () => {
  const co = await startCoordinator();
  const alt = ffmpegBuild("--enable-gpl --enable-libmp3lame --another-build");
  const a = encWorker(co.url, "aud-a", { FAKE_FFMPEG_MS: "60" });
  const b = encWorker(co.url, "aud-b", { FAKE_FFMPEG_MS: "60" }, {}, [{ path: alt.exe }]);
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-wavs-");
  try {
    await online(co, 2);
    fs.mkdirSync(path.join(src, "album"));
    for (let i = 1; i <= 12; i++) fs.writeFileSync(path.join(src, "album", `track${String(i).padStart(2, "0")}.wav`), `RIFF fake pcm ${i} `.repeat(200 + i));
    const out = path.join(home, "transcoded");
    // Two files that would be written as one name: refused, not one over the other.
    fs.mkdirSync(path.join(src, "two", "cd2"), { recursive: true });
    for (const f of ["01.wav", "cd2/01.wav"]) fs.writeFileSync(path.join(src, "two", f), "RIFF");
    const two = await cli(co.url, home, src, "transcode-audio", "--files", "two/01.wav,two/cd2/01.wav", "--out", out);
    assert.equal(two.code, 2, two.out + two.err);
    assert.match(two.err, /01\.wav and cd2\/01\.wav would both be written as "01"/);
    const r = await cli(co.url, home, src, "transcode-audio", "--files", "album", "--formats", "flac,mp3,opus", "--out", out);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^passed: audio-transcode: 12 files in \d+ pieces/m);
    const gid = r.out.match(/group (g-[0-9a-f]+)/)[1];
    const g = await getJ(co.url, `/api/groups/${gid}`);
    assert.deepEqual([...new Set(g.jobs.map((j) => j.worker))].sort(), ["aud-a", "aud-b"]);
    // Each piece fetched only its own files.
    for (const j of g.jobs) assert.equal(co.c.getJob(j.jobId).summary.assets.fetched + co.c.getJob(j.jobId).summary.assets.cached, co.c.getJob(j.jobId).shard.items.length);
    const files = fs.readdirSync(out).sort();
    assert.equal(files.length, 36);
    for (let i = 1; i <= 12; i++) {
      const n = `track${String(i).padStart(2, "0")}`;
      assert.deepEqual(fs.readFileSync(path.join(out, `${n}.flac`)), fs.readFileSync(path.join(src, "album", `${n}.wav`)));
      assert.ok(files.includes(`${n}.mp3`) && files.includes(`${n}.opus`));
    }
    // Results say which build made each file.
    assert.equal(new Set(g.jobs.map((j) => co.c.getJob(j.jobId).summary.ran.fingerprint)).size, 2);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    rmQuiet(alt.dir);
    rmQuiet(home);
    rmQuiet(src);
    await co.close();
  }
});
