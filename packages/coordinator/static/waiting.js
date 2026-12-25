// Machines that ask to join and browsers that ask to sign in, at the top of the dashboard: who asks, the code its own
// screen shows, Approve and Deny.
// Only the owner's browsers see them. Another browser is told so, with a way to sign in as the owner. Names come from whoever asked, so they are only ever set as text.
import { on, patch } from "./keep.js";

const POLL_MS = 3000;
/** How long an approved machine is mentioned while it finishes and starts. */
const STARTING_MS = 10 * 60_000;
const box = document.querySelector("#asking");
let requests = [];
/** Whether this browser is signed in as something other than the owner, and what went wrong changing that. */
let notOwner = false;
let stuck = "";
/** How long a browser that was signed in is mentioned. */
const SIGNED_IN_MS = 10_000;
/** What was approved here: a machine until it shows up, a browser for a moment. Key -> { text, until, machine? }. */
const approved = new Map();
const errors = new Map();
let online = new Set();

const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids.filter(Boolean));
  return n;
};

const kindOf = (os) => (/^win32/.test(os) ? "A Windows PC" : /^darwin/.test(os) ? "A Mac" : /^linux/.test(os) ? "A Linux computer" : "A computer");

/** What the person reads before approving. */
export function describe(r) {
  const at = ` at ${r.address.replace(/^::ffff:/, "")}`;
  if (r.browser) return { title: "A browser wants to sign in", text: `${r.browser}${at}. Approve only if its page shows this code. It will have full access to your pool.` };
  if (r.kind === "helper") return { title: `${r.machine ?? r.workerId} wants to turn on its extras`, text: `${kindOf(r.os)}${at}. Approve only if setup, or the helper's log, shows this code there. The machine's user chooses which extras to turn on.` };
  const title = `${r.workerId} wants to join your pool`;
  if (!r.code) return { title, text: `${kindOf(r.os)}${at}. Its version of Maison is too old to show a code. Check it on the Access page before you approve it.` };
  const again = r.online ? ` It will replace the machine with the same name, which is online now.` : r.known ? ` It will replace the earlier ${r.workerId}.` : "";
  return { title, text: `${kindOf(r.os)}${at}. Approve only if its screen shows this code.${r.cli ? " It will run jobs, and its user can send jobs." : ""}${again}` };
}

async function answer(r, yes) {
  errors.delete(r.id);
  try {
    const res = await fetch(`/api/${r.browser ? "signins" : "pairing"}/${encodeURIComponent(r.id)}${yes ? "/approve" : ""}`, { method: yes ? "POST" : "DELETE", headers: { "content-type": "application/json" }, ...(yes ? { body: "{}" } : {}) });
    if (!res.ok) throw new Error(res.status === 404 ? "This request has expired." : res.status === 409 ? "Sign in on this browser first." : `The pool returned an error (${res.status}). Try again.`);
    if (yes && r.browser) approved.set(r.id, { text: `${r.browser} approved.`, until: Date.now() + SIGNED_IN_MS });
    if (yes && r.kind === "worker") approved.set(r.workerId, { text: `${r.workerId} approved. Finish setup on that machine.`, until: Date.now() + STARTING_MS, machine: r.workerId });
    if (yes && r.kind === "helper") approved.set(r.id, { text: `The extras of ${r.machine ?? r.workerId} approved.`, until: Date.now() + SIGNED_IN_MS });
    requests = requests.filter((x) => x.id !== r.id);
  } catch (e) {
    errors.set(r.id, e.message);
  }
  render();
}

/** End this browser's sign-in and ask for the owner's: the sign-in page shows the code, then comes back here. */
async function asOwner() {
  const r = await fetch("/api/session", { method: "DELETE" }).catch(() => undefined);
  if (r?.ok) return location.assign(`/signin#next=${encodeURIComponent(location.pathname + location.search + location.hash)}`);
  stuck = " Can't reach the pool. Try again in a moment.";
  render();
}

function render() {
  const cards = requests.map((r) => {
    const { title, text } = describe(r);
    const card = el(
      "section",
      { class: "ask", "data-key": r.id, "aria-label": title },
      el("div", { class: "who" }, el("h2", {}, title), el("p", {}, text), errors.has(r.id) && el("p", { class: "problem", role: "alert" }, errors.get(r.id))),
      r.code && el("div", { class: "code" }, r.code),
      el("div", { class: "answers" }),
    );
    const deny = on(el("button", { type: "button", "data-acts": "" }, "Deny"), "click", () => answer(r, false));
    const ok = r.code ? on(el("button", { type: "button", class: "yes", "data-acts": "" }, "Approve"), "click", () => answer(r, true)) : el("a", { href: "/access" }, "Open the Access page");
    card.lastChild.append(deny, ok);
    return card;
  });
  for (const [key, a] of approved) if (online.has(a.machine) || Date.now() > a.until) approved.delete(key);
  for (const [key, a] of approved) cards.push(el("p", { class: "ask-note", "data-key": `ok:${key}` }, a.text));
  if (notOwner)
    cards.push(
      el(
        "div",
        { class: "ask-note", "data-key": "not-owner" },
        el("p", {}, `This browser isn't signed in as the owner, so it can't approve requests or change access.${stuck}`),
        on(el("button", { type: "button" }, "Sign in as the owner"), "click", asOwner),
      ),
    );
  patch(box, cards);
}

/** The machines online now, from the dashboard's own poll. */
export function machinesOnline(ids) {
  online = new Set(ids);
}

export async function pollAsking() {
  try {
    const all = await Promise.all(["pairing", "signins"].map((what) => fetch(`/api/${what}`, { cache: "no-store" })));
    notOwner = all.some((r) => r.status === 403);
    if (notOwner) requests = [];
    else if (all.every((r) => r.ok)) requests = (await Promise.all(all.map((r) => r.json()))).flatMap((b) => b.requests).filter((x) => x.state === "waiting").sort((a, b) => a.at - b.at);
  } catch {} // the dashboard itself says when the pool doesn't answer
  render();
  setTimeout(pollAsking, document.hidden ? POLL_MS * 3 : POLL_MS);
}
