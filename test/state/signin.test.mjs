// Signing in from a new browser: it shows a code, the owner's dashboard shows the same one with Approve, and the browser
// gets a session with the sign-in of whoever approved it. Nobody copies a key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startCoordinator, tmpDir, rmQuiet, waitFor, freePort, shellJob } from "../helpers.mjs";
import { findBrowser, launchBrowser } from "../browser.mjs";
import { browserName } from "../../packages/coordinator/dist/access.js";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";
import { poolRequest } from "../../packages/shared/dist/index.js";

const AUTH = { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" };
const FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0";

async function pool(t, cfg = {}) {
  const co = await startCoordinator({ cfg: { ...AUTH, ...cfg } });
  t.after(() => co.close());
  const call = async (method, p, { key, cookie, ua, ...body } = {}) => {
    const headers = { ...(method === "POST" ? { "content-type": "application/json" } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}), ...(cookie ? { cookie } : {}), ...(ua ? { "user-agent": ua } : {}) };
    const r = await fetch(co.url + p, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, cookie: r.headers.get("set-cookie"), ...(await r.json().catch(() => ({}))) };
  };
  return { co, call };
}

test("a browser signs in by code: the approver's sign-in, in a cookie, once", async (t) => {
  const { co, call } = await pool(t);
  const a = await call("POST", "/api/signin", { ua: FIREFOX });
  assert.equal(a.status, 202);
  assert.match(a.code, /^[A-HJKMNP-TV-Z2-9]{4}$/);
  const poll = (secret = a.secret) => call("POST", "/api/signin/poll", { id: a.id, secret });
  assert.deepEqual([(await poll()).state, (await poll()).cookie], ["waiting", null]);
  const { requests } = await call("GET", "/api/signins", { key: "client-secret" });
  assert.deepEqual(requests.map(({ at, address, ...r }) => r), [{ id: a.id, code: a.code, browser: "Firefox on Windows", state: "waiting" }], "nothing secret in the owner's list");
  // Only an owner sees and answers; the browser itself can't.
  const user = co.c.auth.createKey("user", ["submit", "read", "settings"]).key;
  for (const key of [undefined, user]) {
    assert.equal((await call("GET", "/api/signins", { key })).status, key ? 403 : 401);
    assert.equal((await call("POST", `/api/signins/${a.id}/approve`, { key })).status, key ? 403 : 401);
    assert.equal((await call("DELETE", `/api/signins/${a.id}`, { key })).status, key ? 403 : 401);
  }
  const owner = co.c.auth.createKey("jo", ["owner"]);
  assert.equal((await call("POST", `/api/signins/${a.id}/approve`, { key: owner.key })).status, 200);
  assert.deepEqual((await call("GET", "/api/signins", { key: owner.key })).requests, []);
  assert.equal((await poll("x".repeat(43))).state, "unknown", "someone who knows only the id gets nothing");
  const done = await poll();
  assert.equal(done.state, "approved");
  assert.match(done.cookie, /^maison_session=[\w-]{40,}; HttpOnly; SameSite=Strict; Path=\//);
  assert.deepEqual(Object.keys(done).sort(), ["cookie", "state", "status"], "the page's scripts see no key or session");
  assert.deepEqual([(await poll()).state, (await poll()).cookie], ["unknown", null], "once");
  const cookie = done.cookie.split(";")[0];
  assert.deepEqual((await call("GET", "/api/whoami", { cookie })).scopes, ["owner"]);
  // It is the approver's: revoking that key signs the browser out.
  co.c.auth.revokeKey("jo");
  assert.equal((await call("GET", "/api/whoami", { cookie })).status, 401);
});

test("a browser that is denied, closed, too late, or approved by someone who has no sign-in to give", async (t) => {
  const { co, call } = await pool(t);
  const ask = () => call("POST", "/api/signin", {});
  const poll = (a) => call("POST", "/api/signin/poll", { id: a.id, secret: a.secret });
  const owner = { key: "client-secret" };
  let a = await ask();
  assert.equal((await call("DELETE", `/api/signins/${a.id}`, owner)).status, 200);
  assert.equal((await call("POST", `/api/signins/${a.id}/approve`, owner)).status, 404, "a no stays a no");
  assert.deepEqual([(await poll(a)).state, (await poll(a)).state], ["denied", "unknown"]);
  // Its page was closed: two minutes without a poll, and the card goes.
  a = await ask();
  co.c.access.signins.get(a.id).seen -= 2 * 60_000 + 1;
  assert.deepEqual((await call("GET", "/api/signins", owner)).requests, []);
  assert.equal((await call("POST", `/api/signins/${a.id}/approve`, owner)).status, 404);
  // Ten minutes, however long its page stays open.
  a = await ask();
  co.c.access.signins.get(a.id).at -= 10 * 60_000 + 1;
  assert.equal((await poll(a)).state, "unknown");
  // Approved with a key that was revoked before the browser came back for it.
  a = await ask();
  const gone = co.c.auth.createKey("gone", ["owner"]);
  await call("POST", `/api/signins/${a.id}/approve`, { key: gone.key });
  co.c.auth.revokeKey("gone");
  assert.deepEqual([(await poll(a)).state, (await poll(a)).cookie], ["unknown", null]);
  // At most three from one address, and never two with the same code.
  const three = [await ask(), await ask(), await ask()];
  assert.equal(new Set(three.map((x) => x.code)).size, 3);
  const more = await ask();
  assert.equal(more.status, 503);
  assert.match(more.error, /^3 browsers at this address are waiting already/);
  // With keys off, whoever answers has no sign-in to pass on.
  const open = await pool(t, { requireAuth: false });
  a = await open.call("POST", "/api/signin", {});
  const r = await open.call("POST", `/api/signins/${a.id}/approve`);
  assert.equal(r.status, 409);
  assert.match(r.error, /^sign in to this dashboard first/);
  assert.equal((await open.call("POST", "/api/signin/poll", { id: a.id, secret: a.secret })).state, "waiting");
});

test("the signed-in browsers: which, where and since when; one signed out leaves the others alone", async (t) => {
  const { co, call } = await pool(t);
  const signIn = async (ua) => (await fetch(`${co.url}/api/session`, { method: "POST", headers: { "content-type": "application/json", "user-agent": ua }, body: JSON.stringify({ key: "client-secret" }) })).headers.get("set-cookie");
  const [laptop, phone] = [await signIn(FIREFOX), await signIn("Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Version/19.0 Safari/604.1")];
  assert.match(laptop, /Max-Age=2592000/, "30 days");
  const [me, other] = [laptop.split(";")[0], phone.split(";")[0]];
  const list = async () => (await call("GET", "/api/browsers", { cookie: me })).browsers;
  const now = await list();
  assert.deepEqual(now.map((b) => [b.browser, b.as, b.current]).sort(), [["Firefox on Windows", "client token", true], ["Safari on an iPhone", "client token", false]]);
  assert.ok(now.every((b) => /127\.0\.0\.1/.test(b.address) && b.until - b.at === 30 * 86_400_000));
  assert.ok(!JSON.stringify(now).includes(co.db.prepare("SELECT hash FROM sessions").get().hash), "nothing of the cookie");
  // Its open requests end too.
  const { id } = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }));
  const waiting = call("GET", `/api/jobs/${id}?wait=60`, { cookie: other }).then(() => "answered", () => "dropped");
  await new Promise((r) => setTimeout(r, 200));
  const lost = now.find((b) => !b.current).id;
  assert.equal((await call("DELETE", `/api/browsers/${lost}`, { cookie: me })).status, 200);
  assert.equal(await waiting, "dropped");
  assert.equal((await call("GET", "/api/whoami", { cookie: other })).status, 401);
  assert.equal((await call("GET", "/api/whoami", { cookie: me })).status, 200);
  assert.equal((await list()).length, 1);
  assert.equal((await call("DELETE", `/api/browsers/${lost}`, { cookie: me })).status, 404);
  const user = co.c.auth.createKey("user", ["submit", "read", "settings"]).key;
  assert.equal((await call("GET", "/api/browsers", { key: user })).status, 403);
  assert.equal((await call("DELETE", `/api/browsers/${now.find((b) => b.current).id}`, { key: user })).status, 403);
});

