// A job split over machines (a render's frames, a video's parts, tests), or the same job on every system: how far it
// is, each piece, who does the work, and why the other machines aren't used. Or a search for the commit that broke
// something: what it found, and each commit. Or an app that stays open: its pictures from every machine, step by step.
import { h, patch } from "./keep.js";
import { act, api, back, bar, follow, head, jobRow, lead, main, row, section, title, toast } from "./page.js";
import { about, ago, cap, card, list, nameOf, notUsed, scheduleName, soon, titleOf, took } from "./words.js";
import { plural } from "./model.js";

const STATE = { queued: "waiting", running: "running", passed: "passed", failed: "failed", error: "failed", timeout: "failed", cancelled: "cancelled" };
const STAGES = { length: "Measuring the input", join: "Joining the pieces", check: "Checking the result", list: "Listing the tests" };
const OSES = { windows: "Windows", macos: "macOS", linux: "Linux" };
const COMMITS = { passed: "Passed", failed: "Failed", unknown: "Can't be tested", running: "Running", waiting: "Not tested yet", skipped: "Not needed" };
let id, g;

function leadOf(e) {
  const units = e.units ?? "pieces", all = (e.total ?? 0).toLocaleString(), by = e.schedule ? ` Started by the schedule ${scheduleName(e.schedule)}.` : "";
  if (e.state === "waiting") return `${e.why ?? "Not started yet."}${by}`;
  if (e.state === "running" && e.bisect) return `${plural(g.total ?? 0, "commit")} on ${OSES[e.bisect.os]}, ${took(e.tookMs)} so far.`;
  if (e.kind === "app") return `On ${list(e.machines)}, ${e.state === "running" ? `${took(e.tookMs)} so far. It closes after 10 minutes without a step.` : `for ${took(e.tookMs ?? 0)}, ${ago(e.finishedAt ?? e.at)}.`}`;
  if (e.state === "running") return `${e.kind === "split" ? `${e.done.toLocaleString()} of ${all} ${units}, ` : ""}${took(e.tookMs)} so far. ${soon(e) ? `${soon(e)}.` : ""}${by}`;
  const when = ago(e.finishedAt ?? e.at);
  if (e.bisect) return `${plural(g.total ?? 0, "commit")} on ${OSES[e.bisect.os]}, in ${took(e.tookMs ?? 0)}, ${when}.`;
  if (e.kind !== "split") return `On ${list(e.machines)}, ${when}.${by}`;
  return `${e.state === "passed" ? `All ${all} ${units}` : `${e.done.toLocaleString()} of ${all} ${units}`}, in ${took(e.tookMs ?? 0)}, ${when}.${by}`;
}
function piece(j) {
  const s = STATE[j.status] ?? "waiting", f = j.frames, label = j.shard ? j.shard.label.replace(/^(\w+) (-?\d+)-(-?\d+)$/, "$2 to $3") : j.stage && STAGES[j.stage] ? STAGES[j.stage] : (OSES[j.os] ?? j.os ?? j.jobId);
  const time = j.durationSec !== undefined ? took(j.durationSec * 1000) : s === "running" ? (f && f.total > 1 ? `${f.done} of ${f.total}` : `${took((j.runningForSec ?? 0) * 1000)} so far`) : "";
  return h("a", { class: `k-${s}`, href: `/jobs/${j.jobId}`, "data-key": j.jobId }, h("b", {}, label), j.worker && s !== "waiting" ? j.worker : s === "waiting" ? "Waiting" : "", h("br"), s === "failed" ? `Failed, ${time}` : s === "cancelled" ? "Cancelled" : time);
}
/** What a search for a commit says (its first line is the heading's), and its commits, the newest first. */
function search() {
  const [, ...says] = g.text.split("\n");
  const commit = (c) => {
    const s = COMMITS[c.state] ?? c.state, job = c.jobs.at(-1);
    return h("a", { class: `k-${{ unknown: "cancelled", skipped: "waiting" }[c.state] ?? c.state}`, "data-key": c.sha, ...(job ? { href: `/jobs/${job}` } : {}) }, h("b", {}, c.sha.slice(0, 7)), c.subject, h("br"), c.jobs.length > 1 ? `${s}, ${c.jobs.length} runs` : s);
  };
  return [
    section("result", head(g.done ? "Result" : "So far"), h("div", { class: "sheet" }, h("div", { class: "row" }, h("div", { class: "grow" }, says.map((l) => h("p", { style: "margin:4px 0" }, /^ {2}(git|maison) /.test(l) ? h("code", {}, l.trim()) : cap(l.trim()))))))),
    section("commits", head("Commits"), h("div", { class: "pieces" }, [...g.commits].reverse().map(commit)), g.commits.length <= g.total && h("p", { class: "sub" }, "Only the commits that matter are shown.")),
  ];
}
/** What an open app looked like on each machine, the newest step first, and why it isn't open any more. */
function opened() {
  const src = (f) => `/api/apps/${id}/pictures/${encodeURIComponent(f)}`;
  const picture = (s, m, p) =>
    h("figure", { "data-key": p.file }, h("a", { href: src(p.full), target: "_blank", rel: "noopener" }, h("img", { src: src(p.file), alt: `${g.page.project} on ${m}, ${s.n ? `step ${s.n}` : "just opened"}, picture ${p.n}`, width: p.w, height: p.h })),
      h("figcaption", {}, h("b", {}, m), `: ${p.title}${p.others.length ? `. Also open: ${p.others.join(", ")}` : ""}`));
  const step = (s) => {
    const by = Object.entries(s.results).sort(([a], [b]) => a.localeCompare(b));
    return section(`step-${s.n}`, head(s.n ? `Step ${s.n}` : "Just opened", s.n > 0 && h("code", {}, s.steps.join(", "))),
      by.some(([, r]) => r.pictures.length) && h("div", { class: "pics apps" }, by.flatMap(([m, r]) => r.pictures.map((p) => picture(s, m, p)))),
      by.filter(([, r]) => r.why ?? r.ended).map(([m, r]) => h("p", { "data-key": `why-${m}` }, h("b", {}, m), `: ${r.ended ?? r.why}`)),
      by.filter(([, r]) => r.printed.trim()).map(([m, r]) => h("details", { "data-key": `said-${s.n}-${m}` }, h("summary", {}, `What it printed on ${m}`), h("pre", { class: "log sheet" }, r.printed.trim()))),
      s.pending && h("p", { class: "sub" }, s.n ? "Taking pictures." : "Opening."));
  };
  const state = (m) => (m.state === "open" ? "Open" : m.state === "opening" ? "Opening" : m.why && m.why !== "closed" ? cap(m.why) : "Closed");
  return [
    ...[...g.steps].reverse().map(step),
    section("who", head("Machines"), h("div", { class: "sheet" }, g.machines.map((m) => row(m.machine, m.machine, state(m), h("a", { class: "link", href: `/jobs/${m.jobId}`, "aria-label": `Log of ${m.machine}` }, "Log"))))),
  ];
}
function draw() {
  const e = g.page, live = ["running", "waiting"].includes(e.state), split = e.kind === "split", units = e.units ?? "pieces", verb = e.plugin?.name === "blender-render" ? "render" : "job";
  document.title = `${titleOf(e)}: Maison`;
  const stored = [...g.jobs, ...(g.stages ?? [])].some((j) => j.artifacts?.status === "stored");
  const all = [...(g.stages ?? []).filter((s) => ["length", "list"].includes(s.stage)), ...[...g.jobs].sort((a, b) => (a.shard?.index ?? 0) - (b.shard?.index ?? 0)), ...(g.stages ?? []).filter((s) => !["length", "list"].includes(s.stage))];
  const failed = all.filter((j) => STATE[j.status] === "failed"), off = e.kind === "app" ? g.leftOut.map((x) => [x.machine, cap(x.why)]) : (g.notUsed ?? []).map(notUsed), own = e.bisect ? search : e.kind === "app" && opened;
  patch(main, [
    back("All jobs", "/jobs"), title(titleOf(e)), lead(leadOf(e)),
    e.error && !e.bisect && h("div", { class: "wrong", "data-key": "wrong" }, h("p", { class: "name" }, e.error.text), e.error.detail && h("p", {}, e.error.detail), e.error.where && h("p", {}, h("code", {}, e.error.where)), failed.length > 1 && h("p", { class: "sub" }, `${plural(failed.length, "piece")} failed. Showing the first.`)),
    split && h("div", { class: "big", "data-key": "big" }, bar(e.total ? e.done / e.total : 0, `${cap(units)} done`)),
    h("div", { class: "buttons", "data-key": "buttons", ...(split ? {} : { style: "margin-top:20px" }) },
      live && e.kind === "app" && act("Close the app", "second", async () => { await api("POST", `/api/apps/${id}/close`, {}); toast("Closed."); void refresh(); }),
      live && e.kind !== "app" && act(e.bisect ? "Stop looking" : `Cancel ${verb}`, "second", async () => { await api("POST", `/api/groups/${id}/cancel`); toast("Cancelled."); void refresh(); }),
      !live && stored && h("a", { class: "primary", href: `/api/groups/${id}/zip`, download: true }, units === "frames" ? "Download frames" : "Download files"),
      !live && e.again && act(verb === "render" ? "Render again" : "Run again", stored ? "second" : "primary", async () => location.assign(`/groups/${(await api("POST", `/api/groups/${id}/again`)).groupId}`))),
    ...(own ? own() : []),
    all.length > 0 && !own && section("pieces", head(split ? cap(units) : "Systems"), h("div", { class: "pieces" }, all.map(piece)), g.pending && h("p", { class: "sub" }, `${cap(g.pending)}.`)),
    g.tally?.score && section("score", head(g.tally.score.label), h("div", { class: "sheet" }, row("score", `${g.tally.score.pct ?? 0}%`, `${g.tally.score.detected.toLocaleString()} of ${g.tally.score.total.toLocaleString()}`))),
    g.where?.length > 0 && section("who", head("Machines"), h("div", { class: "sheet" }, g.where.map((w) => {
      const tool = /(\w+)@([\d.]+)/.exec(w.why), on = [tool && `${cap(tool[1])} ${tool[2]}`, e.plugin && e.cards[w.worker] && `on ${card(e.cards[w.worker])}`].filter(Boolean).join(" ");
      return h("div", { class: "row", "data-key": w.worker }, h("div", { class: "grow" }, h("div", { class: "name" }, w.worker), on && h("div", { class: "sub" }, cap(on))), h("div", { class: "end st" }, `${w.items.toLocaleString()} ${units}`));
    }))),
    off.length > 0 && section("off", h("details", { "data-key": "off" }, h("summary", { class: "name" }, "Machines not used"), h("div", { class: "sheet" }, off.map(([m, why]) => row(m, m, why))))),
    g.remarks && section("said", head(cap(g.remarks.label)), h("div", { class: "sheet" }, g.remarks.states.map((s) => row(s.state, cap(s.state), s.values.map((v) => (v.why ? `${v.value} (${v.why})` : v.value)).join(", "))))),
  ].filter(Boolean));
  return live || g.done === false;
}
let refresh;
export function start(which) {
  id = which;
  refresh = follow(async () => {
    g = await api("GET", `/api/groups/${encodeURIComponent(id)}?page=1`);
    return draw();
  });
}
