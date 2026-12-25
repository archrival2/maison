// The dashboard: one page that shows what its address asks for. Each part is a file of its own, loaded when needed.
import { $ } from "./page.js";
import { initTheme } from "./theme.js";
import { pollAsking } from "./waiting.js";

initTheme();
const [, at, id] = location.pathname.split("/");
const PARTS = {
  "": () => import("./home.js").then((m) => m.start()),
  jobs: () => (id ? import("./job.js").then((m) => m.start(id)) : import("./jobs.js").then((m) => m.start())),
  groups: () => import("./split.js").then((m) => m.start(id)),
  machines: () => import("./machine.js").then((m) => m.start(decodeURIComponent(id))),
};
for (const a of document.querySelectorAll(".pages a")) if (a.pathname === (at === "jobs" || at === "groups" ? "/jobs" : "/")) a.setAttribute("aria-current", "page");
void pollAsking();
await PARTS[at]();
$("main").dataset.ready = "1";
