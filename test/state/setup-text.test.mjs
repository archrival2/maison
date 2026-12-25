// Setup in the terminal: the browser pages' flow as questions. A script answers them; the services, the browser and
// the trusted certificates are stand-ins. (setup.test.mjs joins a real pool this way, with a real worker.)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startCoordinator, tmpDir, rmQuiet, freePort, ROOT } from "../helpers.mjs";
import { STEPS, stubIo } from "../setup-page.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";
import { parseSetupArgs, setupCommand, terminalWizard } from "../../packages/cli/dist/setup.js";
import { screenOf } from "../../packages/cli/dist/setup-text.js";

/** Setup in the terminal, answered by `answers` in order: [the question, the answer]. Every one has to be asked. */
async function walk(t, answers, o = {}) {
  const dir = tmpDir("bm-text-");
  t.after(() => rmQuiet(dir));
  const s = stubIo({ platform: o.platform, home: dir, which: o.which, io: { cliHome: dir, ...o.io } });
  s.io.ask = async (q) => {
    const next = answers.shift();
    assert.ok(next, `one question too many: ${q}\n${s.said.join("\n")}`);
    assert.match(q, next[0], s.said.join("\n"));
    return next[1];
  };
  const data = path.join(dir, "data");
  const r = await terminalWizard(parseSetupArgs(["--data", o.data ?? data]), s.io, { ...STEPS, trust: undefined, password: undefined, prepare: undefined, firstPort: await freePort(), pollMs: 5, askMs: 20, ...o.steps });
  assert.deepEqual(answers, [], `never asked\n${s.said.join("\n")}`);
  return { ...s, r, data, text: s.said.join("\n") };
}
const START = [/^Choose \[1\]:/, ""];
const DISK = [/^Choose \[1\]:/, ""];
const JOBS = [/^Run jobs on this \w+\? \[Y\/n\]/, ""];
const NO_DASHBOARD = [/^Open the dashboard now\? \[Y\/n\]/, "n"];

test("a first pool in the terminal: Enter answers everything, and the services' own words stay in the log", async (t) => {
  const ran = [];
  const w = await walk(t, [START, DISK, JOBS, [/^Connect Claude, .*\[Y\/n\]/, ""], NO_DASHBOARD], {
    which: { claude: "/usr/bin/claude" },
    io: { agentRun: (c, a) => (ran.push([c, ...a].join(" ")), { status: 0, stdout: "", stderr: "" }) },
    steps: { service: async (role, _d, _p, io) => (ran.push(role), io.say("installed maison-coordinator (log: x)")) },
  });
  assert.equal(w.r.exit, 0);
  assert.equal(ran[0], "both");
  assert.ok(ran.some((x) => /^claude mcp add-json /.test(x)), ran.join("\n"));
  assert.match(w.text, /No pool was\s+found on your network/);
  assert.match(w.text, /Folder created[\s\S]*Maison is running[\s\S]*Your pool is running\./);
  assert.doesNotMatch(w.text, /installed maison-coordinator|coordinator|worker/);
  assert.match(fs.readFileSync(path.join(w.data, "logs", "setup.log"), "utf8"), /installed maison-coordinator/);
  assert.deepEqual(w.opened, [], "a no is a no");
});

test("answers that can't be used are explained and asked for again; a failure offers to try again, or to stop", async (t) => {
  let tries = 0;
  const service = async () => {
    if (!tries++) throw new Error("it broke");
  };
  // "Another folder" is the last choice; how many disks there are depends on the machine.
  const lines = [];
  let last = 2;
  const other = { 0: /^Choose/, get 1() { return String(last); } };
  const w = await walk(t, [START, [/^Choose/, "99"], [/^Choose/, "x"], other, [/^Folder/, "rel/ative"], JOBS, DISK, [/^Run jobs/, "maybe"], [/^Run jobs/, "n"], [/^Choose \[1\]/, ""], NO_DASHBOARD], {
    steps: { service },
    io: { say: (s) => ((last = Number(/^\s*(\d+)  Another folder/.exec(s)?.[1] ?? last)), lines.push(s)) },
  });
  assert.equal(tries, 2);
  const text = lines.join("\n");
  assert.match(text, /Type a number from 1 to \d+\./);
  assert.match(text, /Enter the full path, such as /);
  assert.match(text, /Type y or n\./);
  assert.match(text, /Maison didn't start\n[\s\S]*services\s+didn't\s+start\.\nDetails:\s.*setup\.log/);
  assert.equal(w.r.role, "coordinator");
  const stopped = await walk(t, [START, DISK, JOBS, [/^Choose \[1\]/, "3"]], { steps: { service: async () => { throw new Error("it broke"); } } });
  assert.equal(stopped.r.exit, 1);
  assert.match(stopped.text, /To continue, run maison setup again\. It continues where you left off\.$/);
});

