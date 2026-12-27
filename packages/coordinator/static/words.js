// The dashboard's words: what a job is called, its heading, times, and what a machine can do, from the plain facts the
// pool sends (views.ts). No DOM here, so node can test it (test/state/words.test.mjs).
import { plural } from "./model.js";

export const list = (xs, and = "and") => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} ${and} ${xs.at(-1)}`);
export const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

export const AGENTS = { claude: "Claude Code", codex: "Codex", copilot: "Copilot" };
const TYPES = { node: "Node", dotnet: ".NET", go: "Go", rust: "Rust", python: "Python", java: "Java", swift: "Swift", cmake: "CMake", godot: "Godot" };
/** Ready-made jobs: what one is called, what it is doing, and what it has done. % is its file. */
const PLUGINS = {
  "blender-render": ["Render of %", "Rendering %", "Rendered %"],
  "blender-script": ["Blender script %", "Running %", "Ran %"],
  "ffmpeg-encode": ["Encode of %", "Encoding %", "Encoded %"],
  "audio-transcode": ["Audio conversion", "Converting audio", "Audio converted"],
  ffmpeg: ["FFmpeg command", "Running FFmpeg", "FFmpeg command finished"],
  "image-generate": ["Image generation", "Generating images", "Images generated"],
  "lora-train": ["Model training", "Training a model", "Model trained"],
  "screenshot-web": ["Screenshots of a web page", "Taking screenshots of a web page", "Web page screenshots taken"],
  "screenshot-app": ["Screenshots of an app", "Taking screenshots of an app", "App screenshots taken"],
  "container-image": ["Container image", "Building a container image", "Container image built"],
  "godot-export": ["Godot export", "Exporting a Godot project", "Godot project exported"],
  "release-aot": [".NET release build", "Building a .NET release", ".NET release built"],
  "mutate-dotnet": ["Mutation tests", "Running mutation tests", "Mutation tests finished"],
  "apple-app": ["Mac app build", "Building a Mac app", "Mac app built"],
};
const plugin = (e, i) => {
  const w = PLUGINS[e.plugin.name] ?? [`${e.plugin.name} %`, `Running ${e.plugin.name}`, `${e.plugin.name} finished`];
  return w[i].replace("%", e.plugin.file ?? "").replace(/( of)? *$/, "");
};
const MODES = { patch: "a change", ask: "a question", review: "a review" };

// ---------- times ----------
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** "44 s", "3 min 8 s", "2 h 5 min". */
export function took(ms) {
  if (ms < 500) return "under a second";
  const s = Math.round(ms / SEC), m = Math.floor(s / 60);
  if (s < 60) return `${s} s`;
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}
/** "about 1 minute", "about 20 seconds": a time that is only an estimate. */
export function about(ms) {
  if (ms < 5 * SEC) return "a few seconds";
  if (ms < 50 * SEC) return `about ${Math.max(5, Math.round(ms / 5000) * 5)} seconds`;
  if (ms < 90 * SEC) return "about 1 minute";
  if (ms < 55 * MIN) return `about ${Math.round(ms / MIN)} minutes`;
  if (ms < 90 * MIN) return "about 1 hour";
  return `about ${Math.round(ms / HOUR)} hours`;
}
export const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const dayOf = (ms) => new Date(ms).setHours(0, 0, 0, 0);
const daysAgo = (ms, now) => Math.round((dayOf(now) - dayOf(ms)) / DAY);
/** "6 minutes ago", "yesterday at 3:17 AM", "on Tuesday at 14:05". */
export function ago(ms, now = Date.now()) {
  const m = Math.floor((now - ms) / MIN), days = daysAgo(ms, now);
  if (m < 1) return "just now";
  if (m < 60) return `${plural(m, "minute")} ago`;
  if (days === 0) return `${plural(Math.round(m / 60), "hour")} ago`;
  if (days === 1) return `yesterday at ${clock(ms)}`;
  if (days < 7) return `on ${new Date(ms).toLocaleDateString([], { weekday: "long" })} at ${clock(ms)}`;
  return `on ${new Date(ms).toLocaleDateString([], { day: "numeric", month: "long" })}`;
}
/** The day a list of jobs is under. */
export function dayName(ms, now = Date.now()) {
  const d = daysAgo(ms, now);
  return d <= 0 ? "Today" : d === 1 ? "Yesterday" : new Date(ms).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}
/** A length of time without its seconds: "29 minutes", "4 hours", "2 days". */
export function span(ms) {
  const m = Math.floor(ms / MIN);
  if (m < 60) return plural(Math.max(1, m), "minute");
  return m < 48 * 60 ? plural(Math.round(m / 60), "hour") : plural(Math.round(m / 1440), "day");
}

// ---------- jobs ----------
export const STATES = { passed: "Passed", failed: "Failed", running: "Running", waiting: "Waiting", cancelled: "Cancelled" };
export const stateWord = (e) => (e.kind === "app" && { running: "Open", passed: "Closed", cancelled: "Closed" }[e.state]) || (e.timedOut ? "Timed out" : (e.bisect && { passed: "Found", failed: "Not found" }[e.state]) || STATES[e.state]);

/** What a job is called in a list. */
export function nameOf(e) {
  const where = e.kind === "systems" ? " on all systems" : "";
  if (e.plugin) return plugin(e, 0) + where;
  if (e.agent) return `${AGENTS[e.agent.name] ?? cap(e.agent.name)}: ${MODES[e.agent.mode] ?? "a task"}`;
  if (e.update) return "Update test";
  if (e.kind === "app") return "Pictures of the app";
  if (e.bisect) return `Which commit broke ${e.bisect.label}`;
  if (e.command) return e.command.split("\n").map((l) => l.trim()).find(Boolean) + where;
  return `${TYPES[e.type] ?? e.type} ${e.action === "test" ? "tests" : e.action}${where}`;
}
/** What its heading is about, and whether that is plural: "web-shop tests", "blender", "Render of scene.blend". */
function subject(e) {
  if (e.plugin) return [plugin(e, 0), /^(Screenshots|Mutation tests)/.test(plugin(e, 0))];
  if (e.agent) return [`${AGENTS[e.agent.name] ?? cap(e.agent.name)} on ${e.project}`, false];
  if (e.update) return ["Update test", false];
  if (!e.command && e.action === "test") return [`${e.project} tests`, true];
  if (!e.command && e.action === "build") return [`${e.project} build`, false];
  return [e.project, false];
}
/** The heading of its page: what happened. */
export function titleOf(e) {
  const [who, many] = subject(e), was = many ? "were" : "was", is = many ? "are" : "is", t = e.tookMs === undefined ? "" : took(e.tookMs), after = !t ? "" : e.tookMs < 500 ? " immediately" : ` after ${t}`;
  if (e.bisect) {
    const it = e.bisect.label;
    return e.state === "passed" ? `Found what broke ${it}` : e.state === "cancelled" ? `The search for what broke ${it} was cancelled` : e.state === "failed" ? `Couldn't find what broke ${it}` : `Looking for what broke ${it}`;
  }
  if (e.kind === "app") return e.state === "waiting" ? `Opening ${who}` : e.state === "running" ? `${who} is open` : e.state === "failed" ? `${who} didn't stay open` : `${who} was closed`;
  if (e.state === "waiting") return `${who} ${is} waiting`;
  if (e.state === "running") return e.plugin ? plugin(e, 1) : `${who} ${is} running`;
  if (e.state === "passed") return e.plugin ? plugin(e, 2) : `${who} passed in ${t}`;
  if (e.state === "cancelled") return `${who} ${was} cancelled${after}`;
  return e.timedOut ? `${who} timed out${after}` : `${who} failed${after}`;
}
/** What a machine is doing: "Rendering scene.blend", "Testing web-shop". */
export function doing(e) {
  if (e.plugin) return plugin(e, 1);
  if (e.agent) return `${AGENTS[e.agent.name] ?? cap(e.agent.name)} working on ${e.project}`;
  if (e.update) return "Running an update test";
  if (e.kind === "app") return `Showing ${e.project} to an agent`;
  if (e.bisect) return `Looking for what broke ${e.project}`;
  if (!e.command && e.action === "test") return `Testing ${e.project}`;
  if (!e.command && e.action === "build") return `Building ${e.project}`;
  return `Running a ${e.project} job`;
}
/** "blender on desk, 6 minutes ago". */
export function aboutOf(e, now = Date.now()) {
  return `${e.project}${e.machines.length ? ` on ${list(e.machines)}` : ""}${e.state === "running" || e.state === "waiting" ? "" : `, ${ago(e.finishedAt ?? e.at, now)}`}`;
}
/** Where a running job stands: "Usually takes about 1 minute", "About 2 minutes left", or nothing known. */
export function soon(e) {
  if (e.leftMs !== undefined) return `${cap(about(e.leftMs))} left`;
  if (!e.usualMs) return "";
  return e.tookMs > e.usualMs * 1.5 ? `Taking longer than usual (${about(e.usualMs)})` : `Usually takes ${about(e.usualMs)}`;
}
export const progress = (e) => (e.total && (e.kind === "split" || e.total > 1) ? `${e.done.toLocaleString()} of ${e.total.toLocaleString()} ${e.units ?? "pieces"}` : "");
/** A schedule's name is typed as one word ("nightly-tests"). */
export const scheduleName = (s) => cap(String(s).replace(/[-_.]+/g, " "));

