// Buttons that act at once on a row that others can push away: a double click on Approve approves one browser, not the
// next one waiting (which can be a stranger's), and Cancel cancels the job it was aimed at. With a real browser's mouse.
import { test } from "node:test";
import assert from "node:assert/strict";
import { shellJob, startCoordinator, waitFor, SLOW } from "../helpers.mjs";
import { findBrowser, launchBrowser } from "../browser.mjs";

const skip = findBrowser() ? false : "no Chrome, Edge or Chromium on this machine";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const middleOf = (b, label) => b.eval(`(() => { const x = [...document.querySelectorAll("button")].filter((e) => (e.getAttribute("aria-label") ?? e.textContent) === ${JSON.stringify(label)})[0]; if (!x) return null; const r = x.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);

test("a double click on Approve approves one request; the next one needs a click of its own", { timeout: 60_000 * SLOW, skip }, async (t) => {
  const co = await startCoordinator();
  const b = await launchBrowser({ width: 1200, height: 900 });
  t.after(async () => (await b.close(), await co.close()));
  await b.open(co.url);
  // The pool's answers about who asks, made up; the page is the real one.
  await b.eval(`(() => {
    const ask = (id, browser, at) => ({ id, browser, address: "192.0.2.7", code: "AAA-BBB", state: "waiting", at });
    let waiting = [ask("sr-mine", "My browser", 1), ask("sr-stranger", "A stranger", 2)];
    window.sent = [];
    const real = window.fetch;
    window.fetch = async (url, o = {}) => {
      const m = String(url).match(/^\\/api\\/signins\\/(.*)\\/approve$/);
      if (m) { sent.push(m[1]); waiting = waiting.filter((r) => r.id !== m[1]); return Response.json({}); }
      return url === "/api/signins" ? Response.json({ requests: waiting }) : url === "/api/pairing" ? Response.json({ requests: [] }) : real(url, o);
    };
  })()`);
  const at = await waitFor(() => middleOf(b, "Approve"), { timeoutMs: 20_000 * SLOW, what: "the requests" });
  await b.mouse(...at, 1);
  await sleep(300);
  assert.deepEqual(await b.eval("sent"), [], "not in the moment it appears under the mouse");
  await sleep(1200);
  await b.mouse(...at, 2, 180);
  await sleep(500);
  assert.deepEqual(await b.eval("sent"), ["sr-mine"], "the second half of the double click reached nobody");
  assert.match(await b.eval("document.querySelector('#asking').innerText"), /My browser approved\./);
  // The one that is left can be approved on purpose, also with the keyboard at once.
  await b.eval(`document.querySelector("#asking .yes").click()`);
  await sleep(300);
  assert.deepEqual(await b.eval("sent"), ["sr-mine", "sr-stranger"]);
});

test("Cancel cancels the job it was aimed at, also when the rows above go away meanwhile, and says which", { timeout: 60_000 * SLOW, skip }, async (t) => {
  const co = await startCoordinator();
  const b = await launchBrowser({ width: 1200, height: 900 });
  t.after(async () => (await b.close(), await co.close()));
  // No machine: they all wait.
  const ids = ["one", "two", "three", "four"].map((n) => co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, `make ${n}`)).id);
  await b.open(co.url);
  const labels = await waitFor(async () => {
    const l = await b.eval(`[...document.querySelectorAll("[data-acts]")].map((e) => e.getAttribute("aria-label"))`);
    return l.length === 4 && l;
  }, { timeoutMs: 20_000 * SLOW, what: "the waiting jobs" });
  const second = labels[1];
  const id = ids[["one", "two", "three", "four"].findIndex((n) => second.includes(n))];
  const at = await middleOf(b, second);
  await sleep(1200);
  await b.mouse(...at);
  // The row above goes away while the mouse is on this one: the list waits.
  co.c.cancelJob(ids[["one", "two", "three", "four"].findIndex((n) => labels[0].includes(n))]);
  await sleep(2500);
  assert.deepEqual(await middleOf(b, second), at, "nothing moved under the mouse");
  await b.mouse(...at, 2, 200);
  await waitFor(() => co.c.getJob(id).status === "cancelled", { timeoutMs: 10_000 * SLOW, what: "cancelled" });
  await waitFor(async () => new RegExp(`Cancelled .*${second.replace(/^Cancel /, "")}`).test(await b.eval("document.querySelector('#toast').innerText")), { what: "the message with its name" });
  await sleep(2500);
  assert.equal(co.c.listJobs(10).filter((j) => j.status === "cancelled").length, 2, "that one and the first: no other");
  // The mouse lies there: the page goes on without it.
  await waitFor(async () => (await b.eval(`document.querySelectorAll("[data-acts]").length`)) === 2, { timeoutMs: 15_000 * SLOW, what: "the list up to date" });
});
