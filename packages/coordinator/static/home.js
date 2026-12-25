// The main page: what the pool is doing, what needs attention, the machines and their last hour, and what ran.
import { h, patch, store } from "./keep.js";
import { cronWords, localTimes } from "./model.js";
import { $, act, api, bar, follow, head, jobRows, lead, main, mark, row, section, title, toast } from "./page.js";
import { AGENTS, ago, cap, clock, doing, headline, list, nameOf, poolLine, progress, scheduleName, soon, span, standing, stateWord, took } from "./words.js";
import { machinesOnline } from "./waiting.js";

const CLEARED = "maison-cleared";
const LOW_DISK = 5e9;
let home, schedules = [], minutes = 30;

function newPool() {
  const step = (name, ...sub) => h("li", {}, h("div", { class: "name" }, name), h("div", { class: "sub" }, ...sub));
  return [
    title("Add your first machine"),
    lead("Machines are the computers that run your jobs. The pool's own computer can be one too."),
    section("steps", h("ol", { class: "sheet steps" },
      step("Install Maison on a computer", "Use the same installer on every computer, and join this pool in setup. To add the pool's own computer, open Maison on it."),
      step("Approve it", "The request appears here. Check that both screens show the same code."),
      step("Run a job", "In a project folder, run ", h("code", {}, 'maison run --command "npm test"'), ". You can also connect Claude, Codex or Copilot in Settings and ask for it there."))),
    section("start", h("div", { class: "buttons" }, h("a", { class: "second", href: "/settings#access" }, "Connect an AI app"))),
  ];
}

// ---------- what needs attention ----------
const cleared = () => Number(store.get(CLEARED)) || 0;
const link = (key, kind, name, sub, href) => h("a", { class: "row", href, "data-key": key }, mark(kind), h("div", { class: "grow" }, h("div", { class: "name" }, name), h("div", { class: "sub" }, sub)));
function needsLook() {
  const since = cleared(), now = home.now, fresh = (t) => t > since;
  const sick = home.machines.filter((m) => m.online && m.problem).map((m) => link(`sick:${m.id}`, "warn", `${m.id} can't run jobs`, m.problem, `/machines/${encodeURIComponent(m.id)}`));
  const low = home.freeBytes !== undefined && home.freeBytes < LOW_DISK ? [link("disk", "warn", "The pool's disk is almost full", `${(home.freeBytes / 1e9).toFixed(1)} GB free on ${home.host}. To free up space, keep jobs for less time.`, "/settings#jobs")] : [];
  const bk = home.backup?.failed ? [link("backup", "warn", "Nightly backup failed", `${cap(ago(home.backup.failed.at, now))}: ${home.backup.failed.error}${home.backup.lastOk ? ` Last successful backup: ${ago(home.backup.lastOk, now)}.` : ""}`, "/settings#backups")] : [];
  const up = home.update?.state === "failed" ? [link("update", "failed", `${home.update.back ? "Rollback" : "Update"} failed on ${home.update.failed.machine}`, home.update.failed.back ? `${home.update.failed.machine} was restored to its previous version. All machines work.` : `${home.update.failed.machine} may not be working. Open Updates to continue.`, "/settings#updates")] : [];
  const extras = home.extras?.length ? [link("extras", "warn", `Extras on ${list(home.extras)} need a restart`, "Restart them to finish the update.", "/settings#updates")] : [];
  const refused = home.refused.filter((r) => fresh(r.at)).map((r) => {
    const name = `Job refused${r.project ? `: ${r.project}` : ""}`, when = `${cap(ago(r.at, now))}${r.from ? `, from ${r.from}` : ""}`;
    if (r.untrusted) return link(`ref:${r.project}:${r.what}`, "failed", name, `${when}. New projects need a machine with a sandbox. To run it without one, trust the project in Settings.`, "/settings#jobs");
    return h("details", { class: "row", "data-key": `ref:${r.project}:${r.what}` }, h("summary", {}, mark("failed"), h("div", { class: "grow" }, h("div", { class: "name" }, name), h("div", { class: "sub" }, `${when}.`))), h("div", {}, h("p", {}, h("code", {}, r.what)), h("p", {}, r.error)));
  });
  const nightly = schedules.filter((s) => s.entry?.state === "failed" && fresh(s.entry.finishedAt ?? s.entry.at)).map((s) => link(`run:${s.name}`, "failed", `${scheduleName(s.name)} failed`, why(s.entry, now), s.entry.href));
  const missed = schedules.filter((s) => ["error", "skipped"].includes(s.last?.outcome) && s.last.reason && fresh(Date.parse(s.last.at))).map((s) => link(`miss:${s.name}`, "failed", `${scheduleName(s.name)} didn't run`, `${cap(ago(Date.parse(s.last.at), now))}: ${s.last.reason}`, "/#schedules"));
  const failed = home.failed.filter((e) => fresh(e.finishedAt ?? e.at));
  const jobs = failed.slice(0, 5).map((e) => link(e.id, "failed", `${e.plugin ? nameOf(e) : e.command ? `${e.project} job` : `${e.project}: ${nameOf(e)}`} ${e.timedOut ? "timed out" : "failed"}${e.machines.length === 1 ? ` on ${e.machines[0]}` : ""}`, why(e, now), e.href));
  const can = refused.length + nightly.length + missed.length + jobs.length;
  const all = [...up, ...extras, ...low, ...bk, ...sick, ...refused, ...nightly, ...missed, ...jobs];
  if (!all.length) return null;
  return section("look",
    head("Needs attention", can > 0 && h("button", { type: "button", class: "link", onclick: () => { store.set(CLEARED, String(Date.now())); draw(); toast("Cleared. The jobs are still under All jobs."); } }, "Clear")),
    h("div", { class: "sheet" }, all, failed.length > 5 && h("a", { class: "row", href: "/jobs?state=failed", "data-key": "more" }, h("div", { class: "grow name" }, `${failed.length - 5} more failed jobs`))));
}
const why = (e, now) => `${cap(ago(e.finishedAt ?? e.at, now))}${e.error ? `: ${e.error.text}` : ""}`;