// ---------- the main page ----------
export function headline(home) {
  const on = home.open.filter((e) => e.state === "running").length, wait = home.open.length - on;
  if (on) return `${plural(on, "job")} running`;
  return wait ? `${plural(wait, "job")} waiting` : "No jobs running";
}
export function standing(home, now = home.now) {
  const all = home.machines, off = all.filter((m) => !m.online), up = all.length - off.length, wait = home.open.filter((e) => e.state === "waiting").length, busy = home.open.some((e) => e.state === "running");
  const said = [];
  if (!off.length) said.push(all.length === 1 ? `${all[0].id} is online.` : `All ${all.length} machines are online.`);
  else {
    said.push(up ? `${up} of ${all.length} machines online.` : all.length === 1 ? `${all[0].id} is offline.` : "All machines are offline.");
    if (up && off.length < 3) said.push(`Offline: ${off.map((m) => `${m.id} (${span(now - m.lastSeen)})`).join(", ")}.`);
  }
  if (busy && wait) said.push(`${plural(wait, "job")} waiting.`);
  return said.join(" ");
}
export const poolLine = (home) => {
  const old = home.machines.filter((m) => m.online && !m.current).map((m) => m.id);
  return `Pool host: ${home.host}.${old.length ? ` Different version on ${list(old)}.` : ""}`;
};

