// A stand-in for FFmpeg and FFprobe in tests (step 5d), speaking the command lines Maison's plugins and tool
// definitions use. Run as ffprobe when FAKE_FFPROBE=1 (the ffprobe wrappers set it).
// A "video" is a JSON file {"video": {"seconds": 60, "fps": 25, "gop": 4}} (keyframes every gop seconds); a segment
// FFmpeg writes is {"segment": {"start": s, "frames": n, "fps": f, "codec": c}}; a joined file is {"joined":
// {"frames": n, "fps": f, "parts": [...]}}. Audio inputs are any other file: an encode to flac copies its bytes
// (decodes "bit-identical"), other formats write a line naming them.
//   FAKE_FFMPEG_VERSION (7.1.1), FAKE_FFMPEG_BUILD (a configuration line: another build, another fingerprint)
//   FAKE_FFMPEG_ENCODERS  encoders it lists (default libx264,libx265,flac,libmp3lame,libopus,aac)
//   FAKE_FFMPEG_BROKEN    listed encoders whose test encode fails (e.g. hevc_nvenc on a machine without the GPU)
//   FAKE_FFMPEG_DROP      the join drops a frame (the check must catch it)
//   FAKE_FFMPEG_PARAMS    the parameter sets its segments carry (default "a"); a joined file with segments of
//                         more than one decodes with errors when FFprobe decodes it all (-count_frames)
//   FAKE_FFMPEG_MS        milliseconds per second of video encoded (default 5)
//   FAKE_X264_CORE        the x264 its libx264 test encode names (default "164 r3108")
// A video may carry (5m) "streams": [{"type": "audio"|"subtitle"|"attachment", "lang", "codec"}], "chapters": n,
// "hdr": "smpte2084", "dv": 8; FFprobe's description (-show_entries frame_side_data...) prints them as FFmpeg does,
// a segment keeps hdr (not dv), and the join keeps what its -map arguments ask for.
// An input may be a URL (a streamed input, 5m): the JSON is the file's first 4 KB (the rest is padding); a segment
// reads its share of the bytes (as a real one reads its time range), the join and a full probe read all of them.
import fs from "node:fs";
import path from "node:path";

// process.exit drops output still queued for a pipe (Linux, with a slow reader: lost score lines read as a bad seam):
// exit once stdout and stderr have taken everything written.
async function exit(code) {
  await Promise.all([process.stdout, process.stderr].map((s) => new Promise((r) => s.write("", r))));
  process.exit(code);
}

