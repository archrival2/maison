// Settings: what the owner can change about the pool, in words, each beside its control. A change is saved as soon as
// it is made, and can be undone from the message that says so or from Recent changes. What few people need, or what
// is written as code, stays in the settings files. /access is this page's Access part.
// All text from the server is set as text, never as markup: names and hosts come from whoever asked.
import { initTheme } from "./theme.js";
import { h, patch } from "./keep.js";
import { localTimes } from "./model.js";
import { cap } from "./words.js";
import { pollAsking } from "./waiting.js";
import { closeUpdates, updatesPage } from "./updates.js";
initTheme();

const $ = (s) => document.querySelector(s);
const main = $("main");
const POLL_MS = 5000;
/** Signing out: a refresh that is refused meanwhile doesn't ask to sign in again. */
let leaving = false;
async function api(method, p, body) {
  const r = await fetch(p, { method, cache: "no-store", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (leaving) return new Promise(() => {});
  if (r.status === 401) {
    location.assign(`/signin#next=${encodeURIComponent(location.pathname + location.hash)}`);
    return new Promise(() => {});
  }
  const b = await r.text().then((t) => JSON.parse(localTimes(t))).catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(b.error ?? `The pool returned an error (${r.status}).`), { status: r.status });
  return b;
}

const list = (a) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a.at(-1)}`);
const names = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);
const host = (address) => String(address ?? "").replace(/^::ffff:/, "");

// ---------- values in words ----------
const many = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
const time = (s) => (s && s % 3600 === 0 ? many(s / 3600, "hour") : s && s % 60 === 0 ? many(s / 60, "minute") : many(s, "second"));
const days = (d) => many(d, "day");
const hours = (n) => (n && n % 24 === 0 ? days(n / 24) : many(n, "hour"));
const size = (mb) => (mb >= 1024 ? `${Number((mb / 1024).toFixed(1))} GB` : `${Math.round(mb)} MB`);
const onOff = (v) => (v ? "on" : "off");
function when(t) {
  if (!t) return "never";
  const min = Math.floor((Date.now() - t) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${many(min, "minute")} ago`;
  const d = new Date(t);
  const day = d.toDateString() === new Date().toDateString() ? "today" : d.toLocaleDateString([], { day: "numeric", month: "long" });
  return `${day} at ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

/** Each setting's name in messages and in Recent changes, how its value reads, and its default when the file has none. */
const POOL = {
  defaultTimeoutSec: ["Job time limit", time, 1800],
  retentionDays: ["Keep jobs and logs for", days, 14],
  artifactRetentionDays: ["Keep job files for", days, 7],
  "sandbox.untrustedRepos": ["Run new projects in a sandbox", (v) => onOff(v === "sandbox"), "off"],
  "sandbox.trustedRepos": ["Trusted projects", (v) => list(v) || "none", []],
  disabledPlugins: ["Built-in jobs turned off", (v) => list(v) || "none", []],
  approvedPlugins: ["Approved project jobs", (v) => list(v.map((a) => `${a.plugin} from ${a.repo}`)) || "none", []],
  models: ["Model servers", undefined, {}],
  aiSummaries: ["Explain failed jobs", onOff, false],
  aiSummaryWorkers: ["Preferred machine for explanations", (v) => v[0] ?? "any", []],
  sessionHours: ["Stay signed in for", hours, 720],
  checkForUpdates: ["Check GitHub every hour", onOff, true],
  maxBundleMB: ["Maximum project size", size, 2048],
  artifactMaxMB: ["Maximum job file size", size, 500],
  artifactMinFreeMB: ["Minimum free space for the pool", size, 2048],
  pinnedOfflineGraceSec: ["Wait for an offline machine", time, 600],
  mdns: ["Let machines discover this pool", onOff, true],
  publicUrl: ["Address", String, ""],
  port: ["Port", String, 7878],
};
const MACHINE = {
  placement: ["Run jobs", (v) => MODES[v][0].toLowerCase(), "any"],
  maxConcurrentJobs: ["Jobs at the same time", String, 1],
  backOff: ["Wait while the machine is in use", (v) => onOff(v?.inUseMin), {}],
  minDiskFreeMB: ["Minimum free space", size, 2048],
  cacheMaxMB: ["Build cache size", size, 20480],
  keepFailedJobDirs: ["Keep files of failed jobs", onOff, false],
};
const MODES = {
  any: ["Any time", "Runs jobs whenever there's capacity."],
  "on-request": ["When asked", "Runs only jobs sent to it by name."],
  paused: ["Paused", "No new jobs start. Running jobs finish."],
};
const READY = {
  "blender-render": ["Blender renders", "Splits frames across the machines that have Blender."],
  "blender-script": ["Blender scripts", "Runs a Python script in Blender on one machine."],
  "ffmpeg-encode": ["Video encodes", "Splits a video across the pool and joins the parts."],
  ffmpeg: ["FFmpeg commands", "Runs a command on the machine with the best encoder for it."],
  "audio-transcode": ["Audio conversion", "Converts many audio files at once."],
  "image-generate": ["Image generation", "Generates images from text with ComfyUI."],
  "screenshot-app": ["Screenshots of apps", "Takes the same screenshot on several machines and compares them."],
  "screenshot-web": ["Screenshots of web pages", "Takes the same screenshot on several machines and compares them."],
  "godot-export": ["Godot exports", "Exports a game for each system."],
  "container-image": ["Container images", "Builds each processor type on a machine that has it."],
  "apple-app": ["Mac apps", "Builds and signs an app and its disk image on a Mac."],
  "release-aot": [".NET releases", "Builds and tests a program for each system you name."],
  "mutate-dotnet": [".NET mutation tests", "Checks how well a project's tests catch mistakes."],
  "lora-train": ["Model fine-tuning", "Trains a small language model on your examples."],
};
const ENGINES = { ollama: "Ollama", lmstudio: "LM Studio", llamacpp: "llama.cpp", vllm: "vLLM", comfyui: "ComfyUI", generic: "A model server" };

// ---------- what the pool says ----------
let data = {};
const poolItem = (key) => data.settings.coordinator.items.find((i) => i.key === key);
const pool = (key) => poolItem(key)?.value ?? POOL[key][2];
const machineOf = (id) => data.settings.workers.find((w) => w.workerId === id);
const own = (w, key) => w.items.find((i) => i.key === key)?.value ?? MACHINE[key][2];
const info = (id) => (data.workers ?? []).find((w) => w.workerId === id);
const onWindows = () => (data.workers ?? []).filter((w) => /^win/i.test(w.os ?? "")).map((w) => w.workerId);

async function load() {
  const maybe = (p, none) => api("GET", p).catch(() => none);
  const [settings, history, status, workers, plugins, clients, secrets, who, ca] = await Promise.all([
    api("GET", "/api/settings"), api("GET", "/api/settings/history?limit=100"), maybe("/api/status"), maybe("/api/workers?all=1", []), maybe("/api/plugins"), maybe("/api/clients"), maybe("/api/secrets"), maybe("/api/whoami"), maybe("/api/ca"),
  ]);
  // Only an owner's sign-in sees who else has access.
  const [backups, updates] = await Promise.all([maybe("/api/backups"), maybe("/api/updates")]);
  const access = await Promise.all(["logins", "pairing", "join-codes", "keys", "browsers"].map((p) => api("GET", `/api/${p}`)))
    .then(([logins, pairing, codes, keys, browsers]) => ({ logins: logins.requests, pairing: pairing.requests, codes: codes.codes, keys: keys.keys, browsers: browsers.browsers }))
    .catch(() => undefined);
  data = { settings, history: history.history, status, workers, plugins: plugins?.plugins ?? [], clients: clients?.clients ?? [], secrets: secrets?.secrets ?? [], who, ca, access, backups, updates };
}

// ---------- saving ----------
let toastTimer;
function toast(text, undoIds) {
  clearTimeout(toastTimer);
  $("#toast").replaceChildren(h("div", { class: "toast" }, h("span", {}, text), undoIds?.length && h("button", { type: "button", class: "link", onclick: () => undo(undoIds) }, "Undo")));
  toastTimer = setTimeout(() => $("#toast").replaceChildren(), undoIds?.length ? 10_000 : 6000);
}
/** Do something, then show what is true now; a refusal is said in the pool's own words. */
async function act(f) {
  try {
    await f();
  } catch (e) {
    toast(`Not saved. ${e.message.replace(/^[\w.]+: (?=[A-Z])/, "")}`);
  }
  await refresh();
}
/** A list or a group is saved whole: with what this page showed, so that a change made elsewhere isn't dropped. */
const whole = (value, item) => (value && typeof value === "object" ? { was: item?.value ?? null } : {});
const savePool = (key, value, text) => act(async () => {
  const r = await api("PUT", "/api/settings/coordinator", { key, value, ...whole(value, poolItem(key)) });
  toast(`Saved. ${text ?? `${POOL[key][0]}: ${POOL[key][1]?.(value) ?? "changed"}.`}${r.restart ? " Takes effect when the pool restarts." : ""}`, [r.id]);
});
const saveMachine = (w, key, value, text) => act(async () => {
  const r = await api("PUT", `/api/settings/workers/${encodeURIComponent(w.workerId)}`, { key, value, ...whole(value, w.items.find((i) => i.key === key)) });
  const later = r.status === "pending" ? ` Applies when ${w.workerId} is back online.` : w.items.find((i) => i.key === key)?.edit === "restart" ? ` Takes effect when Maison restarts on ${w.workerId}.` : "";
  toast(`Saved. ${text}${later}`, [r.id]);
});
const undo = (ids) => act(async () => {
  for (const id of ids) await api("POST", `/api/settings/history/${id}/undo`);
  toast("Change undone.");
});

// ---------- rows ----------
const row = (key, name, sub, control, o = {}) => ({ key, name, sub, control, ...o });
const drawRow = (r) =>
  r.form ??
  h("div", { class: `row${r.inside ? " in" : ""}`, "data-key": `row:${r.key}` }, h("div", { class: "grow" }, h("div", { class: "name" }, r.name), r.sub && h("div", { class: "sub" }, r.sub), r.below), r.control);
/** `acts`: it does something at once to the row it is on (keep.js). */
const button = (text, onclick, label, cls = "second", acts = false) => h("button", { type: "button", class: cls, "data-acts": acts, onclick, "aria-label": label, "data-key": `b:${label ?? text}` }, text);
const toggle = (key, label, value, save, o = {}) =>
  h("div", { class: "onoff" }, h("span", { "aria-hidden": "true" }, value ? "On" : "Off"),
    h("button", { type: "button", class: "switch", role: "switch", "aria-checked": String(!!value), "aria-label": label, disabled: o.disabled, title: o.title, "data-key": `s:${key}`, onclick: () => save(!value) }));
/** One of a few values. The value in effect is always among them, also when the file says something unusual. */
function pick(key, label, value, values, say, save) {
  const all = values.includes(value) ? values : [...values, value].sort((a, b) => a - b);
  return h("select", { "aria-label": label, "data-key": `p:${key}`, "data-value": String(value), onchange: (e) => save(all[e.currentTarget.selectedIndex]) }, all.map((v) => h("option", { value: String(v), selected: v === value }, say(v))));
}
const hourly = () => toggle("checkForUpdates", POOL.checkForUpdates[0], pool("checkForUpdates"), (yes) => savePool("checkForUpdates", yes));
const poolPick = (key, values) => pick(key, POOL[key][0], pool(key), values, POOL[key][1], (v) => savePool(key, v));
const poolRow = (key, sub, values) => row(key, POOL[key][0], sub, poolPick(key, values));
function poolText(key, sub, read = (t) => t) {
  const save = (e) => {
    const f = e.currentTarget;
    delete f.dataset.dirty;
    if (f.value.trim() && f.value.trim() !== String(pool(key))) void savePool(key, read(f.value.trim()));
  };
  return row(key, POOL[key][0], sub, h("input", { class: "text", value: String(pool(key)), "aria-label": POOL[key][0], "data-key": `t:${key}`, onchange: save }));
}

/** A form in a row's place: named fields, what they send, and a refusal under them. */
let open = "";
const problems = {};
const openForm = (key) => () => { open = key; delete problems[key]; draw(); main.querySelector("form input, form select")?.focus(); };
function form(key, fields, submit, saveText = "Save") {
  const send = async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const v = Object.fromEntries([...new FormData(f)].map(([k, x]) => [k, String(x).trim()]));
    try {
      await submit(v);
      if (open === key) open = "";
      delete problems[key];
    } catch (err) {
      problems[key] = err.message;
    }
    await refresh();
  };
  return h("form", { class: "row", "data-key": `f:${key}`, onsubmit: send },
    fields.map(([name, label, o = {}]) => h("label", { class: o.wide && "wide" }, label, o.options ? h("select", { name, "data-key": `f:${key}:${name}` }, o.options.map(([v, t]) => h("option", { value: v }, t))) : h("input", { class: "text", name, autocomplete: "off", "data-key": `f:${key}:${name}`, ...o }))),
    h("div", { class: "buttons" }, h("button", { class: "primary" }, saveText), open === key && button("Cancel", () => { open = ""; draw(); }, undefined, "link")),
    problems[key] && h("p", { class: "problem", role: "alert" }, problems[key]));
}
/** A second click within 5 s confirms what can't be undone. */
let armed = "";
function sure(key, text, label, f) {
  return button(armed === key ? "Click again to confirm" : text, () => {
    if (armed === key) { armed = ""; return void act(f); }
    armed = key;
    setTimeout(() => { if (armed === key) { armed = ""; draw(); } }, 5000);
    draw();
  }, label, "link");
}

// ---------- machines ----------
const kindOf = (os = "") => (/^(mac|darwin)/i.test(os) ? "Mac" : /^win/i.test(os) ? "Windows PC" : /^linux/i.test(os) ? "Linux computer" : "Computer");
function about(id) {
  const i = info(id);
  const gpu = i?.hardware?.gpus?.find((g) => g.discrete)?.model;
  const runs = i && data.status?.coordinator?.host === i.hostname ? " Runs the pool." : "";
  return `${i ? kindOf(i.os) : "Computer"}${gpu ? ` with ${gpu}` : ""}.${runs}`;
}
function takes(w) {
  if (!w.reported) return "Offline.";
  const mode = own(w, "placement"), n = own(w, "maxConcurrentJobs");
  const t = mode === "paused" ? "Paused." : `${mode === "any" ? "Any time" : "When asked"}, up to ${many(n, "job")} at once.`;
  return w.online ? t : `Offline. ${t}`;
}
function machineGroups(w) {
  const id = w.workerId, k = (x) => `${id}/${x}`, v = (x) => own(w, x);
  if (!w.reported) return [{ rows: [row(k("off"), "This machine is offline", "Settings are available when it's back online.")] }];
  const jobs = v("maxConcurrentJobs"), back = v("backOff") ?? {}, i = info(id), folder = w.folders;
  const setJobs = (n) => saveMachine(w, "maxConcurrentJobs", n, `${id} runs up to ${many(n, "job")} at once.`);
  const mpick = (key, sub, values) => row(k(key), MACHINE[key][0], sub, pick(k(key), MACHINE[key][0], v(key), values, MACHINE[key][1], (x) => saveMachine(w, key, x, `${MACHINE[key][0]}: ${MACHINE[key][1](x)}.`)));
  return [
    { rows: [
      row(k("mode"), "Run jobs", MODES[v("placement")][1], h("div", { class: "seg", role: "group", "aria-label": "Run jobs" }, Object.entries(MODES).map(([m, [t]]) =>
        h("button", { type: "button", "aria-pressed": String(v("placement") === m), "data-key": k(`mode-${m}`), onclick: () => v("placement") !== m && saveMachine(w, "placement", m, `${id}: ${t.toLowerCase()}.`) }, t)))),
      row(k("jobs"), "Jobs at the same time", "Running more at once can slow down your own work.", h("div", { class: "step" },
        h("button", { type: "button", class: "second", "aria-label": "One fewer", "data-key": k("less"), disabled: jobs < 2, onclick: () => setJobs(jobs - 1) }, "\u2212"),
        h("output", {}, String(jobs)),
        h("button", { type: "button", class: "second", "aria-label": "One more", "data-key": k("more"), onclick: () => setJobs(jobs + 1) }, "+"))),
      row(k("wait"), "Wait while the machine is in use", "Renders and encodes wait while the keyboard or mouse is in use. They always wait when other programs are busy.",
        toggle(k("wait"), "Wait while the machine is in use", back.inUseMin, (yes) => { const { inUseMin: _, ...rest } = back; return saveMachine(w, "backOff", yes ? { ...rest, inUseMin: 10 } : rest, `Wait while the machine is in use: ${onOff(yes)}.`); })),
    ] },
    { title: "Disk space", rows: [
      row(k("free"), i?.diskFreeMB != null ? `${size(i.diskFreeMB)} free` : "Files", folder && ["Maison's files: ", h("code", {}, folder.data), folder.work && folder.work !== folder.data ? [" and ", h("code", {}, folder.work)] : null, "."]),
      mpick("minDiskFreeMB", "The machine doesn't start new jobs below this limit.", [2048, 10240, 51200, 102400]),
      mpick("cacheMaxMB", "Caches speed up later builds. The oldest are deleted first.", [5120, 20480, 51200, 102400]),
      row(k("failed"), "Keep files of failed jobs", "Keeps the job's folder on the machine for debugging.", toggle(k("failed"), "Keep files of failed jobs", v("keepFailedJobDirs"), (yes) => saveMachine(w, "keepFailedJobDirs", yes, `Keep files of failed jobs: ${onOff(yes)}.`))),
    ] },
  ];
}

// ---------- the parts ----------
function trustRow() {
  const trusted = pool("sandbox.trustedRepos");
  const add = () => {
    const f = main.querySelector('[data-key="trust-add"]'), n = f.value.trim();
    delete f.dataset.dirty;
    f.value = "";
    if (n && !trusted.includes(n)) void savePool("sandbox.trustedRepos", [...trusted, n], `${n} is trusted.`);
  };
  return row("trusted", "Trusted projects", null, null, { inside: true, below: h("div", { class: "buttons" },
    trusted.map((n) => h("span", { class: "chip", "data-key": `trust:${n}` }, n, h("button", { type: "button", "aria-label": `Stop trusting ${n}`, onclick: () => savePool("sandbox.trustedRepos", trusted.filter((x) => x !== n), `${n} is no longer trusted.`) }, "\u00d7"))),
    h("input", { class: "text", placeholder: "Project name", "aria-label": "Add a trusted project", "data-key": "trust-add", size: "14", onkeydown: (e) => e.key === "Enter" && add() }), button("Add", add, "Add the project")) });
}
let showReady = false;
function readyRows() {
  const off = pool("disabledPlugins"), approved = pool("approvedPlugins"), all = data.plugins;
  const same = (a, r) => a.repo === r.repo && a.plugin === r.plugin;
  return [
    ...(data.settings.pluginRequests ?? []).map((r) => row(`ask:${r.repo}/${r.plugin}`, `${r.plugin} from ${r.repo}`, `${r.replaces ? "Changed since you approved it. " : ""}This job can run any program on your machines. Approve it only if you trust the project.`,
      button("Approve", () => savePool("approvedPlugins", [...approved.filter((a) => !same(a, r)), { repo: r.repo, plugin: r.plugin, hash: r.hash }], `${r.plugin} from ${r.repo} is approved.`), `Approve ${r.plugin} from ${r.repo}`))),
    row("ready", "Renders, encodes and more", `${all.filter((r) => !off.includes(r.name)).length} of ${all.length} on.`, button(showReady ? "Hide" : "Show", () => { showReady = !showReady; draw(); }, "Show the built-in jobs")),
    ...(showReady || query.trim() ? all.map((r) => {
      const [name, sub] = READY[r.name] ?? [r.name, r.description ?? ""];
      return row(`ready:${r.name}`, name, sub, toggle(`ready:${r.name}`, name, !off.includes(r.name), (yes) => savePool("disabledPlugins", yes ? off.filter((n) => n !== r.name) : [...off, r.name], `${name}: ${onOff(yes)}.`)), { inside: true });
    }) : []),
    ...approved.map((a) => row(`ok:${a.repo}/${a.plugin}`, a.plugin, `From ${a.repo}. Approved.`, button("Remove approval", () => savePool("approvedPlugins", approved.filter((x) => !same(x, a)), `${a.plugin} from ${a.repo} is no longer approved.`), `Remove approval of ${a.plugin} from ${a.repo}`, "link"))),
  ];
}
function secretRows() {
  const forWhat = (s) => list([...s.repos, ...s.plugins.map((r) => READY[r]?.[0] ?? r)]) || "no projects yet";
  return [
    ...data.secrets.map((s) => row(`secret:${s.name}`, s.name, `For ${forWhat(s)}${s.workers.length ? `, only on ${list(s.workers)}` : ""}. Saved ${when(s.updatedAt)}.`, sure(`secret:${s.name}`, "Remove", `Remove ${s.name}`, async () => { await api("DELETE", `/api/secrets/${encodeURIComponent(s.name)}`); toast(`${s.name} removed.`); }))),
    open === "secret"
      ? { key: "secret", name: "Add a password or key", form: form("secret", [["name", "Name", { required: true, pattern: "[A-Za-z_][A-Za-z0-9_]{0,63}", title: "Letters, digits and _, such as NUGET_KEY", placeholder: "NUGET_KEY" }], ["value", "Password or key", { type: "password", required: true }], ["repos", "Projects that may use it", { placeholder: "my-app, my-game" }], ["plugins", "Built-in jobs that may use it"], ["workers", "Only on these machines", { placeholder: "any" }]], async (v) => {
        await api("PUT", `/api/secrets/${encodeURIComponent(v.name)}`, { value: v.value, repos: names(v.repos), plugins: names(v.plugins), workers: names(v.workers) });
        toast(`${v.name} added.`);
      }) }
      : row("secret", "Add a password or key", "Jobs can use it, and it's hidden in their output.", button("Add", openForm("secret"), "Add a password or key")),
  ];
}
function aiGroups() {
  const m = pool("models"), servers = data.status?.models?.servers ?? [], used = servers.filter((s) => s.exposed), owners = [...new Set(used.map((s) => s.owner))];
  const name = (s) => `${ENGINES[s.engine] ?? s.engine} on ${s.owner}`;
  const setIn = (key, s, yes, text) => savePool("models", { ...m, [key]: [...(m[key] ?? []).filter((x) => x !== s.key), ...(yes ? [s.key] : [])] }, text);
  const what = (s) => {
    const loaded = s.models.filter((x) => x.loaded).map((x) => x.id), n = s.models.length;
    if (!s.online) return `Not running${s.problem ? `: ${s.problem}` : ""}.`;
    return `${n ? `${many(n, "model")}: ${list(s.models.slice(0, 3).map((x) => x.id))}${n > 3 ? " and more" : ""}.` : "No models."} ${loaded.length ? `Loaded: ${list(loaded)}.` : "None loaded."}`;
  };
  return [
    { title: "Model servers", rows: [
      ...servers.flatMap((s) => {
        const added = s.exposedBy === "endpoint", byFile = s.exposed && !added && !(m.expose ?? []).includes(s.key);
        return [
          row(`ai:${s.key}`, name(s), what(s) + (byFile ? " Turned on in a settings file." : ""), added
            ? button("Remove", () => savePool("models", { ...m, endpoints: (m.endpoints ?? []).filter((e) => e.name !== s.owner) }, `${name(s)} removed.`), `Remove ${name(s)}`, "link")
            : toggle(`ai:${s.key}`, `Use ${name(s)}`, s.exposed, (yes) => setIn("expose", s, yes, `Use ${name(s)}: ${onOff(yes)}.`), { disabled: byFile })),
          s.exposed && row(`load:${s.key}`, "Load models when needed", "Uses the machine's memory. The first answer can take minutes.", toggle(`load:${s.key}`, `Load models on ${s.owner} when needed`, s.allowLoading, (yes) => setIn("allowLoading", s, yes, `Load models when needed: ${onOff(yes)}.`)), { inside: true }),
        ];
      }),
      open === "server"
        ? { key: "server", name: "Add a model server", form: form("server", [["name", "Name", { required: true, placeholder: "nas" }], ["url", "Address", { required: true, placeholder: "nas.local:11434/v1" }], ["key", "Key (optional)", { type: "password" }]], async (v) => {
          const r = await api("PUT", "/api/settings/coordinator", { key: "models", value: { ...m, endpoints: [...(m.endpoints ?? []), { name: v.name, url: v.url.includes("://") ? v.url : `http:${"//"}${v.url}`, ...(v.key ? { apiKey: v.key } : {}) }] } });
          toast(`Saved. ${v.name} added.`, [r.id]);
        }) }
        : row("server", "Add a model server", servers.length ? "For a server that isn't listed." : "No model servers found. Add one by its address.", button("Add", openForm("server"), "Add a model server")),
    ] },
    { title: "Uses", rows: [
      row("aiSummaries", "Explain failed jobs", used.length ? "Adds a short summary of the cause to failed jobs." : "Turn on a model server first.", toggle("aiSummaries", "Explain failed jobs", pool("aiSummaries"), (yes) => savePool("aiSummaries", yes), { disabled: !used.length && !pool("aiSummaries") })),
      owners.length > 1 && row("aiFirst", "Preferred machine for explanations", "The others are used when it's unavailable.", h("select", { "aria-label": "Preferred machine for explanations", "data-key": "p:aiFirst", "data-value": pool("aiSummaryWorkers")[0] ?? owners[0], onchange: (e) => { const o = e.currentTarget.value; void savePool("aiSummaryWorkers", [o, ...owners.filter((x) => x !== o)]); } }, owners.map((o) => h("option", { value: o, selected: o === (pool("aiSummaryWorkers")[0] ?? owners[0]) }, o)))),
    ] },
  ];
}

const MAY = [["submit,read", "Run jobs and read results"], ["read", "Read results only"], ["submit,read,models", "Run jobs and use local AI"], ["models", "Use local AI only"], ["settings,read", "Change settings"], ["owner", "Full access"]];
const mayText = (scopes) => {
  if (scopes.includes("owner")) return "Full access.";
  const w = { submit: "run jobs", read: "read results", models: "use local AI", settings: "change settings", worker: "run the pool's jobs", helper: "report on its machine" };
  return `Can ${list(scopes.map((s) => w[s] ?? s))}.`;
};
let made; // a key or a join code just made: shown once
const loginHint = new URLSearchParams(location.hash.slice(1)).get("login");
function accessGroups() {
  const a = data.access;
  if (!a) return [{ rows: [row("owner", "Owner access required", "Sign in as the owner to see and change who can use the pool.")] }];
  const waiting = (r) => r.state === "waiting", live = a.keys.filter((k) => !k.revokedAt);
  const isMachine = (k) => k.scopes.every((s) => s === "worker" || s === "helper");
  const keyRow = (k) => row(`key:${k.id}`, k.name, `${mayText(k.scopes)} ${k.lastUsedAt ? `Used ${when(k.lastUsedAt)}` : "Never used"}.`, sure(`key:${k.id}`, "Remove", `Remove ${k.name}`, async () => { await api("DELETE", `/api/keys/${encodeURIComponent(k.id)}`); toast(`${k.name} removed.`); }));
  const logins = a.logins.filter(waiting).sort((x, y) => (y.code === loginHint) - (x.code === loginHint)), old = a.pairing.filter((r) => waiting(r) && !r.code);
  const may = (id) => main.querySelector(`[data-key="may:${id}"]`)?.value ?? "submit,read";
  const copy = (text) => button("Copy", () => navigator.clipboard?.writeText(text).then(() => toast("Copied."), () => toast("Couldn't copy. Select the text and copy it instead.")));
  return [
    (logins.length > 0 || old.length > 0) && { title: "Waiting for approval", rows: [
      ...logins.map((r) => row(`login:${r.id}`, `${r.name} wants to use the pool`, [`From ${host(r.address)}. Approve only if its screen shows `, h("b", {}, r.code), "."], h("div", { class: "buttons" },
        h("select", { "aria-label": `What ${r.name} may do`, "data-key": `may:${r.id}` }, MAY.map(([v, t]) => h("option", { value: v }, t))),
        button("Deny", () => act(() => api("DELETE", `/api/logins/${encodeURIComponent(r.id)}`)), `Deny ${r.name}`, "link", true),
        button("Approve", () => act(async () => { await api("POST", `/api/logins/${encodeURIComponent(r.id)}/approve`, { scopes: may(r.id) }); toast(`${r.name} approved.`); }), `Approve ${r.name}`, "primary", true)))),
      ...old.map((r) => row(`pair:${r.id}`, `${r.workerId} wants to join (older version of Maison)`, [`From ${host(r.address)}. Approve only if its log shows `, h("code", {}, r.fingerprint), "."], h("div", { class: "buttons" },
        button("Deny", () => act(() => api("DELETE", `/api/pairing/${encodeURIComponent(r.id)}`)), `Deny ${r.workerId}`, "link", true),
        button("Approve", () => act(async () => { await api("POST", `/api/pairing/${encodeURIComponent(r.id)}/approve`, {}); toast(`${r.workerId} approved.`); }), `Approve ${r.workerId}`, "primary", true)))),
    ] },
    { title: "Apps and keys", rows: [
      ...live.filter((k) => !isMachine(k)).map(keyRow),
      made?.what === "key" && row("made", `Key for ${made.name}`, "Copy it now. It won't be shown again.", copy(made.text), { below: h("code", {}, made.text) }),
      open === "key"
        ? { key: "newkey", name: "Create a key", form: form("key", [["name", "Name", { required: true, placeholder: "phone" }], ["scopes", "Access", { options: MAY }]], async (v) => { const r = await api("POST", "/api/keys", { name: v.name, scopes: v.scopes }); made = { what: "key", name: v.name, text: r.key }; }, "Create key") }
        : row("newkey", "Connect another app", "For AI apps, open Maison on that computer. For anything else, create a key.", button("Create a key", openForm("key"))),
    ] },
    { title: "Browsers", rows: [
      ...a.browsers.map((b) => row(`browser:${b.id}`, b.current ? "This browser" : `${b.browser} at ${host(b.address)}`, `${b.current ? `${b.browser}. ` : ""}Signed in ${when(b.at)}, as ${b.as}. Used ${when(b.seenAt)}.`, button("Sign out", () => (b.current ? signOut() : act(async () => { await api("DELETE", `/api/browsers/${encodeURIComponent(b.id)}`); toast(`${b.browser} signed out.`); })), b.current ? undefined : `Sign out ${b.browser} at ${host(b.address)}`, "link"))),
      poolRow("sessionHours", "", [24, 168, 720, 2160]),
    ] },
    { title: "Machines", rows: [
      ...live.filter(isMachine).map(keyRow),
      ...a.codes.filter((c) => c.state === "active").map((c) => row(`code:${c.id}`, "Join code", `Valid for ${many(c.usesLeft, "more machine")}, until ${new Date(c.expiresAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}.`, button("Cancel", () => act(() => api("DELETE", `/api/join-codes/${encodeURIComponent(c.id)}`)), `Cancel join code ${c.id}`, "link"))),
      made?.what === "code" && row("made", "Join code", "Enter it in Maison's setup on the new machine. It won't be shown again.", copy(made.text), { below: h("div", { class: "code" }, made.text) }),
      open === "code"
        ? { key: "newcode", name: "Add a machine with a code", form: form("code", [["uses", "Machines", { options: [["1", "1"], ["5", "5"], ["20", "20"]] }], ["mins", "Valid for", { options: [["60", "1 hour"], ["1440", "1 day"], ["10080", "7 days"]] }]], async (v) => { const r = await api("POST", "/api/join-codes", { uses: Number(v.uses), expiresMin: Number(v.mins) }); made = { what: "code", text: r.code }; }, "Create code") }
        : row("newcode", "Add a machine with a code", "Adds a machine without approving it on the dashboard.", button("Create a code", openForm("code"))),
      data.ca?.pin && row("pin", "Pool fingerprint", "Compare it with the one that a new machine shows when it joins.", null, { below: h("code", {}, data.ca.pin) }),
    ] },
    data.clients.length > 0 && { title: "Recent activity", rows: data.clients.map((c) => row(`client:${c.name}:${c.key}:${c.via}`, `${c.name}${c.version ? ` ${c.version}` : ""}`, `${c.key ? `With the key ${c.key}` : "Without a key"}, ${when(c.lastSeen)}.${c.profile ? ` Profile: ${c.profile}.` : ""}`)) },
  ];
}
async function signOut() {
  leaving = true;
  try {
    await fetch("/api/session", { method: "DELETE" });
    location.assign("/signin#out=1");
  } catch {
    leaving = false;
    toast("Can't reach the pool, so this browser is still signed in.");
  }
}

function changeRow(c) {
  const secret = c.target === "secrets", id = c.target.startsWith("worker:") ? c.target.slice(7) : "";
  const known = secret ? undefined : (id ? MACHINE : POOL)[c.key];
  const say = (v) => { try { return v === undefined || v === null ? (known?.[1] && known[2] !== "" ? known[1](known[2]) : "the default") : known?.[1] ? known[1](v) : undefined; } catch { return undefined; } };
  const now = say(c.new), was = say(c.old);
  const name = secret ? `${c.key}: ${c.new == null ? "removed" : "saved"}` : `${id ? `${id}: ` : ""}${known?.[0] ?? c.key}`;
  const failed = c.status === "failed", waiting = c.status === "pending";
  return row(`change:${c.id}`, name, [now !== undefined && was !== undefined && !secret ? `From ${was} to ${now}. ` : "", failed ? `Failed${c.note ? `: ${c.note}` : ""}. ` : waiting ? "Waiting for the machine. " : "", c.origin === "file" ? `Changed in the settings file ${when(c.at)}.` : `By ${c.by}, ${when(c.at)}.`],
    secret || failed || c.origin === "file" ? null : button("Undo", () => undo([c.id]), `Undo: ${name}, ${when(c.at)}`));
}

/** The nightly backup: a form until it is set up, then how the last one went and what can be changed. */
const HOURS = ["00:30", "01:30", "02:30", "03:30", "04:30", "05:30", "06:30", "12:30", "19:30", "22:30"];
const clockOf = (at) => new Date(new Date().setHours(...at.split(":").map(Number))).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function backupGroups() {
  const b = data.backups;
  if (!b) return [{ rows: [row("nobackup", "Backups aren't available", "Sign in as the owner to see them. A pool without a data folder has no backups.")] }];
  const host = data.status?.coordinator?.host ?? "the computer that runs your pool";
  const save = (v, text) => act(async () => { await api("PUT", "/api/backups", v); toast(text); });
  const twice = (v) => { if (v.passphrase !== v.again) throw new Error("The passphrases don't match."); return v.passphrase; };
  const secret = [["passphrase", "Passphrase", { type: "password", required: true, minlength: String(b.minPassphrase), autocomplete: "new-password" }], ["again", "Confirm passphrase", { type: "password", required: true, autocomplete: "new-password" }]];
  const keepIt = `Store the passphrase somewhere other than ${host}. Backups can't be opened without it, and Maison can't recover it.`;
  if (!b.ready)
    return [{ rows: [
      row("about", "What's included", "Settings, keys, jobs with their logs, and the projects you sent. Files made by jobs aren't included."),
      row("safe", "Passphrase", `At least ${b.minPassphrase} characters. ${keepIt}`),
      { key: "setup", name: "Turn on nightly backups", sub: "folder passphrase", form: form("backup", [["folder", `Folder on ${host}`, { required: true, value: b.folder, wide: true }], ...secret], async (v) => {
        await api("PUT", "/api/backups", { folder: v.folder, passphrase: twice(v) });
        toast("Nightly backups are on. The first one is running.");
      }, "Turn on") },
    ] }];
  const l = b.last, mb = (n) => (n < 1e9 ? `${Math.max(1, Math.round(n / 1e6))} MB` : `${(n / 1e9).toFixed(1)} GB`);
  const how = b.runningSince ? "Running." : !l ? "None yet." : l.ok ? `${cap(when(l.at))}, ${mb(l.bytes)}. Verified.` : null;
  const change = (key, name, sub, fields, submit) => (open === key ? { key, name, form: form(key, fields, submit) } : row(key, name, sub, button("Change", openForm(key), `Change the ${name.toLowerCase()}`)));
  return [{ rows: [
    row("backup-on", "Back up every night", b.on ? "" : "Off. Existing backups are kept.", toggle("backup-on", "Back up every night", b.on, (yes) => save({ on: yes }, yes ? "Nightly backups are on." : "Nightly backups are off."))),
    row("backup-last", "Last backup", how ?? [h("span", { class: "problem" }, `Failed ${when(l.at)}. ${l.error}`), b.on ? " Retries every hour." : "", b.lastOk ? ` Last successful backup: ${when(b.lastOk.at)}.` : ""],
      h("button", { type: "button", class: "second", disabled: !!b.runningSince, "data-key": "b:backup-now", onclick: () => act(async () => { await api("POST", "/api/backups/run"); toast("Backup started."); }) }, "Back up now")),
  ] }, { title: "Options", rows: [
    change("backup-folder", "Folder", [h("code", {}, b.folder), b.sameDisk ? " This is the same disk as the pool. A folder on another disk or computer is safer." : ""], [["folder", `Folder on ${host}`, { required: true, value: b.folder }]], async (v) => { await api("PUT", "/api/backups", { folder: v.folder }); toast("Saved. A backup to the new folder has started."); }),
    row("backup-at", "Time", `If ${host} is off, the backup runs when it starts.`, pick("backup-at", "Time", b.at, HOURS, clockOf, (at) => save({ at }, `Saved. Backups run at ${clockOf(at)}.`))),
    row("backup-keep", "Keep", "Older ones are deleted.", pick("backup-keep", "Keep", b.keep, [3, 7, 14, 30], (n) => `${n} backups`, (keep) => save({ keep }, `Saved. Keeps the last ${keep} backups.`))),
    change("backup-pass", "Passphrase", "A new passphrase applies to new backups. Existing backups keep the old one.", secret, async (v) => { await api("PUT", "/api/backups", { passphrase: twice(v) }); toast("Saved. A backup with the new passphrase has started."); }),
    row("backup-restore", "Restore from a backup", ["Install Maison on the new computer. Before you set it up, run ", h("code", {}, "maison coordinator restore"), " with the latest file from this folder. You need the passphrase."]),
  ] }];
}

// ---------- updates ----------
let away = false;
const updatesBody = () => updatesPage(data.updates, {
  button, when, away, redraw: () => draw(), say: toast,
  hourly,
  send: async (body) => {
    let did;
    try {
      did = data.updates = await api("POST", "/api/updates", body);
    } catch (e) {
      toast(e instanceof TypeError ? "Can't reach the pool. Try again in a moment." : e.message);
    }
    const on = document.activeElement?.closest("main");
    draw();
    // The button that was pressed is gone: the heading says what happens now.
    if (on && !document.activeElement?.closest("main")) $("main h2").focus({ preventScroll: true });
    setTimeout(() => void follow(), 1000);
    return did;
  },
});
/** While machines update, their steps are asked for more often than the rest of the settings. */
let following = false;
async function follow() {
  if (following) return;
  following = true;
  while (part === "updates" && (data.updates?.phase === "running" || data.updates?.machines.some((m) => m.extras?.restarting))) {
    if (!document.hidden) {
      const had = data.updates;
      try {
        data.updates = await api("GET", "/api/updates");
        away = false;
        // The pool has another version now, and so has this page.
        if (data.updates.own !== had.own) return void location.reload();
        if (had.phase === "running" && data.updates.phase !== "running" && had.back) toast(data.updates.phase === "failed" ? "Rollback failed." : `Rolled back to ${had.to}.`);
      } catch {
        away = true;
      }
      draw();
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  following = false;
}

const PARTS = {
  machines: { nav: "Machines", title: "Machines", lead: "Choose when each machine runs jobs, and how many.", groups: () => [{ rows: [
    ...data.settings.workers.map((w) => row(`machine:${w.workerId}`, w.workerId, `${about(w.workerId)} ${takes(w)}`, button("Change", () => go("machines", w.workerId), `Change ${w.workerId}`))),
    row("addmachine", "Add a machine", "Install Maison on it, then approve it on the dashboard."),
  ] }] },
  jobs: { nav: "Jobs", title: "Jobs", lead: "Settings for all jobs in the pool.", groups: () => {
    const boxed = pool("sandbox.untrustedRepos") === "sandbox", win = onWindows();
    return [
      { rows: [
        poolRow("defaultTimeoutSec", "Stops jobs that hang. A job can request a longer limit.", [600, 1800, 3600, 10800, 43200]),
        poolRow("retentionDays", "", [7, 14, 30, 90]),
        poolRow("artifactRetentionDays", "Such as builds and renders.", [1, 7, 14, 30]),
      ] },
      { title: "Safety", rows: [
        row("sandbox", "Run new projects in a sandbox", boxed ? `Jobs from projects you haven't trusted are isolated from the rest of the machine.${win.length ? ` Not available on Windows, so these jobs don't run on ${list(win)}.` : ""}` : "Jobs from all projects run with normal access to the machine.", toggle("sandbox", "Run new projects in a sandbox", boxed, (yes) => savePool("sandbox.untrustedRepos", yes ? "sandbox" : "off"))),
        boxed && trustRow(),
      ] },
      { title: "Passwords and keys for jobs", rows: secretRows() },
      { title: "Built-in jobs", rows: readyRows() },
    ];
  } },
  ai: { nav: "Local AI", title: "Local AI", lead: "Use AI models that run on your own machines.", groups: aiGroups },
  access: { nav: "Access", title: "Access", lead: "Apps, browsers and machines that can use the pool.", groups: accessGroups },
  backups: { nav: "Backups", title: "Backups", lead: "Encrypted nightly backups of the pool.", groups: backupGroups },
  updates: { nav: "Updates", title: "Updates", groups: () => [{ rows: [row("updates", "Update your machines", data.updates ? `Current version: ${data.updates.own}.` : "", button("Open", () => go("updates"), "Open Updates")), data.updates?.check && row("checkForUpdates", POOL.checkForUpdates[0], "Nothing is downloaded or installed until you choose to update.", hourly())] }], body: updatesBody },
  advanced: { nav: "Advanced", title: "Advanced", lead: "Limits, network and the settings file.", groups: () => [
    { title: "Limits", rows: [
      poolRow("maxBundleMB", "", [512, 2048, 10240]),
      poolRow("artifactMaxMB", "", [100, 500, 2048, 10240]),
      poolRow("artifactMinFreeMB", "The pool doesn't store new job files below this limit.", [2048, 10240, 51200]),
      poolRow("pinnedOfflineGraceSec", "For jobs sent to a machine by name while it's offline.", [60, 600, 3600, 43200]),
    ] },
    { title: "Network", rows: [
      row("mdns", POOL.mdns[0], "Setup on new machines finds the pool on your network.", toggle("mdns", POOL.mdns[0], pool("mdns"), (yes) => savePool("mdns", yes))),
      poolText("publicUrl", "The address other machines use to reach the pool."),
      poolText("port", "", Number),
    ] },
    { title: "Settings file", rows: [row("file", "Other settings", ["Edit this file on the machine that runs the pool: ", h("code", {}, data.settings.coordinator.file), ". Changes apply within a few seconds."])] },
  ] },
  changes: { nav: "Recent changes", title: "Recent changes", lead: "Newest first.", groups: () => [{ rows: data.history.length ? data.history.map(changeRow) : [row("none", "No changes yet", "")] }] },
};
/** The page's parts under their old names, so links and bookmarks keep working. */
const OLD = { pool: "jobs", models: "ai", plugins: "jobs", secrets: "jobs", clients: "access", history: "changes" };

