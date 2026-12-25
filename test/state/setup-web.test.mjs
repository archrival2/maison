// `maison setup` in the browser: the page's server lets in only the browser it opened, a pool starts from the page's
// choices and hands the browser an owner's dashboard, and what goes wrong is said on the page. The coordinator and the
// worker are real; systemctl is a stand-in under a temporary home, so nothing is registered on this machine, and
// nothing is announced on the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { lintText } from "../../scripts/lint-prose.mjs";
import { tmpDir, rmQuiet, waitFor, freePort, ROOT } from "../helpers.mjs";
import { STEPS, edit, enter, none, phase, standInServices, stubIo } from "../setup-page.mjs";
import { trustCoordinatorCa } from "../../packages/shared/dist/index.js";
import { browserOpener, browserWizard, parseSetupArgs, setupCommand } from "../../packages/cli/dist/setup.js";
import { dashboardLink, freePoolPort, ownPool } from "../../packages/cli/dist/setup-flow.js";
import { openForMe, openOnMac, userOf } from "../../packages/cli/dist/setup-browser.js";
import { hasPages, webSetup } from "../../packages/cli/dist/setup-web.js";
import { linuxMounts, listDisks, macVolumes, suggestedDisk } from "../../packages/cli/dist/setup-disks.js";

test("other users of the computer can't follow the browser to the address with the secret", { timeout: 30_000 }, async (t) => {
  // A program that tells what it was started with, as other users see it.
  const dir = tmpDir("bm-open-");
  t.after(() => rmQuiet(dir));
  const seen = path.join(dir, "seen");
  const opener = path.join(dir, "xdg-open");
  fs.writeFileSync(opener, `#!/bin/sh\nprintf %s "$1" > "${seen}.part"; mv "${seen}.part" "${seen}"\n`, { mode: 0o755 });
  const secret = "http://127.0.0.1:1/#the-secret";
  const visit = (u) => fetch(u, { redirect: "manual" }).then((r) => [r.status, r.headers.get("location")]);
  if (process.platform === "linux") {
    const opened = openForMe(opener, secret);
    const shown = await waitFor(() => fs.existsSync(seen) && fs.readFileSync(seen, "utf8"), { what: "the browser to be started" });
    assert.doesNotMatch(shown, /the-secret/);
    assert.deepEqual(await visit(new URL("/", shown)), [403, null]);
    assert.deepEqual(await visit(shown), [302, secret], "this user's browser");
    await opened;
    await assert.rejects(visit(shown), "closed after that");
    // Another user is refused, and doesn't use it up.
    fs.rmSync(seen);
    let who = false;
    const again = openForMe(opener, secret, 60_000, () => who);
    const next = await waitFor(() => fs.existsSync(seen) && fs.readFileSync(seen, "utf8"), { what: "the browser again" });
    assert.deepEqual(await visit(next), [403, null]);
    who = true;
    assert.deepEqual(await visit(next), [302, secret]);
    await again;
    // Someone at another address of this machine, with the port of this user's own connection to the page.
    fs.rmSync(seen);
    const third = openForMe(opener, secret);
    const page = new URL(await waitFor(() => fs.existsSync(seen) && fs.readFileSync(seen, "utf8"), { what: "the browser once more" }));
    const mine = net.connect(page.port, "127.0.0.1");
    await once(mine, "connect");
    const get = (o) => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: page.port, path: page.pathname, agent: false, ...o }, (r) => resolve(r.resume().statusCode)).on("error", reject));
    assert.equal(await get({ localAddress: "127.0.0.2", localPort: mine.localPort }), 403);
    // The page that was opened ahead asks once more after it is closed: no crash.
    assert.equal(await get({}), 302);
    await third;
    mine.on("error", () => {}).write(`GET ${page.pathname} HTTP/1.1\r\nhost: ${page.host}\r\n\r\n`);
    await once(mine, "close");
  }
  // The system's own table: this row is user 1001's end, the other one the server's.
  const row = (a, b, uid) => `   1: ${a} ${b} 01 00000000:00000000 00:00000000 00000000  ${uid}        0 12345 1 0000000000000000\n`;
  const at = (p) => `0100007F:${p.toString(16).toUpperCase().padStart(4, "0")}`;
  assert.equal(userOf(50000, 80, () => row(at(80), at(50000), 1000) + row(at(50000), at(80), 1001)), 1001);
  assert.equal(userOf(50000, 80, () => row(`0000000000000000FFFF0000${at(50000)}`, `0000000000000000FFFF0000${at(80)}`, 1002)), 1002, "over IPv6");
  assert.equal(userOf(50000, 80, () => row(at(50001), at(80), 1001)), undefined);
  // macOS: not in the arguments; as before when AppleScript can't.
  const ran = [];
  await openOnMac(secret, async (argv, input) => (ran.push([argv.join(" "), input]), argv[1] === "-" ? 1 : 0));
  assert.deepEqual(ran, [["/usr/bin/osascript -", `open location "${secret}"\n`], [`/usr/bin/open ${secret}`, undefined]]);
});

