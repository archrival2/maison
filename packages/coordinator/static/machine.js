// One machine: how busy it is, what it can do, its latest jobs, and what is in it.
import { h, patch, remember } from "./keep.js";
import { act, api, back, bar, follow, head, jobRows, lead, main, row, section, title, toast } from "./page.js";
import { AGENTS, canDo, card, doing, extras, idle, list, osName, span, speed } from "./words.js";
import { fmtBytes, hardwareView } from "./model.js";

let id, m;
const gb = (mb) => (mb >= 10_240 ? Math.round(mb / 1024) : Math.round(mb / 102.4) / 10);

function leadOf() {
  const gpus = m.gpus.length ? m.gpus : (m.hardware?.gpus ?? []), own = gpus.find((g) => !g.integrated) ?? gpus[0];
  const what = `${[osName(m.os), own && card(own.name)].filter(Boolean).join(", ")}.`;
  if (!m.online) return `${what} Offline for ${span(Date.now() - m.lastSeen)}.`;
  if (m.problem) return `${what} Can't run jobs: ${m.problem}`;
  return `${what} ${m.running.length ? `${list(m.running.slice(0, 2).map((e, i) => (i ? doing(e).replace(/^(Rendering|Running|Testing|Building|Encoding|Taking|Making|Training|Converting|Exporting)/, (w) => w.toLowerCase()) : doing(e))))}.` : m.paused ? "Paused." : "Ready."} ${idle(m.idleSec)}`;
}
const meter = (name, part, text) => h("div", { "data-key": name }, h("span", { class: "name" }, name), bar(part, name), h("div", { class: "sub" }, text));
function meters() {
  const used = m.memTotalMB - m.memFreeMB, g = m.gpus.find((x) => !x.integrated) ?? m.gpus[0];
  return h("div", { class: "sheet meters" },
    m.cpu !== undefined && meter("Processor", m.cpu / 100, `${m.cpu}% used`),
    m.memFreeMB > 0 && meter("Memory", used / m.memTotalMB, `${gb(used)} of ${gb(m.memTotalMB)} GB used`),
    g && meter("Graphics", g.busy / 100, `${g.busy}% used`),
    g && !g.integrated && g.totalMB > 0 && meter("Graphics memory", g.usedMB / g.totalMB, `${gb(g.usedMB)} of ${gb(g.totalMB)} GB used`));
}
/** What it is built from, folded: the same facts as `maison workers --hardware`. */
function hardware() {
  if (!m.hardware) return null;
  const v = hardwareView(m.hardware), r = (k, ...lines) => row(k, k, lines.filter(Boolean).flatMap((l, i) => (i ? [h("br"), l] : [l])));
  return remember(h("details", { "data-key": "hw", style: "margin-top:14px" }, h("summary", { class: "name" }, "Hardware"), h("div", { class: "sheet" }, r("Processor", v.cpu), r("Memory", v.memory), ...v.gpus.map((g) => r(g.line.split(",")[0], g.line.split(", ").slice(1).join(", "), g.apis)), ...v.disks.map((d) => r(d.role || "Disk", d.line, d.speed)), r("Virtual machines", v.virt))), `hw:${m.id}`);
}
const named = (xs) => list([...new Set(xs)].map((a) => AGENTS[a] ?? a));

function draw() {
  document.title = `${m.id}: Maison`;
  const agents = m.agents.length ? named(m.agents) : "None", rest = m.agentsOff.filter((a) => !/not installed|isn't installed/i.test(a.why));
  patch(main, [
    back("Dashboard", "/"), title(m.id), lead(leadOf()),
    m.online && section("load", meters()),
    section("can", head("Capabilities", m.online && m.rescan && act("Check for new tools", "link", async () => { toast("Checking. This can take a minute."); const r = await api("POST", `/api/workers/${encodeURIComponent(id)}/rescan`); toast(r.tools ? "Capabilities updated." : "The check starts when the running job finishes."); void refresh(); })),
      h("div", { class: "sheet" }, canDo(m).map(([a, b]) => row(a, a, b)))),
    m.latest.length > 0 && section("latest", head("Latest jobs", h("a", { class: "link", href: `/jobs?machine=${encodeURIComponent(id)}` }, "All jobs")), jobRows(m.latest)),
    section("about", head("Details", h("a", { class: "link", href: `/settings#machine-${encodeURIComponent(id)}` }, "Machine settings")),
      h("div", { class: "sheet" }, [["Free disk space", fmtBytes(m.diskFreeMB * 1048576)], ["Speed", speed(m.rank)], ["AI agents", `${agents}${rest.length ? `. ${rest.map((a) => `${AGENTS[a.agent] ?? a.agent}: ${a.why}`).join(". ")}` : ""}`], ["Extras", extras(m)], ["Version", m.current ? m.version : `${m.version} (different from the pool)`]].filter(([, v]) => v).map(([k, v]) => h("div", { class: "row", "data-key": k }, h("div", { class: "grow name" }, k), h("div", { class: "end sub", style: "white-space:normal" }, v)))), hardware()),
  ].filter(Boolean));
}
let refresh;
export function start(which) {
  id = which;
  refresh = follow(async () => {
    m = await api("GET", `/api/machines/${encodeURIComponent(id)}`);
    draw();
    return true;
  });
}
