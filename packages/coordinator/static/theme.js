// The theme switch on every page (review item 8): System, Light or Dark, as a three-way switch that shows the
// current choice (the old single button said "Light" while the page was dark). The choice is kept in localStorage;
// System follows the operating system, also when it changes while the page is open.
import { store } from "./keep.js";

const KEY = "maison-theme";
const CHOICES = [
  ["system", "System"],
  ["light", "Light"],
  ["dark", "Dark"],
];

function apply(choice) {
  const dark = choice === "dark" || (choice === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
}

/** Replace the page's #theme button (if any) with the switch, and apply the saved choice. */
export function initTheme() {
  const saved = store.get(KEY);
  let choice = saved === "light" || saved === "dark" ? saved : "system";
  apply(choice);
  const old = document.getElementById("theme");
  if (!old) return;
  const box = document.createElement("div");
  box.className = "seg theme-switch";
  box.id = "theme";
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", "Theme");
  const buttons = CHOICES.map(([value, label]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.dataset.theme = value;
    b.setAttribute("aria-pressed", String(value === choice));
    b.title = value === "system" ? "Follow the system's light or dark setting" : `Always ${label.toLowerCase()}`;
    b.addEventListener("click", () => {
      choice = value;
      if (value === "system") store.set(KEY, "system");
      else store.set(KEY, value);
      for (const x of buttons) x.setAttribute("aria-pressed", String(x === b));
      apply(choice);
    });
    return b;
  });
  box.append(...buttons);
  old.replaceWith(box);
  matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => choice === "system" && apply(choice));
}
