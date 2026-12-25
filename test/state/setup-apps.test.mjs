// The AI apps that setup connects, and the page for a machine that already has Maison. The apps are stand-ins in a
// temporary home: nothing here looks at, or changes, the apps of the machine that runs the tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FakeWorker, ROOT, freePort, makeRepo, rmQuiet, shellJob, startCoordinator, tmpDir, waitFor } from "../helpers.mjs";
import { STEPS, edit, enter, phase, stubIo } from "../setup-page.mjs";
import { appForm, appIo, applyAgent, claudeChatConfig, connection, findApps, planAgent } from "../../packages/cli/dist/setup-agent.js";
import { NotStarted } from "../../packages/cli/dist/setup-admin.js";
import { browserWizard, parseSetupArgs, terminalWizard } from "../../packages/cli/dist/setup.js";

const CMD = path.join(ROOT, "bin", process.platform === "win32" ? "maison.cmd" : "maison");
const temp = (t) => {
  const dir = tmpDir("bm-apps-");
  t.after(() => rmQuiet(dir));
  return dir;
};
const put = (f, text = "") => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, text));
const json = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const none = () => undefined;

test("the AI apps are found on each system by their own names, and look-alikes aren't", async (t) => {
  const home = temp(t);
  const apps = path.join(home, "apps");
  const forms = async (io, which = none) => (await findApps(io, which)).map((a) => [a.id, appForm(a)]);

  // A Mac: bundles. ChatGPT counts once it is Codex's app too.
  const mac = appIo({ platform: "darwin", home, env: {}, folders: [apps, path.join(home, "missing")] });
  for (const n of ["Claude.app", "ChatGPT.app", "GitHub Copilot.app", "Claude Helper.app"]) fs.mkdirSync(path.join(apps, n), { recursive: true });
  assert.deepEqual(await forms(mac), [["claude", "Desktop app"], ["copilot", "Desktop app"]]);
  fs.mkdirSync(path.join(home, ".codex"));
  assert.deepEqual(await forms(mac, (n) => (n === "claude" || n === "opencode" ? `/x/${n}` : undefined)), [["claude", "Desktop app and command line"], ["codex", "In the ChatGPT app"], ["copilot", "Desktop app"], ["opencode", "Command line"]]);

  // Linux: menu entries, not hidden ones and not web pages kept as apps.
  const menu = path.join(home, "menu");
  put(path.join(menu, "com.anthropic.Claude.desktop"), "[Desktop Entry]\nName=Claude\nExec=claude-desktop %U\n[Desktop Action new]\nName=New\nNoDisplay=true\n");
  put(path.join(menu, "helper.desktop"), "[Desktop Entry]\nName=GitHub Copilot\nNoDisplay=true\n");
  put(path.join(menu, "chrome-abc-Default.desktop"), "[Desktop Entry]\nName=ChatGPT\nExec=chrome --app-id=abc\n");
  assert.deepEqual(await forms(appIo({ platform: "linux", home, env: {}, folders: [menu] })), [["claude", "Desktop app"]]);

  // Windows: the Start menu's list. Microsoft's own Copilot is another program.
  const start = (out, status = 0) => appIo({ platform: "win32", home: path.join(home, "win"), env: {}, exec: async () => ({ status, out }) });
  const list = "Claude\tClaude_pzs8sxrjxfjjc!Claude\r\nCopilot\tMicrosoft.Copilot_8wekyb3d8bbwe!App\r\nChatGPT\tOpenAI.Codex_2p2nqsd0c76g0!App\r\nGitHub Copilot\tcom.github.githubapp\r\n";
  assert.deepEqual((await forms(start(list))).map((x) => x[0]), ["claude", "codex", "copilot"]);
  assert.deepEqual(await forms(start("ChatGPT\tChrome._crx_abc\r\nCopilot\tMicrosoft.Copilot_8wekyb3d8bbwe!App\r\n")), []);
  assert.deepEqual(await forms(start(list, 1)), [], "a list that failed finds nothing");

  // The names each maker uses: a Mac's bundles, Windows' Start menu and Linux' menu differ.
  const others = [["grok", "Desktop app"], ["antigravity", "Desktop app"], ["qwen", "Desktop app"], ["kimi", "Desktop app"]];
  assert.deepEqual(await forms(start("Grok Build\tx\r\nAntigravity\tx\r\nQwen Code Desktop\tx\r\nKimi Code\tx\r\nKimi\tx\r\nGrok\tx\r\n")), others);
  const menu2 = path.join(home, "menu2");
  put(path.join(menu2, "antigravity-app.desktop"), "[Desktop Entry]\nName=Antigravity App\n");
  put(path.join(menu2, "cursor.desktop"), "[Desktop Entry]\nName=Cursor\n");
  assert.deepEqual(await forms(appIo({ platform: "linux", home, env: {}, folders: [menu2] })), [["grok", "In the Cursor app"], ["antigravity", "Desktop app"]]);
  // Their commands; the older Kimi CLI has the same command, and none of Kimi Code's files.
  const bare = appIo({ platform: "linux", home, env: {}, folders: [] });
  const has = (...names) => (n) => (names.includes(n) ? `/x/${n}` : undefined);
  assert.deepEqual((await forms(bare, has("agy", "grok", "qwen", "kimi"))).map((x) => x[0]), ["grok", "antigravity", "qwen"]);
  fs.mkdirSync(path.join(home, ".kimi-code"));
  assert.deepEqual((await forms(bare, has("cursor-agent", "kimi"))).map((x) => x[0]), ["grok", "kimi"]);
  // Without a place to look (tests, scripts), only commands count.
  assert.deepEqual(await forms(undefined, (n) => (n === "codex" ? "/x/codex" : undefined)), [["codex", "Command line"]]);
});