test("setup opens a browser only where there is one", () => {
  const p = (platform, which = {}) => ({ platform, which: (n) => which[n] });
  assert.ok(browserOpener(p("darwin"), {}));
  assert.ok(browserOpener(p("win32"), {}));
  assert.ok(browserOpener(p("linux", { "xdg-open": "/usr/bin/xdg-open" }), { DISPLAY: ":0" }));
  assert.equal(browserOpener(p("linux", { "xdg-open": "/usr/bin/xdg-open" }), {}), undefined, "no desktop");
  assert.equal(browserOpener(p("linux"), { WAYLAND_DISPLAY: "wayland-0" }), undefined, "nothing to open it with");
  assert.equal(browserOpener(p("darwin"), { SSH_CONNECTION: "x" }), undefined, "over SSH, the browser is on another machine");
  assert.equal(parseSetupArgs(["--terminal"]).flags.has("--terminal"), true);
  assert.ok(hasPages());
});

test("setup lists this machine's local disks, not shares, installers or system partitions", (t) => {
  const mac = ["/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)", "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)", "/dev/disk7s1 on /Volumes/Fast (apfs, local, nodev, nosuid, journaled, noowners)", "/dev/disk9s1 on /Volumes/My Disk (hfs, local, journaled)", "/dev/disk8s1 on /Volumes/Maison 0.2.0 (hfs, local, nodev, nosuid, read-only, noowners, mounted by jo)", "//jo@nas._smb._tcp.local/media on /Volumes/media (smbfs, nodev, nosuid, mounted by jo)"].join("\n");
  assert.deepEqual(macVolumes(mac), ["/Volumes/Fast", "/Volumes/My Disk"]);
  const linux = ["/dev/nvme0n1p2 / ext4 rw,relatime 0 0", "/dev/nvme0n1p1 /boot/efi vfat rw 0 0", "/dev/nvme0n1p3 /boot ext4 rw 0 0", "/dev/sda1 /mnt/big\\040disk xfs rw 0 0", "/dev/sdb1 /media/jo/old ext4 ro 0 0", "nas:/x /mnt/nas nfs4 rw 0 0", "/dev/loop3 /snap/x/1 squashfs ro 0 0", "tmpfs /tmp tmpfs rw 0 0"].join("\n");
  assert.deepEqual(linuxMounts(linux), ["/mnt/big disk"]);
  const dir = tmpDir("bm-disks-");
  t.after(() => rmQuiet(dir));
  const disks = listDisks(stubIo({ platform: "darwin" }).io, path.join(dir, "not", "there"));
  assert.equal(disks[0].name, "This Mac");
  assert.equal(disks[0].folder, path.join(dir, "not", "there"));
  assert.ok(disks[0].free > 0, "the free space where the folder will be");
  assert.equal(suggestedDisk([{ folder: "a", low: false, free: 30 }, { folder: "b", low: false, free: 90 }]).folder, "a", "this machine's own disk when it has room");
  assert.equal(suggestedDisk([{ folder: "a", low: true, free: 3 }, { folder: "b", low: false, free: 90 }]).folder, "b");
});

