// Sessions: start an AI agent on one of the machines, answer what it asks, follow it and see what it changed. Without
// a query it is the list; ?id=ms-... is a session started here, and ?m=MACHINE&a=AGENT&id=ID one its user opened on
// their own machine, which this page only reads. Everything an agent or a machine sends is set as text, never markup.
import { h, patch, store } from "./keep.js";
import { inline, toast } from "./page.js";
import { NAMES, VERBS, asks, base, blocks, cantStart, filesOf, many, noteOf, stateOf, step, summary, whyEnded } from "./session-words.js";
import { initTheme } from "./theme.js";
import { pollAsking } from "./waiting.js";
initTheme();

const $ = (s) => document.querySelector(s);
const main = $("main");
const q = new URLSearchParams(location.search);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, body) {
  const r = await fetch(p, { method, cache: "no-store", ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }).catch(() => {
    throw Object.assign(new Error("Can't reach the pool. Retrying."), { away: true });
  });
  if (r.status === 401) {
    location.assign(`/signin#next=${encodeURIComponent(location.pathname + location.search)}`);
    return new Promise(() => {});
  }
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(b.error ?? `The pool returned an error (${r.status}).`), { status: r.status });
  return b;
}
/** What is wrong with the page as a whole (the pool doesn't answer); "" when nothing is. */
function trouble(text = "") {
  $("#trouble").hidden = !text;
  $("#trouble").textContent = text;
}
/** Allowing what an agent asks is the owner's (a person decides); another key may only say no. */
let mayAllow = true;
fetch("/api/whoami", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : undefined)).then((w) => {
  if (w && !w.scopes?.includes("owner")) mayAllow = false;
  draw();
}, () => {});

function when(t) {
  const min = Math.floor((Date.now() - t) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${many(min, "minute")} ago`;
  const d = new Date(t);
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 86_400_000);
  const day = days === 0 ? "today" : days === 1 ? "yesterday" : days < 7 ? d.toLocaleDateString([], { weekday: "long" }) : d.toLocaleDateString([], { day: "numeric", month: "long" });
  return `${day} at ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}
const upper = (t) => t[0].toUpperCase() + t.slice(1);
const heading = (t) => (t.length > 90 ? `${t.slice(0, 90).replace(/\s+\S*$/, "")}\u2026` : t);
const where = (s) => `${NAMES[s.agent] ?? s.agent} in ${s.repo ?? "a project"} on ${s.machine}`;
const ENDED = ["stopped", "failed"];

// ---------- what an agent asks ----------
/** Answers on their way, and what went wrong with one: approval id -> "sending" or a message. */
const answers = new Map();
async function answer(session, id, allow, what) {
  answers.set(id, "sending");
  draw();
  try {
    await api("POST", `/api/msessions/${session}/approve`, { approvalId: id, allow });
    toast(`${allow ? "Allowed" : "Not allowed"}: ${what}`);
  } catch (e) {
    answers.set(id, e.message);
    draw();
  }
  again();
}
function askCard(s, a, inside) {
  const v = asks(s.agent, a.text ?? a.title, a.detail, s.cwd);
  const left = Math.max(0, a.timeoutAt - Date.now());
  const time = left > 90_000 ? `${Math.round(left / 60_000)} minutes` : `${Math.ceil(left / 5000) * 5} seconds`;
  const state = answers.get(a.id);
  const sending = state === "sending";
  const what = `${heading((v.code || v.title).split("\n")[0])}, on ${s.machine}.`;
  return h("div", { class: "ask", role: "group", "aria-label": v.title, "data-key": `ask:${a.id}` },
    h(inside ? "h3" : "h2", {}, v.title),
    v.code && h("pre", { class: "cmd", tabindex: "0" }, v.code),
    v.cut && h("p", {}, h("strong", {}, "Only the beginning is shown."), " The full text is too long to display."),
    v.note && h("p", {}, v.note),
    h("p", {}, `${inside ? "" : `${heading(s.title)}, in ${s.repo ?? "a project"} on ${s.machine}. `}Denied automatically after ${time}.`),
    !mayAllow && h("p", {}, "Only the pool's owner can allow this."),
    state && !sending && h("p", { class: "problem", role: "alert" }, state),
    h("div", { class: "answers" },
      h("button", { type: "button", class: "yes", "data-acts": true, disabled: sending || !mayAllow, onclick: () => answer(s.id, a.id, true, what) }, "Allow"),
      h("button", { type: "button", "data-acts": true, disabled: sending, onclick: () => answer(s.id, a.id, false, what) }, "Don't allow"),
      !inside && h("a", { href: `/sessions?id=${s.id}` }, "Open the session")));
}

// ---------- the list, and starting one ----------
let mine;
let shared = { sessions: [], helpers: [] };
/** The start form: what is chosen in it. `settled`: the place its agent was chosen for. `guess`: the page chose the place. */
const form = { settled: "", guess: false, text: "", place: store.get("maison-project") ?? "", folder: "", agent: store.get("maison-agent") ?? "", limits: undefined, busy: false, checking: false, error: "" };
let shown = 10;
let find = "";

const placeOf = (machine, path) => `${machine}\n${path}`;
/** Every project to start in, by machine: repositories the helpers found, and "another folder" on each. */
function places() {
  return mine.folders.map((f) => {
    const names = f.projects.map(base);
    return {
      machine: f.machine,
      folders: f.folders,
      projects: f.projects.map((p, i) => ({ path: p, value: placeOf(f.machine, p), name: names.filter((n) => n === names[i]).length > 1 ? `${names[i]} (${p})` : names[i] })).sort((a, b) => a.name.localeCompare(b.name)),
    };
  });
}
const able = (agent, machine) => mine.options.find((o) => o.agent === agent)?.machines.some((m) => m.machine === machine);

async function start(e) {
  e.preventDefault();
  if (form.busy) return;
  const [machine, path] = form.place.split("\n");
  Object.assign(form, { busy: true, error: "" });
  draw();
  try {
    const budget = Object.fromEntries(Object.entries(form.limits ?? {}).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)]));
    const r = await api("POST", "/api/msessions", { agent: form.agent, machine, path: path || form.folder.trim(), prompt: form.text, ...(Object.keys(budget).length ? { budget } : {}) });
    store.set("maison-project", form.place);
    store.set("maison-agent", form.agent);
    location.assign(`/sessions?id=${r.session.id}`);
  } catch (err) {
    Object.assign(form, { busy: false, error: err.message });
    draw();
  }
}
async function checkAgain() {
  Object.assign(form, { checking: true, error: "" });
  draw();
  try {
    Object.assign(mine, await api("POST", "/api/msessions/check"));
  } catch (e) {
    form.error = e.message;
  }
  form.checking = false;
  draw();
}

