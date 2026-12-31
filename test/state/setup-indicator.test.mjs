// The desktop indicator in setup: found, turned on and off on each OS with stand-in commands (never this desktop's
// own), and its row on setup's last page and in the terminal. And what an update says: from which version to which,
// and what is new.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, tmpDir, rmQuiet, waitFor, freePort } from "../helpers.mjs";
import { STEPS, enter, phase, stubIo } from "../setup-page.mjs";
import { EXTENSION, indicatorFollow, indicatorHere, indicatorIo, indicatorOff, indicatorOn, namesIn } from "../../packages/cli/dist/setup-indicator.js";
import { changesSince, changesText, installedVersions, versionName, versionsOnce } from "../../packages/cli/dist/changes.js";
import { webSetup } from "../../packages/cli/dist/setup-web.js";
import { parseSetupArgs, terminalWizard } from "../../packages/cli/dist/setup.js";
import { changesOf, headline, lineTimes } from "../../scripts/release/changes.mjs";

/** A machine of `platform` in a temporary folder; `answer(command)` is what its programs say. */
function machine(t, platform, answer = () => undefined, o = {}) {
  const dir = tmpDir("bm-indicator-");
  t.after(() => rmQuiet(dir));
  const ran = [];
  const started = [];
  const io = indicatorIo({
    platform, which: (n) => `/usr/bin/${n}`, home: path.join(dir, "home"), env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }, root: path.join(dir, "maison"),
    extensions: path.join(dir, "extensions"), dotnet: path.join(dir, "dotnet"), settings: path.join(dir, "settings"), uid: 501,
    exec: async (cmd, args) => (ran.push([cmd, ...args].join(" ")), { status: 0, out: "", ...answer([cmd, ...args].join(" ")) }),
    start: (f) => started.push(f), ...o,
  });
  const put = (f, text = "x") => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, text));
  const connect = async () => ["connection.json", "notifications"].forEach((f) => put(path.join(io.settings, f), "{}"));
  return { io, ran, started, put, connect };
}

test("GNOME: the extension joins the user's list, a user's old copy goes, and turning it off takes only that name out", async (t) => {
  const lists = { "enabled-extensions": "['dock@ubuntu.com', \"it's@x\"]", "disabled-extensions": `['${EXTENSION}']`, "disable-user-extensions": "false" };
  let version = "GNOME Shell 48.1";
  let known = 2;
  const m = machine(t, "linux", (c) => {
    if (c === "gnome-shell --version") return { out: version };
    if (c.startsWith("gnome-extensions info")) return { status: known };
    const [, verb, key, value] = /^gsettings (get|set) org\.gnome\.shell (\S+)(?: (.*))?$/.exec(c);
    if (verb === "get") return { out: `${lists[key]}\n` };
    lists[key] = value;
  });
  assert.equal(await indicatorHere(m.io), undefined, "no extension in this release");
  m.put(path.join(m.io.extensions, EXTENSION, "metadata.json"), "{}");
  assert.deepEqual(await indicatorHere(m.io), { where: "the top bar", on: false });
  const own = path.join(m.io.home, ".local/share/gnome-shell/extensions", EXTENSION);
  m.put(path.join(own, "metadata.json"), "{}");
  assert.equal(await indicatorOn(m.io, m.connect), "It shows after you sign out and in again.");
  assert.ok(!fs.existsSync(own), "the package's copy counts");
  assert.deepEqual(namesIn(lists["enabled-extensions"]), ["dock@ubuntu.com", "it's@x", EXTENSION]);
  assert.equal(lists["disabled-extensions"], "@as []");
  assert.equal((await indicatorHere(m.io)).on, true);
  known = 0;
  assert.equal(await indicatorOn(m.io, m.connect), undefined, "GNOME knows it already");
  lists["disable-user-extensions"] = "true";
  assert.match(await indicatorOn(m.io, m.connect), /Extensions app/);
  assert.equal(await indicatorOff(m.io), true);
  assert.deepEqual(namesIn(lists["enabled-extensions"]), ["dock@ubuntu.com", "it's@x"]);
  assert.ok(!fs.existsSync(m.io.settings), "its settings hold a key");
  assert.equal(await indicatorOff(m.io), false);
  // A tarball has no place for every user: the user gets a copy.
  fs.rmSync(path.join(m.io.extensions, EXTENSION), { recursive: true });
  m.put(path.join(m.io.root, "share/gnome-shell", EXTENSION, "metadata.json"), "{}");
  await indicatorOn(m.io, m.connect);
  assert.ok(fs.existsSync(path.join(own, "metadata.json")));
  // Not on an old GNOME, nor on another desktop.
  version = "GNOME Shell 42.9";
  assert.equal(await indicatorHere(m.io), undefined);
  version = "GNOME Shell 48.1";
  assert.equal(await indicatorHere({ ...m.io, env: { XDG_CURRENT_DESKTOP: "KDE" } }), undefined);
});