test("a new pool's port: the first free one, and never next to another Maison", async (t) => {
  const port = await freePort();
  const other = net.createServer((s) => s.destroy()).listen(port, "127.0.0.1");
  t.after(() => other.close());
  await new Promise((r) => other.once("listening", r));
  assert.ok((await freePoolPort("Mac", port)) > port, "another program has it");
  const maison = http.createServer((_q, s) => s.end(JSON.stringify({ ok: true })));
  await new Promise((r) => maison.listen(0, "127.0.0.1", r));
  t.after(() => maison.close());
  await assert.rejects(freePoolPort("Mac", maison.address().port), /Another Maison pool is already running on this Mac/);
});

test("the setup page's server lets in only the browser setup opened", async (t) => {
  const dir = tmpDir("maison-web-");
  t.after(() => rmQuiet(dir));
  const s = stubIo();
  const done = webSetup(s.io, STEPS, { data: path.join(dir, "data"), pollMs: 50, idleMs: 3000, firstPort: await freePort() });
  await waitFor(() => s.opened.length, { what: "the page to open" });
  const url = s.opened[0];
  const { origin, port } = new URL(url);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/, "this machine only");
  assert.ok(!s.said.join("\n").includes(new URL(url).hash), "the terminal shows an address of its own");
  // Nothing without a key, and nothing but the page's own files.
  assert.equal((await fetch(`${origin}/api/state`)).status, 403);
  assert.equal((await fetch(`${origin}/api/state`, { headers: { "x-setup-key": "x" } })).status, 403);
  for (const p of ["/", "/setup.js", "/tokens.css", "/entry.css", "/entry.js", "/maison.svg", "/mark.svg", "/icon-small.svg", "/fonts/instrument-sans.woff2"]) assert.equal((await fetch(origin + p)).status, 200, p);
  for (const p of ["/setup.html", "/fonts/", "/../package.json", "/constructor"]) assert.notEqual((await fetch(origin + p)).status, 200, p);
  // Every file the page asks for is one that's served.
  const html = await (await fetch(origin)).text();
  const css = await (await fetch(`${origin}/entry.css`)).text();
  for (const [, p] of (html + css).matchAll(/(?:src|href)="(\/[^"]+)"|url\("([^"]+)"\)/g)) if (p) assert.equal((await fetch(origin + p)).status, 200, p);
  assert.doesNotMatch(html, / style=|<script>/, "the page's policy allows neither");
  // Another site's page, or a name someone points at 127.0.0.1.
  const secret = JSON.stringify({ secret: new URL(url).hash.slice(1) });
  assert.equal((await fetch(`${origin}/api/enter`, { method: "POST", headers: { origin: "http://evil.example" }, body: secret })).status, 403);
  assert.equal((await fetch(`${origin}/api/enter`, { method: "POST", body: secret })).status, 403, "no origin at all");
  const byName = await new Promise((r) => http.get({ host: "127.0.0.1", port, path: "/", headers: { host: `evil.example:${port}` } }, (x) => (x.resume(), r(x.statusCode))));
  assert.equal(byName, 403);
  // The opened address works once; the terminal's keeps working.
  const page = await enter(url);
  assert.equal(page.entered, 200);
  assert.equal((await enter(url)).entered, 403, "used");
  const printed = /http:\/\/127\S+/.exec(s.said.join("\n"))[0];
  assert.equal((await enter(printed)).entered, 200);
  assert.equal((await enter(printed)).entered, 200);
  // The page is closed once the pool runs: setup ends, and so does the server.
  await phase(page, "welcome");
  await page.act("/api/start", { folder: path.join(dir, "data") });
  await phase(page, "ready");
  assert.equal((await done).role, "both");
  await assert.rejects(fetch(origin), "nothing is left listening");
});