function starter() {
  const all = places();
  const values = all.flatMap((p) => [...p.projects.map((x) => x.value), placeOf(p.machine, "")]);
  // Once shown, the choice stays: a machine can be away for a moment, and the task isn't for another project.
  if (!form.settled && !values.includes(form.place)) {
    const ready = all.filter((p) => Object.keys(NAMES).some((a) => able(a, p.machine)));
    const first = ready.find((p) => p.projects.length) ?? ready[0] ?? all[0];
    form.place = first.projects[0]?.value ?? placeOf(first.machine, "");
    form.guess = true;
  }
  // Its projects are listed a moment after the machine.
  const listed = form.guess && !form.folder && all.find((p) => placeOf(p.machine, "") === form.place)?.projects[0];
  if (listed) form.place = listed.value;
  const [machine, path] = form.place.split("\n");
  const here = all.find((p) => p.machine === machine);
  const away = !values.includes(form.place) && `${path ? base(path) : "A folder"} on ${machine}`;
  if (form.settled !== form.place) {
    if (!able(form.agent, machine)) form.agent = Object.keys(NAMES).find((a) => able(a, machine)) ?? form.agent;
    if (able(form.agent, machine)) form.settled = form.place;
  }
  const agent = !away && able(form.agent, machine) && form.agent;
  const whys = new Map();
  for (const a of Object.keys(NAMES)) {
    const why = !able(a, machine) && mine.options.find((o) => o.agent === a)?.notes.find((n) => n.machine === machine)?.why;
    if (why) { const c = cantStart(a, machine, why); whys.set(c.text, c); }
  }
  const b = mine.budget ?? {};
  const limits = [b.turns && many(b.turns, "turn"), b.minutes && many(b.minutes, "minute"), b.costUsd && `$${b.costUsd}`].filter(Boolean);
  const limit = (k, name, hint) => h("label", {}, name, h("input", { class: "text", type: "number", min: k === "costUsd" ? "0.01" : "1", step: k === "costUsd" ? "0.01" : "1", value: form.limits[k] ?? "", placeholder: hint, "data-key": `limit:${k}`, oninput: (e) => (form.limits[k] = e.target.value) }));
  const open = mine.folders.filter((f) => mine.options.some((o) => o.machines.some((m) => m.machine === f.machine && m.withoutAuth))).map((f) => f.machine);
  return h("section", { "data-key": "start" },
    h("h2", {}, "Start a session"),
    h("p", { class: "lead" }, "Run an AI agent on one of your machines."),
    h("form", { class: "sheet new", onsubmit: start },
      h("label", {}, "Task", h("textarea", { rows: "3", required: true, "data-key": "text", placeholder: "Fix the failing import test, and tell me what was wrong", oninput: (e) => (form.text = e.target.value) })),
      h("div", { class: "pair" },
        h("div", { class: "where" },
          h("label", {}, "Project", h("select", { "data-key": "place", onchange: (e) => { form.place = e.target.value; form.guess = false; draw(); } }, away && h("option", { value: form.place, selected: true, "data-key": "away" }, `${away} (not available now)`), all.map((p) => h("optgroup", { label: p.machine, "data-key": p.machine },
            p.projects.map((x) => h("option", { value: x.value, selected: x.value === form.place, "data-key": x.value }, `${x.name} on ${p.machine}`)),
            h("option", { value: placeOf(p.machine, ""), selected: placeOf(p.machine, "") === form.place, "data-key": placeOf(p.machine, "") }, `${p.projects.length ? "Another" : "A"} folder on ${p.machine}`))))),
          away && h("p", { class: "help", role: "status" }, "You can start when it is available again, or choose another project."),
          !path && here && (here.folders.length
            ? [h("input", { class: "text", required: true, "aria-label": `Folder on ${machine}`, "data-key": "folder", placeholder: here.folders[0], oninput: (e) => (form.folder = e.target.value) }), h("p", { class: "help" }, `A git repository inside ${here.folders.join(" or ")}.`)]
            : h("p", { class: "help" }, `No folders are allowed on ${machine} yet. Open Maison there, choose Extras and add the folder that contains your projects.`))),
        h("div", {}, h("span", { class: "label", id: "agent-name" }, "Agent"),
          h("div", { class: "seg", role: "group", "aria-labelledby": "agent-name" }, Object.entries(NAMES).map(([a, n]) => h("button", { type: "button", "aria-pressed": String(a === form.agent && form.settled === form.place), disabled: !able(a, machine), onclick: () => { form.agent = a; draw(); } }, n))))),
      whys.size > 0 && h("div", {}, [...whys.values()].map((w) => h("p", { class: "help" }, w.text, w.command && [" ", h("code", {}, w.command), "."])),
        h("p", { class: "help" }, h("button", { type: "button", class: "link", disabled: form.checking, onclick: checkAgain }, form.checking ? "Checking" : "Check again"))),
      open.length > 0 && h("p", { class: "problem", role: "alert" }, `Your pool doesn't require sign-in, so anyone on your network can start an agent on ${open.join(" and ")}.`),
      form.limits && h("div", { class: "limits" }, limit("turns", "Turns", String(b.turns ?? "No limit")), limit("minutes", "Minutes", String(b.minutes ?? "No limit")), agent === "claude" && limit("costUsd", "Dollars", String(b.costUsd ?? "No limit"))),
      form.error && h("p", { class: "problem", role: "alert" }, form.error),
      h("div", { class: "foot" },
        h("p", { class: "help" }, "The agent works on a copy of the project, and asks before it does anything other than reading files. ",
          !form.limits && [limits.length > 0 && `Stops after ${limits.join(" or ")}. `, h("button", { type: "button", class: "link", onclick: () => { form.limits = {}; draw(); } }, limits.length ? "Change limits" : "Set limits")]),
        h("button", { class: "primary", disabled: form.busy || !agent }, form.busy ? "Starting" : "Start"))));
}

