// Dashboard item 1 (owner's report): what the user is doing survives the page's redraws. Opened in a real headless
// browser (Chrome, Edge or Chromium; skipped, saying so, on a machine without one): an opened panel, keyboard
// focus and selected text are all still there after three polls, and the panel is still open after a reload.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FakeWorker, makeRepo, rmQuiet, shellJob, startCoordinator, startRealWorker, tmpDir, waitFor, waitJobs } from "../helpers.mjs";
import { findBrowser, launchBrowser } from "../browser.mjs";

const browser = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Helpers for a page in a browser: wait for something to be true, press a button or link by its name, read the page. */
function on(b) {
  const until = (expr, what) => waitFor(() => b.eval(expr).catch(() => undefined), { timeoutMs: 20_000, what });
  return {
    until,
    heading: (re) => until(`${re}.test(document.querySelector("main h2")?.textContent ?? "")`, `the heading ${re}`),
    click: (name) => until(`(() => { const x = [...document.querySelectorAll("button, a")].find((e) => (e.getAttribute("aria-label") ?? e.textContent) === ${JSON.stringify(name)}); if (!x || x.disabled) return false; x.click(); return true; })()`, `a button ${name}`),
    text: () => b.eval(`document.querySelector("main").innerText.replace(/\\s+/g, " ")`),
  };
}
const skip = browser ? false : "no Chrome, Edge or Chromium on this machine";

test("a machine's page: an open panel, focus and a selection are kept across polls; open panels come back after a reload", { timeout: 120_000, skip }, async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "hw-box", maxJobs: 2 });
  const b = await launchBrowser({ exe: browser });
  const { until } = on(b);
  const HW = `document.querySelector('details[data-key="hw"]')`;
  try {
    await waitFor(async () => (await (await fetch(`${co.url}/api/status`)).json()).workers?.some((x) => x.id === "hw-box" && x.hardware), { timeoutMs: 60_000, what: "the worker's hardware reported" });
    await b.open(`${co.url}/machines/hw-box`);
    await until(`!!${HW}`, "the hardware panel");
    // After a poll or two, so the panel on the page is an earlier build's (the case the first version got wrong).
    await sleep(4500);
    // Open the panel and leave the keyboard on it; select the machine's version.
    const selected = await b.eval(`(() => {
      const d = window.__panel = ${HW};
      d.querySelector("summary").click();
      d.querySelector("summary").focus();
      const r = document.createRange();
      r.selectNodeContents(document.querySelector('[data-key="Version"] .end'));
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      window.__polls = performance.getEntriesByType("resource").length;
      return getSelection().toString();
    })()`);
    assert.ok(selected.length > 0, "something was selected");
    await sleep(7000);
    const state = await b.eval(`(() => {
      const d = ${HW};
      return { open: d.open, same: d === window.__panel, focus: document.activeElement === d.querySelector("summary"), selection: getSelection().toString(), polled: performance.getEntriesByType("resource").length - window.__polls >= 3 };
    })()`);
    assert.deepEqual(state, { open: true, same: true, focus: true, selection: selected, polled: true });

    // A reload: the panel the user opened is open again (localStorage). Closing it is remembered too.
    await b.eval("getSelection().removeAllRanges()");
    await b.reload();
    await until(`${HW}?.open === true`, "still open after the reload");
    await b.eval(`${HW}.querySelector("summary").click()`);
    await sleep(300);
    await b.reload();
    await until(`${HW}?.open === false`, "still closed after the reload");
  } finally {
    await b.close();
    await w.stop();
    await co.close();
  }
});