test("the Claude app's chats: where each system keeps their settings", (t) => {
  const home = temp(t);
  const at = (platform, env = {}) => path.relative(home, claudeChatConfig({ platform, home, env })).replaceAll("\\", "/");
  assert.equal(at("darwin"), "Library/Application Support/Claude/claude_desktop_config.json");
  assert.equal(at("linux"), ".config/Claude/claude_desktop_config.json");
  assert.equal(at("win32"), "AppData/Roaming/Claude/claude_desktop_config.json");
  fs.mkdirSync(path.join(home, "AppData", "Local", "Packages", "Claude_abc", "LocalCache", "Roaming", "Claude"), { recursive: true });
  assert.equal(at("win32"), "AppData/Local/Packages/Claude_abc/LocalCache/Roaming/Claude/claude_desktop_config.json");
  fs.mkdirSync(path.join(home, "AppData", "Local", "Claude-Data", "claude_x"), { recursive: true });
  assert.equal(at("win32"), "AppData/Local/Claude-Data/claude_x/claude_desktop_config.json");
});

test("connecting and disconnecting a desktop app: only Maison's entry changes, and the app gets a Node it can start", (t) => {
  const home = temp(t);
  const chatConfig = path.join(home, "chat", "claude_desktop_config.json");
  const files = { claude: path.join(home, ".claude.json"), codex: path.join(home, ".codex", "config.toml"), copilot: path.join(home, ".copilot", "mcp-config.json"), grok: path.join(home, ".cursor", "mcp.json"), antigravity: path.join(home, ".gemini", "config", "mcp_config.json"), qwen: path.join(home, ".qwen", "settings.json"), kimi: path.join(home, ".kimi-code", "mcp.json"), opencode: path.join(home, ".config", "opencode", "opencode.json") };
  const other = { command: "keep" };
  put(files.claude, JSON.stringify({ numStartups: 3, mcpServers: { other } }));
  put(chatConfig, JSON.stringify({ preferences: { a: 1 } }));
  put(files.codex, 'model = "x"\n\n[mcp_servers.other]\ncommand = "keep"\n');
  put(files.copilot, JSON.stringify({ mcpServers: { other } }));
  put(files.opencode, JSON.stringify({ model: "m" }));
  // Antigravity makes its file empty; Grok Build and Qwen Code have more in theirs; Kimi Code has none at first.
  put(files.antigravity, "");
  put(files.grok, JSON.stringify({ mcpServers: { other } }));
  put(files.qwen, JSON.stringify({ model: { name: "q" } }));
  if (process.platform !== "win32") fs.chmodSync(files.claude, 0o600);
  const o = { home, chatConfig, node: "/opt/node/bin/node" };
  for (const id of Object.keys(files)) {
    const app = { id, name: id, desktop: "X", cli: false };
    assert.equal(connection(app, o), "no", id);
    applyAgent(planAgent(id, { ...o, app }), { run: () => assert.fail("no command is run") });
    assert.equal(connection(app, o), "yes", id);
  }
  const env = { MAISON_NODE: o.node };
  assert.deepEqual(json(files.claude), { numStartups: 3, mcpServers: { other, maison: { type: "stdio", command: CMD, args: ["mcp"], env } } });
  assert.deepEqual(json(chatConfig), { preferences: { a: 1 }, mcpServers: { maison: { command: CMD, args: ["mcp"], env } } });
  assert.deepEqual(json(files.copilot).mcpServers, { other, maison: { type: "local", command: CMD, args: ["mcp"], env, tools: ["*"] } });
  assert.deepEqual(json(files.opencode).mcp.maison.environment, env);
  const maison = { command: CMD, args: ["mcp"], env };
  assert.deepEqual(json(files.grok), { mcpServers: { other, maison: { type: "stdio", ...maison } } });
  assert.deepEqual(json(files.antigravity), { mcpServers: { maison } });
  assert.deepEqual(json(files.qwen), { model: { name: "q" }, mcpServers: { maison } });
  assert.deepEqual(json(files.kimi), { mcpServers: { maison } });
  assert.match(fs.readFileSync(files.codex, "utf8"), /\nenv = \{ MAISON_NODE = "\/opt\/node\/bin\/node" \}\n/);
  if (process.platform !== "win32") assert.equal(fs.statSync(files.claude).mode & 0o777, 0o600, "as private as it was");
  assert.deepEqual(json(`${files.claude}.bak`), { numStartups: 3, mcpServers: { other } });

  for (const id of Object.keys(files)) {
    const app = { id, name: id, desktop: "X", cli: false };
    applyAgent(planAgent(id, { ...o, app, remove: true }), { remove: true });
    assert.equal(connection(app, o), "no", id);
    assert.deepEqual(planAgent(id, { ...o, app, remove: true }).changes, [], `${id}: nothing left to take out`);
  }
  assert.deepEqual(json(files.claude), { numStartups: 3, mcpServers: { other } });
  assert.equal(fs.readFileSync(files.codex, "utf8"), 'model = "x"\n\n[mcp_servers.other]\ncommand = "keep"\n');
  assert.deepEqual(fs.readdirSync(home).filter((n) => /maison-new/.test(n)), []);
});