/** The sessions of both kinds, newest first, as the list shows them. */
function rows() {
  const ids = new Set(mine.sessions.map((s) => s.agentSessionId).filter(Boolean));
  return [
    ...mine.sessions.map((s) => ({ ...s, title: s.title || `A session in ${s.repo ?? "a project"}`, href: `/sessions?id=${s.id}`, live: !ENDED.includes(s.status), at: s.ended ?? s.started, when: s.ended ? upper(when(s.ended)) : `Started ${when(s.started)}`, key: s.id })),
    // One started from here is also in its agent's own files, which that machine may share.
    ...shared.sessions.filter((s) => !ids.has(s.id)).map((s) => ({ ...s, repo: base(s.project), title: s.title || s.last.find((m) => m.role === "user")?.text.split("\n")[0].slice(0, 200) || `A session in ${base(s.project)}`, href: `/sessions?m=${encodeURIComponent(s.machine)}&a=${encodeURIComponent(s.agent)}&id=${encodeURIComponent(s.id)}`, live: s.state === "active" || s.state === "waiting", at: s.lastActive, when: `Active ${when(s.lastActive)}`, key: `${s.machine}/${s.agent}/${s.id}` })),
  ].sort((a, b) => (b.status === "approval") - (a.status === "approval") || b.at - a.at);
}
const row = (s) => {
  const [t, c] = stateOf(s);
  return h("a", { class: "row", href: s.href, "data-key": s.key }, h("div", { class: "grow" }, h("div", { class: "name" }, heading(s.title)), h("div", { class: "sub" }, where(s))), h("div", { class: "end" }, h("div", { class: `st ${c}` }, t), h("div", { class: "sub" }, s.when)));
};
const howTo = () => h("section", { "data-key": "how" }, h("h2", {}, "Sessions"), h("p", { class: "lead" }, "Run Claude Code, Codex or Copilot on your machines from this page."),
  h("div", { class: "sheet empty" }, h("p", { class: "name" }, "Turn on sessions for a machine"),
    h("ol", {}, h("li", {}, "On a machine with one of these agents, open Maison and choose Extras."), h("li", {}, "Turn on \"Start AI sessions from the dashboard\", and add the folder that contains your projects."), h("li", {}, "To see sessions that you start on the machine itself, also turn on \"See your AI sessions on the dashboard\"."))));

