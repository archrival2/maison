// Settings, Updates, in a real headless browser: the line on the main page, updating every machine through the pool's
// own restart, a machine that fails, stopping and going back. The machines are stand-ins (test/update-pool.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../helpers.mjs";
import { findBrowser, launchBrowser } from "../browser.mjs";
import { GitHub, NEW, OLD, pool } from "../update-pool.mjs";

const browser = findBrowser(), skip = browser ? false : "no Chrome, Edge or Chromium on this machine";

/** A pool and a browser on it. `shot(name)` saves pictures when MAISON_TEST_SHOTS names a folder. */
const page = (fn, o) =>
  pool(async (p) => {
    const b = await launchBrowser({ exe: browser, width: 1200, height: 900 });
    const until = (expr, what) => waitFor(() => b.eval(expr).catch(() => undefined), { timeoutMs: 20_000, what });
    const o = {
      b,
      heading: (re) => until(`${re}.test(document.querySelector("main h2")?.textContent ?? "")`, `the heading ${re}`),
      shows: (re) => until(`${re}.test(document.querySelector("main").innerText.replace(/\\s+/g, " "))`, `the text ${re}`),
      click: (name) => until(`(() => { const x = [...document.querySelectorAll("main button, main a")].find((e) => (e.getAttribute("aria-label") ?? e.textContent) === ${JSON.stringify(name)}); if (!x || x.disabled) return false; x.focus(); x.click(); return true; })()`, `the button ${name}`),
      focus: () => b.eval(`document.activeElement?.closest("main") ? document.activeElement.textContent : ""`),
      shot: async (n) => process.env.MAISON_TEST_SHOTS && (await b.screenshot(path.join(process.env.MAISON_TEST_SHOTS, `updates-${n}.png`), { full: true })),
    };
    try {
      await fn(p, o);
    } finally {
      await b.close();
    }
  }, o);

test("the main page says a new version is ready; every machine gets it while the page stays open; and goes back", { timeout: 90_000, skip }, () =>
  page(async (p, { b, heading, shows, click, focus, shot }) => {
    await p.add("desk");
    await p.add("attic");
    p.boxes.get("attic").off = true;
    p.boxes.get("attic").w.close();
    await waitFor(async () => (await p.steps()).attic === "offline" || p.co.c.workers.get("attic").ws === undefined);
    await b.open(`${p.co.url}/`);
    await shows("/Maison 0\\.3\\.0 is available See what's new and update your machines\\./");
    await shot("home-ready");
    await click("Maison 0.3.0 is availableSee what's new and update your machines.");
    await heading("/^Maison 0\\.3\\.0 is available$/");
    await shows("/What's new Something --new\\./");
    assert.equal(await b.eval(`document.querySelector(".news code")?.textContent`), "--new");
    await shows("/hub Runs the pool, so it updates first/");
    await shows("/attic Offline\\. Updates when it's back online\\./");
    await shot("ready");

    await click("Update all machines");
    // The pool restarts meanwhile, and the page loads its new version by itself.
    await heading("/^2 of 3 machines updated to 0\\.3\\.0$/");
    await shows("/attic is offline and updates when it's back online\\./");
    await shot("done-offline");
    p.boxes.get("attic").off = false;
    await p.connect("attic");
    await heading("/^All machines updated to 0\\.3\\.0$/");
    await shows("/Test job passed/");
    await shot("done");

    await click("Roll back to 0.2.0");
    await shows("/Roll back all machines to 0\\.2\\.0\\? Machines are rolled back one at a time, and the pool last\\. Your jobs and settings are kept\\./");
    assert.equal(await focus(), "Roll back");
    await shot("ask");
    await click("Keep 0.3.0");
    assert.equal(await b.eval(`!!document.querySelector(".ask")`), false);
    await click("Roll back to 0.2.0");
    await click("Roll back");
    await heading("/^Maison 0\\.3\\.0 is available$/");
    assert.ok([...p.boxes.values()].every((x) => x.version === OLD));
  }));

