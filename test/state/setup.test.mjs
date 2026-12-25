// `maison setup`, the steps that finish an install (packaging/README.md is the contract). Prerequisites
// are found or named with their install command; the answers file's keys are exact; trust, join (code and
// approval), folders, status, service and uninstall run against a real HTTPS coordinator. Services are planned and
// "applied" with a stand-in for systemctl/launchctl/nssm under a temporary home, so nothing is registered on this
// machine.
import { lintText } from "../../scripts/lint-prose.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { startCoordinator, startRealWorker, tmpDir, rmQuiet, waitFor, ROOT, TEST_DEFINITIONS } from "../helpers.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";
import { spkiPin, trustCoordinatorCa, NODE_RULE } from "../../packages/shared/dist/index.js";
import { setupCommand, defaultIo, ownWorkerId, parseSetupArgs, readAnswers, serviceState, allUsersServices, terminalWizard } from "../../packages/cli/dist/setup.js";
import { checkPrereqs } from "../../packages/cli/dist/setup-prereqs.js";
import { servicePlan, shown } from "../../packages/cli/dist/setup-service.js";

/** An Io whose machine is a stand-in: `which` answers from a table, `run` from patterns (and records every call). */
function stub({ platform = process.platform, which = {}, runs = [], nodeVersion = process.versions.node, home, env = {} } = {}) {
  const said = [];
  const out = [];
  const ran = [];
  const run = (cmd, args = []) => {
    const line = [cmd, ...args].join(" ");
    ran.push(line);
    for (const [re, r] of runs) if (re.test(line)) return { status: 0, stdout: "", stderr: "", ...r };
    return { status: 0, stdout: "", stderr: "" };
  };
  const real = defaultIo();
  return {
    io: {
      say: (s) => said.push(s),
      out: (s) => out.push(s),
      probe: { platform, run, which: (n) => which[n], execPath: process.execPath, nodeVersion, osRelease: () => "" },
      run,
      program: real.program,
      env,
      home,
    },
    said,
    out,
    ran,
    json: () => JSON.parse(out.at(-1)),
  };
}

const usage = async (argv) => {
  const s = stub();
  const code = await setupCommand(argv, s.io);
  return { code, said: s.said.join("\n") };
};

test("the worker on the coordinator's machine has a name its key can have, however long the computer's is", () => {
  assert.equal(ownWorkerId("Mac-Mini.local"), "mac-mini-worker");
  assert.equal(ownWorkerId("pc-1.lan.example"), "pc-1-worker");
  const long = ownWorkerId(`${"a".repeat(63)}.local`);
  assert.equal(long, `${"a".repeat(57)}-worker`);
  assert.match(long, /^[\w.@ -]{1,64}$/);
});

