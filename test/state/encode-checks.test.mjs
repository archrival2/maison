// Video encoding you can trust. One encoder per job: pieces of a split match on the encoder's own version
// (x264's core and revision), not the whole FFmpeg build, and never mix GPU models; segment length and scene cuts are
// options; what the source carries (all audio, subtitles, chapters, HDR) comes back, and anything dropped is named.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli } from "../helpers.mjs";
import { workerLine } from "../../packages/shared/dist/index.js";

const CMD = process.platform === "win32" ? ".cmd" : "";
const FF = path.join(ROOT, "test/fixtures/fake-ffmpeg/ffmpeg" + CMD);
const FP = path.join(ROOT, "test/fixtures/fake-ffmpeg/ffprobe" + CMD);
const SMI = path.join(ROOT, "test/fixtures/fake-nvidia-smi/nvidia-smi" + CMD);

const cli = (url, home, cwd, ...args) => runCli(args, { url, home, cwd });
const enc = (url, id, env = {}) =>
  startRealWorker(url, { workerId: id, maxJobs: 2, env: { FAKE_FFMPEG_MS: "3", FAKE_FFMPEG_ENCODERS: "libx264,libx265,hevc_nvenc,aac", ...env }, config: { tools: { ffmpeg: [{ path: FF }], ffprobe: [{ path: FP }] }, findTools: false, jobEnv: { pass: ["FAKE_*"] } } });
const online = (co, n) => waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === n && [...co.c.workers.values()].every((w) => w.info.tools?.length), { timeoutMs: 30_000, what: `${n} workers` });
const piecesOn = (co) => {
  const g = co.c.listJobs(200).find((j) => j.groupId)?.groupId;
  return [...new Set(co.c.groupJobs(g).filter((j) => j.shard && !j.plugin?.stage).map((j) => j.workerId))].sort();
};