// ---------- one machine ----------
/** "NVIDIA GeForce RTX 5090 Laptop GPU" -> "RTX 5090 Laptop". */
export const card = (name) => String(name ?? "").replace(/\((R|TM)\)/gi, "").replace(/^(NVIDIA GeForce|NVIDIA|AMD Radeon(?= RX))\s+/, "").replace(/\s+GPU$/, "").replace(/\s+/g, " ").trim();
/** "windows Windows 11 Pro (10.0.26300) x64" -> "Windows 11"; "macos 27.2 arm64" -> "macOS 27"; "linux Ubuntu 26.10 x64" -> "Ubuntu 26.10". */
export function osName(os = "") {
  const [family, ...rest] = os.split(" "), text = rest.join(" ");
  if (family === "windows") return /Windows (Server )?\d+/.exec(text)?.[0] ?? "Windows";
  if (family === "macos") return `macOS ${text.split(/[ .]/)[0]}`;
  return text.replace(/\s+\S+$/, "").replace(/\s*\(.*\)/, "") || "Linux";
}
const major = (type, v) => String(v).split(".").slice(0, ["go", "python", "rust", "swift"].includes(type) ? 2 : 1).join(".");
const CODECS = { h264: "H.264", hevc: "HEVC", av1: "AV1", prores: "ProRes", vp9: "VP9" };
const PROGRAMS = { flac: "FLAC", lame: "LAME", oggenc: "Ogg Vorbis", opusenc: "Opus", x264: "x264", x265: "x265", "svt-av1": "SVT-AV1", rav1e: "rav1e", aomenc: "aomenc", handbrake: "HandBrake", mkvmerge: "MKVToolNix", mp4box: "MP4Box", sox: "SoX" };

