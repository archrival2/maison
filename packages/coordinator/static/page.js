// What the dashboard's own pages share: asking the pool, saying when it doesn't answer, and the parts they are built
// from (a job's row, a result's mark, a bar). Everything the pool sends is set as text, never as markup.
import { h, patch } from "./keep.js";
import { parts } from "./session-words.js";
import { aboutOf, nameOf, stateWord, took } from "./words.js";

export const $ = (s) => document.querySelector(s);
export const main = $("main");
/** A line with its `code` and **bold** parts. */
export const inline = (t) => parts(t).map((x) => (x.code ? h("code", {}, x.code) : x.bold ? h("strong", {}, x.bold) : x.text));

export async function api(method, path, body) {
  const r = await fetch(path, { method, cache: "no-store", ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  if (r.status === 401) {
    location.assign(`/signin#next=${encodeURIComponent(location.pathname + location.search)}`);
    return new Promise(() => {});
  }
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(r.status === 403 ? "This browser has view-only access, so it can't start or stop jobs." : (b.error ?? b.message ?? `The pool returned an error (${r.status}).`)), { status: r.status });
  return b;
}

/**
 * Ask again and again while the page is open: `step` asks and draws, and returns whether to go on. When the pool
 * doesn't answer the page stays as it is and says so at the top.
 */
export function follow(step, ms = 2000) {
  let timer, busy = false, again = false;
  const run = async () => {
    clearTimeout(timer);
    if (busy) return void (again = true);
    busy = true;
    let more = true;
    try {
      more = await step();
      $("#trouble").hidden = true;
    } catch (e) {
      if (e.status === 404) return void missing();
      if (e.status || e instanceof TypeError) {
        $("#trouble").textContent = e.status ? e.message : "Can't reach the pool. Showing the last known state and retrying.";
        $("#trouble").hidden = false;
      } else throw e;
    } finally {
      busy = false;
      if (again) (again = false), queueMicrotask(run);
      else if (more !== false) timer = setTimeout(run, document.hidden ? ms * 5 : ms);
    }
  };
  document.addEventListener("visibilitychange", () => !document.hidden && run());
  void run();
  return run;
}
function missing() {
  document.title = "Not found: Maison";
  patch(main, [title("Not found"), lead("It may have been deleted. Finished jobs are kept for the time set in Settings, under Jobs."), h("section", {}, h("a", { class: "second", href: "/jobs" }, "All jobs"))]);
}

let timer;
/** A short message over the page. */
export function toast(text) {
  clearTimeout(timer);
  $("#toast").replaceChildren(h("div", { class: "toast" }, h("p", {}, text)));
  timer = setTimeout(() => $("#toast").replaceChildren(), 5000);
}
/** A button that does something in the pool: off while it does, and what goes wrong is said. */
export const act = (text, cls, fn, props = {}) =>
  h("button", { type: "button", class: cls, ...props, onclick: async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try {
      await fn();
    } catch (x) {
      toast(x instanceof TypeError ? "Can't reach the pool. Try again in a moment." : x.message);
    } finally {
      b.disabled = false;
    }
  } }, text);
export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied.");
  } catch {
    toast("Couldn't copy. Select the text and copy it instead.");
  }
}

// ---------- parts ----------
export const title = (t) => h("h2", { tabindex: "-1" }, t);
export const lead = (t) => h("p", { class: "lead" }, t);
export const back = (text, href) => h("div", { class: "back" }, h("a", { class: "link", href }, text));
export const head = (t, ...x) => h("div", { class: "head" }, h("h3", {}, t), ...x);
export const section = (key, ...kids) => h("section", { "data-key": key }, ...kids);
export const row = (key, name, sub, ...end) => h("div", { class: "row", "data-key": key }, h("div", { class: "grow" }, h("div", { class: "name" }, name), sub && h("div", { class: "sub" }, sub)), ...end);
export const bar = (part, label) => {
  const n = Math.max(0, Math.min(100, Math.round(part * 100)));
  return h("div", { class: "bar", role: "meter", "aria-valuenow": n, "aria-valuemin": 0, "aria-valuemax": 100, "aria-label": label }, h("i", { style: `width:${n}%` }));
};

const NS = "http://www.w3.org/2000/svg";
const line = (d) => ["path", { d, fill: "none", "stroke-width": 2 }];
const RING = ["circle", { cx: 11, cy: 11, r: 9, fill: "none", stroke: "currentColor", "stroke-width": 2 }];
const DISC = ["circle", { cx: 11, cy: 11, r: 10, fill: "currentColor" }];
const over = ([t, a], stroke) => [t, { ...a, stroke }];
const SHAPES = {
  passed: [DISC, over(line("M6.5 11.5l3 3 6-6.5"), "var(--sheet)")],
  failed: [DISC, over(line("M7.5 7.5l7 7m0-7l-7 7"), "var(--sheet)")],
  running: [RING, over(line("M11 6v5l3 2"), "currentColor")],
  waiting: [RING, over(line("M8.5 7.5v7m5-7v7"), "currentColor")],
  cancelled: [RING, over(line("M5 17L17 5"), "currentColor")],
  news: [RING, over(line("M11 15.5V7m-3.6 3.4L11 6.8l3.6 3.6"), "currentColor")],
  warn: [["path", { d: "M11 1.5l10 18H1z", fill: "currentColor" }], over(line("M11 8v5m0 2v2"), "var(--sheet)")],
};
/** A result's mark: its shape says it as well as its colour, and the word is beside it. */
export function mark(state) {
  const s = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ class: `mark ${state}`, viewBox: "0 0 22 22", "aria-hidden": "true" })) s.setAttribute(k, v);
  for (const [tag, at] of SHAPES[state]) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(at)) n.setAttribute(k, v);
    s.append(n);
  }
  return s;
}

/** One job in a list: what it was, where and when, how it ended and how long it took. */
export const jobRow = (e, now) =>
  h("a", { class: "row job", href: e.href, "data-key": e.id }, mark(e.state),
    h("div", { class: "grow" }, h("span", { class: "name one", title: e.command }, nameOf(e)), h("span", { class: "sub one" }, aboutOf(e, now))),
    h("div", { class: "end" }, h("div", { class: `st ${e.state}` }, stateWord(e)), e.tookMs !== undefined && h("div", { class: "sub" }, e.state === "running" ? `${took(e.tookMs)} so far` : took(e.tookMs))));
export const jobRows = (es, now) => h("div", { class: "sheet" }, es.map((e) => jobRow(e, now)));