test("macOS: a launchd agent of the user's starts the app; one that doesn't start leaves nothing behind", async (t) => {
  let refuse = 1;
  const m = machine(t, "darwin", (c) => (c.startsWith("launchctl print") ? { status: 113, out: "" } : c.startsWith("launchctl bootstrap") && refuse-- > 0 ? { status: 5, out: "Bootstrap failed: 5" } : undefined));
  assert.equal(await indicatorHere(m.io), undefined);
  m.put(path.join(m.io.root, "Maison Indicator.app/Contents/MacOS/MaisonIndicator"));
  assert.deepEqual(await indicatorHere(m.io), { where: "the menu bar", on: false });
  assert.equal(await indicatorOn(m.io, m.connect), undefined);
  const agent = path.join(m.io.home, "Library/LaunchAgents/io.github.archrival2.maison.indicator.plist");
  assert.match(fs.readFileSync(agent, "utf8"), /<string>[^<]*Maison Indicator\.app[\\/]Contents[\\/]MacOS[\\/]MaisonIndicator<\/string>/);
  assert.equal(m.ran.filter((c) => c === `launchctl bootstrap gui/501 ${agent}`).length, 2, "launchd refuses for a moment after bootout");
  assert.equal((await indicatorHere(m.io)).on, true);
  assert.equal(await indicatorOff(m.io), true);
  assert.ok(!fs.existsSync(agent) && !fs.existsSync(m.io.settings));
  refuse = 99;
  await assert.rejects(indicatorOn(m.io, m.connect), /Bootstrap failed: 5/);
  assert.ok(!fs.existsSync(agent));
});

test("Windows: the user's Run key starts it, once the Desktop Runtime is there", async (t) => {
  let entry;
  const m = machine(t, "win32", (c) => {
    if (c.startsWith("reg.exe query")) return entry ? { out: entry } : { status: 1 };
    if (c.startsWith("reg.exe add")) entry = /\/d (.*) \/f$/.exec(c)[1];
    if (c.startsWith("reg.exe delete")) entry = undefined;
  });
  assert.equal(await indicatorHere(m.io), undefined);
  const exe = path.join(m.io.root, "indicator", "MaisonIndicator.exe");
  m.put(exe);
  m.put(path.join(m.io.dotnet, "shared/Microsoft.WindowsDesktop.App/9.0.1/x"));
  assert.match((await indicatorHere(m.io)).install.join(" "), /^winget install --id Microsoft\.DotNet\.DesktopRuntime\.10 /);
  await assert.rejects(indicatorOn(m.io, m.connect), /needs the \.NET 10 Desktop Runtime/);
  m.put(path.join(m.io.dotnet, "shared/Microsoft.WindowsDesktop.App/10.0.1/x"));
  assert.equal(await indicatorOn(m.io, m.connect), undefined);
  assert.equal(entry, `"${exe}"`);
  assert.deepEqual(m.started, [exe]);
  assert.equal(await indicatorOff(m.io), true);
  assert.equal(entry, undefined);
  assert.ok(m.ran.includes("taskkill.exe /IM MaisonIndicator.exe /F"));
});