test("setup started without a terminal: starting it again opens the same page, and a closed page ends it", async (t) => {
  const dir = tmpDir("bm-web-again-");
  t.after(() => rmQuiet(dir));
  const s = stubIo();
  s.io.ask = undefined;
  const o = { data: path.join(dir, "data"), pollMs: 50, idleMs: 300, firstPort: await freePort(), resume: path.join(dir, "cli", "setup-page.json") };
  fs.mkdirSync(path.dirname(o.resume));
  fs.writeFileSync(o.resume, JSON.stringify({ origin: `http://127.0.0.1:${await freePort()}`, secret: "from a setup that was killed" }));
  const done = webSetup(s.io, STEPS, o);
  await waitFor(() => s.opened.length, { what: "the page to open" });
  if (process.platform !== "win32") assert.equal(fs.statSync(o.resume).mode & 0o777, 0o600, "its address is this user's alone");
  const page = await enter(s.opened[0]);
  assert.equal((await phase(page, "welcome")).terminal, false, "the page doesn't speak of a terminal");
  assert.equal(await webSetup(s.io, STEPS, o), undefined, "the second start only opens the page");
  assert.equal(s.opened.length, 2);
  assert.equal(new URL(s.opened[1]).origin, new URL(s.opened[0]).origin);
  const kept = JSON.parse(fs.readFileSync(o.resume, "utf8")).secret;
  assert.ok(!s.opened.some((u) => u.includes(kept)), "a browser's command line never has the lasting secret");
  assert.equal((await enter(s.opened[1])).entered, 200);
  assert.equal((await enter(s.opened[1])).entered, 403, "used");
  assert.equal((await fetch(`${new URL(s.opened[0]).origin}/api/again`, { method: "POST", headers: { origin: new URL(s.opened[0]).origin }, body: JSON.stringify({ secret: "x" }) })).status, 403);
  await done;
  assert.ok(!fs.existsSync(o.resume), "nothing is left behind");
  // The option that installers use, and what it says where there is no browser.
  assert.equal(await setupCommand(["--browser"], { ...s.io, browser: undefined }), 1);
  assert.match(s.said.at(-1), /no browser to open here.*maison setup --terminal/);
});