test("a missing program: installed after a yes, and only then", async (t) => {
  const git = { name: "git", ok: false, install: ["sudo", "apt-get", "install", "-y", "git"], how: "" };
  const installed = [];
  const steps = { prereqs: () => (installed.length ? [] : [git]), install: async (argv) => (installed.push(argv.join(" ")), true) };
  const w = await walk(t, [[/^Install it now\?/, "n"], [/^Press Enter to check again, or q to stop:/, "q"]], { steps });
  assert.deepEqual([w.r.exit, installed], [1, []]);
  await walk(t, [[/^Install it now\?/, "n"], [/^Press Enter/, ""], [/^Install it now\?/, ""], START, DISK, JOBS, NO_DASHBOARD], { steps });
  assert.deepEqual(installed, ["sudo apt-get install -y git"]);
});

test("joining: the same code as the dashboard's, and Enter alone never says it matched", { timeout: 60_000 }, async (t) => {
  const dir = tmpDir("bm-text-pool-");
  const tls = ensureTls(dir, "https://127.0.0.1", []);
  const port = await freePort();
  const co = await startCoordinator({ tls, cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "o", port, publicUrl: `https://127.0.0.1:${port}` } });
  const pool = { base: co.url, ca: tls.ca, pin: tls.pin, url: co.url };
  const codes = [];
  const owner = setInterval(() => {
    const r = [...co.c.access.pairing.values()].find((x) => x.state === "waiting" && x.code);
    if (!r) return;
    codes.push(r.code);
    if (codes.length === 1) co.c.access.denyPairing(r.id);
    else co.c.access.approvePairing(r.id);
  }, 50);
  t.after(async () => (clearInterval(owner), await co.close(), rmQuiet(dir)));
  const steps = { pool: async () => pool, discover: async () => co.url, folders: async (_r, d) => (fs.mkdirSync(path.join(d, "config"), { recursive: true }), d) };
  const w = await walk(
    t,
    [[/^Enter to join, c to change something:/, "?"], [/^Enter to join/, "c"], [/^Choose/, "1"], DISK, [/^Enter to join/, ""], [/^Choose/, "1"], [/^Did the codes match\? \[y\/n\]/, ""], [/^Did the codes match/, "n"], [/^Choose/, "1"], [/^Did the codes match/, "y"], NO_DASHBOARD],
    { steps },
  );
  assert.equal(w.r.role, "worker");
  assert.ok(codes.length === 3 && codes.every((c) => w.said.some((x) => x.trim() === c)), `${codes}`);
  assert.match(w.text, /Press Enter to join, or type c\./);
  assert.match(w.text, /The request was denied on the dashboard/);
  assert.match(w.text, /another\s+device\s+may\s+be\s+posing\s+as\s+your\s+pool/);
  assert.match(w.text, /is in your pool\./);
});

test("only sending jobs, when the pool doesn't answer: trying again or stopping, and no pool is started here", async (t) => {
  const url = `http://127.0.0.1:${await freePort()}`;
  const w = await walk(t, [[/^Enter to join, c/, "c"], [/^Choose/, "2"], [/^Choose/, "2"]], { steps: { discover: async () => url, pool: async () => ({ base: url, url }) } });
  assert.equal(w.r.role, undefined);
  assert.match(w.text, /stopped\s+responding/);
  assert.doesNotMatch(w.text, /Choose another folder/);
});