/** A new version, or how far an update is. One that failed is under "Needs attention". */
function updates() {
  const u = home.update;
  if (!u || u.state === "failed") return null;
  const [kind, name, sub] =
    u.state === "ready" ? ["news", `Maison ${u.to} is available`, "See what's new and update your machines."]
    : u.state === "stopped" ? ["waiting", u.back ? "Rollback paused" : "Update paused", `${u.done} of ${u.of} machines done.`]
    : ["running", u.back ? `Rolling back to ${u.to}` : `Updating to ${u.to}`, `${u.done} of ${u.of} machines done.`];
  return section("update", h("div", { class: "sheet" }, link("update-line", kind, name, sub, "/settings#updates")));
}

// ---------- now ----------
function openRow(e) {
  if (e.state === "waiting")
    return h("div", { class: "row", "data-key": e.id }, h("a", { class: "grow", href: e.href, style: "color:inherit;text-decoration:none" }, h("div", { class: "name one", title: e.command }, `${e.project}, ${nameOf(e)}`), h("div", { class: "sub" }, `Waiting for ${took(home.now - e.at)}. ${e.why ?? ""}`)),
      act("Cancel", "second", async () => { await api("POST", `/api/${e.kind === "job" ? "jobs" : "groups"}/${e.id}/cancel`); toast(`Cancelled ${nameOf(e)}, ${e.project}.`); void refresh(); }, { "data-acts": true, "aria-label": `Cancel ${nameOf(e)}` }));
  const p = progress(e), t = `${took(e.tookMs)} so far`;
  return h("a", { class: "row", href: e.href, "data-key": e.id }, h("div", { class: "now" },
    h("div", { class: "line" }, h("span", { class: "name" }, e.plugin ? nameOf(e) : `${e.project}, ${nameOf(e).slice(0, 90)}`), h("span", {}, p || t)),
    p && bar(e.done / e.total, nameOf(e)),
    h("div", { class: "line sub" }, h("span", {}, `On ${list(e.machines)}`), h("span", {}, soon(e)))));
}