test("one encoder per job: two FFmpeg builds with the same x264 share a split; another x264 core is left out, named", async () => {
  const co = await startCoordinator();
  // a and b: different FFmpeg builds (fingerprints), the same x264. c: another x264.
  const ws = [
    enc(co.url, "a", { FAKE_FFMPEG_BUILD: "--build-a", FAKE_X264_CORE: "165 r3222" }),
    enc(co.url, "b", { FAKE_FFMPEG_BUILD: "--build-b", FAKE_FFMPEG_VERSION: "8.0", FAKE_X264_CORE: "165 r3223" }),
    enc(co.url, "c", { FAKE_FFMPEG_BUILD: "--build-c", FAKE_X264_CORE: "164 r3108" }),
  ];
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-src-");
  try {
    await online(co, 3);
    const ff = (id) => co.c.workers.get(id).info.tools.find((t) => t.tool === "ffmpeg");
    assert.equal(ff("a").provides.x264, "165");
    assert.equal(ff("b").provides.x264, "165", "another revision of the same core");
    assert.notEqual(ff("a").fingerprint, ff("b").fingerprint);
    fs.writeFileSync(path.join(src, "film.mov"), JSON.stringify({ video: { seconds: 240, fps: 25, gop: 2 } }));
    const r = await cli(co.url, home, src, "encode", "film.mov", "--codec", "libx264", "--out", path.join(home, "o"));
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.err + r.out, /not used \(another encoder than libx264=165\): c/);
    assert.deepEqual(piecesOn(co), ["a", "b"]);
    // x265: every build here reports the same x265 (3.6), so all three may share it.
    const r2 = await cli(co.url, home, src, "encode", "film.mov", "--codec", "libx265", "--out", path.join(home, "o2"));
    assert.equal(r2.code, 0, r2.out + r2.err);
    assert.doesNotMatch(r2.err + r2.out, /not used \(another/);
  } finally {
    await Promise.all(ws.map((w) => w.stop()));
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("one encoder per job: a GPU encoder never mixes GPU models, even with one FFmpeg build", async () => {
  const co = await startCoordinator();
  const smi = (name) => {
    const f = path.join(tmpDir("bm-smi-"), "state.json");
    fs.writeFileSync(f, JSON.stringify({ name, util: 0, memUsed: 1000, memTotal: 24576, enc: 0, apps: [] }));
    return { MAISON_NVIDIA_SMI: SMI, FAKE_SMI_STATE: f, FAKE_SMI_MS: "100" };
  };
  const ws = [enc(co.url, "ada-1", smi("NVIDIA GeForce RTX 4090")), enc(co.url, "ada-2", smi("NVIDIA GeForce RTX 4090")), enc(co.url, "ampere", smi("NVIDIA GeForce RTX 3080"))];
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-src-");
  try {
    await online(co, 3);
    await waitFor(() => [...co.c.workers.values()].every((w) => w.gpu?.length), { what: "GPU states" });
    fs.writeFileSync(path.join(src, "film.mov"), JSON.stringify({ video: { seconds: 240, fps: 25, gop: 2 } }));
    const r = await cli(co.url, home, src, "encode", "film.mov", "--codec", "hevc_nvenc", "--out", path.join(home, "o"));
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.err + r.out, /not used \(another build of ffmpeg\): ampere/);
    assert.deepEqual(piecesOn(co), ["ada-1", "ada-2"]);
  } finally {
    await Promise.all(ws.map((w) => w.stop()));
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("maison workers lists every agent a worker found", () => {
  const line = workerLine({ workerId: "zb", os: "linux 6 x64", online: true, upToDate: true, capabilities: [{ type: "agent", versions: ["claude", "codex"], actions: [] }, { type: "node", versions: ["24.19.0"], actions: [] }] });
  assert.match(line, /agents claude, codex/);
  assert.match(line, /node 24\.19/);
});

test("segment options: --segment fixes the piece length; --cuts scene measures scene changes and cuts there; the default stays", async () => {
  const co = await startCoordinator();
  const ws = [enc(co.url, "a"), enc(co.url, "b")];
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-src-");
  const starts = () => {
    const g = co.c.listJobs(300).find((j) => j.groupId)?.groupId;
    const jobs = co.c.groupJobs(g);
    return { starts: jobs.filter((j) => j.shard?.time && !j.plugin?.stage && !j.dupOf).map((j) => j.shard.time.start).sort((x, y) => x - y), length: jobs.find((j) => j.plugin?.stage === "length") };
  };
  try {
    await online(co, 2);
    // Keyframes every 2 s; scene changes at 13.4 s, 41 s and 77.5 s.
    fs.writeFileSync(path.join(src, "film.mov"), JSON.stringify({ video: { seconds: 100, fps: 25, gop: 2, scenes: [13.4, 41, 77.5] } }));
    let r = await cli(co.url, home, src, "encode", "film.mov", "--codec", "libx264", "--segment", "10", "--out", path.join(home, "a"));
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(starts().starts, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90], "10-second segments");
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "a", "encoded.mkv"), "utf8")).joined.frames, 2500);
    // Scene cuts: a 40-second segment wish, moved to the nearest scene change.
    r = await cli(co.url, home, src, "encode", "film.mov", "--codec", "libx264", "--segment", "40", "--cuts", "scene", "--out", path.join(home, "b"));
    assert.equal(r.code, 0, r.out + r.err);
    const s = starts();
    assert.deepEqual(s.starts, [0, 41, 77.5]);
    assert.equal(s.length.summary.length.count, 2500, "every frame counted for the check");
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "b", "encoded.mkv"), "utf8")).joined.frames, 2500);
    // Nothing asked: keyframe cuts, sized for the pool (every cut on a keyframe: even seconds).
    r = await cli(co.url, home, src, "encode", "film.mov", "--codec", "libx264", "--out", path.join(home, "c"));
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(starts().starts.every((t) => t % 2 === 0));
  } finally {
    await Promise.all(ws.map((w) => w.stop()));
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("what the source has comes back: every audio and subtitle track, attachments, chapters, HDR; Dolby Vision is named, a lost track fails", async () => {
  const co = await startCoordinator();
  const ws = [enc(co.url, "a"), enc(co.url, "b")];
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-src-");
  const group = async () => {
    const gid = co.c.listJobs(300).find((j) => j.groupId)?.groupId;
    return (await fetch(`${co.url}/api/groups/${gid}`)).json();
  };
  const check = async () => (await group()).stages.find((s) => s.stage === "check");
  try {
    await online(co, 2);
    const streams = [
      { type: "audio", lang: "eng", codec: "eac3" },
      { type: "audio", lang: "fra", codec: "aac" },
      { type: "subtitle", lang: "eng", codec: "subrip" },
      { type: "attachment", codec: "ttf" },
    ];
    fs.writeFileSync(path.join(src, "film.mkv"), JSON.stringify({ video: { seconds: 60, fps: 25, gop: 2, streams, chapters: 3, hdr: "smpte2084", dv: 8 } }));
    let r = await cli(co.url, home, src, "encode", "film.mkv", "--codec", "libx265", "--out", path.join(home, "a"));
    assert.equal(r.code, 0, r.out + r.err);
    const out = JSON.parse(fs.readFileSync(path.join(home, "a", "encoded.mkv"), "utf8")).joined;
    assert.deepEqual(out.streams, streams);
    assert.equal(out.chapters, 3);
    assert.equal(out.hdr, "smpte2084");
    const c = await check();
    assert.match(c.note ?? JSON.stringify(c), /kept: 10 of the input's 11 tracks, chapters and markers; dropped: Dolby Vision \(profile 8\) \(a re-encode can't carry/);
    assert.match(r.out, /dropped: Dolby Vision \(profile 8\)/, "said in the result");
    // An MP4's text subtitles: the join converts them for Matroska (once more, saying so).
    fs.writeFileSync(path.join(src, "phone.mp4"), JSON.stringify({ video: { seconds: 30, fps: 25, gop: 2, streams: [{ type: "audio", lang: "eng", codec: "aac" }, { type: "subtitle", lang: "eng", codec: "mov_text" }] } }));
    r = await cli(co.url, home, src, "encode", "phone.mp4", "--codec", "libx264", "--out", path.join(home, "b"));
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "b", "encoded.mkv"), "utf8")).joined.streams[1].codec, "subrip");
    const join = (await group()).stages.find((s) => s.stage === "join");
    assert.match(join.note ?? "", /joined with -c:s srt \(the MP4's text subtitles converted to SRT for Matroska\)/);
  } finally {
    await Promise.all(ws.map((w) => w.stop()));
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("a join that loses a track fails the check, naming it", async () => {
  const co = await startCoordinator();
  const ws = [enc(co.url, "a", { FAKE_JOIN_LOSES_AUDIO: "1" })];
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-src-");
  try {
    await online(co, 1);
    fs.writeFileSync(path.join(src, "film.mkv"), JSON.stringify({ video: { seconds: 20, fps: 25, gop: 2, streams: [{ type: "audio", lang: "eng", codec: "aac" }, { type: "audio", lang: "fra", codec: "aac" }] } }));
    const r = await cli(co.url, home, src, "encode", "film.mkv", "--codec", "libx264", "--out", path.join(home, "a"));
    assert.notEqual(r.code, 0);
    assert.match(r.out + r.err, /the joined result lacks what the input has: audio fra aac/);
  } finally {
    await Promise.all(ws.map((w) => w.stop()));
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("the check scores every seam against the pieces beside it, and fails one that is more than 1 dB worse", async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-src-");
  let ws = [enc(co.url, "a"), enc(co.url, "b")];
  try {
    await online(co, 2);
    fs.writeFileSync(path.join(src, "film.mkv"), JSON.stringify({ video: { seconds: 40, fps: 25, gop: 2 } }));
    let r = await cli(co.url, home, src, "encode", "film.mkv", "--codec", "libx264", "--segment", "10", "--out", path.join(home, "a"));
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /seams: 3 scored frame by frame; the worst at 0:\d\d\.00: its frames 40\.00 dB PSNR against 40\.00 around them \(no worse, at most 1 dB PSNR\)/);
    assert.doesNotMatch(r.out, /two sides/, "how far the sides score apart is said only when a seam fails");
    const g = co.c.groupJobs(co.c.listJobs(300).find((j) => j.groupId).groupId);
    const check = g.find((j) => j.plugin?.stage === "check");
    assert.deepEqual(check.plugin.seams.pieces, [[0, 10], [10, 20], [20, 30], [30, 40]]);
    assert.equal(check.plugin.seams.fps, 25);
    // Two encoders that don't make the same pictures (a seam between their pieces scores 10 dB worse): the check fails.
    await Promise.all(ws.map((w) => w.stop()));
    ws = [enc(co.url, "c", { FAKE_FFMPEG_LOOK: "x" }), enc(co.url, "d", { FAKE_FFMPEG_LOOK: "y" })];
    await waitFor(() => ["c", "d"].every((id) => co.c.workers.get(id)?.info.tools?.length), { timeoutMs: 30000 });
    r = await cli(co.url, home, src, "encode", "film.mkv", "--codec", "libx264", "--segment", "10", "--out", path.join(home, "b"));
    // The pieces in the result: one passed job per piece (a copy that lost was cancelled and isn't joined).
    const pieces = co.c.groupJobs(co.c.listJobs(300).find((j) => j.groupId).groupId).filter((j) => !j.plugin?.stage && j.status === "passed");
    if (new Set(pieces.map((p) => p.workerId)).size > 1) {
      assert.notEqual(r.code, 0);
      assert.match(r.out + r.err, /a seam is worse than the picture around it: seams: 3 scored frame by frame; the worst at 0:\d\d\.00: its frames 30\.00 dB PSNR against 40\.00 around them \(10\.00 worse, at most 1 dB PSNR\)/);
    } else assert.equal(r.code, 0, "one machine made every piece: no seam between encoders");
  } finally {
    await Promise.all(ws.map((w) => w.stop()));
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("--seams compare: each seam's frames split and whole side by side, judged against the whole encode; the check runs where the pieces' encoder is; no sliver piece at the end; where-lines count seconds", async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-src-");
  // e can check (it has FFmpeg and FFprobe) but not encode libx264: a comparing check never goes there.
  let ws = [enc(co.url, "a"), enc(co.url, "e", { FAKE_FFMPEG_ENCODERS: "aac" })];
  try {
    await online(co, 2);
    // 40.1 s: 10 s pieces are four, the last 10.1 s, not a fifth of 0.1 s.
    fs.writeFileSync(path.join(src, "film.mkv"), JSON.stringify({ video: { seconds: 40.1, fps: 25, gop: 2 } }));
    let r = await cli(co.url, home, src, "encode", "film.mkv", "--codec", "libx264", "--segment", "10", "--seams", "compare", "--out", path.join(home, "a"));
    assert.equal(r.code, 0, r.out + r.err);
    let g = co.c.groupJobs(co.c.listJobs(300).find((j) => j.groupId).groupId);
    assert.deepEqual(g.filter((j) => j.shard?.time && !j.plugin?.stage && !j.dupOf).map((j) => j.shard.time.start).sort((x, y) => x - y), [0, 10, 20, 30]);
    const check = g.find((j) => j.plugin?.stage === "check");
    assert.equal(check.workerId, "a", "the check encodes with the pieces' encoder: only a has it");
    assert.match(r.out, /seams: 3 compared with a whole encode around each; the worst at 0:\d\d\.00: no worse than the whole encode \(at most 1 dB PSNR\); split \/ whole at each seam's 4 frames \(dB PSNR\): 0:10\.00 40\.00 \/ 40\.00, 0:20\.00 40\.00 \/ 40\.00, 0:30\.00 40\.00 \/ 40\.00/);
    // The where-line counts what the header counts (seconds), not pieces.
    const head = r.out.match(/in 4 pieces \(a (\d+) seconds\)/);
    assert.ok(head, r.out);
    assert.match(r.out, new RegExp(`\\n  a \\(${head[1]} seconds\\): `));
    // Split pieces from encoders that don't make the same pictures: their seams score 10 dB below the whole encode.
    await Promise.all(ws.map((w) => w.stop()));
    ws = [enc(co.url, "c", { FAKE_FFMPEG_LOOK: "x" }), enc(co.url, "d", { FAKE_FFMPEG_LOOK: "y" })];
    await waitFor(() => ["c", "d"].every((id) => co.c.workers.get(id)?.info.tools?.length), { timeoutMs: 30000 });
    r = await cli(co.url, home, src, "encode", "film.mkv", "--codec", "libx264", "--segment", "10", "--seams", "compare", "--out", path.join(home, "b"));
    g = co.c.groupJobs(co.c.listJobs(300).find((j) => j.groupId).groupId);
    // Where each piece (and copy) ran, for the messages below.
    const where = JSON.stringify(g.map((j) => [j.id, j.plugin?.stage ?? j.shard?.time?.start, j.workerId, j.dupOf ?? "", j.status]));
    if (new Set(g.filter((j) => !j.plugin?.stage && j.status === "passed").map((p) => p.workerId)).size > 1) {
      assert.notEqual(r.code, 0);
      assert.match(r.out + r.err + "\nPIECES " + where, /a seam is worse than a whole encode of it: seams: 3 compared with a whole encode around each; the worst at 0:\d\d\.00: 10\.00 below the whole encode \(at most 1 dB PSNR\); the two sides of a seam score up to [\d.]+ dB PSNR apart \(a shot change\); split \/ whole at each seam's 4 frames \(dB PSNR\): /);
      const failed = g.find((j) => j.plugin?.stage === "check");
      const said = failed.error ?? failed.summary?.error ?? JSON.stringify(failed);
      const clog = await fetch(`${co.url}/api/jobs/${failed.id}/logs?limit=100000`).then((r) => r.json()).then((x) => (x.lines ?? []).join("\n"), () => "");
      // Each step of the check, with how many frames scored 30 and 40 dB after it in the log.
      const steps = [];
      for (const l of clog.split(/\r?\n/)) {
        if (/\] \$ |^\$ /.test(l) || l.includes("$ ")) steps.push({ cmd: l.replace(/.*\$ /, "").replace(/\S*[\\/]/g, "").slice(0, 140), n30: 0, n40: 0 });
        else if (steps.length && /psnr_avg=30\./.test(l)) steps.at(-1).n30++;
        else if (steps.length && /psnr_avg=40\./.test(l)) steps.at(-1).n40++;
      }
      assert.match(said, /0:10\.00 \d+\.00 \/ 40\.00, 0:20\.00 \d+\.00 \/ 40\.00, 0:30\.00 \d+\.00 \/ 40\.00/, `every seam side by side in the check's own result: ${said}\nPIECES ${where}\nCHECKLOG ${clog.length}\n${steps.map((x) => `${x.n30}/${x.n40} ${x.cmd}`).join("\n")}`);
      // Which seams sit between the two encoders depends on where each piece (or its copy) ran: at least one does.
      assert.match(failed.error ?? failed.summary?.error ?? JSON.stringify(failed), /30\.00 \/ 40\.00/);
    } else assert.equal(r.code, 0, "one machine made every piece: no seam between encoders");
  } finally {
    await Promise.all(ws.map((w) => w.stop()));
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("seam scores, frame by frame: the 4 frames at the seam against those around them, as errors; a still shot never reads as a slipped frame", async () => {
  const { seamScore } = await import("../../packages/worker/dist/plugin.js");
  const { loadDefinitions, definitionDirs } = await import("../../packages/shared/dist/index.js");
  const S = loadDefinitions(definitionDirs()).plugins.get("ffmpeg-encode").join.seams;
  // 7 alignments, 24 frames each side; the 4th fits. f(k, i) is alignment k's score of frame i.
  const out = (f) => [...Array(48).keys()].flatMap((i) => [...Array(7).keys()].map((k) => `[metadata@k${k} @ 0x1] lavfi.psnr.psnr_avg=${f(k, i).toFixed(3)}`)).join("\n");
  // x264's end-of-piece sag measured live (Chimera, 0:54): the last frames 48.8 and 48.2 in a 49.5 picture.
  const sag = seamScore(out((k, i) => (k !== 3 ? 25 : i === 22 ? 48.8 : i === 23 ? 48.2 : 49.5)), S, 0.5);
  assert.ok(sag.worse > 0.3 && sag.worse < 1, `${sag.worse}`);
  assert.equal(sag.slip, undefined);
  // A still shot before the seam fits every alignment; a busy one after it fits one: not a slip.
  const still = seamScore(out((k, i) => (i < 24 ? 59.2 : k === 3 ? 49.9 : 26)), S, 0.5);
  assert.equal(still.slip, undefined);
  // A real slip: before the seam the 4th alignment fits, after it the 5th.
  const slip = seamScore(out((k, i) => ((i < 24 ? k === 3 : k === 4) ? 47 : 26)), S, 0.5);
  assert.ok(slip.slip > 10, JSON.stringify(slip));
});