function list() {
  const all = rows();
  const now = all.filter((s) => s.live);
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const ended = all.filter((s) => !s.live);
  const old = ended.filter((s) => words.every((w) => `${s.title} ${where(s)} ${s.project ?? ""}`.toLowerCase().includes(w)));
  document.title = `${now.some((s) => s.status === "approval") ? "Needs your answer: " : ""}Sessions: Maison`;
  return [
    ...mine.sessions.flatMap((s) => s.pending.map((a) => askCard(s, a))),
    mine.folders.length || form.settled ? starter() : howTo(),
    (mine.folders.length > 0 || now.length > 0) && h("section", { "data-key": "now" }, h("div", { class: "listhead" }, h("h3", {}, "Now")), h("div", { class: "sheet" }, now.length ? now.map(row) : h("div", { class: "empty" }, h("p", { class: "sub" }, "No open sessions.")))),
    ended.length > 0 && h("section", { "data-key": "old" },
      h("div", { class: "listhead" }, h("h3", {}, "Earlier"), ended.length > 10 && h("input", { class: "text", type: "search", placeholder: "Find a session", "aria-label": "Find a session", "data-key": "find", oninput: (e) => { find = e.target.value; shown = 10; draw(); } })),
      h("div", { class: "sheet" }, old.length ? old.slice(0, shown).map(row) : h("div", { class: "empty" }, h("p", { class: "sub" }, "No matching sessions."))),
      old.length > shown && h("div", { class: "more" }, h("button", { type: "button", class: "second", onclick: () => { shown += 30; draw(); } }, "Show more"))),
  ];
}
async function pollList() {
  try {
    const [a, b] = await Promise.all([api("GET", "/api/msessions"), api("GET", "/api/sessions")]);
    // An answer on its way out of the list is done.
    for (const id of answers.keys()) if (!a.sessions.some((s) => s.pending.some((p) => p.id === id))) answers.delete(id);
    if (form.checking) Object.assign(a, { options: mine.options, folders: mine.folders });
    mine = a;
    shared = b;
    trouble();
    draw();
  } catch (e) {
    trouble(e.message);
  }
}