// The settings page: every setting shows its value, a change is saved at once and can be undone, and the page's own
// refresh leaves a form alone.
test("settings: values shown, saved as they change, undone, refused in words; a machine's page; search; Access", { timeout: 120_000, skip }, async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "set-w", maxJobs: 2 });
  const b = await launchBrowser({ exe: browser });
  const settings = async () => (await fetch(`${co.url}/api/settings`)).json();
  const pool = async (key) => (await settings()).coordinator.items.find((i) => i.key === key);
  const machine = async (key) => (await settings()).workers.find((x) => x.workerId === "set-w").items.find((i) => i.key === key).value;
  const until = (expr, what) => waitFor(() => b.eval(expr).catch(() => undefined), { timeoutMs: 20_000, what });
  const click = (name) => until(`(() => { const x = [...document.querySelectorAll(".side a, button")].find((e) => (e.getAttribute("aria-label") ?? e.textContent) === ${JSON.stringify(name)}); if (!x || x.disabled) return false; x.click(); return true; })()`, `a button ${name}`);
  const toast = (re) => until(`${re}.test(document.querySelector("#toast").innerText)`, `the message ${re}`);
  const text = () => b.eval(`document.querySelector("main").innerText.replace(/\\s+/g, " ")`);
  const choose = (key, value) => b.eval(`(() => { const s = document.querySelector('[data-key="p:${key}"]'); s.focus(); s.value = "${value}"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  const shown = (key) => b.eval(`document.querySelector('[data-key="p:${key}"]').selectedOptions[0].textContent`);
  try {
    await waitFor(async () => (await settings()).workers.some((x) => x.workerId === "set-w" && x.reported), { timeoutMs: 60_000, what: "the machine's settings" });
    // An old tab's address still leads somewhere. No setting is blank, and none shows its name in the file.
    await b.open(`${co.url}/settings#pool`);
    await until(`document.querySelector("main h2")?.textContent === "Jobs"`, "the Jobs part");
    assert.equal(await shown("artifactRetentionDays"), "7 days", "a default is shown as a value");
    assert.doesNotMatch(await text(), /retentionDays|defaultTimeoutSec|sandbox\.|coordinator|worker/);

    const was = await pool("retentionDays");
    await choose("retentionDays", 30);
    await toast("/Saved\\. Keep jobs and logs for: 30 days\\./");
    assert.equal((await pool("retentionDays")).value, 30);
    await click("Undo");
    await toast("/Change undone/");
    assert.equal((await pool("retentionDays")).inFile, was.inFile);
    await until(`document.querySelector('[data-key="p:retentionDays"]').value === "${was.value}"`, "the old value on the page");

    // The sandbox rule: off, and its list of trusted projects only while it's on.
    assert.doesNotMatch(await text(), /Trusted projects/);
    await click("Run new projects in a sandbox");
    await until(`/Trusted projects/.test(document.querySelector("main").innerText)`, "the trusted projects");
    assert.equal((await pool("sandbox.untrustedRepos")).value, "sandbox");

    // A form being filled in outlives the page's refresh (every 5 s): the field being typed in, and the one before it.
    await click("Add a password or key");
    const type = (name, text) => b.eval(`(() => { const f = document.querySelector("form").elements.${name}; f.focus(); f.value = "${text}"; f.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await type("name", "HALF_TYPED");
    await type("repos", "my-app");
    await sleep(6000);
    assert.deepEqual(await b.eval(`(() => { const f = document.querySelector("form").elements; return [f.name.value, f.repos.value, document.activeElement === f.repos]; })()`), ["HALF_TYPED", "my-app", true]);

    // A machine's own page.
    await click("Machines");
    await click("Change set-w");
    await click("Paused");
    await toast("/set-w: paused/");
    await waitFor(async () => (await machine("placement")) === "paused", { what: "the machine paused" });
    await click("One more");
    await waitFor(async () => (await machine("maxConcurrentJobs")) === 3, { what: "three jobs at once" });

    // A refusal is said, and the page goes back to what is true.
    await click("Advanced");
    const port = await b.eval(`document.querySelector('[data-key="t:port"]').value`);
    await b.eval(`(() => { const f = document.querySelector('[data-key="t:port"]'); f.value = "99999999"; f.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await toast("/Not saved/");
    await until(`document.querySelector('[data-key="t:port"]').value === ${JSON.stringify(port)}`, "the port as it was");

    // Search finds settings of the pool and of a machine.
    await b.eval(`(() => { const f = document.querySelector("#find"); f.value = "build caches"; f.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    assert.match(await text(), /^Search results set-w Build cache size/);

    // Access: what the owner chose for a waiting command line is what it gets, also after a refresh.
    co.c.access.requestLogin("laptop", "192.168.1.20");
    await b.open(`${co.url}/access`);
    await until(`!!document.querySelector('select[data-key^="may:"]')`, "the waiting command line");
    await b.eval(`(() => { const s = document.querySelector('select[data-key^="may:"]'); s.value = "read"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await sleep(6000);
    await click("Approve laptop");
    await toast("/laptop approved/");
    assert.deepEqual(co.c.access.loginsView().find((r) => r.name === "laptop").scopes, ["read"]);

    // A key is made, shown once, and removed with a second click.
    await click("Create a key");
    await b.eval(`(() => { const f = document.querySelector("form"); f.elements.name.value = "phone"; f.requestSubmit(); })()`);
    await until(`/Key for phone/.test(document.querySelector("main").innerText)`, "the new key");
    assert.deepEqual(co.c.auth.listKeys().filter((k) => k.name === "phone").map((k) => k.scopes), [["submit", "read"]]);
    await click("Remove phone");
    assert.equal(co.c.auth.listKeys().find((k) => k.name === "phone").revokedAt, undefined);
    await click("Remove phone");
    await waitFor(() => co.c.auth.listKeys().find((k) => k.name === "phone").revokedAt, { what: "the key removed" });
  } finally {
    await b.close();
    await w.stop();
    await co.close();
  }
});

// The pool's own pages, clicked through from a new pool to a job that failed.
test("the dashboard: a new pool, what needs a look, the job list and its filters, a job's page, run again, a split job, the theme", { timeout: 120_000, skip }, async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "bad.js": "console.log('about to break');\nfunction deep() { null.x }\ndeep()" });
  const src = { kind: "git", url: repo.dir, ref: "main" };
  const b = await launchBrowser({ exe: browser });
  const { until, heading, click, text } = on(b);
  let w;
  try {
    await b.open(`${co.url}/`);
    await heading("/^Add your first machine$/");
    w = startRealWorker(co.url, { workerId: "fu-w", maxJobs: 2 });
    await waitFor(() => co.c.status().workers.some((x) => x.online), { timeoutMs: 60_000, what: "the machine" });
    await heading("/^No jobs running$/");
    assert.match(await text(), /fu-w is online\./);

    const bad = co.c.submitJob(shellJob(src, "node bad.js", { repoName: "shop" })), good = co.c.submitJob(shellJob(src, "echo fine", { repoName: "blog" }));
    await waitJobs(co.c, [bad.id, good.id], 60_000);
    await until(`/Needs attention/.test(document.querySelector("main").innerText)`, "the failed job");
    assert.match(await text(), /shop job failed on fu-w Just now: TypeError: /);
    // Clearing it is this browser's own; the job stays in the list.
    await click("Clear");
    await until(`!/Needs attention/.test(document.querySelector("main").innerText)`, "it to be gone");
    assert.match(await text(), /Latest jobs/);

    await click("All jobs");
    await heading("/^Jobs$/");
    const rows = () => b.eval(`[...document.querySelectorAll("a.job .name")].map((x) => x.textContent)`);
    await waitFor(async () => (await rows()).length === 2, { what: "both jobs" });
    // A job that newer ones push off the first page still says how it is going, and ends there too.
    const states = () => b.eval(`[...document.querySelectorAll("a.job")].map((x) => x.innerText.replace(/\\s+/g, " "))`);
    const long = co.c.submitJob(shellJob(src, "node -e \"setInterval(() => {}, 1000)\"", { repoName: "long" }));
    await waitFor(async () => (await states()).some((x) => /setInterval.*Running/.test(x)), { timeoutMs: 20_000, what: "the long one running" });
    const many = Array.from({ length: 32 }, (_, i) => co.c.submitJob({ ...shellJob(src, `echo ${i}`, { repoName: "many" }), cancelled: "not needed" }).id);
    await waitFor(async () => (await rows()).filter((x) => /^echo \d/.test(x)).length === 32, { timeoutMs: 20_000, what: "32 newer jobs" });
    assert.ok((await states()).some((x) => /setInterval.*Running/.test(x)), "it stays in the list");
    co.c.cancelJob(long.id, "enough");
    await waitFor(async () => (await states()).some((x) => /setInterval.*Cancelled/.test(x)), { timeoutMs: 20_000, what: "the long one's end" }).catch(async (e) => assert.fail(`${e.message}: ${(await states()).join(" | ")}`));
    await co.c.waitJob?.(long.id, 0);
    for (const id of [long.id, ...many]) co.db.prepare("DELETE FROM jobs WHERE id=?").run(id);
    await waitFor(async () => (await rows()).length === 2, { timeoutMs: 20_000, what: "the two again" });
    await b.eval(`(() => { const s = document.querySelector('[data-key="f:state"]'); s.value = "failed"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await waitFor(async () => (await rows()).join() === "node bad.js", { what: "only the failed one" });
    await b.reload();
    await waitFor(async () => (await rows()).join() === "node bad.js", { what: "the filter, after a reload" });
    await b.eval(`document.querySelector("a.job").click()`);

    await heading("/^shop failed (after|immediately)/");
    await until(`/Run again/.test(document.querySelector("main").innerText)`, "the page drawn");
    const page = await text();
    assert.match(page, /TypeError: .*bad\.js, line 2, in deep/);
    assert.match(page, /about to break/);
    assert.doesNotMatch(page, /\[maison\]/, "Maison's own lines are hidden");
    await b.eval(`document.querySelector("#own").click()`);
    await sleep(2000);
    assert.match(await text(), /\[maison\]/, "and shown on request, also after a refresh");
    await click("Run again");
    await until(`location.pathname.startsWith("/jobs/") && location.pathname !== "/jobs/${bad.id}"`, "the new job's page");
    await heading("/^shop failed (after|immediately)/");

    const split = co.c.submitWork({ ...shellJob(src, "echo {items}", { repoName: "shop" }) }, { items: ["a", "b"], size: 1 });
    await b.open(`${co.url}/groups/${split.groupId}`);
    await heading("/^shop passed in /");
    assert.equal(await b.eval(`document.querySelectorAll(".pieces a").length`), 2);

    // A plain node job shows the command that runs it by hand. Every page has the theme control.
    const node = co.c.submitJob({ ...shellJob(src, "x"), type: "node", action: "test", command: undefined });
    for (const [p, re] of [[`/jobs/${node.id}`, /./], ["/settings", /^Machines$/], ["/access", /^Access$/], ["/jobs/j-0000000000", /^Not found$/]]) {
      await b.open(`${co.url}${p}`);
      await heading(String(re));
      assert.equal(await b.eval(`document.querySelector(".theme-switch").innerText.replace(/\\s+/g, " ")`), "System Light Dark", p);
      if (p.includes(node.id)) assert.equal(await b.eval(`document.querySelector(".cmdline code").textContent`), "maison run --type node --action test");
    }
  } finally {
    await b.close();
    await w?.stop();
    await co.close();
  }
});

test("Settings, Backups: set up with a folder and a passphrase, the result, and the warning on the main page when one fails", { timeout: 120_000, skip }, async () => {
  const co = await startCoordinator();
  const dir = tmpDir(), to = path.join(dir, "safe"), pass = crypto.randomBytes(10).toString("hex");
  const b = await launchBrowser({ exe: browser, width: 1200, height: 900 });
  const { until, heading, click, text } = on(b);
  const shows = (re) => until(`${re}.test(document.querySelector("main").innerText)`, `the text ${re}`);
  const shot = async (n) => process.env.MAISON_TEST_SHOTS && (await b.screenshot(path.join(process.env.MAISON_TEST_SHOTS, `backups-${n}.png`), { full: true }));
  const fill = (v) => b.eval(`(() => { const f = document.querySelector("form"); for (const [k, x] of Object.entries(${JSON.stringify(v)})) { f.elements[k].value = x; f.elements[k].dispatchEvent(new Event("input", { bubbles: true })); } f.requestSubmit(); })()`);
  try {
    await b.open(`${co.url}/`);
    await heading("/Add your first machine/");
    await b.open(`${co.url}/settings#backups`);
    await heading("/^Backups$/");
    await shot("off");
    await fill({ folder: to, passphrase: pass, again: `${pass}x` });
    await shows("/don't match/");
    await fill({ folder: path.join(dir, "no", "such"), passphrase: pass, again: pass });
    await shows("/isn't there/");
    await fill({ folder: to, passphrase: pass, again: pass });
    await shows("/Verified/");
    await shot("on");
    assert.equal(await b.eval(`document.body.innerHTML.includes(${JSON.stringify(pass)}) || [...document.querySelectorAll("input")].some((i) => i.value === ${JSON.stringify(pass)})`), false, "the passphrase stays nowhere on the page");
    assert.match(await text(), /same disk as the pool/);

    fs.renameSync(to, `${to}-gone`);
    await click("Back up now");
    await shows("/Failed .* The folder .* isn't there/");
    await shot("failed");
    // The main page says so, with a way to it.
    const w = startRealWorker(co.url, { workerId: "bk-w" });
    try {
      await waitFor(() => co.c.status().workers.some((x) => x.online), { timeoutMs: 60_000, what: "the machine" });
      await b.open(`${co.url}/`);
      await shows("/Nightly backup failed/");
      await shot("home");
      await b.eval(`document.querySelector('[data-key="backup"]').click()`);
      await heading("/^Backups$/");
    } finally {
      await w.stop();
    }
  } finally {
    await b.close();
    await co.close();
    rmQuiet(dir);
  }
});

test("a job's page keeps the last 5,000 lines of a long log, says how many there are, and follows the newest line until someone scrolls up", { timeout: 60_000, skip }, async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "a", { onJob: (job, fw) => fw.running.add(job.jobId) });
  const b = await launchBrowser({ exe: browser });
  const { until } = on(b);
  try {
    await w.connect();
    const { id } = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }));
    await waitFor(() => co.c.getJob(id).status === "running", { what: "the job to start" });
    await b.open(`${co.url}/jobs/${id}`);
    await until(`document.querySelectorAll(".log > *").length > 0`, "the log's first lines");
    for (let i = 0; i < 9; i++) co.c.jobLog("a", id, "stdout", Array.from({ length: 1000 }, (_, k) => `line ${i * 1000 + k}\n`).join(""));
    await until(`document.querySelector(".log").lastChild.textContent.startsWith("line 8999")`, "the newest line");
    assert.equal(await b.eval(`document.querySelectorAll(".log > *").length`), 5000);
    const total = co.c.getLogs(id, 0, 1).totalLines;
    await until(`document.querySelector("main").innerText.includes("Showing the last 5,000 of ${total.toLocaleString("en-US")} lines")`, "how many lines there are");
    // Scrolled up, with the keyboard on it, it stays there as the page refreshes. At the end it follows the newest line.
    await b.eval(`(() => { const l = document.querySelector(".log"); l.scrollTop = 900; l.focus(); window.__polls = performance.getEntriesByType("resource").length; })()`);
    co.c.jobLog("a", id, "stdout", "one more\n");
    await until(`document.querySelector(".log").lastChild.textContent.startsWith("one more")`, "a line more");
    await until(`performance.getEntriesByType("resource").length - window.__polls >= 6`, "a few refreshes");
    assert.deepEqual(await b.eval(`(() => { const l = document.querySelector(".log"); return [l.scrollTop, document.activeElement === l]; })()`), [900, true], "where it was, and still focused");
    await b.eval(`(() => { const l = document.querySelector(".log"); l.scrollTop = l.scrollHeight; })()`);
    co.c.jobLog("a", id, "stdout", "the last\n");
    await until(`(() => { const l = document.querySelector(".log"); return l.lastChild.textContent.startsWith("the last") && l.scrollHeight - l.scrollTop - l.clientHeight < 2; })()`, "the newest line in view");
  } finally {
    await b.close();
    await w.close();
    await co.close();
  }
});
