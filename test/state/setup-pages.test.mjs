// The setup page of a machine that has Maison, in a real browser: one line for each subject, and a page behind each.
// What the pages do is in the other setup tests; here is what a person sees and can click. With MAISON_TEST_SHOTS,
// a picture of each page goes to that folder. Everything has made-up names, so that the pictures can be shown.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { freePort, rmQuiet, tmpDir, waitFor } from "../helpers.mjs";
import { findBrowser, launchBrowser } from "../browser.mjs";
import { STEPS, stubIo } from "../setup-page.mjs";
import { browserWizard, parseSetupArgs } from "../../packages/cli/dist/setup.js";

const skip = findBrowser() ? false : "no Chrome, Edge or Chromium on this machine";
const shots = process.env.MAISON_TEST_SHOTS;

/** Setup opened in a browser on a machine with these settings, and what a person does there. */
async function open(t, { worker, coordinator, user, steps, io } = {}) {
  const hostname = os.hostname;
  os.hostname = () => "studio-pc";
  const dir = tmpDir("bm-pages-");
  const data = path.join(dir, "Maison"), home = path.join(dir, "home");
  fs.mkdirSync(path.join(data, "config"), { recursive: true });
  fs.mkdirSync(home);
  if (coordinator) fs.writeFileSync(path.join(data, "config", "coordinator.json"), JSON.stringify({ schemaVersion: 1, port: 7878, ...coordinator }));
  if (worker) fs.writeFileSync(path.join(data, "config", "worker.json"), JSON.stringify({ schemaVersion: 1, workerId: "studio-pc", coordinatorUrl: "http://mac-mini:7878", enrollmentToken: "t", maxConcurrentJobs: 4, ...worker }));
  const cli = path.join(home, "AppData", "Roaming", "maison", "cli.json");
  if (user) fs.mkdirSync(path.dirname(cli), { recursive: true }), fs.writeFileSync(cli, JSON.stringify(user));
  const s = stubIo({ platform: "win32", home, io: { cliHome: home, ...io } });
  const b = await launchBrowser({ width: 1280, height: 1000 });
  t.after(async () => ((os.hostname = hostname), await b.close(), rmQuiet(dir)));
  void browserWizard(parseSetupArgs(["--data", data]), s.io, { ...STEPS, serviceActive: () => true, trust: undefined, pollMs: 20, idleMs: 20_000, firstPort: await freePort(), ...steps });
  await waitFor(() => s.opened.length, { what: "the page" });
  await b.open(s.opened[0]);
  const text = () => b.eval("document.querySelector('main').innerText");
  return {
    b, dir, data, home, text,
    has: (what) => waitFor(async () => (await text()).includes(what), { what: `the page to say "${what}"` }).catch(async (e) => assert.fail(`${e.message}\n${await text()}`)),
    click: async (name) => assert.equal(await b.eval(`(() => { const e = [...document.querySelectorAll("main button")].find((x) => (x.getAttribute("aria-label") ?? x.textContent) === ${JSON.stringify(name)} && !x.disabled); e?.click(); return !!e; })()`), true, `a button ${name}\n${await text()}`),
    /** Types into the field `id`. */
    type: (id, value) => b.eval(`(() => { const f = document.querySelector(${JSON.stringify(`#${id}`)}); f.value = ${JSON.stringify(value)}; f.dispatchEvent(new Event("input")); })()`),
    /** Light and dark, and as wide as a phone. The temporary folders get the names a person would have. */
    shot: async (name) => {
      if (!shots) return;
      fs.mkdirSync(shots, { recursive: true });
      await b.eval(`(() => { const w = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT); while (w.nextNode()) w.currentNode.data = w.currentNode.data.replaceAll(${JSON.stringify(data)}, "D:\\\\Maison").replaceAll(${JSON.stringify(home)}, "C:\\\\Users\\\\me"); })()`);
      for (const [kind, scheme, w, h] of [["light", "light", 1280, 900], ["dark", "dark", 1280, 900], ["phone", "light", 390, 844]]) {
        await b.colors(scheme);
        await b.size(w, h, kind === "phone");
        await b.screenshot(path.join(shots, `${name}-${kind}.png`), { full: kind === "phone" });
      }
      await b.size(1280, 1000);
    },
  };
}
const APPS = {
  find: async () => ["Claude", "Codex"].map((name) => ({ id: name.toLowerCase(), name, desktop: name, cli: false })),
  plan: () => ({ changes: [] }),
  state: () => "yes",
};
const INDICATOR = { here: async () => ({ where: "the taskbar", on: true }), on: async () => undefined, off: async () => {} };

test("a machine's page has one line for each subject, and each opens its own page", { skip, timeout: 90_000 }, async (t) => {
  let checks = [];
  let check;
  const p = await open(t, { worker: { backOff: { inUseMin: 10 } }, steps: { apps: APPS, indicator: INDICATOR, health: () => new Promise((r) => (check = () => r(checks))), report: async () => "C:\\Users\\me\\Downloads\\maison-report-2026-12-24.tar.gz" } });
  await p.has("Claude and Codex are connected.");
  await p.has("Taskbar icon on.");
  await p.has("Any time, up to 4 at once. Waits while you're using the PC.");
  await p.has("Check this PC for problems.");
  assert.doesNotMatch(await p.text(), /Repair/);
  await p.shot("home");

  await p.click("Change Jobs on this PC");
  await p.has("They always wait when other programs are busy.");
  await p.shot("jobs");
  await p.click("Paused");
  await p.has("No new jobs start. Running jobs finish.");
  await p.click("Done");
  await p.has("Paused.");

  // The link starts the check, and the page shows its result.
  checks = [{ area: "machine", status: "warn", what: "x", plain: { what: "The disk with Maison's files has 812 MB free.", fix: "Free some space, or move Maison's files." } }];
  await p.click("Check now Health");
  await p.has("Checking this PC.");
  check();
  await p.has("1 problem found today at ");
  await p.has("Free some space, or move Maison's files.");
  await p.click("Save a file for a bug report");
  await p.has("Look through it before you send it.");
  await p.shot("health");
  checks = [];
  await p.click("Check again");
  await waitFor(() => check() ?? true);
  await p.has("No problems found today at ");
  await p.click("Done");
  await p.has("No problems found today at ");
});

test("projects for coding agents: added, listed and taken off on their page", { skip, timeout: 90_000 }, async (t) => {
  const p = await open(t, { worker: {} });
  for (const n of ["film-tools", "website"]) fs.mkdirSync(path.join(p.home, n));
  await p.has("Tell coding agents to test on the pool.");
  await p.click("Change Projects for coding agents");
  await p.has("It tells coding agents to build and test on the pool.");
  await p.click("Add a project");
  await p.type("path", path.join(p.home, "nowhere"));
  await p.click("Add the project");
  await p.has("That folder doesn't exist.");
  await p.type("path", path.join(p.home, "film-tools"));
  await p.click("Add the project");
  await p.has(path.join(p.home, "film-tools"));
  await p.click("Add a project");
  await p.type("path", path.join(p.home, "website"));
  await p.click("Add the project");
  await p.has(path.join(p.home, "website"));
  await p.shot("projects");
  await p.click("Done");
  await p.has("2 projects tell agents to test on the pool.");
  await p.click("Change Projects for coding agents");
  await p.click(`Remove ${path.join(p.home, "website")}`);
  await waitFor(async () => !(await p.text()).includes("website"), { what: "the project gone" });
  await p.click("Done");
  await p.has("1 project tells agents to test on the pool.");
});

test("a computer that only sends jobs: chosen while joining, and its own page", { skip, timeout: 90_000 }, async (t) => {
  const pool = { base: "http://mac-mini:7878", url: "http://mac-mini:7878" };
  const p = await open(t, { steps: { discover: async () => pool.url, pool: async () => pool, apps: APPS } });
  await p.has("Found a Maison pool on your network: mac-mini.");
  await p.click("Join this pool");
  await p.has("Files");
  await p.b.eval(`document.querySelector("main input[type=checkbox]").click()`);
  await waitFor(async () => !(await p.text()).includes("Files"), { what: "no question about files" });
  await p.shot("join-client");
});

test("a computer that only sends jobs has its own page, and can be set up to run them", { skip, timeout: 90_000 }, async (t) => {
  const p = await open(t, { user: { url: "http://mac-mini:7878", token: "mk_x" }, steps: { apps: APPS, indicator: INDICATOR, health: async () => [], pool: async () => ({ base: "http://127.0.0.1:9", url: "http://mac-mini:7878" }) } });
  await p.has("This PC sends jobs to your pool");
  await p.has("Off. Turn on to share this PC's power with the pool.");
  await p.has("Claude and Codex are connected.");
  assert.doesNotMatch(await p.text(), /Files/);
  await p.shot("client");
  await p.click("Set up Run jobs on this PC");
  await p.has("This PC will run jobs for the pool on mac-mini and can send jobs to it.");
  await p.has("Files");
  await p.click("Cancel");
  await p.has("This PC sends jobs to your pool");
  // Its first click there can be Join: the folder is chosen already.
  await p.click("Set up Run jobs on this PC");
  await p.has("This PC will run jobs for the pool");
  await p.click("Join");
  await p.has("stopped responding");
});

test("leaving, and removing the data after a second question", { skip, timeout: 90_000 }, async (t) => {
  const removed = [];
  const p = await open(t, { worker: {}, steps: { apps: APPS, leave: async () => {}, remove: async (...a) => (removed.push(a.slice(0, 2)), undefined) } });
  await p.click("Change Projects for coding agents");
  await p.click("Add a project");
  await p.type("path", p.home + path.sep + "app");
  fs.mkdirSync(path.join(p.home, "app"));
  await p.click("Add the project");
  await p.has(path.join(p.home, "app"));
  await p.click("Done");
  await p.click("Leave or remove Maison");
  await p.has("Leave this pool");
  await p.has(`Deletes the settings, keys, jobs and logs in ${p.data}.`);
  await p.shot("leave");
  await p.click("Remove Maison's data");
  await p.has(`Delete ${p.data}? This can't be undone.`);
  await p.has("The notes in your projects stay. To take them out first, open Projects for coding agents.");
  await p.shot("remove-question");
  await p.click("Cancel");
  await waitFor(async () => !/can't be undone/.test(await p.text()), { what: "the question to go" });
  assert.deepEqual(removed, []);
  await p.click("Remove Maison's data");
  await p.click("Delete everything");
  await p.has("Uninstall Maison in Settings, Apps.");
  await p.shot("removed");
  assert.deepEqual(removed, [[p.data, "worker"]]);
});

test("the machine that runs the pool: removing says that the pool ends, and that its backups go", { skip, timeout: 90_000 }, async (t) => {
  const p = await open(t, { coordinator: {}, steps: { remove: async () => undefined } });
  await p.has("This PC runs your pool");
  await p.click("Leave or remove Maison");
  await p.has(`Deletes the settings, keys, jobs, logs and nightly backups in ${p.data}.`);
  assert.doesNotMatch(await p.text(), /Leave this pool/);
  await p.click("Remove Maison's data");
  await p.has(`This ends the pool for every machine in it. Delete ${p.data}? This can't be undone.`);
});
