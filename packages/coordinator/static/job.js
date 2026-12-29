// One job: how it went as a sentence, the first error in its own words, what it made, its log, and where the time went.
import { h, patch, selecting } from "./keep.js";
import { act, api, back, bar, copy, follow, head, lead, main, section, title, toast } from "./page.js";
import { ago, list, nameOf, progress, scheduleName, soon, titleOf, took } from "./words.js";
import { fmtBytes, plural } from "./model.js";

const LIVE = new Set(["queued", "running"]);
const PICTURE = /\.(png|jpe?g|webp)$/i;
let id, j, files, filesKey = "", offset = -2000, first = 0, total = 0, logDone = false, own = false;
const at = Date.now();
const log = h("div", { class: "sheet log", tabindex: 0, role: "region", "aria-label": "Log", "data-key": "log" });
const src = (f, more = "") => `/api/jobs/${id}/artifacts/file?path=${encodeURIComponent(f.path)}${more}`;

// ---------- the log ----------
const ERR = /^\s*(Traceback|not ok\b|✖|FAIL\b|panicked at|(\w+\.)*\w*(Error|Exception)\b.*:|error(\[|:| [A-Z]+\d+:)|.*\berror (CS|MSB|TS)\d+)/i;
let trace = false;
function kind(line) {
  if (line.startsWith("[maison]")) return "own";
  const t = line.replace(/^\[err\] ?/, "");
  if (/^Traceback/.test(t)) trace = true;
  const bad = trace || ERR.test(t);
  // A traceback ends with the line that isn't indented: the error itself.
  if (trace && /^\S/.test(t) && !/^Traceback/.test(t)) trace = false;
  return bad ? "err" : "";
}
async function readLog() {
  const p = await api("GET", `/api/jobs/${id}/logs?offset=${offset}&limit=2000`);
  if (!log.childNodes.length) first = p.offset;
  const end = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  for (const l of p.lines) log.append(h("span", { class: kind(l) }, l.replace(/^\[err\] ?/, "")));
  // Not every line of a long log, or the page gets slow. (Someone who scrolled up or marks some text keeps theirs.)
  while (end && log.childNodes.length > 5000 && !selecting(log)) log.firstChild.remove(), first++;
  offset = p.nextOffset;
  total = p.totalLines;
  logDone = p.done;
  if (p.lines.length && end && LIVE.has(j.status) && !selecting(log)) log.scrollTop = log.scrollHeight;
  return p.lines.length === 2000;
}

// ---------- what it made ----------
async function readFiles() {
  const a = j.artifacts, key = `${a?.status}:${a?.files}`;
  if (a?.status !== "stored" || key === filesKey) return;
  files = (await api("GET", `/api/jobs/${id}/artifacts?limit=200`)).files;
  filesKey = key;
}
function made() {
  const a = j.artifacts;
  if (!a) return [];
  if (a.status === "uploading") return [section("made", head("Files"), h("p", { class: "sub" }, "Uploading."))];
  if (a.status !== "stored") return ["over cap", "failed", "refused"].includes(a.status) ? [section("made", head("Files"), h("p", { class: "sub" }, `Not kept${a.message ? `: ${a.message}` : "."}`))] : [];
  if (!files) return [];
  const pics = files.filter((f) => PICTURE.test(f.path)).slice(0, 60), rest = files.filter((f) => !pics.includes(f));
  const all = h("a", { class: "link", href: `/api/jobs/${id}/zip`, download: true }, "Download all");
  const broke = j.page.state !== "passed" && h("p", { class: "sub" }, `Made before the job ${j.page.state === "cancelled" ? "was cancelled" : "failed"}.`);
  return [
    pics.length > 0 && section("pics", head(plural(pics.length, "picture"), all), h("div", { class: "pics" }, pics.map((f) => h("figure", { "data-key": f.path }, h("a", { href: src(f, "&inline=1"), target: "_blank", rel: "noopener" }, h("img", { src: src(f, "&inline=1"), alt: f.path, loading: "lazy" })), h("figcaption", {}, f.path.split("/").pop())))), broke),
    rest.length > 0 && section("files", head(pics.length ? `${plural(rest.length, "other file")}` : plural(a.files ?? rest.length, "file"), !pics.length && all), h("ul", { class: "sheet files" }, rest.slice(0, 50).map((f) => h("li", { "data-key": f.path }, h("a", { href: src(f), download: true }, f.path), h("span", {}, fmtBytes(f.size)))), (a.files ?? 0) > pics.length + Math.min(50, rest.length) && h("li", {}, h("span", {}, `${a.files - pics.length - Math.min(50, rest.length)} more in the download`))), !pics.length && broke),
  ];
}

// ---------- the page ----------
function leadOf(e) {
  const by = e.schedule ? ` Started by the schedule ${scheduleName(e.schedule)}.` : "";
  if (e.state === "waiting") return `Waiting for ${took(Date.now() - e.at)}. ${e.why ?? ""}${by}`;
  const on = e.machines.length ? `On ${list(e.machines)}` : "Never started";
  if (e.state === "running") return `${on}, ${took(e.tookMs)} so far.${progress(e) ? ` ${progress(e)}.` : ""}${soon(e) ? ` ${soon(e)}.` : ""}${by}`;
  return `${on}, ${ago(e.finishedAt ?? e.at)}.${by}`;
}
/** Whether a failed test is new: what the pool's earlier runs say. */
const known = (f) => f?.history && h("p", { class: "sub" }, f.history.text.replace(/^./, (c) => c.toUpperCase()));
function wrong(e) {
  const x = e.error;
  if (!x) return null;
  const t = j.tests, rest = t?.failed ? (t.passed ? `${plural(t.passed, "test")} passed.` : "") : "";
  return h("div", { class: "wrong", "data-key": "wrong" }, h("p", { class: "name" }, x.text), x.detail && h("p", {}, x.detail), x.where && h("p", {}, h("code", {}, x.where.replace(/^(.*\D):(\d+)(?::\d+)?$/, "$1, line $2"))), known(j.failures?.[0]),
    (x.more || rest) && h("p", { class: "sub" }, [x.more && `${x.more} more ${t?.failed ? (x.more === 1 ? "test" : "tests") : x.more === 1 ? "error" : "errors"} below.`, rest].filter(Boolean).join(" ")));
}
/** Failures after the first, folded: the first is at the top, unless something else went wrong before it. */
const others = () => {
  const at = j.failures?.[0]?.name === j.page.error?.text ? 1 : 0;
  return j.failures?.length > at && section("others", h("details", { "data-key": "others" }, h("summary", { class: "name" }, `${plural((j.failureCount ?? j.failures.length) - at, at ? "more failure" : "failure")}`), h("div", { class: "sheet" }, j.failures.slice(at).map((f) => h("div", { class: "row" }, h("div", { class: "grow" }, h("div", { class: "name" }, f.name), h("div", { class: "sub" }, [f.location, f.message].filter(Boolean).join(": ")), known(f)))))));
};
function times(t) {
  const all = [["Waiting", t.queueMs], ["Fetching code", t.prepMs], [j.page.command || j.page.plugin ? "Running" : "Building", t.buildMs], ["Testing", t.testMs]].filter(([, ms]) => ms >= 500), sum = all.reduce((a, [, ms]) => a + ms, 0);
  return all.length > 0 && h("section", { "data-key": "times" }, h("h3", {}, "Timing"), h("ul", { class: "time" }, all.map(([n, ms]) => h("li", {}, h("span", {}, n), h("span", {}, took(ms)), h("div", { class: "bar" }, h("i", { style: `width:${Math.max(2, Math.round((100 * ms) / sum))}%` }))))));
}
const fact = (k, v) => v && h("div", { "data-key": k }, h("dt", {}, k), h("dd", {}, v));

function draw() {
  const e = j.page, live = LIVE.has(j.status), t = j.tests;
  document.title = `${titleOf(e)}: Maison`;
  const cmd = e.command ?? (e.plugin || e.agent ? undefined : `maison run --type ${e.type} --action ${e.action}`);
  patch(main, [
    j.groupId ? back(e.piece ? "Full job" : "All jobs in this group", `/groups/${j.groupId}`) : back("All jobs", "/jobs"),
    title(e.piece ? `${nameOf(e)}, ${e.piece}: ${{ passed: `done in ${took(e.tookMs ?? 0)}`, failed: "failed", running: "running", waiting: "waiting", cancelled: "cancelled" }[e.state]}` : titleOf(e)), lead(leadOf(e)), wrong(e),
    cmd && h("div", { class: "sheet cmdline", "data-key": "cmd" }, h("code", {}, cmd), h("button", { type: "button", class: "second", onclick: () => copy(cmd) }, "Copy")),
    h("div", { class: "two", "data-key": "two" },
      h("div", {}, ...made(), others(),
        j.aiSummary && section("ai", head("AI summary"), h("div", { class: "sheet row" }, h("div", { class: "grow" }, h("div", { style: "white-space:pre-line" }, j.aiSummary.text), h("div", { class: "sub" }, `${j.aiSummary.label.split(";")[0].replace(/^AI-generated by /, "Generated by ")}. Check it against the log.`)))),
        j.agent?.answer && section("answer", head("Answer"), h("div", { class: "sheet row" }, h("div", { class: "grow", style: "white-space:pre-line" }, j.agent.answer))),
        section("log", head("Log", h("label", { class: "check" }, h("input", { type: "checkbox", id: "own", checked: own, onchange: (x) => { own = x.currentTarget.checked; log.classList.toggle("all", own); } }), "Show Maison's log lines")),
          h("div", { "data-key": "logbox", id: "logbox", "data-own": true }), first > 0 && h("p", { class: "sub" }, `Showing the last ${(total - first).toLocaleString()} of ${total.toLocaleString()} lines. Download the log to see all of it.`), total === 0 && h("p", { class: "sub" }, live ? "No output yet." : "No output."))),
      h("aside", { "data-key": "aside" },
        h("div", { class: "buttons" },
          live && !e.piece && act("Cancel job", "second", async () => { await api("POST", `/api/jobs/${id}/cancel`); toast("Cancelled."); void refresh(); }),
          !live && e.again && act("Run again", "primary", async () => location.assign(`/jobs/${(await api("POST", `/api/jobs/${id}/again`)).jobId}`)),
          total > 0 && h("a", { class: "second", href: `/api/jobs/${id}/logs?download=1`, download: `${id}.log` }, "Download log")),
        progress(e) && live && bar(e.done / e.total, "Progress"),
        !live && times(e.timings),
        h("section", { "data-key": "facts" }, h("h3", {}, "Details"), h("dl", {},
          fact("Project", e.project), fact("Machine", list(e.machines)), fact("Tests", t && `${t.passed.toLocaleString()} passed, ${t.failed.toLocaleString()} failed${t.skipped ? `, ${t.skipped.toLocaleString()} skipped` : ""}`),
          fact("Memory", j.peak?.jobMB && `${j.peak.jobMB >= 1024 ? `${(j.peak.jobMB / 1024).toFixed(1)} GB` : `${j.peak.jobMB} MB`} at most`),
          fact("Attempts", j.attempts > 1 && `${j.attempts}${j.retriedBecause ? `: ${j.retriedBecause}` : ""}`), fact("Kept folder", j.kept && `${j.kept.dir} on ${j.kept.worker ?? "the machine"}, until ${new Date(j.kept.until).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`),
          fact("Files kept until", j.artifacts?.expiresAt && new Date(j.artifacts.expiresAt).toLocaleDateString([], { day: "numeric", month: "long" })), fact("Job ID", id)))))
  ].filter(Boolean));
  const box = document.querySelector("#logbox");
  if (box && log.parentNode !== box) box.replaceChildren(log);
  log.hidden = total === 0;
}
let refresh;
export function start(which) {
  id = which;
  refresh = follow(async () => {
    j = await api("GET", `/api/jobs/${id}?page=1`);
    let full = await readLog();
    while (full) full = await readLog();
    await readFiles();
    draw();
    if (LIVE.has(j.status) || !logDone) return true;
    // Its files, and a local model's words about a failure, can come a little after the job ends.
    return ["pending", "uploading"].includes(j.artifacts?.status) || (j.status === "failed" && !j.aiSummary) ? Date.now() - at < 180_000 : false;
  }, 1500);
}