test("Claude in two places: the app's chats alone can be missing, and an unreadable file stops it before anything changes", (t) => {
  const home = temp(t);
  const chatConfig = path.join(home, "chat.json");
  const app = { id: "claude", name: "Claude", desktop: "Claude", cli: true };
  put(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { maison: { command: CMD } } }));
  assert.equal(connection(app, { home, chatConfig }), "partly");
  assert.equal(connection({ ...app, desktop: undefined }, { home, chatConfig }), "yes", "without the app there is only Claude Code");
  put(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { maison: { command: "/old/maison" } } }));
  assert.equal(connection(app, { home, chatConfig }), "no", "an entry for a Maison that moved doesn't count");
  put(chatConfig, "{ broken");
  assert.throws(() => planAgent("claude", { home, chatConfig, app }), /isn't valid JSON\. Add this entry/);
  // `claude mcp remove` fails when there is nothing to remove; adding must not.
  put(chatConfig, "{}");
  const ran = [];
  applyAgent(planAgent("claude", { home, chatConfig, app }), { run: (c, a) => (ran.push(a[1]), { status: a[1] === "remove" ? 1 : 0 }) });
  assert.deepEqual(ran, ["remove", "add-json"]);
  assert.throws(() => applyAgent(planAgent("claude", { home, chatConfig, app }), { run: () => ({ status: 1, stderr: "nope" }) }), /nope/);
  // Windows runs it through a shell, so the JSON's own quotes have to survive; when adding fails, the entry that
  // worked before is back.
  const config = path.join(home, ".claude.json");
  const line = [];
  const run = (_c, a) => {
    line.push(a);
    if (a[1] === "remove") put(config, JSON.stringify({ theme: "dark", mcpServers: {} }));
    return { status: a[1] === "remove" ? 0 : 1, stderr: "nope" };
  };
  assert.throws(() => applyAgent(planAgent("claude", { home, chatConfig, app }), { run, win: true }), /nope/);
  assert.match(line[1].at(-1), /^"\{\\"type\\":\\"stdio\\",.*\}"$/);
  assert.deepEqual(json(config), { theme: "dark", mcpServers: { maison: { command: "/old/maison" } } });
});

