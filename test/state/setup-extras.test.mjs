// The extras in setup: what Maison may do as the signed-in user, turned on without editing helper.json. The pool and
// the helper are real ones in temporary folders; only the sign-in service that starts the helper is a stand-in.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, freePort, rmQuiet, startCoordinator, tmpDir, track, waitFor } from "../helpers.mjs";
import { findBrowser, launchBrowser } from "../browser.mjs";
import { STEPS, enter, phase, stubIo } from "../setup-page.mjs";
import { comfyIn, dropHelper, wordsOf } from "../../packages/cli/dist/setup-extras.js";
import { browserWizard, parseSetupArgs, terminalWizard } from "../../packages/cli/dist/setup.js";

const HELPER = path.join(ROOT, "packages/worker/dist/helper/index.js");
const OWNER = { authorization: "Bearer client-secret", "content-type": "application/json" };
const json = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const put = (f, text = "") => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, typeof text === "string" ? text : JSON.stringify(text)));

/** The helper of a stand-in user: `install` starts the real program, `uninstall` ends it. */
function standInHelper(dir, home, platform = "linux") {
  const file = path.join(dir, "helper", "helper.json");
  const ran = [];
  let child;
  let installed = false;
  const stop = () => (child?.kill(), (child = undefined));
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  return {
    file,
    ran,
    stop,
    die: stop,
    io: {
      file,
      platform,
      home,
      which: (n) => (n === "node" ? process.execPath : undefined),
      run: async ([what, ...args]) => {
        if (what === "status") return assert.deepEqual(args, ["--json"]), ok(JSON.stringify({ installed, running: !!child, detail: "" }));
        ran.push(what);
        installed = what === "install";
        if (!installed) return stop(), ok();
        const env = { ...process.env, MAISON_HELPER_HOME: path.dirname(file), MAISON_HOME: path.join(dir, "no-worker"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: path.join(home, ".codex"), COPILOT_HOME: path.join(home, ".copilot"), PATH: path.join(dir, "no-programs") };
        delete env.NODE_TEST_CONTEXT;
        delete env.MAISON_URL;
        child = track(spawn(process.execPath, [HELPER, "serve"], { env, stdio: "ignore" }));
        return ok();
      },
    },
  };
}

/** A pool that asks for keys, and a machine in it; `own`: the pool's own machine. */
async function machine(t, o = {}) {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  const dir = tmpDir("bm-extras-");
  const home = path.join(dir, "home");
  const data = path.join(dir, "Maison");
  fs.mkdirSync(path.join(home, "Projects", "app"), { recursive: true });
  put(path.join(data, "config", "worker.json"), { schemaVersion: 1, coordinatorUrl: co.url, workerId: "desk", enrollmentToken: "enroll-secret", maxConcurrentJobs: 1 });
  if (o.own) put(path.join(data, "config", "coordinator.json"), { schemaVersion: 1, port: co.port, clientToken: "client-secret" });
  const h = standInHelper(dir, home, o.platform);
  const s = stubIo({ home, io: { cliHome: home, helper: h.io, ...o.io } });
  // This user's own key for the pool, as joining gives it.
  const { key } = await (await fetch(`${co.url}/api/keys`, { method: "POST", headers: OWNER, body: JSON.stringify({ name: "me", scopes: "submit,read" }) })).json();
  put(path.join(home, ".config", "maison", "cli.json"), { url: co.url, token: key });
  t.after(async () => (h.stop(), await co.close(), rmQuiet(dir)));
  const steps = { ...STEPS, serviceActive: () => true, trust: undefined, askMs: 20 };
  return {
    co,
    dir,
    home,
    data,
    h,
    ...s,
    steps,
    settings: () => json(h.file),
    /** The browser's page, on the machine's own page. */
    page: async () => {
      void browserWizard(parseSetupArgs(["--data", data]), s.io, { ...steps, pollMs: 20, idleMs: 20_000, firstPort: await freePort() });
      await waitFor(() => s.opened.length, { what: "the page" });
      const page = await enter(s.opened.pop());
      await phase(page, "already");
      return page;
    },
    asked: () => co.c.access.pairingView().filter((r) => r.kind === "helper"),
    answer: (id, yes) => fetch(`${co.url}/api/pairing/${id}${yes ? "/approve" : ""}`, { method: yes ? "POST" : "DELETE", headers: OWNER, ...(yes ? { body: "{}" } : {}) }),
    connected: () => waitFor(async () => (await (await fetch(`${co.url}/api/helpers`, { headers: OWNER })).json()).helpers.find((x) => x.machine === "desk"), { what: "the helper in the pool" }),
  };
}
const extras = async (page, until, what) => waitFor(async () => ((x) => (until(x) ? x : undefined))((await page.state()).extras), { what });

test("the first extra asks the pool once, and then each works at once", { timeout: 60_000 }, async (t) => {
  const m = await machine(t);
  const page = await m.page();
  let x = (await page.state()).extras;
  assert.deepEqual([x.pause, x.see, x.start.on, x.shots.on, x.comfy, x.programs, x.asking, x.problem], [false, { on: false, folders: [], problem: null }, false, false, { on: false, folder: null }, [], null, null]);
  assert.equal(x.suggest, path.join(m.home, "Projects"));
  assert.ok(!fs.existsSync(m.h.file), "looking changes nothing");

  // Turned down: nothing is on, and it says so.
  assert.equal((await page.act("/api/extras", { feature: "pause", on: true })).status, 200);
  x = (await page.state()).extras;
  assert.equal(x.asking.code, m.asked()[0].code, "both screens show the same code");
  assert.equal(x.pause, false);
  await m.answer(m.asked()[0].id, false);
  x = await extras(page, (v) => v.problem, "the refusal");
  assert.match(x.problem, /denied/);
  assert.deepEqual([x.pause, m.h.ran], [false, []]);

  await page.act("/api/extras", { feature: "pause", on: true });
  await m.answer(m.asked().find((r) => r.state !== "denied").id, true);
  await extras(page, (v) => v.pause && !v.asking, "the first one on");
  assert.deepEqual(m.h.ran, ["install"]);
  let there = await m.connected();
  assert.deepEqual(there.features.filter((f) => f.enabled).map((f) => f.name), ["workerMode"]);
  const { key, helperId } = m.settings();
  assert.match(key, /^mk_/);
  assert.ok(!JSON.stringify(await page.state()).includes(key), "the key stays out of the page");
  if (process.platform !== "win32") assert.equal(fs.statSync(m.h.file).mode & 0o777, 0o600);

  // The next ones ask nobody. Folders are checked before anything is written.
  assert.equal((await page.act("/api/extras", { feature: "see", on: true })).status, 200);
  for (const [folder, why] of [["", /full path/], ["app", /full path/], [path.join(m.home, "nope"), /Folder not found/], ["/", /not a whole disk/]]) assert.match((await page.act("/api/extras/folder", { feature: "see", folder })).error, why);
  assert.equal((await page.act("/api/extras/folder", { feature: "see", folder: "~/Projects" })).status, 200);
  assert.deepEqual((await page.state()).extras.see.folders, [path.join(m.home, "Projects")]);
  assert.match((await page.act("/api/extras/folder", { feature: "pause", folder: m.home })).error, /doesn't use folders/);
  assert.match((await page.act("/api/extras", { feature: "constructor", on: true })).error, /Unknown extra/);
  await waitFor(async () => (there = await m.connected()).features.find((f) => f.name === "agentSessions").folders?.length, { what: "the running helper to see the change" });
  assert.deepEqual(there.features.find((f) => f.name === "agentSessions").folders, [path.join(m.home, "Projects")]);

  // No agent is here to start: the page says why, from the pool.
  await page.act("/api/extras", { feature: "start", on: true });
  x = await extras(page, (v) => v.start.problem, "why no agent can start");
  assert.match(x.start.problem, /Claude Code: .*Codex: .*Copilot CLI: /);
  assert.deepEqual([m.h.ran, m.asked().filter((r) => r.state === "waiting").length], [["install"], 0]);

  // Everything off: the program goes, the key stays for the next time. That needs no pool.
  await m.co.close({ keep: true });
  for (const feature of ["start", "see", "pause"]) assert.equal((await page.act("/api/extras", { feature, on: false })).status, 200);
  assert.deepEqual([m.h.ran, m.settings().key, m.settings().helperId], [["install", "uninstall"], key, helperId]);
  assert.match((await page.act("/api/extras", { feature: "see", on: true })).error, /isn't responding/);
  assert.equal((await page.state()).extras.see.on, false);
});

test("the pool's own machine approves its extras itself; a program is found, checked and kept", { timeout: 60_000 }, async (t) => {
  const m = await machine(t, { own: true });
  const comfy = path.join(m.home, "Documents", "ComfyUI");
  for (const f of ["main.py", "comfy/x.py", ".venv/bin/python"]) put(path.join(comfy, f));
  // Another pool's settings: its key and what was on there don't come along, and neither does a list that was off.
  put(m.h.file, { schemaVersion: 1, key: "mk_of-another-pool", coordinatorUrl: "http://other:7878", machine: "desk", helperId: "old-name", features: { screenshots: { enabled: true, folders: ["/old"] }, services: { enabled: false, allow: { old: { command: ["/bin/old"] } } } } });
  const page = await m.page();
  assert.equal((await page.state()).extras.shots.on, false);
  await extras(page, (v) => v.comfy.folder === comfy, "ComfyUI");
  assert.deepEqual([(await page.act("/api/extras", { feature: "comfy", on: true })).status, (await page.state()).extras.asking], [200, null]);
  const c = m.settings();
  assert.deepEqual([c.features.screenshots.enabled, Object.keys(c.features.services.allow), c.machine, c.coordinatorUrl], [false, ["comfyui"], "desk", m.co.url]);
  assert.notEqual(c.helperId, "old-name");
  assert.deepEqual(c.features.services.allow.comfyui, { command: [path.join(comfy, ".venv", "bin", "python"), "main.py", "--listen", "127.0.0.1", "--port", "8188"], cwd: comfy, url: "http://127.0.0.1:8188", healthPath: "/system_stats", startTimeoutSec: 300 });
  assert.deepEqual(Object.keys(json(`${m.h.file}.bak`).features.services.allow), ["old"], "what was written by hand is kept beside it");
  assert.deepEqual((await m.connected()).features.find((f) => f.name === "services").items, ["comfyui"]);

  const add = (b) => page.act("/api/extras/program", b);
  assert.match((await add({ name: " ", command: "node" })).error, /name/);
  assert.match((await add({ name: "x", command: "" })).error, /command/);
  assert.match((await add({ name: "x", command: "nope --port 1" })).error, /Program not found: nope/);
  assert.match((await add({ name: "x", command: "node", address: "ftp://x" })).error, /address/);
  assert.equal((await add({ name: "My server", command: 'node "a b.js" --port 9000', folder: m.home, address: "127.0.0.1:9000/ready" })).status, 200);
  assert.deepEqual((await page.state()).extras.programs, [{ name: "My-server", label: "My server" }]);
  assert.deepEqual(m.settings().features.services.allow["My-server"], { command: [process.execPath, "a b.js", "--port", "9000"], cwd: m.home, url: "http://127.0.0.1:9000", healthPath: "/ready", description: "My server" });
  await add({ name: "My-server", remove: true });
  await page.act("/api/extras", { feature: "comfy", on: false });
  assert.deepEqual([m.settings().features.services, m.h.ran], [{ enabled: false, allow: {} }, ["install", "uninstall"]]);
});

test("a helper that stopped is started again by Repair, and one that waits for approval doesn't ask twice", { timeout: 60_000 }, async (t) => {
  const m = await machine(t, { own: true });
  // Installed by hand, and never approved.
  put(m.h.file, { schemaVersion: 1, machine: "desk", helperId: "desk-me", coordinatorUrl: m.co.url });
  await m.h.io.run(["install"]);
  await waitFor(() => m.asked().length, { what: "its own request" });
  const page = await m.page();
  await page.act("/api/extras", { feature: "pause", on: true });
  assert.deepEqual(m.h.ran, ["install", "uninstall", "install"]);
  await m.connected();
  assert.equal(m.settings().pairingSecret, undefined);

  m.h.die();
  await page.act("/api/repair");
  await phase(page, "ready");
  assert.deepEqual(m.h.ran.slice(3), ["uninstall", "install"]);
  assert.equal((await page.state()).extras.pause, true);

  assert.equal(await dropHelper(m.h.io, m.data, true), true);
  assert.deepEqual([m.settings().key, m.settings().coordinatorUrl, m.settings().features.workerMode.enabled], [undefined, undefined, false]);
  assert.equal(await dropHelper(m.h.io, m.data, true), false, "not this pool's any more");
});

test("agents may open apps from folders, and what jobs send only after its own tick; Linux doesn't have it yet", { timeout: 60_000 }, async (t) => {
  const m = await machine(t, { own: true, platform: "darwin" });
  const page = await m.page();
  const { apps } = (await page.state()).extras;
  assert.deepEqual(apps, { on: false, folders: [], sent: false, problem: null });
  assert.equal((await page.act("/api/extras", { feature: "apps", on: true })).status, 200);
  assert.equal((await page.act("/api/extras/folder", { feature: "apps", folder: path.join(m.home, "Projects") })).status, 200);
  assert.deepEqual(m.settings().features.apps, { enabled: true, folders: [path.join(m.home, "Projects")] }, "not what jobs send");
  assert.equal((await page.act("/api/extras/sent", { on: true })).status, 200);
  assert.equal(m.settings().features.apps.sent, true);
  await page.act("/api/extras/sent", { on: "yes" });
  assert.equal(m.settings().features.apps.sent, false, "only a plain yes turns it on");
  assert.ok((await m.connected()).features.find((f) => f.name === "apps").enabled);

  const linux = await machine(t, { own: true });
  assert.equal((await (await linux.page()).state()).extras.apps, null);
});

test("the page itself: a switch, the code, a folder, and a form that keeps what is typed", { timeout: 60_000, skip: findBrowser() ? false : "no Chrome, Edge or Chromium on this machine" }, async (t) => {
  const m = await machine(t, { platform: "win32" });
  const b = await launchBrowser({ width: 1200, height: 900 });
  t.after(() => b.close());
  const shots = process.env.MAISON_TEST_SHOTS;
  const shot = (name) => shots && b.screenshot(path.join(shots, `${name}.png`));
  void browserWizard(parseSetupArgs(["--data", m.data]), m.io, { ...m.steps, pollMs: 20, idleMs: 20_000, firstPort: await freePort() });
  await waitFor(() => m.opened.length, { what: "the page" });
  await b.open(m.opened[0]);
  const text = () => b.eval("document.querySelector('main').innerText");
  const has = (what) => waitFor(async () => (await text()).includes(what), { what: `the page to say ${what}` });
  const click = async (name) => assert.equal(await b.eval(`(() => { const e = [...document.querySelectorAll("main button")].find((x) => (x.getAttribute("aria-label") ?? x.textContent) === ${JSON.stringify(name)}); e?.click(); return !!e; })()`), true, `a button called ${name}\n${await text()}`);
  const checked = (name) => b.eval(`document.querySelector(${JSON.stringify(`[aria-label="${name}"]`)})?.getAttribute("aria-checked")`);
  await has("Extras off.");
  await shot("machine");
  // One line for each subject; when jobs run is a page of its own.
  const free = "\\n.*, [\\d.]+ [GT]B free\\n";
  assert.match(await text(), new RegExp(`Jobs on this computer\\nAny time, one at a time\\.\\nChange\\n[^]*Files${free}Move`));
  await click("Change Jobs on this computer");
  await has("Jobs at the same time");
  await click("Wait while I'm using this computer");
  await waitFor(async () => (await checked("Wait while I'm using this computer")) === "true", { what: "the switch" });
  await shot("jobs");
  await click("Done");
  await has("Waits while you're using the computer.");
  await click("Change Icon and extras");
  await has("off until you turn them on");
  await shot("extras");
  await click("See your AI sessions on the dashboard");
  await has("Approve the extras");
  assert.match(await text(), new RegExp(m.asked()[0].code));
  await shot("code");
  await m.answer(m.asked()[0].id, true);
  await has("Add the folder that contains your projects.");
  assert.equal(await checked("See your AI sessions on the dashboard"), "true");
  await click("Add a folder to see");
  assert.equal(await b.eval("document.activeElement.value"), path.join(m.home, "Projects"), "a folder to start from, ready to change");
  await click("Add");
  await has("Folders:");

  await click("Let agents open and look at your apps");
  await waitFor(() => b.eval("!!document.querySelector('.row input[aria-label=Folder]')"), { what: "the question for its folder" });
  await has("Also open programs that jobs send");
  // Ticked while the folder is still being saved: the tick waits for it, and isn't lost.
  await b.eval(`(() => { [...document.querySelectorAll("main button")].find((x) => x.textContent === "Add").click(); document.querySelector("main .more input[type=checkbox]").click(); })()`);
  await waitFor(() => m.settings().features.apps.sent, { what: "the tick" });
  assert.deepEqual(m.settings().features.apps.folders, [path.join(m.home, "Projects")]);
  await shot("apps");

  // What is typed stays, and so does the cursor, when the page changes under it.
  await click("Add another program");
  await b.eval(`(() => { const f = document.querySelector("#command"); f.focus(); f.value = "nope --port 1"; f.dispatchEvent(new Event("input")); f.setSelectionRange(2, 2); })()`);
  await b.eval(`(() => { const f = document.querySelector("#name"); f.value = "mine"; f.dispatchEvent(new Event("input")); })()`);
  await click("Add the program");
  await has("Program not found: nope.");
  assert.deepEqual(await b.eval(`["name", "command"].map((x) => document.querySelector("#" + x).value)`), ["mine", "nope --port 1"]);
  await shot("form");
  await b.size(390, 844, true);
  assert.ok((await b.eval("document.documentElement.scrollWidth - innerWidth")) <= 0, "nothing sticks out on a narrow screen");
  await shot("narrow");
  await click("Cancel");
  await click("Done");
  await has("2 extras on.");
});

test("the same in the terminal", { timeout: 60_000 }, async (t) => {
  const said = [];
  const answers = [];
  const m = await machine(t, { platform: "darwin", io: { say: (s) => said.push(s), browser: undefined } });
  const pick = (name) => {
    const text = said.join("\n");
    return /** @type {string} */ (new RegExp(`(\\d+) +${name}`).exec(text.slice(text.lastIndexOf("\n  1  ")))?.[1]);
  };
  answers.push(() => pick("Extras for this computer"), () => pick("See your AI sessions"), "", () => pick("See your AI sessions"), "1", () => pick("Let agents open"), "", () => pick("Let agents open"), () => pick("Also open programs"), () => pick("Done"), () => pick("Exit"));
  m.io.ask = async (q) => {
    said.push(q);
    const a = answers.shift();
    assert.ok(a !== undefined, said.join("\n"));
    const answer = typeof a === "function" ? a() : a;
    assert.ok(answer !== undefined, said.join("\n"));
    return answer;
  };
  const yes = waitFor(() => m.asked()[0], { what: "the request" }).then(async (r) => (await waitFor(() => said.includes(`      ${m.asked()[0].code}`), { what: "the code in the terminal" }), m.answer(r.id, true)));
  await terminalWizard(parseSetupArgs(["--data", m.data]), m.io, { ...m.steps, password: undefined, prepare: undefined, pollMs: 5 });
  await yes;
  const text = said.join("\n").replace(/\s+/g, " ");
  assert.match(text, /approve the extras if it shows this code: .* On\. Folder \[.*Projects\]: Added\. .*See your AI sessions on the dashboard +On, for .*Projects.* Off\./);
  assert.match(text, /Let agents open and look at your apps +On, for .*Projects, and for programs that jobs send/);
  assert.deepEqual([m.settings().features.agentSessions, m.settings().features.apps, m.h.ran], [{ enabled: false, folders: [path.join(m.home, "Projects")] }, { enabled: true, folders: [path.join(m.home, "Projects")], sent: true }, ["install", "uninstall", "install"]]);
});

test("a command line's words, and the ComfyUI folders that can be started", (t) => {
  assert.deepEqual(wordsOf(String.raw`"C:\Program Files\x\x.exe" --a="b c" 'd e' f\g  h`), [String.raw`C:\Program Files\x\x.exe`, "--a=b c", "d e", String.raw`f\g`, "h"]);
  const dir = tmpDir("bm-comfy-");
  t.after(() => rmQuiet(dir));
  for (const f of ["portable/python_embeded/python.exe", "portable/ComfyUI/main.py", "clone/main.py", "clone/comfy/x", "other/main.py"]) put(path.join(dir, f));
  const at = (f) => comfyIn(path.join(dir, f), "win32");
  assert.deepEqual([at("portable").cwd, at("portable/ComfyUI").cwd], [path.join(dir, "portable"), path.join(dir, "portable")], "either of its folders");
  assert.deepEqual(at("portable").command.slice(1, 5), ["-s", path.join("ComfyUI", "main.py"), "--listen", "127.0.0.1"]);
  assert.deepEqual([at("clone"), at("other"), at("missing")], [undefined, undefined, undefined], "no Python of its own, or not ComfyUI");
  put(path.join(dir, "clone/venv/Scripts/python.exe"));
  assert.equal(at("clone").command[0], path.join(dir, "clone", "venv", "Scripts", "python.exe"));
});