test("the setup page: missing programs, folders that can't be used, a pool that doesn't start, and trying again", async (t) => {
  const dir = tmpDir("bm-web-fail-");
  t.after(() => rmQuiet(dir));
  let git = false;
  let fail = "the service manager said no";
  const services = [];
  const steps = {
    ...STEPS,
    discover: async () => "http://192.0.2.1:7878",
    prereqs: () => [{ name: "git", ok: git, install: ["get", "git"], how: "get git" }],
    install: async (argv) => ((git = argv.join(" ") === "get git"), true),
    service: async (role, data, port, io) => {
      services.push([role, data, port]);
      io.progress("coordinator");
      io.say("systemctl --user restart maison-coordinator.service");
      if (fail) throw new Error(fail);
    },
  };
  const s = stubIo();
  const firstPort = await freePort();
  const done = webSetup(s.io, steps, { data: path.join(dir, "data"), pollMs: 50, idleMs: 3000, firstPort });
  await waitFor(() => s.opened.length, { what: "the page to open" });
  const page = await enter(s.opened[0]);
  let v = await phase(page, "needs");
  assert.deepEqual(v.missing.map((m) => [m.label, m.how, m.canInstall]), [["git", "get git", true]]);
  await page.act("/api/install", { name: "git" });
  v = await phase(page, "welcome");
  assert.equal(v.found, "192.0.2.1", "a pool that doesn't give its name is shown by its address");
  // Folders: each refusal is a sentence for the page, and nothing has started.
  const used = path.join(dir, "used");
  fs.mkdirSync(used);
  fs.writeFileSync(path.join(used, "thesis.txt"), "x");
  const refused = async (folder) => {
    const r = await page.act("/api/start", { folder });
    assert.equal(r.status, 400, folder);
    assert.deepEqual(lintText(r.error).errors, [], r.error);
    return r.error;
  };
  assert.match(await refused(""), /^Enter a folder/);
  assert.match(await refused("some/where"), /^Enter the full path, such as /);
  assert.match(await refused(used), /already contains other files\. Choose a new folder, such as /);
  assert.match(await refused(path.join(used, "thesis.txt")), /is a file/);
  assert.deepEqual(services, []);
  assert.equal((await page.state()).phase, "welcome");
  // The pool doesn't start: the page says so in words, with the technical part apart.
  const data = path.join(dir, "data");
  assert.equal((await page.act("/api/start", { folder: data, jobs: false })).status, 200);
  v = await phase(page, "failed");
  assert.equal(v.failure.title, "Maison didn't start");
  assert.doesNotMatch(v.failure.text, /service manager|systemctl/);
  assert.match(v.failure.details, /systemctl --user restart[\s\S]*the service manager said no/);
  assert.match(fs.readFileSync(path.join(data, "logs", "setup.log"), "utf8"), /the service manager said no/);
  fail = "";
  await page.act("/api/retry");
  v = await phase(page, "ready");
  assert.equal(v.ready.role, "coordinator");
  assert.deepEqual(services, [["coordinator", data, firstPort === 7878 ? undefined : firstPort], ["coordinator", data, firstPort === 7878 ? undefined : firstPort]], "the same choices again");
  // The page is closed: setup ends by itself.
  assert.equal((await done).role, "coordinator");
});

test("a mistake in a settings file is shown on the page, and trying again reads it again", async (t) => {
  const dir = tmpDir("bm-web-typo-"), file = path.join(dir, "config", "worker.json");
  t.after(() => rmQuiet(dir));
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{ "schemaVersion": 1, "workerId": "w" "maxConcurrentJobs": 2 }');
  const s = stubIo();
  const done = browserWizard(parseSetupArgs(["--data", dir]), s.io, { ...STEPS, pollMs: 20, idleMs: 1500 });
  await waitFor(() => s.opened.length, { what: "the page" });
  const page = await enter(s.opened[0]);
  const v = await phase(page, "failed");
  assert.equal(v.failure.title, "Maison can't read its settings");
  assert.ok(v.failure.text.startsWith(file) && /line 1 column 39/.test(v.failure.text), v.failure.text);
  fs.writeFileSync(file, '{ "schemaVersion": 1, "workerId": "w", "maxConcurrentJobs": 2 }');
  await page.act("/api/retry");
  assert.deepEqual(((x) => [x.role, x.failure])(await phase(page, "already")), ["worker", null]);
  await done;
});