test("extras that stayed on the version before: a line on the main page, and a button that restarts them", { timeout: 60_000, skip }, () =>
  page(async (p, { b, heading, shows, click, shot }) => {
    await p.add("desk");
    await p.api({ do: "start" });
    await p.until("done");
    await p.extras("desk", OLD);
    await b.open(`${p.co.url}/`);
    await shows("/Needs attention Extras on desk need a restart Restart them to finish the update\\./");
    await shot("home-extras");
    await click("Extras on desk need a restartRestart them to finish the update.");
    await heading("/^Restart the extras on desk$/");
    await shows("/All machines have 0\\.3\\.0, but the extras on desk are still on an older version\\./");
    await shows("/desk Extras are still on 0\\.2\\.0\\. Restart them to finish the update\\. Restart extras/");
    await shot("extras");
    await b.size(390, 844, true);
    assert.equal(await b.eval("document.documentElement.scrollWidth <= innerWidth"), true, "nothing sticks out on a phone");
    await shot("extras-phone");
    await b.size(1200, 900);
    await click("Restart the extras on desk");
    await shows("/Restarting extras\\./");
    await heading("/^All machines updated to 0\\.3\\.0$/");
  }));

test("a machine that fails: what happened and the ways on; the main page has it under Needs attention", { timeout: 90_000, skip }, () =>
  page(async (p, { b, heading, shows, click, shot }) => {
    let bad = true;
    await p.add("desk", { then: (to) => (bad && to !== "back" ? { version: OLD, result: { ok: false, reason: "Maison's worker didn't start.", line: "listen EADDRINUSE: address already in use 127.0.0.1:7881" } } : { version: to === "back" ? OLD : NEW }) });
    await p.add("den", { info: { benchScore: 1 } });
    await b.open(`${p.co.url}/settings#updates`);
    await click("Update all machines");
    await heading("/^Update failed on desk$/");
    await shows("/All machines are working\\. hub has 0\\.3\\.0, and the others have 0\\.2\\.0\\./");
    await shows("/Maison's worker didn't start\\. Last log line: listen EADDRINUSE/");
    await shows("/desk Restored to 0\\.2\\.0\\. Running jobs as usual\\. 0\\.2\\.0/");
    await shot("failed");
    await b.size(390, 844, true);
    await shot("failed-phone");
    assert.equal(await b.eval("document.documentElement.scrollWidth <= innerWidth"), true, "nothing sticks out on a phone");
    await b.size(1200, 900);
    await b.open(`${p.co.url}/?n=1`);
    await shows("/Needs attention.* Update failed on desk desk was restored to its previous version/");
    await shows("/Update test maison on hub/");
    await shot("home-failed");
    await b.open(`${p.co.url}/settings?n=2#updates`);
    await click("Skip desk");
    await heading("/^2 of 3 machines updated to 0\\.3\\.0$/");
    await shows("/desk was skipped\\./");
    bad = false;
    await click("Update remaining machines");
    await heading("/^All machines updated to 0\\.3\\.0$/");
  }));

test("a machine finishes its job first: the page says what it runs and offers to skip it; the update can be stopped", { timeout: 90_000, skip }, () =>
  page(async (p, { b, heading, shows, click, focus, shot }) => {
    let end;
    await p.add("desk", { o: { onJob: (j, w) => (j.command === "render" ? (w.running.add(j.jobId), (end = () => (w.running.delete(j.jobId), w.done(j.jobId)))) : w.defaultJob(j)) } });
    await p.add("den");
    p.co.c.submitJob({ repoName: "film", source: { kind: "none" }, type: "shell", action: "run", command: "render", requirements: { workerId: "desk" } });
    await waitFor(() => end);
    await b.open(`${p.co.url}/settings#updates`);
    await shows("/desk Running a film job\\. Updates when that's done\\./");
    await click("Update all machines");
    await heading("/^Updating to 0\\.3\\.0$/");
    await shows("/2 of 3 machines done\\. You can close this page\\./");
    await shows("/desk Running a film job\\. Updates when that's done\\./");
    await shot("running");
    await b.open(`${p.co.url}/?n=1`);
    await shows("/Updating to 0\\.3\\.0 2 of 3 machines done\\./");
    await shot("home-running");
    await b.open(`${p.co.url}/settings?n=2#updates`);
    await click("Stop");
    await heading("/^Update paused$/");
    assert.equal(await focus(), "Update paused", "a screen reader hears what the button did");
    await shows("/2 of 3 machines done\\. desk has 0\\.2\\.0, and the others have 0\\.3\\.0/");
    await shot("stopped");
    await click("Resume");
    await click("Skip desk for now");
    await heading("/^2 of 3 machines updated to 0\\.3\\.0$/");
    await shot("skipped");
    end();
  }));