test("setup: arguments, the answers file's exact keys, no password on a command line", async (t) => {
  assert.equal((await usage(["bogus"])).code, 2);
  assert.equal((await usage(["join", "--nope"])).code, 2);
  assert.match((await usage(["service", "--password", "x"])).said, /a password never goes on the command line/);
  assert.equal((await usage(["service", "--password", "x"])).code, 2);
  assert.equal(parseSetupArgs([]).step, "wizard");
  assert.equal(parseSetupArgs(["status", "-y"]).flags.has("--yes"), true);
  const dir = tmpDir("bm-setup-");
  t.after(() => rmQuiet(dir));
  const file = (o) => {
    const f = path.join(dir, `a-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(f, typeof o === "string" ? o : JSON.stringify(o));
    return f;
  };
  assert.throws(() => readAnswers(file({ role: "worker", joincode: "x" })), /unknown key joincode/);
  assert.throws(() => readAnswers(file({ port: "7878" })), /port must be a positive whole number/);
  assert.throws(() => readAnswers(file({ approval: "yes" })), /approval must be true or false/);
  assert.throws(() => readAnswers(file("[1]")), /JSON object/);
  assert.deepEqual(Object.keys(readAnswers(file({ role: "worker", url: "https://x", joinCode: "c", password: "p", installPrereqs: true, timeout: 5 }))).length, 6);
  // An unknown key fails before anything runs, as exit 2 with a JSON error.
  const s = stub();
  assert.equal(await setupCommand(["--answers", file({ role: "worker", bogus: 1 }), "--json"], s.io), 2);
  assert.equal(s.json().ok, false);
  assert.match(s.json().error, /unknown key bogus/);
  // An answers file with a password: setup says to delete it, and on a terminal offers to.
  const pw = file({ password: "hunter2-secret", data: path.join(dir, "pw-data") });
  let ps = stub();
  assert.equal(await setupCommand(["status", "--answers", pw, "--json"], ps.io), 0, ps.said.join("\n"));
  assert.equal(ps.json().answersHoldPassword, pw);
  assert.match(ps.said.join("\n"), /holds a Windows password[\s\S]*Delete .* when you no longer need it/);
  assert.doesNotMatch(ps.said.join("\n") + ps.out.join(""), /hunter2/, "the password itself is never shown");
  ps = stub();
  ps.io.ask = async (q) => (/Delete the answers file/.test(q) ? "y" : "");
  assert.equal(await setupCommand(["status", "--answers", pw], ps.io), 0);
  assert.ok(!fs.existsSync(pw), "deleted after a yes");
  // Through the CLI itself: `maison setup` reaches the steps, `maison setup STEP --bad` is a usage error.
  const cli = path.join(ROOT, "packages/cli/dist/index.js");
  assert.equal(spawnSync(process.execPath, [cli, "setup", "prereqs", "--bad"], { encoding: "utf8" }).status, 2);
  const st = spawnSync(process.execPath, [cli, "setup", "status", "--json", "--data", path.join(dir, "none")], { encoding: "utf8" });
  assert.equal(st.status, 0, st.stderr);
  assert.equal(JSON.parse(st.stdout).role, null);
});

test("setup prereqs: Node by the rule, git; each missing one with its install command", async () => {
  const find = (l, n) => l.find((p) => p.name === n);
  // Windows with Node and git needs nothing more.
  let l = checkPrereqs(stub({ platform: "win32", which: { git: "C:\\Git\\cmd\\git.exe" }, runs: [[/git/, { stdout: "git version 2.47.1.windows.1" }]] }).io.probe, {});
  assert.equal(find(l, "node").ok, true);
  assert.equal(find(l, "git").version, "2.47.1");
  assert.deepEqual(l.map((p) => p.name), ["node", "git"]);
  // Linux with an old Node and a distribution whose own is old too: NodeSource, said in words (it's a pipe to sh).
  l = checkPrereqs(stub({ platform: "linux", nodeVersion: "20.11.0", which: { "apt-get": "/usr/bin/apt-get" }, runs: [[/apt-cache policy nodejs/, { stdout: "nodejs:\n  Candidate: 18.19.1+dfsg-6ubuntu5\n" }]] }).io.probe, {});
  assert.equal(find(l, "node").ok, false);
  assert.ok(find(l, "node").how.includes(NODE_RULE), find(l, "node").how);
  assert.match(find(l, "node").how, /distribution's Node is 18\.19\.1; add NodeSource's Node 24 repository/);
  assert.equal(find(l, "node").install, undefined, "a curl | sh is never run for the user");
  assert.equal(find(l, "git").ok, false);
  assert.deepEqual(find(l, "git").install.slice(-4), ["apt-get", "install", "-y", "git"]);
  // ... whose own Node is new enough: apt installs it.
  l = checkPrereqs(stub({ platform: "linux", nodeVersion: "22.12.0", which: { "apt-get": "/usr/bin/apt-get" }, runs: [[/apt-cache policy nodejs/, { stdout: "  Candidate: 22.22.0-1\n" }]] }).io.probe, {});
  assert.deepEqual(find(l, "node").install.slice(-4), ["apt-get", "install", "-y", "nodejs"]);
  // Node 23 is refused, whatever its minor version.
  assert.equal(find(checkPrereqs(stub({ nodeVersion: "23.11.0" }).io.probe, {}), "node").ok, false);
  // macOS with Homebrew.
  l = checkPrereqs(stub({ platform: "darwin", nodeVersion: "24.4.0", which: { brew: "/opt/homebrew/bin/brew" } }).io.probe, {});
  assert.deepEqual(find(l, "node").install, ["brew", "install", "node@24"]);
  assert.deepEqual(find(l, "git").install, ["brew", "install", "git"]);
  // --install runs a command only with a yes; --json says what is missing; exit 1 while anything is.
  const s = stub({ platform: "darwin", which: { brew: "/opt/homebrew/bin/brew" } });
  assert.equal(await setupCommand(["prereqs", "--json"], s.io), 1);
  assert.equal(s.json().prereqs.find((p) => p.name === "git").ok, false);
  assert.ok(!s.ran.some((r) => r.startsWith("brew install")), "nothing installed without --install");
  const y = stub({ platform: "darwin", which: { brew: "/opt/homebrew/bin/brew" } });
  assert.equal(await setupCommand(["prereqs", "--install", "--json"], y.io), 2, "no terminal to ask: stops, and names --yes");
  assert.match(y.json().error, /Pass --yes to answer yes/);
  assert.ok(!y.ran.some((r) => r.startsWith("brew install")), "nor with --install and no yes");
  // --no-input on a terminal: never asks.
  const ni = stub({ platform: "darwin", which: { brew: "/opt/homebrew/bin/brew" } });
  let asked = false;
  ni.io.ask = async () => ((asked = true), "y");
  assert.equal(await setupCommand(["prereqs", "--install", "--no-input"], ni.io), 2);
  assert.equal(asked, false);
  assert.match(ni.said.join("\n"), /--no-input is set\. Pass --yes/);
  await setupCommand(["prereqs", "--install", "--yes", "--json"], y.io);
  assert.ok(y.ran.includes("brew install git"), y.ran.join("\n"));
});

test("setup service plans: launchd and systemd", () => {
  const data = "/srv/maison data";
  const linux = servicePlan({ role: "worker", node: "/usr/bin/node", entry: "/opt/maison/lib/worker.mjs", data, platform: "linux", home: "/home/u", user: "u", env: {}, exists: () => false });
  assert.equal(linux.name, "maison-worker");
  assert.equal(linux.files[0].path, "/home/u/.config/systemd/user/maison-worker.service");
  const unit = linux.files[0].content;
  assert.match(unit, /^ExecStart="\/usr\/bin\/node" "\/opt\/maison\/lib\/worker\.mjs" run$/m);
  assert.match(unit, /^Environment="MAISON_HOME=\/srv\/maison data"$/m);
  assert.match(unit, /^Environment="MAISON_LOG_FILE=\/srv\/maison data\/logs\/worker\.log"$/m);
  assert.match(unit, /^ExecStartPre=.*\$\$i -ge 300/m, "$ escaped for systemd");
  assert.deepEqual(linux.start.map((c) => c.argv.join(" ")), ["systemctl --user restart maison-worker.service"]);
  assert.match(linux.note, /loginctl enable-linger u/);
  // The worker finds the per-user toolchains: the folders on PATH
  // before the system ones, whether they exist yet or not, and DOTNET_ROOT when ~/.dotnet exists.
  const pathOf = (u) => /^Environment="PATH=([^"]*)"$/m.exec(u)?.[1];
  assert.equal(pathOf(unit), "/usr/bin:/home/u/.dotnet:/home/u/.dotnet/tools:/home/u/.cargo/bin:/usr/local/go/bin:/usr/local/bin:/bin");
  assert.doesNotMatch(unit, /DOTNET_ROOT/, "no ~/.dotnet: no DOTNET_ROOT");
  const withDotnet = servicePlan({ role: "worker", node: "/usr/bin/node", entry: "/opt/maison/lib/worker.mjs", data, platform: "linux", home: "/home/u", env: {}, exists: (p) => p === "/home/u/.dotnet" }).files[0].content;
  assert.match(withDotnet, /^Environment="DOTNET_ROOT=\/home\/u\/\.dotnet"$/m);
  const ownRoot = servicePlan({ role: "worker", node: "/usr/bin/node", entry: "/opt/maison/lib/worker.mjs", data, platform: "linux", home: "/home/u", env: { DOTNET_ROOT: "/opt/dotnet" }, exists: () => true }).files[0].content;
  assert.match(ownRoot, /^Environment="DOTNET_ROOT=\/opt\/dotnet"$/m, "the DOTNET_ROOT setup runs with wins");
  const coord = servicePlan({ role: "coordinator", node: "/usr/bin/node", entry: "/opt/maison/lib/coordinator.mjs", data, platform: "linux", home: "/home/u" });
  assert.equal(pathOf(coord.files[0].content), "/usr/bin:/usr/local/bin:/bin", "the coordinator runs no toolchains");
  assert.match(coord.files[0].content, /RestartSec=5/);
  assert.doesNotMatch(coord.files[0].content, /KillMode/);

  const mac = servicePlan({ role: "coordinator", node: "/opt/homebrew/opt/node@24/bin/node", entry: "/Library/Maison/lib/coordinator.mjs", data: "/Users/u/Library/Application Support/maison", platform: "darwin", home: "/Users/u", uid: 501 });
  assert.equal(mac.name, "io.github.archrival2.maison.coordinator");
  assert.equal(mac.files[0].path, "/Users/u/Library/LaunchAgents/io.github.archrival2.maison.coordinator.plist");
  assert.match(mac.files[0].content, /<key>Label<\/key><string>io\.github\.archrival2\.maison\.coordinator<\/string>/);
  // An older install's agent (com.maison.coordinator) is stopped and its plist removed before the new one loads.
  const cmds = mac.commands.map((c) => c.argv.join(" "));
  const at = (s) => cmds.indexOf(s);
  assert.ok(at("launchctl bootout gui/501/com.maison.coordinator") >= 0 && at("rm -f /Users/u/Library/LaunchAgents/com.maison.coordinator.plist") > at("launchctl bootout gui/501/com.maison.coordinator"), cmds.join("\n"));
  assert.ok(at("launchctl bootstrap gui/501 /Users/u/Library/LaunchAgents/io.github.archrival2.maison.coordinator.plist") > at("rm -f /Users/u/Library/LaunchAgents/com.maison.coordinator.plist"));
  assert.ok(mac.commands.filter((c) => /com\.maison/.test(c.argv.join(" "))).every((c) => c.mayFail), "nothing to move is fine");
  assert.deepEqual(mac.remove.map((c) => c.argv.join(" ")), ["launchctl bootout gui/501/io.github.archrival2.maison.coordinator", "launchctl bootout gui/501/com.maison.coordinator"]);
  assert.deepEqual(mac.removeFiles, ["/Users/u/Library/LaunchAgents/io.github.archrival2.maison.coordinator.plist", "/Users/u/Library/LaunchAgents/com.maison.coordinator.plist"]);
  assert.match(mac.files[0].content, /exec '\/opt\/homebrew\/opt\/node@24\/bin\/node' &quot;\$ENTRY&quot; run/);
  const macWorker = servicePlan({ role: "worker", node: "/opt/homebrew/opt/node@24/bin/node", entry: "/Library/Maison/lib/worker.mjs", data: "/Users/u/Library/Application Support/maison", platform: "darwin", home: "/Users/u", uid: 501, env: {}, exists: (p) => p === "/opt/homebrew/opt/dotnet/libexec" }).files[0].content;
  assert.match(macWorker, /<key>PATH<\/key><string>\/opt\/homebrew\/opt\/node@24\/bin:\/Users\/u\/\.dotnet:\/Users\/u\/\.dotnet\/tools:\/Users\/u\/\.cargo\/bin:\/usr\/local\/go\/bin:\/opt\/homebrew\/bin:/);
  assert.match(macWorker, /<key>DOTNET_ROOT<\/key><string>\/opt\/homebrew\/opt\/dotnet\/libexec<\/string>/, "Homebrew's dotnet");
  assert.doesNotMatch(mac.files[0].content, /DOTNET_ROOT|\.cargo/, "the coordinator's plist has neither");
  if (process.platform === "darwin") {
    const dir = tmpDir("bm-plist-");
    try {
      const f = path.join(dir, "p.plist");
      fs.writeFileSync(f, mac.files[0].content);
      assert.equal(spawnSync("plutil", ["-lint", f]).status, 0, "a valid plist");
      fs.writeFileSync(f, macWorker);
      assert.equal(spawnSync("plutil", ["-lint", f]).status, 0, "the worker's plist with DOTNET_ROOT is valid too");
    } finally {
      rmQuiet(dir);
    }
  }

});

test("setup against a real HTTPS coordinator: trust, join by code and by approval, folders, status, service, uninstall", { timeout: 180_000 }, async (t) => {
  const dir = tmpDir("bm-setup-e2e-");
  const tls = ensureTls(path.join(dir, "tls"), "https://127.0.0.1");
  const co = await startCoordinator({ tls, cfg: { publicUrl: "https://127.0.0.1", requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "owner-secret" } });
  t.after(async () => {
    await co.close();
    rmQuiet(dir);
  });
  const fingerprint = spkiPin(tls.ca);
  trustCoordinatorCa(tls.ca); // this test's own requests to the owner API
  const owner = { authorization: "Bearer owner-secret", "content-type": "application/json" };
  const run = async (argv, o) => {
    const s = stub(o);
    const code = await setupCommand([...argv, "--json"], s.io);
    return { code, r: s.json(), said: s.said.join("\n"), ran: s.ran };
  };

  // trust: the fingerprint, checked against --accept.
  let x = await run(["trust", "--url", co.url]);
  assert.equal(x.code, 0, x.said);
  assert.equal(x.r.fingerprint, fingerprint);
  assert.equal((await run(["trust", "--url", co.url, "--accept", "AAAA"])).code, 1);
  assert.equal((await run(["join", "--url", co.url, "--code", "x", "--fingerprint", "AAAA", "--data", path.join(dir, "never")])).code, 1, "a wrong fingerprint refuses before anything is sent");

  // folders: data and work, the work folder recorded.
  const d1 = path.join(dir, "w1-data");
  x = await run(["folders", "--data", d1, "--work", path.join(dir, "w1-work")]);
  assert.equal(x.code, 0, x.said);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d1, "config", "folders.json"), "utf8")).work, path.join(dir, "w1-work"));

  // join with a code: the worker's own key and the coordinator's pin in worker.json.
  const jc = await (await fetch(`${co.url}/api/join-codes`, { method: "POST", headers: owner, body: JSON.stringify({ uses: 1 }) })).json();
  x = await run(["join", "--url", co.url, "--code", jc.code, "--name", "w-code", "--data", d1, "--fingerprint", fingerprint]);
  assert.equal(x.code, 0, `${x.said}\n${JSON.stringify(x.r)}`);
  let w = JSON.parse(fs.readFileSync(path.join(d1, "config", "worker.json"), "utf8"));
  assert.ok(w.enrollmentToken && w.enrollmentToken !== "enroll-secret");
  assert.equal(w.coordinatorPin, fingerprint);
  assert.equal(w.workerId, "w-code");
  assert.equal((await run(["join", "--url", co.url, "--code", jc.code, "--name", "w-again", "--data", path.join(dir, "w-again")])).code, 1, "a used code is refused");

  // join by approval: not approved in time is exit 3, the request kept; approved, the key is saved.
  const d2 = path.join(dir, "w2-data");
  x = await run(["join", "--url", co.url, "--approval", "--timeout", "2", "--name", "w-appr", "--data", d2]);
  assert.equal(x.code, 3, x.said);
  assert.equal(x.r.waiting, true);
  const secret = JSON.parse(fs.readFileSync(path.join(d2, "config", "worker.json"), "utf8")).pairingSecret;
  assert.ok(secret?.length >= 32);
  const again = run(["join", "--url", co.url, "--approval", "--timeout", "60", "--name", "w-appr", "--data", d2]);
  let req;
  await waitFor(async () => (req = (await (await fetch(`${co.url}/api/pairing`, { headers: owner })).json()).requests.find((r) => r.workerId === "w-appr")), { timeoutMs: 20_000, what: "the pairing request" });
  assert.equal((await fetch(`${co.url}/api/pairing/${req.id}/approve`, { method: "POST", headers: owner, body: "{}" })).status, 200);
  x = await again;
  assert.equal(x.code, 0, x.said);
  w = JSON.parse(fs.readFileSync(path.join(d2, "config", "worker.json"), "utf8"));
  assert.ok(w.enrollmentToken);
  assert.equal(w.pairingSecret, undefined);
  assert.equal(w.coordinatorPin, fingerprint);
  assert.ok(fs.existsSync(path.join(d2, "config", "coordinator-ca.pem")));
  // Asked again, its key works, so nothing is asked. With another pool's key, or a revoked one, it asks this pool.
  x = await run(["join", "--url", co.url, "--approval", "--timeout", "1", "--name", "w-appr", "--data", d2]);
  assert.deepEqual([x.code, x.r.already], [0, true], x.said);
  const joinedFile = path.join(d2, "config", "worker.json");
  for (const other of [{ coordinatorUrl: "https://10.9.9.9:7878", coordinatorPin: "sha256/other", pairingSecret: "s".repeat(40) }, { enrollmentToken: "mk_revoked" }]) {
    fs.writeFileSync(joinedFile, JSON.stringify({ ...w, ...other }));
    x = await run(["join", "--url", co.url, "--approval", "--timeout", "1", "--name", "w-appr", "--data", d2]);
    assert.deepEqual([x.code, x.r.joined], [3, false], x.said);
    const now = JSON.parse(fs.readFileSync(joinedFile, "utf8"));
    assert.equal(now.coordinatorUrl, co.url);
    assert.equal(now.enrollmentToken, undefined, "the key that doesn't work here is out of the way");
    assert.notEqual(now.pairingSecret, other.pairingSecret ?? "", "another pool's request isn't carried on here");
    assert.ok(JSON.parse(fs.readFileSync(`${joinedFile}.bak`, "utf8")).enrollmentToken, "and kept beside it");
  }
  fs.writeFileSync(joinedFile, JSON.stringify(w));

  // status: role, coordinator, fingerprint, folders.
  x = await run(["status", "--data", d1]);
  assert.equal(x.code, 0, x.said);
  assert.equal(x.r.role, "worker");
  assert.equal(x.r.joined, true);
  assert.equal(x.r.fingerprint, fingerprint);
  assert.equal(x.r.folders.work, path.join(dir, "w1-work"));
  assert.ok(x.r.version && x.r.commit);

  // service: planned and applied under a temporary home with a stand-in systemctl; run again, it refreshes.
  const home = path.join(dir, "home");
  const linux = { platform: "linux", home };
  assert.equal((await run(["service", "--role", "worker", "--data", path.join(dir, "not-joined")], linux)).code, 1, "a worker that hasn't joined has no service yet");
  x = await run(["service", "--role", "worker", "--data", d1], linux);
  assert.equal(x.code, 0, x.said);
  const unitFile = path.join(home, ".config", "systemd", "user", "maison-worker.service");
  const unit = fs.readFileSync(unitFile, "utf8");
  // A systemd unit escapes backslashes, which only a Windows path (this test run on Windows) has.
  const inUnit = (s) => unit.includes(s) || unit.includes(s.replace(/\\/g, "\\\\"));
  assert.ok(inUnit(`MAISON_HOME=${d1}`), unit);
  assert.ok(inUnit(path.join(ROOT, "packages", "worker", "dist", "index.js")), "a checkout's service runs its built worker");
  assert.ok(x.ran.includes("systemctl --user enable maison-worker.service"));
  assert.ok(!x.ran.some((r) => r.includes("restart")), "not started without --start");
  assert.equal(x.r.services[0].refreshed, false);
  x = await run(["service", "--role", "worker", "--data", d1], linux);
  assert.equal(x.r.services[0].refreshed, true);
  // Services belong to the user running setup on Linux and macOS.
  assert.equal((await run(["service", "--role", "worker", "--data", d1, "--user", "someone-else"], linux)).code, 2);

  // uninstall: the service goes; data only with --remove-data (and a yes), never data another role still uses.
  x = await run(["uninstall", "--role", "worker", "--data", d1], linux);
  assert.equal(x.code, 0, x.said);
  assert.ok(!fs.existsSync(unitFile));
  assert.ok(fs.existsSync(d1), "data kept");
  fs.writeFileSync(path.join(d2, "config", "coordinator.json"), "{}");
  assert.equal((await run(["uninstall", "--role", "worker", "--data", d2, "--remove-data", "--yes"], linux)).code, 2, "the coordinator's data is there too");
  assert.equal((await run(["service", "--role", "worker", "--data", d1], linux)).code, 0);
  x = await run(["uninstall", "--role", "worker", "--data", d1, "--remove-data"], linux);
  assert.equal(x.code, 2, "no terminal and no --yes: stops before deleting");
  assert.ok(fs.existsSync(unitFile), "a refused uninstall changes nothing: the service stays too");
  assert.ok(fs.existsSync(d1), "no yes, no deletion");
  // Someone's own files in Maison's folder: the service goes and the folder stays.
  fs.writeFileSync(path.join(d1, "photo.jpg"), "keep me");
  x = await run(["uninstall", "--role", "worker", "--data", d1, "--remove-data", "--yes"], linux);
  assert.deepEqual([x.code, x.r.dataRemoved, fs.existsSync(unitFile), fs.existsSync(path.join(d1, "photo.jpg")), fs.existsSync(path.join(d1, "config", "worker.json"))], [0, false, false, true, true], x.said);
  assert.match(x.said, /has other files in it, such as photo\.jpg, so nothing in it is deleted/);
  fs.rmSync(path.join(d1, "photo.jpg"));
  assert.equal((await run(["service", "--role", "worker", "--data", d1], linux)).code, 0);
  // All that a worker leaves there when it is stopped soon after its start.
  fs.mkdirSync(path.join(dir, "w1-work", "worker"), { recursive: true });
  fs.writeFileSync(path.join(dir, "w1-work", "worker", "probe-cache.json"), "{}");
  x = await run(["uninstall", "--role", "worker", "--data", d1, "--remove-data", "--yes"], linux);
  assert.equal(x.r.dataRemoved, true);
  assert.ok(!fs.existsSync(unitFile));
  for (const d of [d1, path.join(dir, "w1-work")]) assert.ok(!fs.existsSync(d), `${d} deleted: ${fs.existsSync(d) && fs.readdirSync(d, { recursive: true })}\n${x.said}`);
  // A folder that isn't Maison's (a mistyped --data) is never deleted.
  const mine = path.join(dir, "Documents");
  fs.mkdirSync(mine);
  fs.writeFileSync(path.join(mine, "letter.txt"), "keep me");
  x = await run(["uninstall", "--role", "both", "--data", mine, "--remove-data", "--yes"], linux);
  assert.equal(x.r.dataRemoved, false);
  assert.match(x.said, /doesn't look like Maison's data folder, so nothing in it is deleted/);
  assert.equal(fs.readFileSync(path.join(mine, "letter.txt"), "utf8"), "keep me");
});

test("a service that still runs, or may, keeps its files and data at uninstall", async (t) => {
  const dir = tmpDir("bm-unin-");
  t.after(() => rmQuiet(dir));
  const go = async (platform, runs, XDG_RUNTIME_DIR) => {
    const home = path.join(dir, platform + runs.length + (XDG_RUNTIME_DIR ? "x" : "")), data = path.join(home, "data");
    const service = path.join(home, ...(platform === "linux" ? [".config", "systemd", "user", "maison-worker.service"] : ["Library", "LaunchAgents", "io.github.archrival2.maison.worker.plist"]));
    for (const f of [service, path.join(data, "config", "worker.json")]) fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, "{}");
    const s = stub({ platform, home, runs, env: { XDG_RUNTIME_DIR } });
    const code = await setupCommand(["uninstall", "--role", "worker", "--data", data, "--remove-data", "--yes"], s.io);
    return { code, said: s.said.join("\n"), left: [service, data].filter((f) => fs.existsSync(f)).length };
  };
  // No answer from systemd, which runs for this user all the same.
  const session = path.join(dir, "session");
  fs.mkdirSync(path.join(session, "systemd"), { recursive: true });
  fs.writeFileSync(path.join(session, "systemd", "private"), "");
  const silent = [[/^systemctl/, { status: 1, stderr: "Failed to connect to user scope bus" }]];
  let x = await go("linux", silent, session);
  assert.deepEqual([x.code, x.left], [1, 2], x.said);
  assert.match(x.said, /systemctl --user doesn't answer \(Failed to connect to user scope bus\), and maison-worker may still be running, so nothing more was removed/);
  x = await go("linux", silent);
  assert.deepEqual([x.code, x.left], [0, 0], `without a systemd nothing can run: ${x.said}`);
  // It takes a moment to stop.
  for (const [platform, re, answer] of [["linux", /is-active/, "deactivating\n"], ["darwin", /^launchctl print gui\/\d+\/io\.github/, "state = running"]]) {
    let asked = 0;
    x = await go(platform, [[{ test: (l) => re.test(l) && ++asked < 3 }, { stdout: answer }], [/^launchctl print/, { status: 113 }]]);
    assert.deepEqual([x.code, x.left], [0, 0], x.said);
    assert.ok(asked >= 3, `${platform} was asked until it had stopped`);
  }
});

test("setup can be closed at any moment, and doesn't take another program for the coordinator", { timeout: 60_000 }, async (t) => {
  const dir = tmpDir("bm-again-");
  t.after(() => rmQuiet(dir));
  const data = path.join(dir, "data"), s = stub({ platform: "linux", home: dir }), real = s.io.program;
  const other = net.createServer((c) => c.end()).listen(0, "127.0.0.1");
  await new Promise((r) => other.once("listening", r));
  t.after(() => other.close());
  const port = String(other.address().port);
  assert.equal(await setupCommand(["service", "--role", "coordinator", "--start", "--port", port, "--data", data], s.io), 1);
  assert.match(s.said.at(-1), new RegExp(`another program uses port ${port} on this machine.*Choose another one with --port N`));
  assert.ok(!fs.existsSync(path.join(data, "config", "coordinator.json")), "the port isn't kept");
  // Closed after this machine's worker got its key, before it was saved: each new try makes another one.
  const given = [];
  s.io.program = async (p, args, o) => (p === "worker" ? (given.push(o.input.trim()), { status: 1, stdout: "", stderr: "closed" }) : real(p, args, o));
  for (const n of [1, 2]) {
    assert.equal(await setupCommand(["service", "--role", "both", "--data", data], s.io), 1);
    assert.match(s.said.at(-1), /maison-worker init, failed: closed/, `try ${n}`);
  }
  assert.ok(given[0].startsWith("mk_") && given[1].startsWith("mk_") && given[0] !== given[1]);
});

test("setup --answers (unattended) and setup in the terminal (scripted answers): a worker joins and its service comes online", { timeout: 240_000 }, async (t) => {
  const { spawn } = await import("node:child_process");
  const dir = tmpDir("bm-setup-flow-");
  const tls = ensureTls(path.join(dir, "tls"), "https://127.0.0.1");
  const co = await startCoordinator({ tls, cfg: { publicUrl: "https://127.0.0.1", requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "owner-secret" } });
  const started = [];
  const running = new Map(); // data folder -> its stand-in service's worker
  t.after(async () => {
    for (const c of started) c.kill();
    await co.close();
    rmQuiet(dir);
  });
  trustCoordinatorCa(tls.ca);
  const owner = { authorization: "Bearer owner-secret", "content-type": "application/json" };
  const code = async () => (await (await fetch(`${co.url}/api/join-codes`, { method: "POST", headers: owner, body: "{}" })).json()).code;
  const git = spawnSync(process.platform === "win32" ? "where" : "which", ["git"], { encoding: "utf8" }).stdout.trim().split(/\r?\n/)[0];
  // The stand-in systemctl: `restart maison-worker` starts the real worker from the unit's data folder (no probes).
  const linuxWith = (home) => ({
    platform: "linux",
    home,
    which: { git },
    runs: [
      [
        /systemctl --user restart maison-worker\.service/,
        (() => {
          const unit = fs.readFileSync(path.join(home, ".config", "systemd", "user", "maison-worker.service"), "utf8");
          const data = /MAISON_HOME=([^"]+)"/.exec(unit)[1];
          const cfgFile = path.join(data, "config", "worker.json");
          fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, "utf8")), probeCapabilities: false, findTools: false }));
          const env = { ...process.env, MAISON_HOME: data, MAISON_LOG_FILE: path.join(data, "logs", "worker.log") };
          delete env.NODE_TEST_CONTEXT; // a worker, not a test runner's child
          delete env.MAISON_WORK;
          // A restart, as systemctl's: the worker already running from this folder stops first, so two workers
          // with one name don't take turns at the coordinator.
          running.get(data)?.kill();
          const c = spawn(process.execPath, [path.join(ROOT, "packages/worker/dist/index.js"), "run"], { env, stdio: "ignore", cwd: data });
          running.set(data, c);
          started.push(c);
          return {};
        }),
      ],
    ],
  });
  // `runs` entries may be functions run when matched.
  const stubRun = (o) => {
    const s = stub({ ...o, runs: [] });
    const orig = s.io.run;
    s.io.run = s.io.probe.run = (cmd, args = []) => {
      const line = [cmd, ...args].join(" ");
      for (const [re, r] of o.runs) if (re.test(line)) return { status: 0, stdout: "", stderr: "", ...(typeof r === "function" ? r() : r) };
      return orig(cmd, args);
    };
    return s;
  };

  // Unattended: an answers file, as the MSI and the pkg use.
  const home1 = path.join(dir, "home1");
  const answers = path.join(dir, "answers.json");
  fs.writeFileSync(answers, JSON.stringify({ role: "worker", url: co.url, joinCode: await code(), name: "w-answers", data: path.join(dir, "a-data"), work: path.join(dir, "a-work"), start: true }));
  let s = stubRun(linuxWith(home1));
  let rc = await setupCommand(["--answers", answers, "--json"], s.io);
  assert.equal(rc, 0, s.said.join("\n"));
  await waitFor(() => co.c.workers.get("w-answers")?.status === "online", { timeoutMs: 30_000, what: "the answers file's worker online" });
  assert.equal(s.json().services[0].unit, "maison-worker");
  // The same answers again: already joined (its key kept, the used code not needed), the service refreshed.
  s = stubRun(linuxWith(home1));
  rc = await setupCommand(["--answers", answers, "--json"], s.io);
  assert.equal(rc, 0, s.said.join("\n"));
  assert.match(s.said.join("\n"), /already joined/);

  // Setup in the terminal, with its questions answered by a script. It asks the owner, who approves the code it shows.
  const home2 = path.join(dir, "home2");
  const data2 = path.join(dir, "wiz-data");
  const replies = [];
  s = stubRun(linuxWith(home2));
  s.io.home = home2;
  let approved;
  s.io.ask = async (q) => {
    replies.push(q);
    if (/^Choose/.test(q)) return "2"; // no pool on the network: join one somewhere else
    if (/^Machine name or address/.test(q)) return co.url;
    if (/^Did the codes match/.test(q)) return s.said.some((x) => x.trim() === approved) ? "y" : "n";
    return "";
  };
  const dashboard = setInterval(() => {
    const r = [...co.c.access.pairing.values()].find((x) => x.state === "waiting" && x.code);
    if (r && !approved && co.c.access.approvePairing(r.id)) approved = r.code;
  }, 200);
  const r = await terminalWizard(parseSetupArgs(["--data", data2]), s.io, { discover: async () => undefined, askMs: 200, pollMs: 20 }).finally(() => clearInterval(dashboard));
  assert.equal(r.exit, 0, `${s.said.join("\n")}\n${replies.join("\n")}`);
  const id = JSON.parse(fs.readFileSync(path.join(data2, "config", "worker.json"), "utf8")).workerId;
  await waitFor(() => co.c.workers.get(id)?.status === "online", { timeoutMs: 30_000, what: "the terminal's worker online" });
  assert.ok(replies.some((q) => /Did the codes match/.test(q)), replies.join("\n"));
  assert.ok(!s.said.some((x) => /maison-worker|installed .*service|\.log\)/.test(x)), "what the services say stays in the log");
  assert.match(fs.readFileSync(path.join(data2, "logs", "setup.log"), "utf8"), /installed maison-worker/);
});

test("setup's help and messages follow the CLI review: the template, terminal width, did-you-mean, plain errors", async () => {
  const { stepHelp, setupHelp, wrap, didYouMean, STEP_DEFS } = await import("../../packages/cli/dist/setup-help.js");
  for (const step of Object.keys(STEP_DEFS)) {
    for (const width of [60, 80, 100]) {
      const h = stepHelp(step, width);
      const heads = ["Usage:", "Examples:", "Advanced:", "Exit codes:"].map((x) => h.indexOf(`\n${x}\n`));
      assert.ok(heads.every((i, n) => i > 0 && (n === 0 || i > heads[n - 1])), `${step}: the template's sections, in order`);
      assert.match(h.split("\n")[0], new RegExp(`^maison setup ${step}: `), "a one-line summary first");
      assert.match(h, /\nSee also: /);
      const n = STEP_DEFS[step].examples.length;
      assert.ok(n >= 1 && n <= 4, `${step}: 1 to 4 examples`);
      // An example command stays on one line, so it can be copied; everything else fits the width.
      for (const line of h.split("\n")) assert.ok(line.length <= width || /^  (sudo )?maison setup /.test(line), `${step} at ${width}: "${line}" is too wide`);
    }
  }
  const all = setupHelp(["role", "url"], ["claude", "codex"], 80);
  for (const step of Object.keys(STEP_DEFS)) assert.match(all, new RegExp(`\\n  ${step} +\\S`), `the overview lists ${step}`);
  assert.ok(all.split("\n").every((l) => l.length <= 80 || /^  maison setup /.test(l)));
  // Aligned columns stay aligned after wrapping.
  assert.equal(wrap("  --flag     one two three four five six", 24, 13), "  --flag     one two\n             three four\n             five six");
  assert.equal(wrap("a  b   c", 80), "a  b   c", "a line that fits is left alone");
  // A command is never split across lines.
  assert.equal(wrap("xx yy zz maison setup join --url URL --code CODE first, or join with --approval.", 40), "xx yy zz\nmaison setup join --url URL --code CODE\nfirst, or join with --approval.");
  assert.equal(wrap("install NSSM with winget install NSSM.NSSM. ok", 30), "install NSSM with\nwinget install NSSM.NSSM. ok");
  // Did you mean.
  assert.equal(didYouMean("jion", ["join", "status"]), "join");
  assert.equal(didYouMean("stauts", ["join", "status"]), "status");
  assert.equal(didYouMean("serv", ["service", "status"]), "service");
  assert.equal(didYouMean("xyz", ["join", "status"]), undefined);
  let r = await usage(["jion"]);
  assert.equal(r.code, 2);
  assert.match(r.said, /\nDid you mean: maison setup join$/, "the suggestion on a line of its own, so it is never wrapped");
  assert.ok(r.said.split("\n").length <= 3, "one short message, not the whole help");
  r = await usage(["service", "--strat"]);
  assert.match(r.said, /\nDid you mean: --start$/);
  // A step's --help is its own, exit 0.
  const s = stub();
  assert.equal(await setupCommand(["join", "--help"], s.io), 0);
  assert.match(s.out.join("\n"), /^maison setup join: /);
  // Every message setup's source says to a user: no raw HTTP status, no parentheses inside parentheses.
  const src = ["setup.ts", "setup-help.ts", "setup-prereqs.ts", "setup-agent.ts"].map((f) => fs.readFileSync(path.join(ROOT, "packages/cli/src", f), "utf8")).join("\n");
  // A string literal's text, with each ${...} (template literals nest) as X.
  const literal = (i) => {
    const q = src[i];
    let text = "";
    for (i++; i < src.length && src[i] !== q; i++) {
      if (src[i] === "\\") text += src[++i];
      else if (q === "`" && src[i] === "$" && src[i + 1] === "{") {
        let depth = 0;
        for (i++; i < src.length; i++) {
          if (src[i] === "`") i = literal(i).end;
          else if (src[i] === "{") depth++;
          else if (src[i] === "}" && --depth === 0) break;
        }
        text += "X";
      } else text += src[i];
    }
    return { text, end: i };
  };
  const strings = [...src.matchAll(/(?:SetupError|AgentSetupError|io\.say|io\.ask|how:|desc:|summary:)\s*\(?\s*[`"]/g)].map((m) => literal(m.index + m[0].length - 1).text);
  assert.ok(strings.length > 40, `found ${strings.length} messages`);
  // docs/writing-style.md's rules, through the same lint as the docs.
  for (const t of strings) {
    assert.deepEqual(lintText(t).errors, [], `in: ${t}`);
    assert.doesNotMatch(t, /!$/, `an exclamation mark ending: ${t}`);
    assert.doesNotMatch(t, /HTTP \d|HTTP \$|\bHTTP X/, `raw HTTP in ${t}`);
  }
});

test("setup status asks the coordinator about this worker: online, offline, not connected yet, waiting, keys off, unreachable", { timeout: 240_000 }, async (t) => {
  const dir = tmpDir("bm-setup-status-");
  const tls = ensureTls(path.join(dir, "tls"), "https://127.0.0.1");
  // A worker counts as offline 3 s after its last heartbeat (0.5 s apart here), not the production 35 s, so the
  // offline case doesn't wait on the default.
  const fast = { offlineAfterMs: 3000, sweepMs: 500 };
  const co = await startCoordinator({ tls, cfg: { publicUrl: "https://127.0.0.1", requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "owner-secret" }, core: fast });
  const open = await startCoordinator({ core: fast }); // keys off
  const workers = [];
  // Each clean-up step has 20 s. One that takes longer is named, the rest still run, and the test fails: a step
  // that overruns means something of the test's is still running.
  const overran = [];
  const bounded = (what, p) =>
    Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 20_000).unref())]).then((ok) => {
      if (!ok) overran.push(what), console.error(`setup status test: clean-up step "${what}" took over 20 s`);
    });
  t.after(async () => {
    for (const w of workers) {
      await bounded(`stop worker pid ${w.p.pid}`, w.stop({ keep: true }));
    }
    await bounded("close the coordinator with keys", co.close());
    await bounded("close the coordinator without keys", open.close());
    rmQuiet(dir);
    console.error("setup status test: clean-up done");
    assert.deepEqual(overran, [], "every clean-up step finished within 20 s");
  });
  trustCoordinatorCa(tls.ca);
  const owner = { authorization: "Bearer owner-secret", "content-type": "application/json" };
  // Each step's time in the log, so a slow machine's run shows where the time went.
  const t0 = Date.now();
  const step = (what) => console.error(`setup status test: ${what} at ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const status = async (data) => {
    const s = stub();
    assert.equal(await setupCommand(["status", "--json", "--data", data], s.io), 0, s.said.join("\n"));
    return { ...s.json(), said: s.said.join("\n") };
  };
  // Run the worker in `data` as its service would, from its own config/worker.json.
  const startIn = (data, url) => {
    const cfgFile = path.join(data, "config", "worker.json");
    const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, maxConcurrentJobs: 1, findTools: false, probeCapabilities: false, definitions: [TEST_DEFINITIONS] }));
    fs.mkdirSync(path.join(data, "run"), { recursive: true });
    const w = startRealWorker(url, { home: path.join(data, "run"), env: { MAISON_WORKER_CONFIG: cfgFile, MAISON_HEARTBEAT_MS: "500" } });
    workers.push(w);
    return w;
  };

  // Joined with a code, its service not started: the key is good, the worker hasn't connected.
  const d1 = path.join(dir, "joined");
  const jc = await (await fetch(`${co.url}/api/join-codes`, { method: "POST", headers: owner, body: "{}" })).json();
  const s = stub();
  assert.equal(await setupCommand(["join", "--url", co.url, "--code", jc.code, "--name", "w-status", "--data", d1, "--json"], s.io), 0, s.said.join("\n"));
  let r = await status(d1);
  assert.equal(r.worker.state, "new");
  assert.equal(r.joined, true);
  assert.match(r.said, /joined, and its service hasn't connected yet/);
  step("online and offline");
  // Online, then offline once its service stops.
  const w1 = startIn(d1, co.url);
  await waitFor(() => co.c.workers.get("w-status")?.status === "online", { timeoutMs: 60_000, what: "w-status online" });
  r = await status(d1);
  assert.equal(r.worker.state, "online", r.said);
  assert.equal(r.joined, true);
  assert.doesNotMatch(r.said, /waiting/);
  await w1.stop({ keep: true });
  await waitFor(async () => (await status(d1)).worker.state === "offline", { timeoutMs: 60_000, what: "w-status offline" });
  assert.match((await status(d1)).said, /joined but offline.*Check that its service is running/s);

  step("waiting");
  // Asked to join, not approved yet.
  const d2 = path.join(dir, "waiting");
  assert.equal(await setupCommand(["join", "--url", co.url, "--approval", "--timeout", "1", "--name", "w-wait", "--data", d2, "--json"], stub().io), 3);
  r = await status(d2);
  assert.equal(r.worker.state, "waiting");
  assert.equal(r.joined, false);

  step("refused");
  // A key the coordinator doesn't accept.
  const d3 = path.join(dir, "refused");
  fs.mkdirSync(path.join(d3, "config"), { recursive: true });
  fs.writeFileSync(path.join(d3, "config", "worker.json"), JSON.stringify({ workerId: "w-bad", coordinatorUrl: co.url, enrollmentToken: "not-a-key", coordinatorCa: tls.ca }));
  r = await status(d3);
  assert.equal(r.worker.state, "refused");
  assert.equal(r.joined, false);

  step("keys off");
  // Keys off: no key, no pairing secret. Unknown until it connects, then online; never "waiting".
  const d4 = path.join(dir, "keys-off");
  fs.mkdirSync(path.join(d4, "config"), { recursive: true });
  fs.writeFileSync(path.join(d4, "config", "worker.json"), JSON.stringify({ workerId: "w-open", coordinatorUrl: open.url }));
  r = await status(d4);
  assert.equal(r.worker.state, "unknown");
  startIn(d4, open.url);
  await waitFor(() => open.c.workers.get("w-open")?.status === "online", { timeoutMs: 60_000, what: "w-open online" });
  r = await status(d4);
  assert.equal(r.worker.state, "online", r.said);
  assert.equal(r.joined, true);
  assert.doesNotMatch(r.said, /waiting/);

  step("unreachable");
  // The coordinator can't be reached: said so, and joined is unknown rather than guessed.
  const net = await import("node:net");
  const port = await new Promise((res) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => res(p));
    });
  });
  const d5 = path.join(dir, "unreachable");
  fs.mkdirSync(path.join(d5, "config"), { recursive: true });
  fs.writeFileSync(path.join(d5, "config", "worker.json"), JSON.stringify({ workerId: "w-far", coordinatorUrl: `http://127.0.0.1:${port}` }));
  r = await status(d5);
  assert.equal(r.worker.state, "unreachable");
  assert.equal(r.joined, null);
  assert.match(r.said, /can't reach the coordinator: nothing is listening there/);
  step("done");
});