/** An update came to a machine with an installed Maison: its version is in the user's own folder. */
const updated = (m) => ({ ...m.io, root: path.join(path.dirname(m.io.root), "versions", "current"), installed: m.io.root });

test("an update: the indicator that is on becomes the new version's, and going back the installed one's; one that is off stays off", async (t) => {
  const gnome = machine(t, "linux", (c) => (c === "gnome-shell --version" ? { out: "GNOME Shell 48.1" } : { out: "@as []" }));
  const ext = (root) => path.join(root, "share/gnome-shell", EXTENSION, "metadata.json"), everyones = path.join(gnome.io.extensions, EXTENSION, "metadata.json");
  const own = path.join(gnome.io.home, ".local/share/gnome-shell/extensions", EXTENSION, "metadata.json"), text = () => fs.existsSync(own) && fs.readFileSync(own, "utf8");
  gnome.put(everyones, "installed");
  gnome.put(ext(gnome.io.root), "installed");
  gnome.put(ext(updated(gnome).root), "new");
  assert.equal(await indicatorFollow(updated(gnome)), false, "off");
  assert.equal(text(), false);
  await gnome.connect();
  assert.equal(await indicatorFollow(updated(gnome)), true);
  assert.equal(text(), "new");
  assert.equal(await indicatorFollow(updated(gnome)), false, "it is already");
  assert.equal(await indicatorFollow(gnome.io), true, "back");
  assert.equal(text(), false, "the package's copy counts");

  const mac = machine(t, "darwin", (c) => (c.startsWith("launchctl print") ? { status: 113 } : undefined)), app = "Maison Indicator.app/Contents/MacOS/MaisonIndicator";
  mac.put(path.join(mac.io.root, app));
  await mac.connect();
  assert.equal(await indicatorFollow(updated(mac)), false, "no agent: off");
  await indicatorOn(mac.io, mac.connect);
  assert.equal(await indicatorFollow(updated(mac)), false, "a release without the Mac's app");
  mac.put(path.join(updated(mac).root, app));
  const agent = () => fs.readFileSync(path.join(mac.io.home, "Library/LaunchAgents/io.github.archrival2.maison.indicator.plist"), "utf8");
  mac.ran.length = 0;
  assert.equal(await indicatorFollow(updated(mac)), true);
  assert.ok(agent().includes(`<string>${path.join(updated(mac).root, app)}</string>`), agent());
  assert.deepEqual(mac.ran.map((c) => c.split(" ")[1]).filter((v) => v !== "print"), ["bootout", "bootstrap"]);
  assert.equal(await indicatorFollow(updated(mac)), false, "the app itself sees the next one at the same place");
  assert.equal(await indicatorFollow(mac.io), true, "back");
  assert.ok(agent().includes(`<string>${path.join(mac.io.root, app)}</string>`));

  let entry;
  const win = machine(t, "win32", (c) => {
    if (c.startsWith("reg.exe query")) return entry ? { out: `    Maison    REG_SZ    ${entry}\r\n` } : { status: 1 };
    if (c.startsWith("reg.exe add")) entry = /\/d (.*) \/f$/.exec(c)[1];
  });
  const exe = (root) => path.join(root, "indicator", "MaisonIndicator.exe");
  win.put(exe(win.io.root));
  win.put(exe(updated(win).root));
  await win.connect();
  assert.equal(await indicatorFollow(updated(win)), false, "no Run entry: off");
  entry = `"${exe(win.io.root)}"`;
  assert.equal(await indicatorFollow(updated(win)), true);
  assert.equal(entry, `"${exe(updated(win).root)}"`);
  assert.equal(await indicatorFollow(updated(win)), false);
  assert.equal(await indicatorFollow(win.io), true, "back");
  assert.equal(entry, `"${exe(win.io.root)}"`);
  assert.deepEqual(win.started, [], "a service has no desktop to start it on");
});