test("Windows: claude.cmd gets the entry's JSON whole, through the shell", { skip: process.platform !== "win32" && "Windows' own shell" }, (t) => {
  const home = temp(t);
  const bin = path.join(home, "my bin");
  put(path.join(bin, "args.cjs"), "require('fs').appendFileSync(require('path').join(__dirname, 'ran.txt'), JSON.stringify(process.argv.slice(2)) + '\\n')");
  put(path.join(bin, "claude.cmd"), `@"${process.execPath}" "%~dp0args.cjs" %*\r\n`);
  const was = process.env.PATH;
  process.env.PATH = `${bin};${was}`;
  t.after(() => (process.env.PATH = was));
  const plan = planAgent("claude", { home, node: "C:\\Program Files\\nodejs\\node.exe", app: { id: "claude", name: "Claude", desktop: "Claude", cli: true }, chatConfig: path.join(home, "chat.json") });
  applyAgent(plan);
  const ran = fs.readFileSync(path.join(bin, "ran.txt"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(ran, plan.changes.filter((c) => c.argv).map((c) => c.argv.slice(1)));
});

/** A machine that joined a pool, with the apps `names` on it. */
function joined(t, o = {}) {
  const dir = temp(t);
  const home = path.join(dir, "home");
  const data = path.join(dir, "Maison");
  put(path.join(data, "config", "worker.json"), JSON.stringify({ schemaVersion: 1, coordinatorUrl: "http://127.0.0.1:9", workerId: "desk", enrollmentToken: "t", maxConcurrentJobs: 1, labels: ["fast"] }));
  put(path.join(data, "cache", "a.txt"), "kept");
  fs.mkdirSync(home, { recursive: true });
  for (const n of o.apps ?? ["Claude.app", "GitHub Copilot.app"]) fs.mkdirSync(path.join(dir, "apps", n), { recursive: true });
  const s = stubIo({ home, io: { cliHome: home, apps: appIo({ platform: "darwin", home, env: {}, folders: [path.join(dir, "apps")] }), ...o.io } });
  return { dir, home, data, ...s, worker: () => json(path.join(data, "config", "worker.json")) };
}

test("the page of a machine in a pool: when it runs jobs, how many, its AI apps, its files, and leaving", { timeout: 60_000 }, async (t) => {
  const m = joined(t);
  const done = browserWizard(parseSetupArgs(["--data", m.data]), m.io, { ...STEPS, serviceActive: () => true, trust: undefined, pollMs: 20, idleMs: 3000, firstPort: await freePort() });
  await waitFor(() => m.opened.length, { what: "the page" });
  const page = await enter(m.opened[0]);
  let v = await phase(page, "already");
  assert.deepEqual([v.role, v.machine.mode, v.machine.jobs, v.machine.files, v.canLeave], ["worker", "any", 1, m.data, true]);

  for (const [mode, placement] of [["paused", "paused"], ["asked", "on-request"], ["any", undefined]]) {
    assert.equal((await page.act("/api/machine", { mode })).status, 200);
    assert.equal(m.worker().placement, placement);
    assert.equal((await page.state()).machine.mode, mode);
  }
  await page.act("/api/machine", { jobs: 2 });
  assert.deepEqual([m.worker().maxConcurrentJobs, m.worker().labels, m.worker().enrollmentToken], [2, ["fast"], "t"], "the rest stays");
  assert.equal((await page.act("/api/machine", { jobs: 0 })).status, 400);
  assert.equal((await page.act("/api/machine", { jobs: 1e6 })).status, 400);
  assert.equal((await page.act("/api/machine", { mode: "constructor" })).status, 200);
  assert.equal(m.worker().placement, undefined, "a word that isn't a mode changes nothing");

  // The apps: all at once, then one of them out again.
  v = await waitFor(async () => ((x) => (x.agents.length ? x : undefined))(await page.state()), { what: "the apps" });
  assert.deepEqual(v.agents.map((a) => [a.name, a.form, a.connected]), [["Claude", "Desktop app", false], ["GitHub Copilot", "Desktop app", false]]);
  assert.equal((await page.act("/api/connect", { all: true })).status, 200);
  v = await page.state();
  assert.ok(v.agents.every((a) => a.connected && a.fresh && a.desktop));
  assert.equal((await page.act("/api/disconnect", { agent: "copilot" })).status, 200);
  assert.deepEqual((await page.state()).agents.map((a) => a.connected), [true, false]);
  assert.equal((await page.act("/api/disconnect", { agent: "codex" })).status, 400, "not installed here");

  // The files, with the real move.
  assert.match((await page.act("/api/move", { folder: m.data })).error, /already in that folder/);
  const to = path.join(m.dir, "Other Disk", "Maison");
  assert.equal((await page.act("/api/move", { folder: to })).status, 200);
  v = await waitFor(async () => ((x) => (x.machine.moving?.going ? undefined : x))(await page.state()), { timeoutMs: 30_000, what: "the move" });
  assert.deepEqual([v.machine.moving, v.machine.files], [null, to], m.said.join("\n"));
  assert.equal(fs.readFileSync(path.join(to, "cache", "a.txt"), "utf8"), "kept");
  assert.ok(!fs.existsSync(path.join(m.data, "cache", "a.txt")));

  // Leaving: the keys and the connections go, the files and this machine's own choices stay.
  // The version that runs, from an update, stays: the machine can join a pool again at once.
  const pkg = path.join(m.dir, "opt", "maison"), versions = path.join(m.dir, "versions"), now = path.join(versions, "maison-0.2.0-abcdef1");
  for (const d of [pkg, now]) put(path.join(d, "manifest.json"), JSON.stringify({ name: "maison", builtAt: d === pkg ? "1" : "2", files: {} }));
  put(path.join(versions, ".package"), JSON.stringify({ root: pkg, builtAt: "1" }));
  process.env.MAISON_VERSIONS = versions;
  globalThis.__MAISON_RELEASE__ = { root: now, program: "cli" };
  t.after(() => (delete process.env.MAISON_VERSIONS, delete globalThis.__MAISON_RELEASE__));
  await page.act("/api/leave");
  v = await phase(page, "welcome");
  assert.ok(fs.existsSync(now));
  delete globalThis.__MAISON_RELEASE__;
  assert.ok(!fs.existsSync(path.join(m.data, "config", "worker.json")));
  const left = json(path.join(m.data, "config", "worker.left.json"));
  assert.deepEqual([left.maxConcurrentJobs, left.labels, left.workerId], [2, ["fast"], "desk"]);
  assert.ok(!("enrollmentToken" in left) && !("coordinatorUrl" in left));
  assert.equal(fs.readFileSync(path.join(to, "cache", "a.txt"), "utf8"), "kept");
  assert.equal(json(path.join(m.home, ".claude.json")).mcpServers?.maison, undefined);
  assert.equal(v.name, "desk", "it joins the next pool under the same name");
  done.catch(() => {});
});

test("waiting while someone uses the computer, from its page", { timeout: 60_000 }, async (t) => {
  const m = joined(t, { apps: [] });
  const file = path.join(m.data, "config", "worker.json");
  edit(file, { backOff: { thresholdPct: 50 } });
  const done = browserWizard(parseSetupArgs(["--data", m.data]), m.io, { ...STEPS, serviceActive: () => true, trust: undefined, pollMs: 20, idleMs: 3000, firstPort: await freePort() });
  await waitFor(() => m.opened.length, { what: "the page" });
  const page = await enter(m.opened[0]);
  const v = await phase(page, "already");
  assert.equal(v.machine.wait, false);
  assert.match(v.machine.free, /^[\d.]+ [GT]B free$/);
  const limits = () => [m.worker().backOff?.thresholdPct, m.worker().backOff?.inUseMin];
  await page.act("/api/machine", { wait: true });
  assert.deepEqual([limits(), (await page.state()).machine.wait], [[50, 10], true]);
  await page.act("/api/machine", { wait: false });
  assert.deepEqual([limits(), (await page.state()).machine.wait], [[50, undefined], false], "its own limits stay");
  edit(file, { backOff: { inUseMin: 30 } });
  await page.act("/api/machine", { wait: true });
  assert.equal(m.worker().backOff.inUseMin, 30, "a time chosen before stays");
  await page.act("/api/machine", { wait: "yes" });
  assert.equal(m.worker().backOff.inUseMin, 30, "anything but yes or no changes nothing");
  assert.equal((await done).role, "worker");
});

test("checking this computer, and a file for a bug report", { timeout: 60_000 }, async (t) => {
  const m = joined(t, { apps: [] });
  const bad = { area: "machine", status: "fail", what: "x", plain: { what: "Maison isn't running.", fix: "Choose Repair." } };
  const asked = [];
  let health = async (...a) => (asked.push(a), [bad, { area: "machine", status: "ok", what: "y" }]);
  let release;
  let saves = 0;
  const report = () => (saves++, new Promise((yes, no) => (release = { yes, no })));
  const done = browserWizard(parseSetupArgs(["--data", m.data]), m.io, { ...STEPS, serviceActive: () => true, trust: undefined, pollMs: 20, idleMs: 3000, health: (...a) => health(...a), report, firstPort: await freePort() });
  await waitFor(() => m.opened.length, { what: "the page" });
  const page = await enter(m.opened[0]);
  assert.deepEqual((await phase(page, "already")).health, { going: false, at: null, problems: [], report: { going: false, file: null, problem: null } });
  const check = async () => {
    await page.act("/api/health");
    return waitFor(async () => ((x) => (x.going ? undefined : x))((await page.state()).health), { what: "the check" });
  };
  const first = await check();
  assert.deepEqual([first.problems, asked], [[bad.plain], [[m.data, false]]]);
  assert.ok(Math.abs(Date.now() - first.at) < 60_000);
  health = async () => [];
  assert.deepEqual((await check()).problems, []);
  health = async () => {
    throw new Error("boom");
  };
  assert.deepEqual((await check()).problems, [{ what: "The check couldn't finish.", fix: `Details: ${path.join(m.data, "logs", "setup.log")}` }]);

  await page.act("/api/report");
  await page.act("/api/report");
  assert.deepEqual([saves, (await page.state()).health.report.going], [1, true], "one at a time");
  release.yes("/home/me/maison-report.tar.gz");
  const saved = (until) => waitFor(async () => ((x) => (until(x) ? x : undefined))((await page.state()).health.report), { what: "the file" });
  assert.deepEqual(await saved((x) => !x.going), { going: false, file: "/home/me/maison-report.tar.gz", problem: null });
  await page.act("/api/report");
  release.no(new Error("no room"));
  assert.match((await saved((x) => x.problem)).problem, /^The file couldn't be saved\. Details: .*setup\.log$/);
  assert.equal((await done).role, "worker");
});

test("projects for coding agents", { timeout: 60_000 }, async (t) => {
  const m = joined(t, { apps: [] });
  const project = path.join(m.home, "Projects", "app");
  put(path.join(project, "README.md"), "x");
  const start = async () => {
    const done = browserWizard(parseSetupArgs(["--data", m.data]), m.io, { ...STEPS, serviceActive: () => true, trust: undefined, pollMs: 20, idleMs: 1000, firstPort: await freePort() });
    await waitFor(() => m.opened.length, { what: "the page" });
    const page = await enter(m.opened.pop());
    await phase(page, "already");
    return { page, done };
  };
  const { page, done } = await start();
  assert.deepEqual((await page.state()).projects, []);
  const add = (folder) => page.act("/api/projects", { folder });
  assert.equal((await add(project)).status, 200);
  for (const f of ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"]) assert.match(fs.readFileSync(path.join(project, f), "utf8"), /maison:begin/);
  assert.equal((await add(project)).status, 200, "again changes nothing");
  assert.deepEqual((await page.state()).projects, [project]);

  const file = path.join(project, "README.md");
  const locked = path.join(m.dir, "locked");
  fs.mkdirSync(locked);
  const canLock = process.platform !== "win32" && process.getuid() !== 0;
  if (canLock) fs.chmodSync(locked, 0o555);
  for (const [folder, says] of [
    ["", "Enter the project's folder."],
    ["Projects/app", /^Enter the full path, such as /],
    [path.join(m.dir, "none"), "That folder doesn't exist."],
    [file, "That's a file. Enter the project's folder."],
    [m.home, "Enter one project's folder, not your home folder."],
    [m.dir, "Enter one project's folder, not your home folder."],
    ...(canLock ? [[locked, "Maison can't write in that folder."]] : []),
  ]) {
    const r = await add(folder);
    assert.equal(r.status, 400, folder);
    says instanceof RegExp ? assert.match(r.error, says) : assert.equal(r.error, says);
  }
  assert.deepEqual([fs.readdirSync(locked), fs.existsSync(path.join(m.home, "AGENTS.md")), (await page.state()).projects], [[], false, [project]]);
  await done;

  // Kept for the next time; one whose text the person took out themself is no longer listed.
  const next = await start();
  assert.deepEqual((await next.page.state()).projects, [project]);
  assert.equal((await next.page.act("/api/projects", { folder: m.home, remove: true })).status, 400, "only one that is listed");
  assert.equal((await next.page.act("/api/projects", { folder: project, remove: true })).status, 200);
  assert.deepEqual([(await next.page.state()).projects, fs.readdirSync(project)], [[], ["README.md"]]);
  await next.page.act("/api/projects", { folder: project });
  for (const f of ["AGENTS.md", "CLAUDE.md", ".github"]) fs.rmSync(path.join(project, f), { recursive: true });
  assert.deepEqual((await next.page.state()).projects, []);
  await next.done;
});

test("a move or leaving that fails says so, changes nothing on the page, and can be tried again", { timeout: 60_000 }, async (t) => {
  const m = joined(t, { apps: [] });
  const fail = (message) => async () => {
    throw new Error(message);
  };
  let move = fail("not enough space on /x: 1 MB free");
  const done = browserWizard(parseSetupArgs(["--data", m.data]), m.io, { ...STEPS, serviceActive: () => true, trust: undefined, pollMs: 20, idleMs: 3000, move: () => move(), leave: fail("boom") });
  await waitFor(() => m.opened.length, { what: "the page" });
  const page = await enter(m.opened[0]);
  await phase(page, "already");
  const ended = (k) => waitFor(async () => ((x) => (x.machine[k]?.problem || x[k]?.problem ? x : undefined))(await page.state()), { what: k });
  await page.act("/api/move", { folder: path.join(m.dir, "new") });
  assert.equal((await ended("moving")).machine.moving.problem, "Not enough space on that disk. Nothing was moved.");
  // Moved, with the service still stopped: the page says what to do about it.
  move = async () => {
    throw new NotStarted("x");
  };
  await page.act("/api/move", { folder: path.join(m.dir, "new") });
  assert.match((await waitFor(async () => ((x) => (/files were moved/.test(x.machine.moving?.problem) ? x : undefined))(await page.state()), { what: "the second answer" })).machine.moving.problem, /didn't restart\. To start it, choose Repair in Health/);
  await page.act("/api/leave");
  const v = await ended("leaving");
  assert.match(v.leaving.problem, /couldn't leave the pool\. Details: .*setup\.log$/);
  assert.deepEqual([v.phase, v.agents, v.leaving.going], ["already", [], false]);
  assert.equal(m.worker().enrollmentToken, "t");
  assert.equal((await done).role, "worker");
});

test("removing Maison's data from its page", { timeout: 60_000 }, async (t) => {
  const open = async (m, o = {}) => {
    const done = browserWizard(parseSetupArgs(["--data", m.data]), m.io, { ...STEPS, serviceActive: () => true, trust: undefined, pollMs: 20, idleMs: 1500, firstPort: await freePort(), ...o });
    await waitFor(() => m.opened.length, { what: "the page" });
    const page = await enter(m.opened.pop());
    await phase(page, "already");
    return { page, done, ended: (k) => waitFor(async () => ((x) => (x[k]?.problem ? x : undefined))(await page.state()), { what: k }) };
  };
  const key = { url: "http://127.0.0.1:9", token: "mk_x" };
  const cli = (m) => path.join(m.home, ".config", "maison", "cli.json");

  // Another folder in the call, or files in it that aren't Maison's: nothing is touched.
  let m = joined(t, { apps: ["Claude.app"] });
  put(cli(m), JSON.stringify(key));
  let release;
  let s = await open(m, { move: () => new Promise((r) => (release = r)) });
  assert.equal((await s.page.state()).canRemove, true);
  await waitFor(async () => (await s.page.state()).agents.length, { what: "the apps" });
  await s.page.act("/api/connect", { all: true });
  for (const folder of [undefined, m.home, `${m.data}/`]) assert.equal((await s.page.act("/api/remove", { folder })).status, 400);
  await s.page.act("/api/move", { folder: path.join(m.dir, "new") });
  await s.page.act("/api/remove", { folder: m.data });
  assert.equal((await s.page.state()).removing, null, "not while files are moving");
  release();
  await waitFor(async () => !(await s.page.state()).machine.moving?.going, { what: "the move to end" });
  put(path.join(m.data, "photo.jpg"), "x");
  await s.page.act("/api/remove", { folder: m.data });
  assert.equal((await s.ended("removing")).removing.problem, `${m.data} has other files in it, such as photo.jpg, so nothing was deleted. Move them to another folder, then try again.`);
  assert.ok(fs.existsSync(path.join(m.data, "photo.jpg")) && m.worker().enrollmentToken);
  // The same in the folder on another disk, where the builds are.
  fs.rmSync(path.join(m.data, "photo.jpg"));
  const work = path.join(m.dir, "Other Disk");
  put(path.join(work, "worker", "ws", "a"), "x");
  put(path.join(work, "Photos", "b.jpg"), "x");
  put(path.join(m.data, "config", "folders.json"), JSON.stringify({ work }));
  await s.page.act("/api/remove", { folder: m.data });
  const sorry = await waitFor(async () => ((x) => (x?.problem?.startsWith(work) ? x : undefined))((await s.page.state()).removing), { what: "the other folder's files" });
  assert.match(sorry.problem, /such as Photos, so nothing was deleted/);
  assert.ok(fs.existsSync(path.join(work, "Photos", "b.jpg")) && m.worker().enrollmentToken);
  fs.rmSync(path.join(work, "Photos"), { recursive: true });
  assert.ok(json(path.join(m.home, ".claude.json")).mcpServers.maison, "its AI apps stay connected");
  assert.equal(json(cli(m)).token, "mk_x");

  // The right one: the folder, the user's key and what the AI apps knew are gone.
  await s.page.act("/api/remove", { folder: m.data });
  await phase(s.page, "removed");
  assert.deepEqual([fs.existsSync(work), fs.existsSync(m.data), fs.existsSync(cli(m)), fs.existsSync(m.home)], [false, false, false, true]);
  assert.equal(json(path.join(m.home, ".claude.json")).mcpServers?.maison, undefined);
  await s.done;
  assert.ok(!fs.existsSync(m.data), "and nothing makes it again");
  assert.match(m.said.join("\n"), /Maison's data is removed\./);
  assert.doesNotMatch(m.said.join("\n"), /The dashboard is at/);

  // One that fails says so and can be tried again.
  m = joined(t, { apps: [] });
  s = await open(m, {
    remove: async () => {
      throw new Error("boom");
    },
  });
  await s.page.act("/api/remove", { folder: m.data });
  assert.match((await s.ended("removing")).removing.problem, /^Maison's data couldn't be removed\. Details: .*setup\.log$/);
  assert.equal((await s.page.state()).phase, "already");
  await s.done;

  // One that only sends jobs leaves: its key and its AI apps' entries go, and there is no folder to remove.
  m = joined(t, { apps: ["Claude.app"] });
  fs.rmSync(m.data, { recursive: true });
  put(cli(m), JSON.stringify({ ...key, other: 1 }));
  s = await open(m);
  await waitFor(async () => (await s.page.state()).agents.length, { what: "the apps" });
  await s.page.act("/api/connect", { all: true });
  let v = await s.page.state();
  assert.deepEqual([v.role, v.canLeave, v.canRemove], ["client", true, false]);
  await s.page.act("/api/remove", { folder: m.data });
  assert.equal((await s.page.state()).removing, null);
  await s.page.act("/api/leave");
  v = await phase(s.page, "welcome");
  assert.deepEqual([json(cli(m)), v.client, fs.existsSync(m.data)], [{ other: 1 }, false, false]);
  assert.equal(json(path.join(m.home, ".claude.json")).mcpServers?.maison, undefined);
  s.done.catch(() => {});

  // One that ran jobs before still has files here, and those can go.
  m = joined(t, { apps: [] });
  fs.renameSync(path.join(m.data, "config", "worker.json"), path.join(m.data, "config", "worker.left.json"));
  put(cli(m), JSON.stringify(key));
  s = await open(m);
  v = await s.page.state();
  assert.deepEqual([v.role, v.canLeave, v.canRemove], ["client", true, true]);
  await s.page.act("/api/remove", { folder: m.data });
  await phase(s.page, "removed");
  assert.deepEqual([fs.existsSync(m.data), fs.existsSync(cli(m))], [false, false]);
  await s.done;
});

test("the terminal offers the same: apps, when jobs run, how many, and leaving", { timeout: 60_000 }, async (t) => {
  const m = joined(t, { apps: ["Claude.app"] });
  // Each choice by its words, as a person reads them.
  const script = [/^Run jobs on this computer: any time/, /^Paused/, /^Jobs at the same time: 1/, "2", /^Wait while you're using this computer: off/, /^Wait while you're using this computer: on/, /^Connect your AI apps/, /^Connect Claude/, /^Disconnect Claude/, /^Done/, /^Leave this pool/, "n", /^Leave this pool/, "y"];
  const stop = new Error("enough");
  let i = 0;
  m.io.ask = async (q) => {
    const want = script[i++];
    if (!want) throw stop;
    if (typeof want === "string") return want;
    assert.match(q, /^Choose/, m.said.join("\n"));
    const text = m.said.join("\n");
    const list = [...text.slice(text.lastIndexOf("\n  1  ")).matchAll(/^ +(\d+)  (.+)$/gm)];
    const at = list.find((x) => want.test(x[2]));
    assert.ok(at, `${want}\n${text}`);
    return at[1];
  };
  // The apps are looked for as setup opens; the question comes once they are known.
  await assert.rejects(terminalWizard(parseSetupArgs(["--data", m.data]), m.io, { ...STEPS, serviceActive: () => true, trust: undefined, password: undefined, prepare: undefined, pollMs: 5, askMs: 20, firstPort: await freePort() }), stop);
  const text = m.said.join("\n").replace(/\s+/g, " ");
  assert.match(text, /This computer is in your pool desk is connected to the pool on /);
  assert.match(text, /Connected\. Restart the app to finish connecting\..*Disconnected\..*This computer left the pool\./);
  const left = json(path.join(m.data, "config", "worker.left.json"));
  assert.deepEqual([left.placement, left.maxConcurrentJobs], ["paused", 2]);
});

test("a machine paused in its own settings gets no more jobs at once, also while one runs there", async (t) => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "desk", { runMs: 60_000, maxJobs: 2 });
  t.after(async () => (w.ws?.close(), await co.close()));
  await w.connect();
  const repo = makeRepo();
  t.after(() => rmQuiet(repo.dir ?? repo));
  const jobs = () => w.received.filter((m) => m.type === "job").length;
  const submit = () => co.c.submitJob(shellJob({ kind: "local", path: repo.dir ?? repo })).id;
  submit();
  await waitFor(() => jobs() === 1, { what: "the first job" });
  w.send({ type: "settings_report", before: {}, values: { placement: "paused" }, live: [] });
  await waitFor(() => co.c.workers.get("desk").info.placement === "paused", { what: "the pause" });
  submit();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(jobs(), 1);
  w.send({ type: "settings_report", before: { placement: "paused" }, values: {}, live: [] });
  await waitFor(() => jobs() === 2, { what: "the second job, once it isn't paused" });
});