// ---------- one session ----------
const id = q.get("id");
const theirs = q.get("m") ? { machine: q.get("m"), agent: q.get("a") ?? "", path: `/api/sessions/${["m", "a", "id"].map((k) => encodeURIComponent(q.get(k) ?? "")).join("/")}` } : undefined;
let one;
/** Everything said and done so far, as {seq, kind, text, ...}. */
const events = [];
/** How much of a long conversation is on the page. */
let keep = 200;
const change = { files: undefined, text: "", error: "", open: false, at: -2 };
const box = { text: "", busy: false, error: "" };

const said = (text) => blocks(text).map((b) => (b.type === "pre" ? h("pre", { class: "cmd", tabindex: "0" }, b.text) : b.items ? h(b.type, {}, b.items.map((i) => h("li", {}, inline(i)))) : b.type === "h" ? h("p", {}, h("strong", {}, inline(b.text))) : h("p", { style: "white-space:pre-line" }, inline(b.text))));

function conversation() {
  const out = [];
  const asked = new Map(events.filter((e) => e.approval).map((e) => [e.approval.id, asks(one.agent, e.text, e.approval.detail, one.cwd)]));
  const done = new Set(events.filter((e) => e.decision).map((e) => e.decision.id));
  let steps;
  for (const e of events) {
    const k = `e${e.seq}`;
    if (e.kind === "tool") {
      const s = step(e.text, one.cwd);
      if (!s) continue;
      if (!steps) out.push((steps = { key: k, steps: [] }));
      steps.steps.push(s);
      continue;
    }
    if (e.approval) {
      if (!done.has(e.approval.id) && !ENDED.includes(one.status)) { out.push({ key: k, node: askCard(one, { ...e.approval, text: e.text }, true) }); steps = undefined; }
      continue;
    }
    const v = e.decision && asked.get(e.decision.id);
    const note = e.kind === "status" || e.kind === "decision" ? noteOf(e, v && (v.code && !v.code.includes("\n") && v.code.length < 120 ? v.code : v.title.replace(/^.*? wants to /, "").replace(/^.*asks before it goes on$/, ""))) : undefined;
    if ((e.kind === "status" || e.kind === "decision") && !note) continue;
    steps = undefined;
    out.push({ key: k, node: e.kind === "user" ? h("div", { class: "me", "data-key": k }, e.text) : e.kind === "assistant" ? h("div", { class: "said", "data-key": k }, said(e.text)) : h("div", { class: `aside-note${e.kind === "error" ? " bad" : ""}`, "data-key": k }, note ?? e.text) });
  }
  const drawn = out.slice(-keep).map((x) => x.node ?? h("details", { class: "did", "data-key": x.key }, h("summary", {}, summary(x.steps)), h("ul", {}, x.steps.map((s) => h("li", {}, s.kind === "output" ? h("pre", { class: "cmd" }, s.text) : [h("div", {}, VERBS[s.kind] && `${VERBS[s.kind]} `, h("span", { class: "cmd" }, s.text)), s.output && h("pre", { class: "cmd" }, s.output)])))));
  return [out.length > keep && h("button", { type: "button", class: "second", "data-key": "earlier", onclick: () => { keep += 400; draw(); } }, "Show earlier messages"), ...drawn];
}

async function send(e, path, field) {
  e.preventDefault();
  const text = box.text.trim();
  if (!text || box.busy) return;
  Object.assign(box, { busy: true, error: "" });
  draw();
  try {
    const r = await api("POST", path, { [field]: text });
    if (field === "prompt") return location.assign(`/sessions?id=${r.session.id}`);
    box.text = "";
    const t = $(".send textarea");
    delete t.dataset.dirty;
    t.value = "";
  } catch (err) {
    box.error = err.message;
  }
  box.busy = false;
  draw();
  again();
}
const writer = (path, field, label, button, hint) =>
  h("form", { class: "send", "data-key": "send", onsubmit: (e) => send(e, path, field) },
    h("textarea", { rows: "2", required: true, "aria-label": label, placeholder: label, "data-key": "message", oninput: (e) => (box.text = e.target.value), onkeydown: (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form.requestSubmit(); } } }),
    box.error && h("p", { class: "problem", role: "alert" }, box.error),
    h("div", { class: "line" }, h("span", { class: "help" }, hint), h("button", { class: "primary", disabled: box.busy }, box.busy ? "Sending" : button)));
const act = async (what) => {
  box.error = "";
  try {
    await api("POST", `/api/msessions/${id}/${what}`, {});
  } catch (e) {
    box.error = e.message;
    draw();
  }
};