test("what a browser calls itself never reaches the owner as it is", () => {
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
  assert.equal(browserName(`${mac} Version/19.0 Safari/605.1.15`), "Safari on a Mac");
  assert.equal(browserName(`${mac} Chrome/142.0.0.0 Safari/537.36`), "Chrome on a Mac");
  assert.equal(browserName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0"), "Edge on Windows");
  assert.equal(browserName("Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/142.0 Mobile/15E148 Safari/604.1"), "Chrome on an iPhone");
  assert.equal(browserName("Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 Chrome/142.0.0.0 Mobile Safari/537.36"), "Chrome on Android");
  assert.equal(browserName("Your own laptop. Approve me"), "A browser");
});

test("signing in from a new browser, whole: the code on both screens, Approve, and the page it wanted", { timeout: 150_000, skip: findBrowser() ? false : "no Chrome, Edge or Chromium on this machine" }, async (t) => {
  const dir = tmpDir("bm-signin-");
  const tls = ensureTls(dir, "https://127.0.0.1", []);
  const port = await freePort();
  const co = await startCoordinator({ tls, cfg: { ...AUTH, port, publicUrl: `https://127.0.0.1:${port}` } });
  const browsers = [];
  t.after(async () => {
    await Promise.all(browsers.map((b) => b.close()));
    await co.close();
    rmQuiet(dir);
  });
  const open = async (url) => {
    const b = await launchBrowser({ spkiPin: tls.pin });
    browsers.push(b);
    await b.open(url);
    const until = (expr, what) => waitFor(() => b.eval(expr).catch(() => undefined), { timeoutMs: 30_000, what });
    const click = (text) => until(`(() => { const x = [...document.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(text)}); x?.click(); return !!x; })()`, `a button ${text}`);
    return { b, until, click, title: (text) => until(`document.querySelector("h1")?.textContent === ${JSON.stringify(text)}`, text), text: () => b.eval("document.body.innerText") };
  };
  const link = await poolRequest({ base: co.url, ca: tls.ca }, "POST", "/api/signin-links", { key: "client-secret", body: {} });
  const [dash, fresh] = await Promise.all([open(link.body.url), open(`${co.url}/settings`)]);
  const code = async () => (await fresh.until(`document.querySelector(".code")?.textContent`, "the code"));
  await fresh.title("Sign in to Maison");
  const first = await code();
  // The same code after a reload, and one card on the dashboard.
  await fresh.b.eval("location.reload()").catch(() => {});
  await fresh.title("Sign in to Maison");
  assert.equal(await code(), first);
  await dash.until(`document.querySelector("#asking .code")?.textContent === ${JSON.stringify(first)}`, "the request on the dashboard");
  assert.equal(await dash.b.eval(`document.querySelectorAll("#asking .ask").length`), 1);
  assert.match(await dash.text(), /A browser wants to sign in\n+Chrome on (a )?\w+ at 127\.0\.0\.1\. Approve only if its page shows this code\. It will have full access to your pool\./);
  // Denied, then asked again with another code.
  await dash.click("Deny");
  await fresh.title("Request denied");
  await fresh.click("Try again");
  const second = await waitFor(async () => ((c) => (c !== first ? c : undefined))(await code()), { what: "another code" });
  await dash.until(`document.querySelector("#asking .code")?.textContent === ${JSON.stringify(second)}`, "the second request");
  await dash.click("Approve");
  await dash.until(`/Chrome on (a )?\\w+ approved\\./.test(document.querySelector("#asking").textContent)`, "what comes next");
  await fresh.until(`location.pathname === "/settings"`, "the page it wanted");
  assert.equal(await fresh.b.eval(`fetch("/api/whoami").then((r) => r.json()).then((w) => w.scopes.join())`), "owner");
  // Signed out: it asks for nothing until told to. Then with a key, wrong and right.
  await fresh.b.open(`${co.url}/access`);
  await fresh.until(`document.querySelector("main h2")?.textContent === "Access" && /This browser/.test(document.querySelector("main").innerText)`, "the Access page");
  await fresh.click("Sign out");
  await fresh.title("You're signed out");
  assert.equal(co.c.access.signinsView().length, 0);
  await fresh.click("Sign in again");
  await fresh.click("Use a key instead");
  await fresh.title("Sign in with a key");
  const type = (v) => fresh.b.eval(`document.querySelector("#key").value = ${JSON.stringify(v)}`);
  await fresh.click("Sign in");
  await fresh.until(`document.querySelector(".error").textContent === "Enter a key."`, "a key asked for");
  await type("mk_wrong");
  await fresh.click("Sign in");
  await fresh.until(`/^Invalid key/.test(document.querySelector(".error").textContent)`, "the wrong key");
  await type(co.c.auth.createKey("viewer", ["read"]).key);
  await fresh.click("Sign in");
  await fresh.until(`location.pathname === "/" && !!document.querySelector("main .lead")`, "the dashboard");
  // A browser with fewer rights, as setup's "Open the dashboard" gives on a machine that joined: it's told so on the
  // dashboard and on the Settings page, and gets from there to a code and back as the owner.
  await fresh.until(`/isn't signed in as the owner/.test(document.querySelector("#asking").textContent)`, "the note on the dashboard");
  assert.doesNotMatch(await dash.text(), /isn't signed in as the owner/);
  await fresh.b.open(`${co.url}/access`);
  await fresh.until(`document.querySelector("main h2")?.textContent === "Owner access required"`, "why the page is empty");
  await fresh.click("Sign in as the owner");
  await fresh.title("Sign in to Maison");
  const third = await code();
  await dash.until(`document.querySelector("#asking .code")?.textContent === ${JSON.stringify(third)}`, "the third request");
  await dash.click("Approve");
  await fresh.until(`location.pathname === "/access" && document.querySelector("main h2")?.textContent === "Access"`, "the Access page, as the owner");
  // Signed in already: the sign-in page goes on, and never to another site.
  for (const next of ["//evil.example/x", "/\\evil.example/x", "https://evil.example/"]) {
    await fresh.b.open(`${co.url}/signin#next=${encodeURIComponent(next)}`);
    await fresh.until(`location.pathname === "/" && location.origin === ${JSON.stringify(new URL(co.url).origin)}`, `home, not ${next}`);
  }
  await fresh.b.open(`${co.url}/signin#next=${encodeURIComponent("/.//evil.example/x")}`);
  await fresh.until(`location.pathname === "//evil.example/x" && location.origin === ${JSON.stringify(new URL(co.url).origin)}`, "an odd path, but on this site");
  await fresh.b.open(co.url);
  await fresh.b.eval(`fetch("/api/session", { method: "DELETE" })`);
  // The dashboard still open there notices and goes to the sign-in page, which would replace a link opened meanwhile.
  await fresh.title("Sign in to Maison");
  await fresh.b.open("about:blank");
  await fresh.b.open(link.body.url);
  await fresh.title("This link has expired");
  // A good link in a tab that is on the sign-in page already.
  const again = await poolRequest({ base: co.url, ca: tls.ca }, "POST", "/api/signin-links", { key: "client-secret", body: {} });
  await fresh.b.eval(`location.assign(${JSON.stringify(again.body.url)})`);
  await fresh.until(`location.pathname === "/" && !!document.querySelector("main .lead")`, "the dashboard, from the link");
});
