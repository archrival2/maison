// Settings, Updates: a new version, updating the machines one at a time, and rolling back. The pool keeps the order and
// goes on by itself (coordinator/src/updates.ts), so this only shows where it stands and sends what the owner presses.
import { h } from "./keep.js";
import { inline, mark, title, lead } from "./page.js";
import { plural } from "./model.js";
import { cap, doing, list, soon } from "./words.js";

/** What is open on the page: the question about rolling back, and the whole list of changes. */
const open = { ask: false, all: false };
export const closeUpdates = () => (open.ask = open.all = false);
/** What GitHub is being asked for: "check" and "start" (a download). */
const asking = new Set();

const NEWS = 4;
const some = (n, of) => (of === 1 ? null : `${n} of ${of} machines done.`);
const does = (m) => {
  const left = m.doing && soon(m.doing);
  return m.doing ? `${doing(m.doing)}${left ? `, ${left.charAt(0).toLowerCase()}${left.slice(1)}` : ""}.` : "";
};
const end = (state, text) => h("div", { class: "end" }, h("span", { class: `st ${state}` }, text));
const line = (key, kind, name, sub, ...last) =>
  h("div", { class: "row", "data-key": key }, kind && mark(kind), h("div", { class: "grow" }, h("div", { class: "name" }, name), sub && h("div", { class: "sub" }, sub)), ...last);
const machines = (rows) => h("section", { "data-key": "machines" }, h("h3", {}, "Machines"), h("div", { class: "sheet" }, rows));

/** A machine whose extras (its helper) stayed on another version. */
function behind(m, { send, button }) {
  const x = m.extras, n = x.sessions;
  if (x.restarting) return line(m.id, "running", m.id, "Restarting extras.", end("running", "Restarting"));
  const what = !x.can ? "To restart them, sign out of that machine and sign in again."
    : n ? `Restarting ends ${n === 1 ? "the AI session" : `the ${n} AI sessions`} running there.`
    : "Restart them to finish the update.";
  return line(m.id, "warn", m.id, `Extras are still on ${x.version}. ${what}`,
    x.can ? button("Restart extras", () => send({ do: "restart-extras", machine: m.id }), `Restart the extras on ${m.id}`) : end("", m.version));
}
const extrasBehind = (m) => m.extras && ["done", "ready"].includes(m.step);

/** A machine before an update, and when nothing is new. */
function before(m, u, o) {
  if (extrasBehind(m)) return behind(m, o);
  const what = m.step === "installer" ? "Run the latest installer on this machine once. Later updates can be done from here."
    : m.step === "offline" ? (u.phase === "ready" ? "Offline. Updates when it's back online." : "Offline")
    : m.step === "done" ? "Already updated"
    : u.phase !== "ready" ? "Ready"
    : [does(m) && `${does(m)} Updates when that's done.`, m.pool && "Runs the pool, so it updates first. The dashboard is unavailable for a few seconds."].filter(Boolean).join(" ") || "Ready";
  return line(m.id, null, m.id, what, end("", m.version));
}

/** A machine during and after an update. */
function during(m, u, o) {
  if (extrasBehind(m)) return behind(m, o);
  const { send, button } = o;
  const back = u.back, f = u.failed?.machine === m.id ? u.failed : undefined;
  const busy = ["backup", "finishing", "updating", "testing", "returning"].includes(m.step);
  const sub = {
    waiting: back && m.pool ? "Runs the pool, so it goes last. The dashboard is unavailable for a few seconds." : "Waiting",
    backup: "Backing up the pool",
    finishing: m.doing ? `${does(m)} Updates when that's done.` : "Finishing running jobs",
    updating: back ? "Restarting with the previous version" : "Restarting with the new version",
    testing: "Running a test job",
    returning: "Restoring the previous version",
    done: "Test job passed",
    failed: f?.back ? `Restored to ${u.back ? u.to : u.from}. Running jobs as usual.` : "Needs attention",
    skipped: "Skipped",
    offline: "Offline. Updates when it's back online.",
    installer: "Run the latest installer on this machine once. Later updates can be done from here.",
  }[m.step];
  const last = m.step === "finishing" && !m.pool && m.doing
    ? button("Skip for now", () => send({ do: "skip", machine: m.id }), `Skip ${m.id} for now`)
    : end(m.step === "done" ? "passed" : m.step === "failed" ? "failed" : busy ? "running" : "", busy ? (back ? "Rolling back" : "Updating") : m.version);
  return line(m.id, m.step === "done" ? "passed" : m.step === "failed" ? "failed" : busy ? "running" : "waiting", m.id, sub, last);
}

function news(u, { redraw, button }) {
  if (!u.news?.length) return null;
  const shown = open.all ? u.news : u.news.slice(0, NEWS);
  return h("section", { "data-key": "news" }, h("h3", {}, "What's new"), h("div", { class: "sheet" },
    h("ul", { class: "news" }, shown.map((n) => h("li", {}, inline(n)))),
    u.news.length > NEWS && h("div", { class: "row" }, button(open.all ? "Show less" : `Show all ${u.news.length} changes`, () => { open.all = !open.all; redraw(); }, undefined, "link"))));
}