/** What it changed: asked for when it isn't busy, so that nothing of ours gets in the way of its own git. */
async function readChanges() {
  const at = events.at(-1)?.seq ?? -1;
  if (theirs || !one || ["starting", "working"].includes(one.status) || at === change.at || !one.base) return;
  change.at = at;
  try {
    change.text = (await api("GET", `/api/msessions/${id}/diff`)).diff ?? "";
    change.files = filesOf(change.text);
    change.error = "";
  } catch (e) {
    change.error = e.status === 403 ? "Only the pool's owner and the person who started this session can see the changes." : e.message;
  }
  draw();
}
const patchName = () => `${(one.repo ?? "maison").replace(/[^\w.-]+/g, "-")}-${id}.patch`;
function download() {
  const a = h("a", { href: URL.createObjectURL(new Blob([change.text], { type: "text/x-patch" })), download: patchName() });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}
const MOST_LINES = 3000;
function diffs() {
  let left = MOST_LINES;
  const shownFiles = [];
  for (const f of change.files) {
    if (left <= 0) break;
    const lines = f.lines.slice(0, left);
    left -= lines.length;
    shownFiles.push(h("div", { class: "diff", "data-key": f.file }, h("h4", {}, `${f.file}${f.gone ? " (deleted)" : ""}`), f.binary ? h("pre", {}, h("span", {}, "Not a text file.")) : h("pre", { tabindex: "0" }, lines.map((l) => h("span", { class: l[0] === "+" ? "add" : l[0] === "-" ? "del" : l[0] === "@" ? "at" : "" }, l)))));
  }
  return h("section", { class: "diffs", id: "changes", "data-key": "diffs", "aria-label": "Changes" }, shownFiles, left <= 0 && h("p", { class: "help" }, "Some changes aren't shown. Download them to see all."));
}
function changesPart(ended) {
  const n = change.files?.length;
  return h("div", { "data-key": "changes" }, h("h3", {}, "Changes"),
    change.error ? h("p", { class: "help" }, change.error)
    : n ? [h("ul", { class: "files" }, change.files.slice(0, 12).map((f) => h("li", {}, h("span", {}, f.file), h("span", {}, f.binary ? "" : `+${f.add} \u2212${f.del}`))), n > 12 && h("li", {}, h("span", {}, `and ${n - 12} more`))),
        h("div", { class: "buttons" }, h("button", { type: "button", class: "second", "aria-expanded": String(change.open), onclick: () => { change.open = !change.open; draw(); if (change.open) $("#changes").scrollIntoView({ block: "start" }); } }, change.open ? "Hide" : "Show"), h("button", { type: "button", class: "second", onclick: download }, "Download")),
        h("p", { class: "help" }, "These changes are in a copy of your project. To apply them, download the file and run ", h("code", {}, "git apply"), " with it in your project.")]
    : h("p", { class: "help" }, change.files || !one.base ? (ended ? "No files changed." : "None yet.") : ended ? "Loading." : "None yet."));
}