test("only sending jobs, from the terminal, and running them later", { timeout: 60_000 }, async (t) => {
  const dir = tmpDir("bm-text-client-");
  const tls = ensureTls(dir, "https://127.0.0.1", []);
  const port = await freePort();
  const co = await startCoordinator({ tls, cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "o", port, publicUrl: `https://127.0.0.1:${port}` } });
  const owner = setInterval(() => {
    for (const r of co.c.access.loginsView()) if (r.state === "waiting") co.c.access.approveLogin(r.id, ["submit", "read"]);
  }, 50);
  t.after(async () => (clearInterval(owner), await co.close(), rmQuiet(dir)));
  const steps = { pool: async () => ({ base: co.url, ca: tls.ca, pin: tls.pin, url: co.url }), discover: async () => co.url };
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const w = await walk(t, [[/^Enter to join, c/, "c"], [/^Choose/, "2"], [/^Did the codes match/, "y"], NO_DASHBOARD], { steps, io: { cliHome: home } });
  assert.equal(w.r.role, "client");
  assert.match(w.text, /Only send jobs from this computer/);
  assert.match(w.text, /This computer can send jobs to your pool\./);
  // Again: its page, and from there the questions of a machine that joins.
  const again = await walk(t, [[/^Choose/, "2"], [/^Enter to join, c/, "c"], [/^Choose/, "4"], [/^Choose/, "4"]], { steps, io: { cliHome: home } });
  assert.match(again.text, /This computer sends jobs to your pool\n[\s\S]*Run jobs on this computer[\s\S]*Leave this pool[\s\S]*Go back/);
});

test("at the end: the link is shown where there is no browser; the browser gets it where there is one", { timeout: 60_000 }, async (t) => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "o" } });
  t.after(() => co.close());
  const link = "http://127.0.0.1:1/setup#token=abc";
  const folders = async (_r, d) => {
    for (const x of ["config", "logs"]) fs.mkdirSync(path.join(d, x), { recursive: true });
    fs.writeFileSync(path.join(d, "config", "coordinator.json"), JSON.stringify({ port: Number(new URL(co.url).port), clientToken: "o", publicUrl: co.url }));
    fs.writeFileSync(path.join(d, "config", "setup-link.txt"), `${link}\nvalid until ${new Date(Date.now() + 25.5 * 60_000).toISOString()}; once\n`);
    return d;
  };
  const ssh = await walk(t, [START, DISK, JOBS], { io: { browser: undefined }, steps: { folders } });
  assert.match(ssh.text, /may show a security warning[\s\S]*It\s+works\s+once,\s+within\s+25\s+minutes:/);
  assert.equal(ssh.said.at(-1), link, "alone on its line, whole");
  const here = await walk(t, [START, DISK, JOBS, [/^Open the dashboard now/, ""]], { steps: { folders } });
  assert.deepEqual(here.opened, [link]);
  assert.ok(!here.text.includes(link));
});

test("Maison already here: repair, or the dashboard; over SSH nothing asks on a screen nobody sees", async (t) => {
  const ran = [];
  const dir = tmpDir("bm-text-again-");
  t.after(() => rmQuiet(dir));
  fs.mkdirSync(path.join(dir, "config"));
  fs.writeFileSync(path.join(dir, "config", "coordinator.json"), "{}");
  const again = { data: dir, steps: { service: async (r) => ran.push(r) } };
  let w = await walk(t, [[/^Choose \[1\]/, "3"]], again);
  assert.match(w.text, /This computer runs your pool\n/);
  assert.deepEqual([w.r.exit, ran], [0, []]);
  await walk(t, [[/^Choose \[1\]/, "2"], NO_DASHBOARD], again);
  assert.deepEqual(ran, ["coordinator"]);
  // The Mac's question about the certificate would show on the Mac itself, so over SSH it isn't asked at all.
  const { trust: _t, ...plain } = STEPS;
  const s = stubIo({ platform: "darwin", home: dir, io: { env: { SSH_CONNECTION: "x" }, browser: undefined, ask: async () => "" } });
  const r = await terminalWizard(parseSetupArgs(["--data", path.join(dir, "new")]), s.io, { ...plain, prepare: undefined, firstPort: await freePort(), pollMs: 5 });
  assert.equal(r.exit, 0);
  assert.doesNotMatch(s.said.join("\n"), /asking for your password|browsers will warn/);
  assert.equal(await setupCommand(["trust", "--browsers", "--data", dir], s.io), 1);
});