// ---------- the machines ----------
function machines() {
  const now = home.now, from = now - minutes * 60_000, at = (i) => new Date(from + (i * minutes * 60_000) / 6).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const lane = (m) => {
    const mine = home.bars.filter((b) => b.machine === m.id && b.to > from);
    const run = home.open.filter((e) => e.state === "running" && home.bars.some((b) => b.id === e.id && b.machine === m.id && b.to >= now - 1000));
    const does = !m.online ? `Offline for ${span(now - m.lastSeen)}` : m.problem ? "Can't run jobs" : run.length ? `${doing(run[0])}${run.length > 1 ? `, ${run.length - 1} more` : ""}` : m.paused ? "Paused" : "Ready";
    return h("div", { class: "lane", "data-key": m.id },
      h("a", { class: "who", href: `/machines/${encodeURIComponent(m.id)}` }, h("div", { class: "name one" }, m.id), h("div", { class: "sub one" }, does)),
      h("div", { class: "track" }, mine.map((b) => {
        const l = Math.max(0, (b.from - from) / (now - from)) * 100, w = ((b.to - Math.max(from, b.from)) / (now - from)) * 100, thin = w < 9, e = b.entry;
        const said = `${e.project}, ${nameOf(e)}: ${stateWord(e).toLowerCase()}, ${took(b.to - b.from)}`;
        return h("a", { class: `k-${e.state}${thin ? " thin" : ""}`, href: e.href, "data-key": b.id, style: `left:min(${l.toFixed(2)}%, 100% - 7px);width:${w.toFixed(2)}%`, title: said, "aria-label": `${said}, on ${m.id}` }, thin ? "" : (e.plugin?.file ?? e.project));
      })));
  };
  return section("machines",
    head("Machines", h("div", { class: "seg", role: "group", "aria-label": "Time shown" }, [[15, "15 min"], [30, "30 min"], [60, "1 hour"]].map(([n, t]) => h("button", { type: "button", "aria-pressed": String(n === minutes), onclick: () => { minutes = n; draw(); } }, t)))),
    h("div", { class: "sheet" }, home.machines.map(lane), h("div", { class: "axisrow", "data-key": "axis" }, h("div", { class: "axis" }, [0, 1, 2, 3, 4, 5].map((i) => h("span", {}, at(i))), h("span", {}, "Now")))),
    h("ul", { class: "key", "aria-label": "Colours" }, ["running", "passed", "failed", "cancelled"].map((k) => h("li", {}, h("i", { class: `k-${k}` }), stateWord({ state: k })))));
}