test("setup in the browser, whole: a pool starts, an agent connects, and the browser gets the owner's dashboard", { timeout: 240_000 }, async (t) => {
  const dir = tmpDir("bm-web-flow-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const kids = new Map();
  t.after(async () => {
    await Promise.all([...kids.values()].map((k) => (k.kill(), new Promise((r) => (k.exitCode !== null || k.signalCode !== null ? r() : k.once("exit", r))))));
    rmQuiet(dir);
  });
  const run = standInServices(home, kids);
  const agentRuns = [];
  const s = stubIo({ run, home, which: { git: "/usr/bin/git", claude: "/usr/bin/claude" }, io: { cliHome: home, agentRun: (c, a) => (agentRuns.push([c, ...a].join(" ")), none()) } });
  const program = s.io.program;
  s.io.program = async (p, args, o) => {
    const r = await program(p, args, o);
    if (p === "coordinator" && args[0] === "init") edit(path.join(o.data, "config", "coordinator.json"), { mdns: false });
    return r;
  };
  const firstPort = await freePort();
  const o = { discover: async () => undefined, prereqs: () => [], firstPort, pollMs: 50 };
  const data = path.join(dir, "Big Disk", "Maison");
  const done = browserWizard(parseSetupArgs(["--data", data]), s.io, o);
  await waitFor(() => s.opened.length, { what: "the page to open" });
  const page = await enter(s.opened[0]);
  let v = await phase(page, "welcome");
  assert.equal(v.found, null);
  assert.equal(v.suggested, data);
  await page.act("/api/start", { folder: v.suggested, jobs: true });
  assert.deepEqual((await page.state()).steps?.map((x) => x.id), ["files", "trust", "coordinator", "worker"]);
  v = await waitFor(async () => ((x) => (["ready", "failed"].includes(x.phase) ? x : undefined))(await page.state()), { timeoutMs: 120_000, what: "the pool" });
  assert.equal(v.phase, "ready", v.failure?.details);
  assert.match(v.ready.can, /^This \w+ can run .*\bNode \d+.* jobs\.$/, "what this machine can run");
  // This stand-in has no certutil: its browsers are left alone, and the last page offers to change that.
  assert.equal(v.steps[1].state, "skipped");
  assert.equal(v.trust.trusted, false);
  // The CLI finds the chosen folder again.
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".config", "maison", "cli.json"), "utf8")).data, data);
  // An agent, through its own program.
  assert.deepEqual(v.agents, [{ id: "claude", name: "Claude", form: "Command line", desktop: false, connected: false, partly: false, fresh: false }]);
  assert.equal((await page.act("/api/connect", { agent: "claude" })).status, 200);
  assert.ok(agentRuns.some((r) => /^claude mcp add-json --scope user maison /.test(r)));
  assert.equal((await page.state()).agents[0].connected, true);
  assert.equal((await page.act("/api/connect", { agent: "codex" })).status, 400, "not installed here");
  // The dashboard: the owner's link, which makes this browser's user the owner and signs it in.
  const link = await page.act("/api/dashboard");
  assert.match(link.url, new RegExp(`^https://[^/]+:${firstPort}/setup#token=[\\w-]{40,}$`));
  const ca = fs.readFileSync(path.join(data, "config", "tls", "ca.crt"), "utf8");
  trustCoordinatorCa(ca);
  const pool = ownPool(data);
  assert.equal(await pool.hasOwner(), false);
  const base = new URL(link.url).origin;
  const claim = await fetch(`${base}/api/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: new URL(link.url).hash.slice("#token=".length) }) });
  assert.equal(claim.status, 200);
  assert.equal((await claim.json()).name, "owner");
  const cookie = claim.headers.get("set-cookie").split(";")[0];
  assert.equal((await fetch(`${base}/api/keys`, { headers: { cookie } })).status, 200, "signed in as the owner");
  // The browser has it: setup ends, and says where the dashboard is.
  const r = await done;
  assert.equal(r.role, "both");
  assert.match(s.said.at(-1), /^Setup is finished\. The dashboard is at https:\/\//);

  // Run again: it's found, and the dashboard link signs in without another owner.
  const again = stubIo({ run, home, which: { git: "/usr/bin/git" }, io: { cliHome: home } });
  const done2 = browserWizard(parseSetupArgs(["--data", data]), again.io, o);
  await waitFor(() => again.opened.length, { what: "the page to open again" });
  const page2 = await enter(again.opened[0]);
  v = await phase(page2, "already");
  assert.equal(v.role, "both");
  const l2 = await page2.act("/api/dashboard");
  assert.match(l2.url, /\/signin#link=/);
  const signin = await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ link: new URL(l2.url).hash.slice("#link=".length) }) });
  assert.equal(signin.status, 200);
  assert.equal((await done2).role, "both");
});

test("the dashboard link while a pool has no owner: a link that ran out is replaced", { timeout: 60_000 }, async (t) => {
  const { startCoordinator } = await import("../helpers.mjs");
  const dir = tmpDir("bm-web-link-");
  const co = await startCoordinator({ cfg: { requireAuth: true, clientToken: "owner-token" } });
  t.after(async () => (await co.close(), rmQuiet(dir)));
  const cfg = path.join(dir, "config");
  fs.mkdirSync(cfg);
  fs.writeFileSync(path.join(cfg, "coordinator.json"), JSON.stringify({ port: co.port, clientToken: "owner-token" }));
  const file = (until) => fs.writeFileSync(path.join(cfg, "setup-link.txt"), `http://127.0.0.1:${co.port}/setup#token=old\n# one-time; valid until ${new Date(until).toISOString()}; whoever opens it becomes the owner\n`);
  const ran = [];
  const io = { program: async (p, args) => (ran.push([p, ...args].join(" ")), { status: 0, stdout: `http://127.0.0.1:${co.port}/setup#token=new\n`, stderr: "" }) };
  file(Date.now() + 20 * 60_000);
  assert.match((await dashboardLink(dir, io)).url, /#token=old$/);
  assert.deepEqual(ran, []);
  file(Date.now() - 1000);
  assert.deepEqual(await dashboardLink(dir, io), { url: `http://127.0.0.1:${co.port}/setup#token=new`, claims: true, minutes: 30 });
  assert.deepEqual(ran, ["coordinator reset-owner"]);
});