/** Ask GitHub for something, which can take a while: the button says so, and a second press does nothing. */
async function ask(what, { send, redraw }) {
  if (asking.has(what)) return;
  asking.add(what);
  redraw();
  const u = await send({ do: what });
  asking.delete(what);
  redraw();
  return u;
}

/** A button that says when it is waiting. It stays the same button, so the focus stays on it. */
function asker(what, text, wait, o, onclick, cls) {
  const b = o.button(asking.has(what) ? wait : text, onclick, text, cls);
  if (asking.has(what)) b.setAttribute("aria-label", wait);
  return b;
}

/** Looking for a new version on GitHub: now, and every hour. Not for a pool that runs from source code. */
function checking(u, o) {
  const { when, say } = o;
  if (!u.check) return null;
  const { at, error } = u.check, offered = (v) => (["ready", "current"].includes(v.phase) ? v.to : v.newer);
  const now = async () => {
    const v = await ask("check", o);
    if (v) say(v.check.error ? `${v.check.error}.` : offered(v) ? `Maison ${offered(v)} is available.` : "No newer version.");
  };
  return h("section", { "data-key": "checking" }, h("h3", {}, "New versions"), h("div", { class: "sheet" },
    line("check", null, "Latest check", !at ? "Not checked yet" : error ? `${error} ${when(at)}.` : `${cap(when(at))}.${offered(u) ? "" : " No newer version."}`,
      asker("check", "Check for updates", "Checking", o, now)),
    line("check-hourly", null, "Check GitHub every hour", "Nothing is downloaded or installed until you choose to update.", o.hourly())));
}

/** "Roll back?", on the dark sheet that every question which waits for an answer has. */
function question(u, { send, redraw }) {
  if (!open.ask || !u.canGoBack) return null;
  const to = u.canGoBack.name, pool = u.machines.find((m) => m.pool), many = u.machines.length > 1;
  const jobs = u.canGoBack.losesJobs
    ? `${to} can't read the pool's current data, so the pool returns to its backup from before the update. Jobs and settings changes since then are lost.`
    : "Your jobs and settings are kept.";
  return h("div", { class: "ask", role: "group", "aria-label": `Roll back to ${to}?`, "data-key": "ask" },
    h("div", { class: "who" }, h("h2", {}, many ? `Roll back all machines to ${to}?` : `Roll back to ${to}?`), h("p", {}, `${many ? `Machines are rolled back one at a time${pool ? ", and the pool last" : ""}. ` : ""}${jobs}`)),
    h("div", { class: "answers" },
      h("button", { type: "button", class: "yes", onclick: () => { open.ask = false; void send({ do: "back" }); } }, "Roll back"),
      h("button", { type: "button", onclick: () => { open.ask = false; redraw(); } }, `Keep ${u.phase === "ready" ? u.own : u.to ?? u.own}`)));
}

/** Where every machine stands, in a sentence. */
function versions(u) {
  const by = new Map();
  for (const m of u.machines) by.set(m.version, [...(by.get(m.version) ?? []), m.id]);
  if (by.size !== 2) return "";
  const [a, b] = [...by].sort((x, y) => x[1].length - y[1].length);
  return ` ${list(a[1])} ${a[1].length > 1 ? "have" : "has"} ${a[0]}, and ${b[1].length > 1 ? "the others have" : `${b[1][0]} has`} ${b[0]}.`;
}

