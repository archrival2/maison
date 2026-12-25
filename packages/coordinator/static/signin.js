// Signing in to the dashboard. A new browser shows a code, and a browser that is signed in as the owner shows the same
// code with Approve (waiting.js). This one then gets an HttpOnly session cookie. A key, or a one-time link
// (#link=...), signs in too. A link's secret is in the fragment, so it never reaches a server log or a Referer header.
import { h, show } from "./entry.js";
import { store } from "./keep.js";
import { initTheme } from "./theme.js";
initTheme();

const POLL_MS = 3000;
/** The request this browser is waiting on, shared by its tabs: they all show one code, and the owner sees one card. */
const KEPT = "maison-signin";
const hash = new URLSearchParams(location.hash.slice(1));
const link = hash.get("link");
const out = hash.has("out");
if (link || out) history.replaceState(null, "", "/signin");
// A link opened in a tab that is on this page already changes only the fragment, which loads nothing by itself.
addEventListener("hashchange", () => location.reload());

/** Where to go once signed in: the page that sent us here, only ever on this site. */
const next = (() => {
  const u = new URL(hash.get("next") ?? "/", location.origin);
  return u.origin === location.origin && u.pathname !== "/signin" ? u.href : "/";
})();
const enter = () => location.replace(next);

const post = async (path, body) => {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const signedIn = async () => (await fetch("/api/whoami", { cache: "no-store" })).ok;
const button = (text, onclick, kind = "primary") => h("button", { type: "button", class: kind, onclick }, text);
const p = (...text) => h("p", {}, ...text);
const small = (...text) => h("p", { class: "small" }, ...text);

/** Each page that waits for something stops when another takes its place. */
let current = 0;
let wake = () => {};
document.addEventListener("visibilitychange", () => wake());
const pause = (ms) => new Promise((r) => ((wake = r), setTimeout(r, ms)));

const byKey = () => button("Use a key instead", keyPage, "link");
const problem = (title, text, again) => show(title, p(text), [byKey(), button(again, () => codePage(true))]);

async function codePage(fresh) {
  const mine = ++current;
  // A tab nobody looks at doesn't ask: its code couldn't be compared.
  while (document.hidden) await pause(60_000);
  try {
    let asked = fresh ? undefined : JSON.parse(store.get(KEPT) || "null");
    if (!asked || asked.until < Date.now()) {
      const r = await post("/api/signin", {});
      if (mine !== current) return;
      if (r.status === 429) return problem("Too many attempts", "Wait a minute, then try again.", "Try again");
      if (r.status !== 202) return problem("Couldn't get a code", r.body.error ?? "Try again in a moment.", "Try again");
      asked = { id: r.body.id, code: r.body.code, secret: r.body.secret, until: Date.now() + r.body.expiresInSec * 1000 };
      store.set(KEPT, JSON.stringify(asked));
    }
    if (mine !== current) return;
    show(
      "Sign in to Maison",
      [
        p("Open the dashboard in a browser that's signed in as the owner, and approve this one if it shows this code:"),
        h("div", { class: "code" }, asked.code),
        small("If no browser is signed in, open Maison on the machine that runs the pool, or run ", h("code", {}, "maison setup"), " there. Then choose Open the dashboard."),
        small("Waiting for approval."),
      ],
      [byKey()],
    );
    for (;;) {
      await pause(POLL_MS);
      if (mine !== current) return;
      // The pool may restart meanwhile: no answer is no reason to stop.
      const r = await post("/api/signin/poll", { id: asked.id, secret: asked.secret }).catch(() => undefined);
      if (mine !== current) return;
      if (r?.status !== 200 || r.body.state === "waiting") continue;
      store.set(KEPT, "");
      if (r.body.state === "approved") return enter();
      if (r.body.state === "denied") return problem("Request denied", "This browser was denied on the dashboard.", "Try again");
      // Another tab of this browser may have signed in with it.
      if (await signedIn()) return enter();
      return problem("Code expired", "Codes are valid for 10 minutes.", "Get a new code");
    }
  } catch {
    if (mine === current) problem("Can't reach the pool", "Check that the machine that runs it is on, then try again.", "Try again");
  }
}

function keyPage() {
  current++;
  const field = h("input", { id: "key", type: "password", autocomplete: "off", spellcheck: "false" });
  const error = h("p", { class: "error", id: "wrong", role: "alert" });
  const say = (text) => {
    error.textContent = text;
    field.setAttribute("aria-invalid", String(!!text));
    if (text) field.focus();
  };
  const send = async (ev) => {
    ev.preventDefault();
    if (!field.value.trim()) return say("Enter a key.");
    const r = await post("/api/session", { key: field.value }).catch(() => undefined);
    if (r?.status === 200) return enter();
    say(!r ? "Can't reach the pool. Check that the machine that runs it is on." : r.status === 401 ? "Invalid key. It may be mistyped or revoked." : r.status === 429 ? "Too many attempts. Wait a minute, then try again." : r.body.error ?? `The pool returned an error (${r.status}).`);
  };
  field.setAttribute("aria-describedby", "wrong");
  show(
    "Sign in with a key",
    [p("To create a key, run this on the machine that runs the pool: ", h("code", {}, "maison coordinator key create NAME --scopes owner")), h("form", { id: "form", class: "typed", onsubmit: send }, h("label", { for: "key" }, "Key"), field, error)],
    [button("Use a code instead", () => codePage(), "link"), h("button", { type: "submit", form: "form", class: "primary" }, "Sign in")],
  );
  field.focus();
}

if (link) {
  const r = await post("/api/session", { link }).catch(() => undefined);
  if (r?.status === 200 || (r && (await signedIn().catch(() => false)))) enter();
  else if (r) problem("This link has expired", "Sign-in links work once, within 5 minutes.", "Use a code");
  else problem("Can't reach the pool", "Check that the machine that runs it is on, then open the link again.", "Use a code");
} else if (out) show("You're signed out", "", [button("Sign in again", () => codePage(true))]);
else if (await signedIn().catch(() => false)) enter();
else codePage();
