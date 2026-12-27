// The page of an app that stays open: a row per step with each machine's picture, live, in a real headless browser
// (skipped, saying so, where there is none). The pool is real, the desktop a stand-in (test/app-pool.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { waitFor, SLOW } from "../helpers.mjs";
import { findBrowser, launchBrowser } from "../browser.mjs";
import { pool, GAME, ON } from "../app-pool.mjs";

const browser = findBrowser();

test("the page of an open app: pictures of each step from each machine, live; large on a click; closed from there", { timeout: 240_000 * SLOW, skip: browser ? false : "no Chrome, Edge or Chromium on this machine" }, async (t) => {
  const p = await pool(t, { "macbook": ON, "office-pc": ON, "render-box": { enabled: false } });
  for (const m of ["macbook", "office-pc"]) p.set(m, { field: true, title: "Roster" });
  const manifest = await p.send(GAME);
  const v = (await p.open({ program: "Game", manifest })).body;
  assert.equal(v.steps[0].results.macbook?.pictures.length, 1, JSON.stringify(v) + p.logs());
  const b = await launchBrowser({ exe: browser, spkiPin: p.pin });
  t.after(() => b.close());
  const until = (expr, what) => waitFor(() => b.eval(expr).catch(() => undefined), { timeoutMs: 20_000, what }).catch(async (e) => { throw new Error(`${e.message}\n${await b.eval(`location.href + "\\n" + document.body.innerText`)}`); });
  const heading = (s) => until(`document.querySelector("main h2")?.textContent === ${JSON.stringify(s)}`, `the heading "${s}"`);
  const drawn = (n) => until(`(() => { const x = [...document.querySelectorAll("main img")]; return x.length === ${n} && x.every((i) => i.complete && i.naturalWidth === 760); })()`, `${n} pictures`);
  const shot = (n) => process.env.MAISON_TEST_SHOTS && b.screenshot(path.join(process.env.MAISON_TEST_SHOTS, `app-${n}.png`), { full: true });
  const link = await p.call("/api/signin-links", {});
  await b.colors("light");
  const { pathname, search, hash } = new URL(link.body.url); // (its address has no port here)
  await b.open(p.co.url + pathname + search + hash);
  await until(`!!document.querySelector("main h2")`, "the dashboard");
  await until(`/Pictures of the app/.test(document.querySelector("main").innerText)`, "the app among the running jobs");
  await b.open(`${p.co.url}/groups/${v.groupId}`);
  await heading("Game is open");
  await drawn(2);
  assert.deepEqual(await b.eval(`[...document.querySelectorAll("main img")].map((i) => i.alt)`), ["Game on macbook, just opened, picture 1", "Game on office-pc, just opened, picture 1"]);
  assert.match(await b.eval(`document.querySelector("main").innerText`), /Machines not used/);

  // A step is there without a reload, on top; one on a single machine has one picture, and says what couldn't be done.
  assert.equal((await p.do(v.groupId, { steps: ["wait 10"] })).status, 200);
  await drawn(4);
  assert.equal((await p.do(v.groupId, { steps: ['look "Settings"', "look"], on: ["office-pc"] })).status, 200);
  await until(`document.querySelectorAll("main section")[0].innerText.startsWith("Step 2")`, "the second step on top");
  await until(`/office-pc: .*Settings/.test(document.querySelector("main section").innerText)`, "why there's no picture");
  assert.equal(await b.eval(`(await_ => fetch(document.querySelector("main figure a").href).then((r) => r.headers.get("content-type")))()`), "image/png");
  await shot("light");
  await b.colors("dark");
  await shot("dark");
  await b.size(390, 844, true);
  await until(`document.documentElement.scrollWidth <= 390`, "nothing wider than a phone");
  await shot("phone");
  await b.size(1024, 768);

  await until(`(() => { const x = [...document.querySelectorAll("button")].find((e) => e.textContent === "Close the app"); x?.click(); return !!x; })()`, "the button");
  await heading("Game was closed");
  assert.equal(p.ended("macbook").length, 1);
  assert.equal(await b.eval(`document.querySelectorAll("main img").length >= 4`), true, "the pictures stay");
  const job = v.machines[0].jobId;
  await b.open(`${p.co.url}/jobs/${job}`);
  await heading("Game was closed");
});