/** The page. `o`: {send(body), redraw(), button(text, onclick, label, cls), when(ms), say(text), hourly(), away} */
export function updatesPage(u, o) {
  const { send, redraw, button, when } = o;
  if (!u) return [title("Updates"), lead("Only the pool's owner can update machines.")];
  const of = u.machines.length, done = u.machines.filter((m) => m.step === "done").length, now = u.machines.find((m) => ["backup", "finishing", "updating", "testing", "returning"].includes(m.step));
  const askBack = () => { open.ask = true; redraw(); const b = document.querySelector(".ask .yes"); b?.focus(); b?.closest(".ask").scrollIntoView({ block: "nearest" }); };
  const goBack = (label = "Roll back") => u.canGoBack && button(label, askBack, `Roll back to ${u.canGoBack.name}`);
  const rows = machines(u.machines.map((m) => during(m, u, o)));
  const buttons = (...b) => (b = b.filter(Boolean)).length > 0 && h("div", { class: "buttons", "data-key": "buttons" }, b);
  const previous = u.canGoBack && h("section", { "data-key": "back" }, h("h3", {}, "Previous version"), h("div", { class: "sheet" }, line("goback", null, u.canGoBack.name, "", goBack())));
  // One that failed or was paused needn't be finished when there is a later version.
  const instead = u.newer && asker("start", `Update to ${u.newer} instead`, "Starting", o, () => ask("start", o));
  const everyBack = goBack(of > 1 ? `Roll back all to ${u.canGoBack?.name}` : `Roll back to ${u.canGoBack?.name}`);

  if (u.phase === "ready")
    return [
      title(`Maison ${u.to} is available`),
      lead(of > 1 ? "Machines update one at a time, about a minute each. If a machine doesn't start on the new version, it's restored to the previous one and the update stops." : "Updating takes about a minute. If the new version doesn't start, the previous one is restored."),
      buttons(asker("start", of > 1 ? "Update all machines" : "Update", u.download ? "Downloading" : "Starting", o, () => ask("start", o), "primary"), u.download && h("p", { class: "sub" }, "Downloads it from GitHub first.")),
      news(u, o),
      machines(u.machines.map((m) => before(m, u, o))),
      previous,
      checking(u, o),
      question(u, o),
    ];

  if (u.phase === "running") {
    const waits = now && ["backup", "finishing"].includes(now.step);
    return [
      title(u.back ? `Rolling back to ${u.to}` : `Updating to ${u.to}`),
      lead(o.away ? "The pool is restarting. This page reconnects in a few seconds."
        : `${some(done, of) ?? ""} You can close this page.`.trim()),
      buttons(u.stopping ? h("p", { class: "sub" }, `Stopping after ${now?.id ?? "this machine"}.`) : of > 1 && button(now && !waits ? `Stop after ${now.id}` : "Stop", () => send({ do: "stop" }))),
      rows,
    ];
  }

  if (u.phase === "failed") {
    const f = u.failed, pool = u.machines.find((m) => m.id === f.machine)?.pool, others = u.machines.some((m) => m.step === "waiting");
    return [
      title(`${u.back ? "Rollback" : "Update"} failed on ${f.machine}`),
      lead(`${f.back ? (of > 1 ? "All machines are working." : "Maison is working.") : `${f.machine} may not be working.`}${versions(u)}`),
      h("div", { class: "wrong", "data-key": "wrong" }, h("p", { class: "name" }, f.reason), f.line && h("p", {}, "Last log line: ", h("code", {}, f.line))),
      buttons(
        button("Try again", () => send({ do: "retry" }), undefined, "primary"),
        !pool && button(others ? `Skip ${f.machine}` : "Dismiss", () => send({ do: "skip", machine: f.machine })),
        instead,
        everyBack),
      question(u, o),
      rows,
      checking(u, o),
    ];
  }

  if (u.phase === "stopped")
    return [
      title(u.back ? "Rollback paused" : "Update paused"),
      lead(`${some(done, of) ?? ""}${versions(u)}`.trim()),
      buttons(button("Resume", () => send({ do: "resume" }), undefined, "primary"), instead, everyBack),
      question(u, o),
      rows,
      checking(u, o),
    ];

  // Done, or nothing new.
  const late = u.machines.filter(extrasBehind);
  const older = u.machines.filter((m) => (u.phase === "done" ? m.step !== "done" : m.version !== u.own));
  const can = older.filter((m) => ["skipped", "ready", "failed"].includes(m.step)), name = u.to ?? u.own;
  const step = !older.length && late.length > 0 && [
    title(late.length === 1 ? `Restart the extras on ${late[0].id}` : `Restart the extras on ${late.length} machines`),
    lead(`${of > 1 ? "All machines have" : "Maison is on"} ${name}, but the extras on ${list(late.map((m) => m.id))} are still on an older version.`),
  ];
  const past = u.past.map((p, i) => line(`past:${p.at}`, "passed", `${p.back ? "Rolled back to" : "Updated to"} ${p.to.split(" ")[0]}`, `${cap(when(p.at))}, ${plural(p.machines, "machine")}`, i === 0 && u.phase === "current" && goBack()));
  if (u.phase === "done")
    return [
      ...(step || [title(older.length ? `${of - older.length} of ${of} machines updated to ${name}` : of > 1 ? `All machines updated to ${name}` : `Updated to ${name}`),
      lead(older.map((m) => ({ offline: `${m.id} is offline and updates when it's back online.`, installer: `${m.id} needs the latest installer.` })[m.step] ?? `${m.id} was skipped.`).join(" ") || `Finished ${when(u.past[0]?.at)}.`)]),
      buttons(can.length > 0 && button("Update remaining machines", () => send({ do: "start" }), undefined, "primary")),
      rows,
      previous,
      checking(u, o),
      question(u, o),
    ];
  return [
    ...(step || [title(u.cannot && u.to ? `Maison ${u.to} is available` : older.length ? `${of - older.length} of ${of} machines have ${name}` : "Maison is up to date"),
    lead(u.cannot ?? (older.length ? "" : `${of > 1 ? "All machines have version" : "Version"} ${name}.`))]),
    buttons(!u.cannot && u.rest && can.length > 0 && button("Update remaining machines", () => send({ do: "start" }), undefined, "primary")),
    u.to && news(u, o),
    checking(u, o),
    older.length + late.length > 0 && machines(u.machines.map((m) => before(m, u, o))),
    past.length > 0 && h("section", { "data-key": "past" }, h("h3", {}, "Earlier updates"), h("div", { class: "sheet" }, past)),
    question(u, o),
  ];
}