// ---------- schedules ----------
const ahead = (ms) => {
  const d = Math.round((new Date(ms).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000), t = new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d === 0 ? `today at ${t}` : d === 1 ? `tomorrow at ${t}` : `on ${new Date(ms).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}`;
};
function scheduleRow(s) {
  const w = s.when, on = s.source.url ? s.source.url.replace(/\.git$/, "").replace(/^.*[/:]/, "") : s.source.repo;
  const when = [w.cron && cronWords(w.cron).replace(/\b(\d\d):(\d\d)\b/g, (_, a, b) => clock(new Date().setHours(a, b))), w.pollMin && "after every commit", w.webhook && "when a webhook calls"].filter(Boolean).join(", ");
  const wait = s.pending?.waiting ? ` Due now, waiting: ${s.pending.waiting}.` : s.enabled && s.nextAt ? ` Next ${ahead(Date.parse(s.nextAt))}.` : "";
  const e = s.entry, last = !e ? (s.last ? { submitted: "Last job deleted" }[s.last.outcome] ?? "Last run skipped" : "Never run") : ["running", "waiting"].includes(e.state) ? stateWord(e) : `${stateWord(e)} ${ago(e.finishedAt ?? e.at, home.now)}`;
  return h("div", { class: "row", "data-key": s.name },
    h("div", { class: "grow" }, h("div", { class: "name" }, scheduleName(s.name)), h("div", { class: "sub" }, s.enabled ? `${cap(when)}, on ${on}.${wait}` : `Off. Schedule: ${when}, on ${on}.`)),
    h("div", { class: "end" }, e ? h("a", { class: `link st ${e.state === "failed" ? "failed" : ""}`, href: e.href }, last) : h("div", { class: "sub" }, last)),
    act("Run now", "second", async () => { const r = await api("POST", `/api/schedules/${encodeURIComponent(s.name)}/run`); toast(r.waiting ? `Waiting: ${r.waiting}.` : `Started ${scheduleName(s.name)}.`); await askSchedules(); void refresh(); }, { "data-acts": true, "aria-label": `Run ${scheduleName(s.name)} now` }));
}

function draw() {
  const running = home.open.filter((e) => e.state === "running"), title_ = headline(home);
  document.title = running.length ? `${title_}: Maison` : "Maison";
  if (!home.machines.length && !home.open.length && !home.latest.length) return void patch(main, newPool());
  patch(main, [
    title(title_), lead(standing(home)), needsLook(), updates(),
    home.open.length > 0 && section("now", head("Now"), h("div", { class: "sheet" }, [...running, ...home.open.filter((e) => e.state !== "running")].slice(0, 12).map(openRow), home.open.length > 12 && row("more", `${home.open.length - 12} more jobs`))),
    home.machines.length > 0 && machines(),
    home.latest.length > 0 && section("latest", head("Latest jobs", h("a", { class: "link", href: "/jobs" }, "All jobs")), jobRows(home.latest, home.now)),
    schedules.length > 0 && h("section", { "data-key": "schedules", id: "schedules" }, head("Schedules"), h("div", { class: "sheet" }, schedules.map(scheduleRow))),
    h("p", { class: "foot", "data-key": "foot" }, poolLine(home), home.backup?.on && home.backup.lastOk ? ` Last backup: ${ago(home.backup.lastOk, home.now)}.` : home.backup && !home.backup.on ? [" Nightly backup is off. ", h("a", { href: "/settings#backups" }, "Turn on")] : ""),
  ].filter(Boolean));
}

/** Sessions with AI agents: how many are open, in the menu, and a line for each that waits for an answer. */
async function askSessions() {
  const live = (await api("GET", "/api/msessions?live=1")).sessions.filter((s) => !["stopped", "failed"].includes(s.status));
  $("#sessions-link").textContent = live.length ? `Sessions (${live.length})` : "Sessions";
  patch($("#agent-asks"), live.filter((s) => s.status === "approval" && s.pending.length).map((s) => h("div", { class: "ask-note", "data-key": s.id }, h("p", {}, `${AGENTS[s.agent] ?? s.agent} on ${s.machine} needs your answer: ${s.title.slice(0, 120)}`), h("a", { href: `/sessions?id=${encodeURIComponent(s.id)}` }, "Answer"))));
}
let defs = [];
async function askSchedules() {
  defs = (await api("GET", "/api/schedules")).schedules;
}
let refresh, n = 0;
async function step() {
  const [now] = await Promise.all([api("GET", "/api/home"), n++ % 3 === 0 && Promise.all([askSchedules(), askSessions()]).catch((e) => { if (!e.status) throw e; })]);
  home = now;
  if (home.update) home.update.to = localTimes(home.update.to);
  schedules = defs.map((s) => ({ ...s, last: s.lastRun, entry: home.scheduled[s.name] }));
  machinesOnline(home.machines.filter((m) => m.online).map((m) => m.id));
  draw();
}
export function start() {
  refresh = follow(step);
}