function session() {
  const ended = theirs ? !["active", "waiting"].includes(one.state) : ENDED.includes(one.status);
  const [t, c] = stateOf(one);
  const u = one.usage;
  const b = one.budget ?? {};
  const of = (n, max, unit) => (max ? `${n} of ${many(max, unit)}` : many(n, unit));
  const used = u && [of(u.turns, b.turns, "turn"), of(Math.round(u.durationMs / 60_000), b.minutes, "minute"), u.costUsd !== undefined && `$${u.costUsd.toFixed(2)}${b.costUsd ? ` of $${b.costUsd}` : ""}`].filter(Boolean).join(", ");
  const fact = (k, v) => v && h("div", {}, h("dt", {}, k), h("dd", {}, v));
  const why = ended && whyEnded(one.stopped);
  document.title = `${one.status === "approval" ? "Needs your answer: " : ""}${heading(one.title)}: Maison`;
  return [
    h("a", { class: "back", href: "/sessions", "data-key": "back" }, "All sessions"),
    h("h2", { "data-key": "title" }, heading(one.title)),
    h("p", { class: "lead", "data-key": "lead" }, `${where(one)}. `, h("span", { class: `st ${c}` }, t), "."),
    h("div", { class: "talk", "data-key": "talk" },
      h("div", { class: "msgs", "data-key": "msgs" },
        one.from && h("div", { class: "aside-note", "data-key": "from" }, "Continued from an earlier session."),
        conversation(),
        why && !events.some((e) => e.kind === "status" && e.text.includes(one.stopped)) && h("div", { class: "aside-note", "data-key": "why" }, why),
        !theirs && !ended && writer(`/api/msessions/${id}/send`, "text", "Message", "Send", one.status === "working" || one.status === "approval" ? "Sent when the current step finishes." : ""),
        !theirs && ended && (one.agentSessionId ? writer(`/api/msessions/${id}/continue`, "prompt", "Message", "Continue", "Starts a new session with this conversation and its changes.") : h("p", { class: "help", "data-key": "end" }, "The session ended before the agent started. ", h("a", { href: "/sessions" }, "Start a new one"), ".")),
        theirs && !ended && h("p", { class: "help", "data-key": "end" }, `Open on ${one.machine}, so it's read-only here. You can continue it from this page after it's closed there.${one.agent === "claude" ? " To write to it now, use /remote-control in that session." : ""}`),
        theirs && ended && writer(`${theirs.path}/continue`, "prompt", "Message", "Continue", "Starts a new session on a copy. The original isn't changed.")),
      h("aside", { "data-key": "side" },
        !theirs && changesPart(ended),
        h("div", { "data-key": "details" }, h("h3", {}, "Details"), h("dl", {}, fact("Project", one.project ?? one.repo), fact("Machine", one.machine), fact("Started", one.started && upper(when(one.started))), fact("Ended", one.ended && upper(when(one.ended))), theirs && fact("Last active", upper(when(one.lastActive))), fact("Used", used))),
        !theirs && !ended && h("div", { class: "buttons", "data-key": "acts" }, one.status === "working" && h("button", { type: "button", class: "second", "data-key": "pause", onclick: () => act("interrupt") }, "Pause"), h("button", { type: "button", class: "second", "data-key": "stop", onclick: () => act("stop") }, "End session")))),
    change.open && change.files?.length > 0 && diffs(),
  ];
}

function add(news) {
  const atBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 60;
  const first = !events.length;
  events.push(...news);
  draw();
  if (news.length && atBottom && !first) window.scrollTo(0, document.body.scrollHeight);
}
async function follow() {
  let after = -1;
  for (;;) {
    try {
      const b = await api("GET", `/api/msessions/${encodeURIComponent(id)}?after=${after}&wait=${after < 0 ? 0 : 20}`);
      one = { ...b.session, machine: b.machine };
      after = b.events.at(-1)?.seq ?? after;
      add(b.events);
      trouble();
      void readChanges();
      await pause(ENDED.includes(one.status) ? 30_000 : document.hidden ? 5000 : 100);
    } catch (e) {
      trouble(e.status === 404 ? "Session not found. It may be from before the pool was set up again." : e.message);
      await pause(e.status === 404 ? 30_000 : 3000);
    }
  }
}
async function followTheirs() {
  let next = 0;
  for (;;) {
    try {
      const b = await api("GET", `${theirs.path}?after=${next}`);
      const s = b.session;
      one = { ...s, machine: theirs.machine, repo: base(s.project), title: s.title || events[0]?.text.split("\n")[0] || b.messages.find((m) => m.role === "user")?.text.split("\n")[0] || base(s.project) };
      const from = next;
      next = b.next;
      add(b.messages.map((m, i) => ({ seq: from + i, kind: m.role, text: m.text })));
      trouble();
      // A long one comes in parts.
      await pause(b.messages.length >= 200 ? 10 : document.hidden ? 10_000 : 2000);
    } catch (e) {
      trouble(e.message);
      await pause(5000);
    }
  }
}

// ---------- drawing ----------
function draw() {
  if (id ? one : mine) patch(main, (id ? session() : list()).flat(3));
}
let timer;
/** Ask for news soon: something was just done here. */
function again(ms = 300) {
  clearTimeout(timer);
  if (id) return;
  timer = setTimeout(async () => {
    await pollList();
    again(document.hidden ? 15_000 : 4000);
  }, ms);
}
if (theirs) void followTheirs();
else if (id) void follow();
else again(0);
// The time left on an approval counts down between two answers from the pool.
setInterval(() => document.querySelector("main .ask") && draw(), 5000);
void pollAsking();