test("setup on macOS finds services under the current label and an older install's", () => {
  const homes = tmpDir("bm-labels-");
  try {
    const agents = (u) => path.join(homes, u, "Library", "LaunchAgents");
    fs.mkdirSync(agents("new"), { recursive: true });
    fs.mkdirSync(agents("old"), { recursive: true });
    fs.writeFileSync(path.join(agents("new"), "io.github.archrival2.maison.worker.plist"), "<plist/>");
    fs.writeFileSync(path.join(agents("old"), "com.maison.coordinator.plist"), "<plist/>");
    fs.writeFileSync(path.join(agents("old"), "com.maison.container-arm.plist"), "<plist/>"); // not a Maison role
    fs.writeFileSync(path.join(agents("old"), "com.example.other.plist"), "<plist/>");
    const s = stub({ platform: "darwin", runs: [[/id -u new/, { stdout: "501\n" }], [/launchctl print gui\/501\/io\.github\.archrival2\.maison\.worker/, { stdout: "state = running\n\tpid = 42\n" }]] });
    const list = allUsersServices(s.io, { homes }).sort((a, b) => a.user.localeCompare(b.user));
    assert.deepEqual(list.map((x) => [x.user, x.role, x.unit, x.active]), [
      ["new", "worker", "io.github.archrival2.maison.worker", true],
      ["old", "coordinator", "com.maison.coordinator", false],
    ]);
    const now = serviceState("worker", s.io, { home: path.join(homes, "new"), uid: 501 });
    assert.deepEqual([now.installed, now.active, now.unit], [true, true, "io.github.archrival2.maison.worker"]);
    const before = serviceState("coordinator", s.io, { home: path.join(homes, "old"), uid: 501 });
    assert.deepEqual([before.installed, before.unit], [true, "com.maison.coordinator"]);
    assert.equal(serviceState("worker", s.io, { home: path.join(homes, "old"), uid: 501 }).installed, false);
  } finally {
    rmQuiet(homes);
  }
});
