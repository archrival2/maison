// Every job the pool still has, newest first, by day. A job split over machines is one line. The filters are in the
// page's address, so a link or the back button brings them back.
import { h, patch } from "./keep.js";
import { act, api, follow, head, jobRows, lead, main, section, title } from "./page.js";
import { dayName, STATES } from "./words.js";
import { plural } from "./model.js";

const PAGE = 30, MOST = 200; // MOST: the coordinator gives no more at once
const filter = Object.fromEntries(["project", "machine", "state"].map((k) => [k, new URLSearchParams(location.search).get(k) ?? ""]));
/** The last answer, every job shown, how many of them to ask for again, and whether there are older ones. */
let first, list = [], want = PAGE, more = false;
const ask = (o) => api("GET", `/api/entries?${new URLSearchParams(Object.entries({ limit: PAGE, ...filter, ...o }).filter(([, v]) => v))}`);

function set(key, value) {
  filter[key] = value;
  const q = new URLSearchParams(Object.entries(filter).filter(([, v]) => v)).toString();
  history.replaceState(null, "", `/jobs${q ? `?${q}` : ""}`);
  list = [];
  want = PAGE;
  first = undefined;
  void refresh();
}
const pick = (key, all, options) => h("select", { "aria-label": all, "data-key": `f:${key}`, onchange: (e) => set(key, e.currentTarget.value) }, h("option", { value: "" }, all), options.map(([v, t]) => h("option", { value: v, selected: filter[key] === v }, t)));

function draw() {
  const now = Date.now(), days = Map.groupBy(list, (e) => dayName(e.at, now)), some = Object.values(filter).some(Boolean);
  document.title = "Jobs: Maison";
  const opt = (xs, k) => [...new Set([...xs, ...(filter[k] ? [filter[k]] : [])])].map((x) => [x, x]);
  patch(main, [
    title("Jobs"), lead(`Jobs from the last ${plural(first.keepDays, "day")}, newest first.`),
    h("div", { class: "filters", "data-key": "filters" }, pick("project", "All projects", opt(first.projects, "project")), pick("machine", "All machines", opt(first.machines, "machine")), pick("state", "Any result", Object.entries(STATES))),
    ...[...days].map(([d, es]) => section(`day:${d}`, head(d), jobRows(es, now))),
    !list.length && section("none", h("div", { class: "sheet row" }, h("p", { class: "grow none" }, some ? "No matching jobs." : "No jobs yet."), some && h("button", { type: "button", class: "link", onclick: () => { filter.project = filter.machine = ""; set("state", ""); } }, "Show all jobs"))),
    more && section("older", act("Show older jobs", "second", async () => { const p = await ask({ before: list.at(-1).at }), seen = new Set(list.map((e) => e.id)); list = [...list, ...p.entries.filter((e) => !seen.has(e.id))]; want = list.length; more = p.more; draw(); })),
  ].filter(Boolean));
}
/** The newest `want` jobs as they are now. */
async function newest() {
  const p = await ask({ limit: Math.min(MOST, want) }), entries = [...p.entries];
  let last = p;
  while (last.more && last.entries.length && entries.length < want) entries.push(...(last = await ask({ before: entries.at(-1).at, limit: Math.min(MOST, want - entries.length) })).entries);
  return { ...p, entries, more: last.more };
}
let refresh;
export function start() {
  refresh = follow(async () => {
    const was = JSON.stringify(filter), p = await newest();
    if (was !== JSON.stringify(filter)) return true; // the filter changed meanwhile: that answer is on its way
    // What slides off the end as new jobs come in stays in the list, up to MOST, and is asked for with the rest from
    // then on. One that is missing further up no longer fits the filter.
    const ids = new Set(p.entries.map((e) => e.id)), end = p.entries.at(-1)?.at, slid = p.more ? list.filter((e) => !ids.has(e.id) && e.at <= end) : [];
    if (!slid.length) more = p.more;
    list = [...p.entries, ...slid];
    want = Math.max(want, Math.min(MOST, list.length));
    if (list.length > want) (list.length = want), (more = true);
    first = p;
    draw();
    return true;
  }, 4000);
}