test("the Windows password: it says where to type it, in Windows' window or here", async (t) => {
  const quick = async (password) => (await walk(t, [START, DISK, JOBS, NO_DASHBOARD], { platform: "win32", steps: { password } })).text.replace(/\s+/g, " ");
  const windowed = await quick(async () => "pw");
  assert.match(windowed, /Enter your password in the window that Windows opened/);
  assert.doesNotMatch(windowed, /Enter your Windows password here/);
  const here = await quick(async (inTerminal) => (inTerminal(), "pw"));
  assert.match(here, /Enter your Windows password here/);
  assert.doesNotMatch(here, /window that Windows opened/);
});

test("on a terminal: colours only where wanted, the step going on is rewritten, and a pool's words can't move the cursor", async (t) => {
  const written = [];
  const stream = { write: (s) => written.push(s), columns: 60 };
  const env = (e, p = "linux") => ((s) => [s.color, s.live, s.tick])(screenOf(stream, e, p));
  assert.deepEqual([env({}), env({ NO_COLOR: "1" }), env({ TERM: "dumb" })], [[true, true, "\u2713"], [false, true, "\u2713"], [false, false, "\u2713"]]);
  assert.deepEqual([env({}, "win32")[2], env({ WT_SESSION: "x" }, "win32")[2]], ["\u221a", "\u2713"]);
  const service = async (_r, _d, _p, io) => (io.progress("worker"), io.say("still starting after 10 s: checking go"), await new Promise((r) => setTimeout(r, 100)));
  await walk(t, [[/Choose \[1\]/, "2"], [/address/, "nowhere"], [/address/, ""], [/Choose/, ""], [/Choose/, ""], [/Run jobs/, ""], [/Open the dashboard/, "n"]], {
    io: { screen: screenOf(stream, {}, "linux") },
    steps: { service, pool: async () => { throw new Error("no"); } },
  });
  const out = written.join("");
  assert.match(out, /Check for installed tools\. Checking Go\x1b\[0m\r\x1b\[2K/, "rewritten, not left behind");
  assert.ok(out.split("\n").every((l) => l.split("\r").at(-1).replace(/\x1b\[\d*[mK]/g, "").length <= 60), "fits the terminal");
  // An answer from the network, with codes that would clear the screen.
  const bad = await walk(t, [[/^Enter to join/, ""], [/^Choose \[1\]/, "2"]], { steps: { discover: async () => "http://127.0.0.1:1", pool: async () => ({ base: "http://127.0.0.1:1", url: "http://127.0.0.1:1\u001b[2J" }) } }).catch((e) => ({ text: String(e.message) }));
  assert.doesNotMatch(bad.text, /[\x00-\x09\x0b-\x1f]/);
});

test("the browser and the terminal use the same words", () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8").replace(/\$\{[^}]*\}/g, "X");
  const text = read("packages/cli/src/setup-text.ts");
  const page = read("packages/cli/static/setup.js");
  for (const words of [
    "Install required software",
    "Set up Maison on this X",
    "A pool is a group of machines that share your builds and tests. No pool was found on your network.",
    "Start a pool here",
    "Join an existing pool",
    "Start a pool on this X",
    "Choose where to store Maison's files. Builds can use a lot of space.",
    "Another folder",
    "Run jobs on this X",
    "Join this pool",
    "Connect to a pool",
    "Approve this X",
    "Did the codes match?",
    "Try again",
    "Start over",
    "Try again",
    "Choose another folder",
    "is connected to the pool on X.",
    "Connect your AI apps",
    "Connected apps can run your builds and tests on the pool.",
    "Restart the app to finish connecting.",
    "Start a new session to finish connecting.",
    "Jobs run whenever there's capacity.",
    "Only jobs sent to this machine by name run here.",
    "No new jobs start. Running jobs finish.",
    "Jobs at the same time",
    "Running more at once can slow down your own work.",
    "Move Maison's files",
    "This moves builds, copies of your code and caches. Running jobs finish first, and no new ones start until the move is done.",
    "Leave this pool",
    "This X will stop running and sending jobs. Its files are kept, and the dashboard shows it as offline.",
    "Repair reinstalls Maison's background services. It keeps your jobs, keys and settings.",
    "Your pool is running",
    "Run your first job",
    "Add another machine",
    "Keep Maison running after you sign out",
    "Your browser may show a security warning, because the pool uses its own certificate. Choose Advanced, then continue.",
  ])
    assert.deepEqual([text.includes(words), page.includes(words)], [true, true], words);
});