/** What a machine can do, from the tools it found: [what, with what]. */
export function canDo(m) {
  const tool = (t) => m.tools.filter((x) => x.tool === t), out = [];
  const gpus = m.gpus.length ? m.gpus : (m.hardware?.gpus ?? []);
  const own = gpus.find((g) => !g.integrated) ?? gpus[0], intel = gpus.find((g) => /intel/i.test(g.name));
  const b = tool("blender")[0];
  if (b) {
    const on = [b.caps.some((x) => /^(optix|cuda|hip|metal)$/.test(x)) && (own ? card(own.name) : "graphics card"), b.caps.includes("oneapi") && (intel ? card(intel.name) : "Intel graphics")].filter(Boolean);
    out.push([`Render with Blender ${b.version}`, on.length ? cap(on.join(", ")) : "Processor only"]);
  }
  const f = tool("ffmpeg")[0];
  if (f) {
    const hw = [...new Set(f.caps.map((x) => /^(h264|hevc|av1|prores|vp9)_(nvenc|qsv|amf|videotoolbox|vaapi)$/.exec(x)?.[1]).filter(Boolean))].map((x) => CODECS[x]);
    out.push([`Convert video with FFmpeg ${f.version}`, hw.length ? `Hardware encoding: ${hw.join(", ")}` : "Processor only"]);
  }
  if (tool("comfyui")[0]) out.push(["Generate images", `ComfyUI ${tool("comfyui")[0].version}`]);
  const kits = m.capabilities.filter((c) => TYPES[c.type]).map((c) => `${TYPES[c.type]} ${list([...new Set(c.versions.map((v) => major(c.type, v)))])}`.trim());
  if (kits.length) out.push(["Build and test", kits.join(", ")]);
  if (tool("apple")[0]) out.push(["Build Mac apps", `Swift ${tool("apple")[0].version}`]);
  const scripts = ["python", "node"].filter((k) => tool(`${k}-script`)[0]).map((k) => `${TYPES[k]} ${list([...new Set(tool(`${k}-script`).map((t) => major(k, t.version)))])}`);
  if (tool("shell-script")[0]) scripts.push("shell");
  if (scripts.length) out.push(["Run your scripts", scripts.join(", ")]);
  if (tool("godot")[0]) out.push(["Export Godot projects", `Godot ${tool("godot")[0].version}`]);
  if (tool("browser")[0]) out.push(["Take screenshots of web pages", "Chrome, Chromium or Edge"]);
  if (tool("desktop")[0]) out.push(["Take screenshots of apps", "Uses the signed-in desktop"]);
  if (tool("containers").some((t) => t.caps.includes("build"))) out.push(["Build container images", `Podman ${tool("containers")[0].version}`]);
  if (tool("lora")[0]) out.push(["Train small language models", "PyTorch"]);
  if (tool("stryker-net")[0]) out.push(["Mutation-test .NET projects", `Stryker.NET ${tool("stryker-net")[0].version}`]);
  const more = [...new Set(m.tools.map((t) => PROGRAMS[t.tool]).filter(Boolean))];
  if (more.length) out.push(["Other audio and video tools", list(more)]);
  if (!out.length) out.push(["Run commands", "No other tools found"]);
  return out;
}
const EXTRAS = { agentSessions: "view AI sessions", agentStart: "start AI sessions", screenshots: "app screenshots", apps: "show apps to agents", services: "start programs", workerMode: "pause from the icon" };
/** What its Extras do: the things its user turned on in setup, and the programs it may start. */
export function extras(m, now = Date.now()) {
  if (m.extrasGone) return `Not responding. Last seen ${ago(m.extrasGone.at, now)}`;
  const on = Object.keys(EXTRAS).filter((k) => m.extras.includes(k)).map((k) => (k === "services" && m.services.length ? `start ${list(m.services.map((s) => `${s.name}${s.error ? ` (${s.error})` : s.state === "running" ? " (running)" : ""}`))}` : EXTRAS[k]));
  return on.length ? cap(on.join(", ")) : "Off. Turn on in Maison on that computer";
}
export const idle = (sec) => (sec !== undefined && sec < 120 ? "In use now." : "");
export function speed({ place, of }) {
  return of < 2 ? "" : `${place} of ${of}${place === 1 ? " (fastest)" : ""}`;
}
/** "desk (another build of blender: 5.3.1)" from the pool's report, as [machine, plain reason]. */
export function notUsed(line) {
  const [, m, why] = /^(\S+) \((.*)\)$/s.exec(line) ?? [null, line, ""];
  const need = /can't do device=(\w+)/.exec(why)?.[1];
  const said = /^offline/.test(why) ? "Offline."
    : /on request only/.test(why) ? "Takes only jobs sent to it by name."
    : /another build/.test(why) ? "Has a different build of the program, so results might not match."
    : need ? `Can't render with ${need}.`
    : /^no \S+$/.test(why) ? `${cap(why.slice(3))} isn't installed.`
    : /no free slot/.test(why) ? "Busy."
    : /every piece had started/.test(why) ? "All pieces had already started on other machines."
    : /^paused/.test(why) ? "Paused."
    : /^busy: /.test(why) ? `Busy: ${why.slice(6)}.`
    : `${cap(why.split(/[:;] |\n/)[0].slice(0, 160))}.`;
  return [m, said];
}
