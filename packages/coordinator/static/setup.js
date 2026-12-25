// The owner's first sign-in: opening the one-time setup link makes this browser's user the pool's owner and goes on
// to the dashboard. The token is in the link's fragment (never sent to a server log); the coordinator makes the owner
// key and keeps it, and this browser gets a session.
import { h, show } from "./entry.js";
import { initTheme } from "./theme.js";
initTheme();
const token = new URLSearchParams(location.hash.slice(1)).get("token");
history.replaceState(null, "", "/setup");
// A link opened in a tab that is on this page already changes only the fragment, which loads nothing by itself.
addEventListener("hashchange", () => location.reload());

async function claim() {
  if (!token) return "Use the one-time link from setup. To get one, run maison setup on the machine that runs the pool, and choose Open the dashboard.";
  const r = await fetch("/api/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  // A link opened again in the browser it signed in: that browser is still signed in.
  if (r.ok || (await fetch("/api/whoami", { cache: "no-store" })).ok) return void location.replace("/");
  if (r.status === 401) return "This link has expired or was already used. To get a new one, run maison setup on the machine that runs the pool, and choose Open the dashboard.";
  return (await r.json().catch(() => ({}))).error ?? "Can't reach the pool. Reload this page to try again.";
}
const problem = await claim().catch(() => "Can't reach the pool. Go back to setup and open the dashboard again.");
if (problem) show("Couldn't sign you in", h("p", {}, problem));