test("Check for updates: what it says while it looks and after; a release on GitHub is downloaded and installed; the switch", { timeout: 90_000, skip }, async () => {
  const gh = await new GitHub().open();
  try {
    await page(async (p, { b, heading, shows, click, shot }) => {
      gh.latest = OLD;
      await b.open(`${p.co.url}/settings#updates`);
      await heading("/^Maison is up to date$/");
      await shows("/New versions Latest check Not checked yet Check for updates Check GitHub every hour/");
      await click("Check for updates");
      await shows("/Latest check [^.]+\\. No newer version\\./");
      assert.equal(await b.eval(`document.querySelector("#toast").textContent`), "No newer version.");
      assert.equal(await b.eval(`document.activeElement.textContent`), "Check for updates", "the focus stays");
      await shot("github-none");

      gh.wrong = { "release.json": { status: 503 } };
      await click("Check for updates");
      await shows("/Latest check GitHub answered with an error \\(503\\) [^.]+\\./");
      await shot("github-error");

      await click("Check GitHub every hour");
      await shows("/until you choose to update\\. Off/");
      assert.equal(JSON.parse(fs.readFileSync(path.join(p.home, "coordinator.json"), "utf8")).checkForUpdates, false);

      gh.wrong = {};
      gh.latest = NEW;
      await click("Check for updates");
      await heading("/^Maison 0\\.3\\.0 is available$/");
      await shows("/Downloads it from GitHub first\\. What's new Something from GitHub\\./");
      await shot("github-ready");
      gh.wrong = { "maison-0.3.0.zip": { status: 404 } };
      await click("Update");
      await waitFor(() => b.eval(`document.querySelector("#toast").textContent === "Couldn't download Maison 0.3.0. GitHub answered with an error (404). Nothing was updated."`));
      await shot("github-failed");
      gh.wrong = {};
      await click("Update");
      await heading("/^Updated to 0\\.3\\.0$/");
      await shot("github-done");
    }, { release: false, looks: { github: gh.url } });
  } finally {
    gh.close();
  }
});

test("a later release while an update has failed, and after one that went well", { timeout: 90_000, skip }, async () => {
  const gh = await new GitHub().open(), next = { version: "0.4.0", commit: "ddddddd4444", builtAt: "2026-03-01T00:00:00.000Z" };
  try {
    await page(async (p, { b, heading, shows, click, shot }) => {
      p.hub = () => ({ version: OLD, left: { ok: false, reason: "Maison's coordinator didn't start." } });
      await b.open(`${p.co.url}/settings#updates`);
      await click("Check for updates");
      await click("Update");
      await heading("/^Update failed on hub$/");
      gh.latest = next;
      await click("Check for updates");
      await waitFor(() => b.eval(`document.querySelector("#toast").textContent === "Maison 0.4.0 is available."`));
      await shot("github-instead");
      p.hub = (id) => ({ version: id === "back" ? OLD : next });
      await click("Update to 0.4.0 instead");
      await heading("/^Updated to 0\\.4\\.0$/");
      gh.latest = { version: "0.5.0", commit: "eeeeeee5555", builtAt: "2026-04-01T00:00:00.000Z" };
      await click("Check for updates");
      await heading("/^Maison 0\\.5\\.0 is available$/");
      await shot("github-ready-back");
      await click("Roll back to 0.2.0");
      await shows("/Roll back to 0\\.2\\.0\\? .*Keep 0\\.4\\.0/");
      await click("Roll back");
      await waitFor(() => p.asked.includes("hub back"));
      await p.until("ready");
      await b.eval(`(() => { const f = document.querySelector("#find"); f.value = "github"; f.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await shows("/Check GitHub every hour/");
    }, { release: false, looks: { github: gh.url } });
  } finally {
    gh.close();
  }
});