const env = process.env;
const argv = process.argv.slice(2);
const has = (a) => argv.includes(a);
const val = (a) => {
  const i = argv.indexOf(a);
  return i >= 0 ? argv[i + 1] : undefined;
};
const isUrl = (f) => /^https?:/.test(f ?? "");
// Bytes from..to (inclusive) of a URL, read and dropped (what a real program reading that part would cost).
const fetchRange = async (f, from, to) => {
  const r = await fetch(f, { headers: { range: `bytes=${from}-${to ?? ""}` } });
  const b = Buffer.from(await r.arrayBuffer());
  return { b, total: Number((r.headers.get("content-range") ?? "").split("/")[1] ?? b.length) };
};
const urlHead = new Map();
const read = async (f) => {
  try {
    if (isUrl(f)) {
      if (!urlHead.has(f)) urlHead.set(f, await fetchRange(f, 0, 4095));
      const { b, total } = urlHead.get(f);
      return { ...JSON.parse(b.toString("utf8").trim()), total };
    }
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return undefined;
  }
};
const readAll = async (f) => isUrl(f) && (await fetchRange(f, 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const version = env.FAKE_FFMPEG_VERSION ?? "7.1.1";
const encoders = (env.FAKE_FFMPEG_ENCODERS ?? "libx264,libx265,flac,libmp3lame,libopus,aac").split(",").filter(Boolean);
const broken = (env.FAKE_FFMPEG_BROKEN ?? "").split(",").filter(Boolean);
const name = env.FAKE_FFPROBE === "1" ? "ffprobe" : "ffmpeg";

if (has("-version")) {
  console.log(`${name} version ${version} Copyright (c) 2000-2025 the FFmpeg developers`);
  console.log(`configuration: ${env.FAKE_FFMPEG_BUILD ?? "--enable-gpl --enable-libx264 --enable-libx265 --enable-stand-in"}`);
  await exit(0);
}

if (name === "ffprobe" && argv.includes("frame_side_data=side_data_type")) {
  // A description: FFmpeg's dump of the file on stderr, the first frame's side data on stdout.
  const d = (await read(argv.at(-1))) ?? {};
  const v = d.video ?? d.joined ?? {};
  for (let i = 0; i < (v.chapters ?? 0); i++) console.error(`    Chapter #0:${i}: start ${i}.000000, end ${i + 1}.000000`);
  console.error(`  Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv${v.hdr ? `, bt2020nc/bt2020/${v.hdr}` : ""}), 1920x1080, ${v.fps ?? 25} fps`);
  if (v.dv) console.error(`      DOVI configuration record: version: 1.0, profile: ${v.dv}, level: 6, rpu flag: 1, el flag: 0, bl flag: 1, compatibility id: 1`);
  const T = { audio: "Audio", subtitle: "Subtitle", attachment: "Attachment" };
  (v.streams ?? []).forEach((s, i) => console.error(`  Stream #0:${i + 1}${s.lang ? `(${s.lang})` : ""}: ${T[s.type]}: ${s.codec}`));
  if (v.hdr === "smpte2084") console.log("side_data_type=Mastering display metadata\nside_data_type=Content light level metadata");
  await exit(0);
}

if (name === "ffprobe") {
  // -show_entries format=duration:stream=nb_read_packets:frame=pts_time -of default=nw=1 FILE
  const f = argv.at(-1);
  const d = await read(f);
  // A full probe of a URL reads all of it (counting packets); a header probe (format=duration only) doesn't.
  if (isUrl(f) && argv.includes("-count_packets")) await readAll(f);
  if (!d) {
    console.error(`${f}: Invalid data found when processing input`);
    await exit(1);
  }
  const v = d.video ?? d.joined;
  const fps = v.fps;
  const frames = d.video ? Math.round(v.seconds * fps) : v.frames;
  if (d.video) for (let t = 0; t < v.seconds; t += v.gop) console.log(`pts_time=${t.toFixed(6)}`);
  if (has("-count_frames")) {
    if (new Set(d.joined?.params ?? []).size > 1) console.error("[hevc @ 0x7540dd1c00] The cu_qp_delta 1094995529 is outside the valid range [-26, 25].");
    console.log(`nb_read_frames=${frames}`);
  } else console.log(`nb_read_packets=${frames}`);
  console.log(`duration=${(frames / fps).toFixed(6)}`);
  await exit(0);
}

if (has("-encoders")) {
  console.log(" ------");
  for (const e of encoders) console.log(` ${/^(lib(mp3lame|opus|vorbis|fdk_aac)|flac|aac|alac)$/.test(e) ? "A" : "V"}....D ${e.padEnd(20)} stand-in ${e}`);
  await exit(0);
}

const enc = val("-c:v") ?? val("-c:a");
if (val("-f") === "lavfi" || argv.includes("lavfi")) {
  // A capability probe: a 1-second test encode.
  if (!encoders.includes(enc)) {
    console.error(`Unknown encoder '${enc}'`);
    await exit(8);
  }
  if (broken.includes(enc)) {
    console.error(`[${enc} @ 0x1] OpenEncodeSessionEx failed: unsupported device (2): (no details)`);
    await exit(1);
  }
  if (enc === "libx265") console.error("x265 [info]: HEVC encoder version 3.6+1-stand-in");
  // x264's version is in the stream it writes (SEI), which the probe sends to stdout.
  if (enc === "libx264" && argv.includes("h264")) process.stdout.write(`\u0000\u0000\u0001\u0006\u0005x264 - core ${env.FAKE_X264_CORE ?? "164 r3108"} 31e19f9 - H.264/MPEG-4 AVC codec\u0080`);
  console.log(argv.some((a) => a.startsWith("sine")) ? "out_time_us=1000000" : "frame=25");
  console.log("progress=end");
  await exit(0);
}

for (const e of argv.filter((_, i) => /^-c(:[av])?$/.test(argv[i - 1] ?? ""))) {
  if (e !== "copy" && !encoders.includes(e)) {
    console.error(`Unknown encoder '${e}'`);
    await exit(8);
  }
}

// The inputs (every -i), and the outputs: each argument after the last option that isn't an option's value.
const inputs = argv.flatMap((a, i) => (argv[i - 1] === "-i" ? [a] : []));
const outputs = argv.filter((a, i) => i > 0 && !a.startsWith("-") && !argv[i - 1].startsWith("-") && !inputs.includes(a));
const ms = Number(env.FAKE_FFMPEG_MS ?? 5);

if (val("-f") === "concat") {
  // The join: the listed segments, in order.
  const list = fs.readFileSync(inputs[0], "utf8").split(/\r?\n/).filter(Boolean).map((l) => l.replace(/^file '/, "").replace(/'$/, "").replace(/'\\''/g, "'"));
  const segs = await Promise.all(list.map(async (f) => (await read(f))?.segment));
  // The source's other streams (audio...): read in full.
  if (isUrl(inputs[1])) await readAll(inputs[1]);
  if (segs.some((s) => !s)) {
    console.error(`${list[segs.findIndex((s) => !s)]}: Invalid data found when processing input`);
    await exit(1);
  }
  const frames = segs.reduce((a, s) => a + s.frames, 0) - (env.FAKE_FFMPEG_DROP ? 1 : 0);
  // What the source carries that the -map arguments ask for (5m).
  const source = inputs[1] ? ((await read(inputs[1]))?.video ?? {}) : {};
  const maps = argv.filter((_, i) => argv[i - 1] === "-map");
  const kinds = { "1:a?": "audio", "1:s?": "subtitle", "1:t?": "attachment" };
  let streams = (source.streams ?? []).filter((s) => maps.some((m) => kinds[m] === s.type)).map((s) => (s.type === "subtitle" && val("-c:s") === "srt" ? { ...s, codec: "subrip" } : s));
  if (streams.some((s) => s.codec === "mov_text") && outputs.at(-1).endsWith(".mkv")) {
    console.error("[matroska @ 0x1] Subtitle codec mov_text (94213) is not supported.");
    await exit(1);
  }
  // FAKE_JOIN_LOSES_AUDIO: a join that lost the last audio track (the check must catch it).
  if (env.FAKE_JOIN_LOSES_AUDIO) streams = streams.filter((s, i, all) => !(s.type === "audio" && i === all.map((x) => x.type).lastIndexOf("audio")));
  const hdr = segs.every((s) => s.hdr) ? segs[0].hdr : undefined;
  fs.writeFileSync(outputs.at(-1), JSON.stringify({ joined: { frames, fps: segs[0].fps, parts: segs.map((s) => s.start), codecs: [...new Set(segs.map((s) => s.codec))], params: segs.map((s) => s.params), looks: segs.map((s) => s.look), streams, ...(argv.includes("-map_chapters") ? { chapters: source.chapters } : {}), ...(hdr ? { hdr } : {}) } }));
  console.log(`joined ${segs.length} segments, ${frames} frames`);
  await exit(0);
}

const src = inputs[0];
const srcData = await read(src);
// Seam scoring (5m): a joined result against its source over a window, frame by frame, as the plugin's metadata
// filters print it for 7 alignments: 40 dB at the right alignment (the 4th), 20 at the others. At a seam between
// pieces that look different (FAKE_FFMPEG_LOOK: encoders that decode fine but don't make the same pictures) the 2
// frames each side score 30.
if ((val("-filter_complex") ?? "").includes("psnr") && srcData?.joined) {
  const j = srcData.joined;
  const from = Number(val("-ss"));
  const n = Math.round(Number(val("-t")) * j.fps);
  const i = j.parts.findIndex((p, k) => k > 0 && p > from && p < from + n / j.fps);
  const at = i > 0 ? Math.round((j.parts[i] - from) * j.fps) : -1;
  const bad = i > 0 && j.looks?.[i] !== j.looks?.[i - 1];
  for (let f = 0; f < n; f++)
    for (let k = 0; k < 7; k++) {
      const v = k !== 3 ? 20 : bad && Math.abs(f - at + 0.5) < 2 ? 30 : 40;
      console.error(`[metadata@k${k} @ 0x1] frame:${f} pts:${f}\n[metadata@k${k} @ 0x1] lavfi.psnr.psnr_avg=${v.toFixed(6)}`);
    }
  await exit(0);
}
// A whole encode around a seam (5m-3.1, seams=compare) scored against the source: 40 dB at the right alignment, or
// FAKE_WHOLE_PSNR (a picture the encoder makes worse everywhere, split or not).
if ((val("-filter_complex") ?? "").includes("psnr") && srcData?.segment) {
  const n = Math.round(Number(val("-t")) * srcData.segment.fps);
  for (let f = 0; f < n; f++)
    for (let k = 0; k < 7; k++) console.error(`[metadata@k${k} @ 0x1] frame:${f} pts:${f}\n[metadata@k${k} @ 0x1] lavfi.psnr.psnr_avg=${(k !== 3 ? 20 : Number(env.FAKE_WHOLE_PSNR ?? 40)).toFixed(6)}`);
  await exit(0);
}
// Scene detection (5m): "Duration:", a showinfo line per scene change (the video's "scenes" times), every frame counted.
if ((val("-filter_complex") ?? "").includes("scene") && srcData?.video) {
  const v = srcData.video;
  if (isUrl(src)) await readAll(src);
  const t = v.seconds;
  console.error(`  Duration: ${String(Math.floor(t / 3600)).padStart(2, "0")}:${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}:${(t % 60).toFixed(2).padStart(5, "0")}, start: 0.000000`);
  (v.scenes ?? []).forEach((s, i) => console.error(`[Parsed_showinfo_2 @ 0x1] n: ${String(i).padStart(3)} pts: ${s * 1000} pts_time:${s}`));
  console.log(`frame=${Math.round(t * v.fps)}`);
  console.log("progress=end");
  await exit(0);
}
const video = srcData?.video;
if (src && !isUrl(src) && !fs.existsSync(src)) {
  console.error(`${src}: No such file or directory`);
  await exit(1);
}
if (video) {
  const ss = Number(val("-ss") ?? 0);
  const t = val("-t") !== undefined ? Number(val("-t")) : video.seconds - ss;
  const from = Math.ceil(ss * video.fps - 1e-6);
  const to = Math.min(Math.round(video.seconds * video.fps), Math.ceil((ss + t) * video.fps - 1e-6));
  const frames = Math.max(0, to - from);
  // A URL: read the share of the bytes this time range is (a whole-file encode: all of it).
  if (isUrl(src)) await fetchRange(src, Math.floor((srcData.total * ss) / video.seconds), Math.max(0, Math.floor((srcData.total * Math.min(video.seconds, ss + t)) / video.seconds) - 1));
  for (let done = 0; done <= frames; done += video.fps * 2) {
    console.log(`out_time_us=${Math.round((done / video.fps) * 1e6)}`);
    console.log("progress=continue");
    await sleep(ms * 2);
  }
  console.log("progress=end");
  fs.writeFileSync(outputs.at(-1), JSON.stringify({ segment: { start: ss, frames, fps: video.fps, codec: enc, params: env.FAKE_FFMPEG_PARAMS ?? "a", look: env.FAKE_FFMPEG_LOOK ?? "a", ...(video.hdr ? { hdr: video.hdr } : {}) } }));
  await exit(0);
}
// Audio (or anything else): one output per format asked for.
for (const o of outputs) {
  if (o.endsWith(".flac")) isUrl(src) ? fs.writeFileSync(o, (await fetchRange(src, 0)).b) : fs.copyFileSync(src, o);
  else fs.writeFileSync(o, `${path.extname(o).slice(1)} of ${path.basename(src)}\n`);
}
await sleep(ms);
console.log("progress=end");