// ---------- where we are ----------
let part = "machines", machine = "", query = "";
function readAddress() {
  const [a] = location.hash.slice(1).split("&"), at = a.startsWith("machine-") ? "machines" : OLD[a] ?? a;
  part = PARTS[at] ? at : location.pathname === "/access" ? "access" : "machines";
  machine = a.startsWith("machine-") ? decodeURIComponent(a.slice(8)) : "";
}
function go(p, id = "") {
  query = $("#find").value = "";
  open = "";
  closeUpdates();
  made = undefined;
  $("#toast").replaceChildren();
  history.pushState(null, "", `/settings#${id ? `machine-${encodeURIComponent(id)}` : p}`);
  readAddress();
  draw(true);
}
function found() {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean), out = [];
  const textOf = (x) => (Array.isArray(x) ? x.map(textOf).join("") : x instanceof Node ? x.textContent : x ?? "");
  const hits = (groups, more) => groups.filter(Boolean).flatMap((g) => g.rows.filter((r) => r && words.every((w) => `${r.name} ${textOf(r.sub)} ${g.title ?? ""} ${more}`.toLowerCase().includes(w))));
  for (const [k, p] of Object.entries(PARTS)) if (k !== "changes") out.push({ title: p.title, rows: hits(p.groups(), "") });
  for (const w of data.settings.workers) if (w.reported) out.push({ title: w.workerId, rows: hits(machineGroups(w), w.workerId) });
  return out.filter((g) => g.rows.length);
}
const drawGroups = (gs) => gs.filter(Boolean).flatMap((g, i) => [g.title && h("h3", { "data-key": `h:${g.title}` }, g.title), h("div", { class: "sheet", "data-key": `g:${g.title ?? i}` }, g.rows.filter(Boolean).map(drawRow))]);
const title = (t) => h("h2", { tabindex: "-1" }, t);
function draw(moved) {
  if (!data.settings) return;
  const p = PARTS[part], w = part === "machines" && machine ? machineOf(machine) : undefined, q = query.trim();
  let kids;
  if (q) {
    const f = found();
    kids = [title(f.length ? "Search results" : "No results"), ...(f.length ? drawGroups(f) : [h("p", { class: "lead" }, `No settings match "${q}".`)])];
  } else if (w) kids = [button("All machines", () => go("machines"), undefined, "link back"), title(w.workerId), h("p", { class: "lead" }, about(w.workerId)), ...drawGroups(machineGroups(w))];
  else if (p.body) kids = p.body();
  else kids = [title(p.title), h("p", { class: "lead" }, p.lead), ...drawGroups(p.groups())];
  // Another part starts afresh; the same one keeps focus, open fields and a selection.
  if (moved) main.replaceChildren();
  // These save as they change, so they show what the pool has: after an undo or a refusal too.
  for (const f of main.querySelectorAll('[data-key^="t:"]')) if (f !== document.activeElement) delete f.dataset.dirty;
  patch(main, kids);
  for (const f of main.querySelectorAll("select[data-value]")) f.value = f.dataset.value;
  for (const a of document.querySelectorAll(".side a")) {
    if (!q && a.hash === `#${part}`) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  document.title = `${q ? "Settings" : w ? w.workerId : p.title}: Maison`;
  if (moved === true) {
    $("main h2").focus({ preventScroll: true });
    scrollTo(0, 0);
  }
}
async function refresh() {
  try {
    await load();
    draw();
    void follow();
  } catch (e) {
    if (data.settings) return;
    patch(main, [title(e.status === 403 ? "Owner access required" : "Can't reach the pool"), h("p", { class: "lead" }, e.status === 403 ? "Only the pool's owner can change settings. To continue, choose Sign in as the owner above." : "Check that it's running. Retrying.")]);
  }
}
async function poll() {
  if (!document.hidden) await refresh();
  setTimeout(poll, POLL_MS);
}

$(".side").append(...Object.entries(PARTS).map(([k, p]) => h("a", { href: `#${k}`, onclick: (e) => { if (e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); go(k); } }, p.nav)));
$("#find").oninput = (e) => { query = e.target.value; draw(); };
for (const t of ["hashchange", "popstate"]) addEventListener(t, () => { readAddress(); draw(true); });
readAddress();
void pollAsking();
await poll();