const VERSIONS = { now: "0.3.0", from: "0.2.0", news: ["`maison x` is new.", "Jobs start sooner."], fresh: true };
/** A pool that is set up here already, for the page and the terminal. */
function poolHere(t) {
  const dir = tmpDir("bm-already-");
  t.after(() => rmQuiet(dir));
  fs.mkdirSync(path.join(dir, "config"), { recursive: true });
  fs.writeFileSync(path.join(dir, "config", "coordinator.json"), JSON.stringify({ port: 1 }));
  return dir;
}

test("setup's page offers the indicator, says what is left to do, and says what an update brought", async (t) => {
  const data = poolHere(t);
  let on = false;
  let tries = 0;
  const indicator = { here: async () => ({ where: "the top bar", on }), on: async () => {
    if (!tries++) throw new Error("no luck");
    on = true;
    return "It shows after you sign out and in again.";
  }, off: async () => void (on = false) };
  const s = stubIo();
  const done = webSetup(s.io, { ...STEPS, serviceActive: () => true, indicator, versions: () => VERSIONS }, { data, pollMs: 20, idleMs: 3000, firstPort: await freePort() });
  await waitFor(() => s.opened.length, { what: "the page" });
  const page = await enter(s.opened[0]);
  let v = await phase(page, "already");
  assert.deepEqual(v.version, VERSIONS);
  v = await waitFor(async () => ((x) => (x.indicator ? x : undefined))(await page.state()), { what: "the indicator's row" });
  assert.equal(v.indicator.on, false);
  const settled = () => waitFor(async () => ((x) => (x.indicator && !x.indicator.asking ? x : undefined))(await page.state()), { what: "an answer" });
  await page.act("/api/indicator");
  assert.match((await settled()).indicator.problem, /couldn't be turned on\. Details: .*setup\.log$/);
  await page.act("/api/indicator");
  v = await settled();
  assert.equal(v.indicator.on, true);
  assert.equal(v.indicator.next, "It shows after you sign out and in again.");
  assert.equal(tries, 2);
  await page.act("/api/indicator", { on: false });
  v = await settled();
  assert.deepEqual([on, v.indicator.on, v.indicator.problem], [false, false, null], "and off again");
  await done;
});

test("the terminal says what an update brought, and turns the indicator on", async (t) => {
  const data = poolHere(t);
  let on = false;
  const s = stubIo();
  const asked = [];
  s.io.ask = async (q) => {
    asked.push(q);
    const n = [...s.said.join("\n").matchAll(/^\s*(\d+)[.)]? +Show Maison in the top bar/gm)].at(-1)?.[1];
    if (!on) return assert.ok(n, s.said.join("\n")), n;
    return "";
  };
  await terminalWizard(parseSetupArgs(["--data", data]), s.io, { ...STEPS, serviceActive: () => true, trust: undefined, password: undefined, prepare: undefined, pollMs: 5, askMs: 20, firstPort: await freePort(), versions: () => VERSIONS, indicator: { here: async () => ({ where: "the top bar", on }), on: async () => ((on = true), undefined) } });
  const text = s.said.join("\n").replace(/\s+/g, " ");
  assert.match(text, /Maison was updated from 0\.2\.0 to 0\.3\.0\. What's new: - `maison x` is new\. - Jobs start sooner\./);
  assert.equal(on, true, asked.join("\n"));
});

test("what is new: the changelog's entries by the day they were written, their first sentences, from the installed release", (t) => {
  const log = "# Changelog\n\nAbout.\n\n## 0.3.0 (not released yet)\n\n- `a` does [this](x.md). More on it,\n  in 1.2 places.\n- Two are renamed:\n\n  | a | b |\n\n## 0.2.0 (2026-12-01)\n\n- Old. Really.\n";
  const times = log.split("\n").map((_, i) => (i === 7 ? 3000 : 1000));
  assert.deepEqual(changesOf(log, times), [
    { version: "0.3.0", at: new Date(3000).toISOString(), text: "`a` does this." },
    { version: "0.3.0", at: new Date(1000).toISOString(), text: "Two are renamed." },
    { version: "0.2.0", at: new Date(1000).toISOString(), text: "Old." },
  ]);
  assert.equal(headline("It takes 1.5 s, e.g. on a Mac. Then more."), "It takes 1.5 s, e.g. on a Mac.");
  assert.deepEqual(lineTimes(`${"a".repeat(40)} 1 1 1\ncommitter-time 5\n\tone\n${"0".repeat(40)} 2 2\ncommitter-time 9\n\ttwo`, 77), [5000, 77]);
  // Test builds of one version go by time; without times, the version decides.
  const list = [{ version: "0.3.0", at: "2026-12-20T00:00:00Z", text: "new" }, { version: "0.3.0", at: "2026-12-10T00:00:00Z", text: "old" }];
  assert.deepEqual(changesSince({ version: "0.3.0", builtAt: "2026-12-15T00:00:00Z" }, list), ["new"]);
  assert.deepEqual(changesSince({ version: "0.2.9" }, [{ version: "0.10.0", at: null, text: "x" }, { version: "0.2.9", at: null, text: "y" }]), ["x"]);
  assert.equal(versionName({ version: "0.3.0", builtAt: "2026-12-15T00:00:00Z" }), "0.3.0");
  assert.match(versionName({ version: "0.3.0", testBuild: true, builtAt: "2026-12-15T12:00:00Z" }), /^0\.3\.0 \(2026-12-15T12:00:00Z\)$/);
  // Test builds share a number, so there is no "from" to name; the time is written as this computer's language does.
  assert.match(changesText({ now: "0.3.0 (2026-12-15T12:00:00Z)", from: "0.3.0 (2026-12-14T12:00:00Z)", news: [], fresh: true }), /^Maison 0\.3\.0 \((?!2026-).*\d+[:.]\d\d.*\)\.?$/);
  const root = tmpDir("bm-versions-");
  t.after(() => rmQuiet(root));
  const put = (f, o) => (fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }), fs.writeFileSync(path.join(root, f), JSON.stringify(o)));
  assert.equal(installedVersions(root), undefined);
  put("manifest.json", { version: "0.3.0", builtAt: "2026-12-21T00:00:00Z" });
  assert.deepEqual(installedVersions(root), { now: "0.3.0", news: [], fresh: false });
  put("previous.json", { version: "0.2.0", builtAt: "2026-12-15T00:00:00Z" });
  put("share/changes.json", list);
  const v = installedVersions(root);
  assert.deepEqual(v, { now: "0.3.0", from: "0.2.0", news: ["new"], fresh: true });
  assert.equal(changesText(v), "Maison was updated from 0.2.0 to 0.3.0.\nWhat's new:\n- new");
  assert.match(changesText({ ...v, news: ["1", "2", "3"] }, 1), /- 1\nand 2 more: maison version --changes$/);
  // Setup is also this computer's settings: it says "updated" the first time only.
  const seen = path.join(root, "seen", "seen-version.json");
  assert.equal(versionsOnce(root, seen).fresh, true);
  assert.deepEqual(versionsOnce(root, seen), { ...v, fresh: false });
  put("previous.json", { version: "0.3.0", builtAt: "2026-12-21T00:00:00Z" });
  assert.equal(installedVersions(root).from, undefined, "a repair isn't an update");
  // Every OS keeps the replaced version's manifest under this name.
  for (const f of ["packaging/linux/deb/preinst", "packaging/macos/scripts/preinstall", "packaging/windows/actions/Actions.cs"]) assert.match(fs.readFileSync(path.join(ROOT, f), "utf8"), /previous\.json/, f);
});