test("maison setup asks where to run: --terminal, an answer of t, and no terminal keep it out of the browser", async (t) => {
  const dir = tmpDir("bm-web-where-");
  t.after(() => rmQuiet(dir));
  const attempt = async (argv, answer) => {
    const s = stubIo({ which: { git: "/usr/bin/git" } });
    const asked = [];
    s.io.ask = answer === undefined ? undefined : async (q) => {
      asked.push(q);
      if (/browser or here/.test(q)) return answer;
      throw new Error("stop here"); // the terminal's own first question: nothing is asked of a pool that is really there
    };
    const code = await setupCommand([...argv, "--data", path.join(dir, "d")], s.io);
    return { code, asked, opened: s.opened, said: s.said.join("\n") };
  };
  let r = await attempt(["--terminal"], "");
  assert.match(r.asked[0], /^(Choose \[1\]|Enter to join)/);
  r = await attempt([], "t");
  assert.match(r.asked[0], /Enter for the browser, t to stay here/);
  assert.match(r.asked[1], /^(Choose \[1\]|Enter to join)/);
  r = await attempt([]);
  assert.equal(r.code, 2);
  assert.deepEqual(r.opened, []);
});

test("the setup pages' and the terminal's words follow docs/writing-style.md", () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
  const src = ["packages/cli/src/setup-web.ts", "packages/cli/src/setup-flow.ts", "packages/cli/src/setup-text.ts", "packages/cli/static/setup.js", "packages/coordinator/static/setup.js", "packages/coordinator/static/waiting.js", "packages/coordinator/static/signin.js"].map(read).join("\n").replace(/^\s*(\/\/|\/?\*).*$/gm, "");
  const texts = [...src.matchAll(/"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map((m) => (m[1] ?? m[2]).replace(/\$\{[^}]*\}/g, "X")).filter((s) => /^[A-Z][\w']* .*\w/.test(s) && !/[<>=]|GET |POST /.test(s));
  assert.ok(texts.length > 60, `found ${texts.length}`);
  for (const s of texts) {
    assert.deepEqual(lintText(s).errors, [], `in: ${s}`);
    assert.doesNotMatch(s, /coordinator|worker\b/, `the pages say pool and machine, not "${s}"`);
  }
});
