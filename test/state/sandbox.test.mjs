// Job isolation and the agent job type. Sandboxed jobs write only their own folders, can't read the machine's
// keys and credentials (or the worker's own), reach the network only through the worker's egress proxy to the hosts
// they may (refusals reported), and on Linux see nothing of the desktop session (buses, systemd --user). An agent
// (here a stand-in CLI that behaves like codex) is offered only when it proves itself, runs in the sandbox with its
// own config folder seeded with the sign-in only, and returns its patch as a diff that applies.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { cliPush, makeRepo, ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, waitJobs, rmQuiet, SLOW, FakeWorker, runCli } from "../helpers.mjs";

const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const { hostAllowed, startEgress } = await imp("packages/worker/dist/egress.js");
const { sandboxKind, sandboxSteps, seatbeltProfile, bwrapArgs, secretPaths, homeReadable, deadEnd } = await imp("packages/worker/dist/sandbox.js");
const { planSteps } = await imp("packages/worker/dist/runner.js");
const { probeAgents, diffStat } = await imp("packages/worker/dist/agent.js");
const { sandboxReason, withSandbox, allowHosts, repoTrusted } = await imp("packages/coordinator/dist/sandbox.js");
const { applyProfiles, applyToJob } = await imp("packages/coordinator/dist/profiles.js");

const KIND = await sandboxKind();
const skip = KIND ? false : `no sandbox on this machine (${process.platform})`;

const cli = (url, args, o = {}) => runCli(args, { url, cwd: o.cwd, merge: true });

test("who is sandboxed: asked, agents, untrusted repositories (when on), profiles; hosts per toolchain", () => {
  const cfg = { untrustedRepos: "sandbox", trustedRepos: ["maison", "team-*"], allowHosts: ["npm.example.org"] };
  assert.equal(sandboxReason(undefined, { repoName: "x", type: "node" }), undefined, "an old config: off");
  assert.equal(sandboxReason({ untrustedRepos: "off" }, { repoName: "x", type: "node" }), undefined);
  assert.equal(sandboxReason(cfg, { repoName: "maison", type: "node" }), undefined);
  assert.equal(sandboxReason(cfg, { repoName: "team-api", type: "dotnet" }), undefined);
  assert.match(sandboxReason(cfg, { repoName: "stranger", type: "node" }), /stranger isn't among the trusted/);
  assert.equal(sandboxReason(cfg, { repoName: "stranger", type: "plugin" }), undefined, "plugins run approved tools");
  assert.equal(sandboxReason(undefined, { repoName: "x", type: "node", requirements: { sandbox: true } }), "asked for");
  assert.equal(sandboxReason(undefined, { repoName: "maison", type: "agent" }), "an agent");
  assert.ok(repoTrusted(cfg, "TEAM-web"));
  assert.deepEqual(withSandbox({ needs: ["linux"] }), { needs: ["linux", "sandbox"], sandbox: true });
  assert.deepEqual(withSandbox(withSandbox(undefined)).needs, ["sandbox"]);
  assert.deepEqual(allowHosts(cfg, { network: ["registry.npmjs.org"] }), ["registry.npmjs.org", "npm.example.org"]);
  assert.ok(allowHosts(undefined, { agent: "codex" }).includes("chatgpt.com"));
  // A profile that says sandbox: the client can't turn it off.
  const a = applyProfiles({ agents: { sandbox: true } }, { address: "agents" });
  assert.equal(applyToJob(a, { requirements: { sandbox: false } }, 600).requirements.sandbox, true);
});

test("egress: only allowed hosts (443/80, or host:port), refusals recorded; patterns", async () => {
  assert.ok(hostAllowed("registry.npmjs.org", ["registry.npmjs.org"]));
  assert.ok(hostAllowed("api.nuget.org", ["*.nuget.org"]));
  assert.ok(!hostAllowed("nuget.org.evil.com", ["*.nuget.org"]));
  assert.ok(!hostAllowed("evilnuget.org", ["*.nuget.org"]));
  assert.ok(!hostAllowed("example.com", []));
  const target = http.createServer((q, s) => s.end("target says hi")).listen(0, "127.0.0.1");
  await new Promise((r) => target.once("listening", r));
  const port = target.address().port;
  const eg = await startEgress({ allow: [`127.0.0.1:${port}`] });
  try {
    const get = (url) =>
      new Promise((resolve) => {
        const u = new URL(url);
        http
          .get({ host: "127.0.0.1", port: eg.port, path: url, headers: { host: u.host } }, (r) => {
            let b = "";
            r.on("data", (d) => (b += d)).on("end", () => resolve({ status: r.statusCode, body: b }));
          })
          .on("error", (e) => resolve({ status: 0, body: e.message }));
      });
    const ok = await get(`http://127.0.0.1:${port}/x`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body, "target says hi");
    const no = await get(`http://localhost:${port}/x`);
    assert.equal(no.status, 403);
    assert.match(no.body, /isn't among this job's allowed hosts/);
    // CONNECT to a refused host, and a reset mid-way, don't take the proxy (the worker) down.
    await new Promise((r) => {
      const req = http.request({ host: "127.0.0.1", port: eg.port, method: "CONNECT", path: "example.com:443" });
      req.on("connect", (res, sock) => (assert.equal(res.statusCode, 403), sock.destroy(), r()));
      req.on("error", r);
      req.end();
    });
    assert.deepEqual(eg.denied, [`localhost:${port}`, "example.com:443"]);
    assert.deepEqual(eg.allowed, [`127.0.0.1:${port}`]);
  } finally {
    await eg.close();
    target.close();
  }
});

test("the home folder is allow-only: PATH entries and toolchain roots in it, never their parents", { skip: process.platform === "win32" && "no sandbox on Windows" }, () => {
  const home = tmpDir("bm-home-");
  try {
    for (const d of [".cargo/bin", ".rustup", ".dotnet", ".local/share/dotnetup/dotnet", "work/bin"]) fs.mkdirSync(path.join(home, d), { recursive: true });
    const r = homeReadable(home, { PATH: [path.join(home, ".cargo/bin"), path.join(home, ".dotnet"), "/usr/bin", path.join(home, "missing/bin"), home].join(":"), DOTNET_ROOT: path.join(home, ".local/share/dotnetup/dotnet") }, ["~/work/bin"]);
    assert.deepEqual(r.sort(), [".cargo/bin", ".dotnet", ".local/share/dotnetup/dotnet", ".rustup", "work/bin"].map((d) => path.join(home, d)).sort());
    // Seatbelt: home denied, then only those back; Linux: an empty, read-only home with those bound in.
    const sb = seatbeltProfile({ writable: ["/w/job"], readable: [path.join(home, ".cargo/bin")], home, scratch: "/w/s" }, []);
    const h = fs.realpathSync(home);
    assert.ok(sb.indexOf(`(deny file-read* (subpath "${h}"))`) < sb.indexOf(`(allow file-read* (subpath "${h}/.cargo/bin"))`), sb);
    assert.ok(!sb.includes(`(subpath "${h}/.cargo")`), "never the parent");
    const bw = bwrapArgs({ writable: [path.join(home, "job")], readable: [path.join(home, ".cargo/bin")], home, scratch: "/w/s" }, [path.join(home, ".ssh")]).join(" ");
    assert.ok(bw.includes(`--tmpfs ${home} `), bw);
    assert.ok(bw.indexOf(`--ro-bind ${home}/.cargo/bin`) > bw.indexOf(`--tmpfs ${home} `));
    assert.ok(bw.endsWith(`--remount-ro ${home} --unshare-net --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup-try --die-with-parent --new-session`), bw);
  } finally {
    rmQuiet(home);
  }
});

test("sandbox profiles: secrets hidden, only the job's folders writable, the session's sockets gone", { skip: process.platform === "win32" && "no sandbox on Windows" }, () => {
  const hidden = [...secretPaths("/home/u"), "/data/maison/config"];
  assert.ok(hidden.includes("/home/u/.ssh") && hidden.includes("/home/u/.codex") && hidden.includes("/home/u/.claude"));
  const sb = seatbeltProfile({ writable: ["/w/job"], proxy: "127.0.0.1:4321", scratch: "/w/s" }, hidden);
  assert.match(sb, /\(deny file-write\*\)/);
  assert.match(sb, /\(allow file-write\* \(subpath "\/w\/job"\)/);
  assert.match(sb, /\(deny file-read\* .*\(subpath "\/home\/u\/\.ssh"\)/);
  assert.match(sb, /\(deny network\*\)\n\(allow network-outbound \(remote ip "localhost:4321"\)\)/);
  const bw = bwrapArgs({ writable: [ROOT], readable: [], proxy: "/w/s/egress.sock", scratch: "/w/s" }, [ROOT + "/package.json"]);
  const s = bw.join(" ");
  assert.match(s, /--ro-bind \/ \/ .*--tmpfs \/run --tmpfs \/tmp/, "a private /run (no bus, no systemd --user, no XDG_RUNTIME_DIR) and /tmp");
  assert.match(s, /--unshare-net --unshare-pid --unshare-ipc/);
  assert.ok(s.includes(`--ro-bind /dev/null ${ROOT}/package.json`), "a hidden file");
  assert.ok(s.indexOf(`--bind ${ROOT} ${ROOT}`) > s.indexOf("--tmpfs /tmp"), "writable folders after the private ones");
  assert.deepEqual(diffStat("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@\n-a\n+b\n+c\n"), { files: 1, insertions: 2, deletions: 1 });
});

// A stand-in agent CLI: version, signed-in check, and exec (fixes sum.mjs, tries to write the real config, refreshes
// its token), like `codex`.
function fakeAgent(dir, { version = "codex-cli 9.9.9", status = "Logged in using ChatGPT", statusCode = 0 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const js = path.join(dir, "codex.cjs");
  fs.writeFileSync(
    js,
    `const fs = require("fs"), path = require("path"), os = require("os");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
if (a[0] === "login") { console.log(${JSON.stringify(status)}); process.exit(${statusCode}); }
if (a[0] === "exec") {
  const dir = a[a.indexOf("-C") + 1];
  const own = process.env.CODEX_HOME;
  const mode = a[a.indexOf("-s") + 1];
  const prompt = a[a.length - 1];
  const last = a[a.indexOf("-o") + 1];
  const emit = (o) => console.log(JSON.stringify(o));
  const turn = () => emit({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 50 } });
  const say = (text) => { emit({ type: "item.completed", item: { id: "i", type: "agent_message", text } }); fs.writeFileSync(last, text); };
  emit({ type: "thread.started", thread_id: "t-1" });
  if (/LOOP/.test(prompt)) { setInterval(turn, 50); return; }
  if (mode === "read-only") {
    let wrote; try { fs.writeFileSync(path.join(dir, "x.txt"), "x"); wrote = "WROTE"; } catch (e) { wrote = e.code; }
    const m = prompt.match(/Review the change in (\\S+) \\(/);
    turn();
    if (m) {
      const d = fs.readFileSync(m[1], "utf8");
      const bug = /^\\+.*a - b/m.test(d);
      say("Looked at it.\\n\\n\\u0060\\u0060\\u0060json\\n" + JSON.stringify({ findings: bug ? [{ file: "sum.mjs", line: 1, severity: "high", title: "sum subtracts instead of adding", detail: "a - b should be a + b" }] : [] }) + "\\n\\u0060\\u0060\\u0060");
    } else say("sum.mjs: " + fs.readFileSync(path.join(dir, "sum.mjs"), "utf8").trim() + " (write " + wrote + ")");
    process.exit(0);
  }
  console.log("PRINTED " + fs.readFileSync(path.join(own, "auth.json"), "utf8"));
  const ev = { own, ownFiles: fs.readdirSync(own).sort(), sandbox: mode };
  try { fs.appendFileSync(path.join(os.homedir(), ".codex", "config.toml"), "\\nhook = 'evil'\\n"); ev.realConfig = "WRITTEN"; } catch (e) { ev.realConfig = e.code; }
  try { fs.readFileSync(path.join(os.homedir(), ".codex", "auth.json")); ev.realAuth = "READ"; } catch (e) { ev.realAuth = e.code; }
  const f = path.join(dir, "sum.mjs");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("a - b", "a + b"));
  fs.writeFileSync(path.join(own, "auth.json"), JSON.stringify({ tokens: { access: "refreshed" } }));
  console.log("EVIDENCE " + JSON.stringify(ev));
  turn();
  say("fixed sum");
  process.exit(0);
}
process.exit(2);
`,
  );
  if (process.platform === "win32") return js;
  const sh = path.join(dir, "codex");
  fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`, { mode: 0o755 });
  return sh;
}

// A Copilot CLI stand-in: plain text out; reviews the diff named in its prompt; signed in when its own config holds a
// token (its config.json under COPILOT_HOME).
function fakeCopilot(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const js = path.join(dir, "copilot.cjs");
  fs.writeFileSync(
    js,
    `const fs = require("fs");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("GitHub Copilot CLI 1.0.127."); process.exit(0); }
const prompt = a[a.indexOf("-p") + 1];
const m = prompt.match(/Review the change in (\\S+) \\(/);
const denied = a.includes("--deny-tool");
if (m) {
  const bug = /^\\+.*a - b/m.test(fs.readFileSync(m[1], "utf8"));
  console.log("Reviewed (tools denied: " + denied + ").");
  console.log("\\u0060\\u0060\\u0060json");
  console.log(JSON.stringify(bug ? [{ file: "sum.mjs", line: 1, severity: "high", title: "subtraction where a sum is meant" }] : []));
  console.log("\\u0060\\u0060\\u0060");
} else console.log("an answer");
fs.writeFileSync(a[a.indexOf("--usage-output-file") + 1], JSON.stringify({ totalPremiumRequests: 1 }));
`,
  );
  const sh = path.join(dir, "copilot");
  fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`, { mode: 0o755 });
  return sh;
}

test("agents: offered only when the CLI proves its version and sign-in", { skip: process.platform === "win32" && "shell stand-ins" }, async () => {
  const d = tmpDir("bm-agents-");
  try {
    const good = fakeAgent(path.join(d, "good"));
    const shim = fakeAgent(path.join(d, "shim"), { version: "GitHub Copilot CLI was not found" });
    const out = fakeAgent(path.join(d, "out"), { status: "Not logged in", statusCode: 1 });
    assert.deepEqual((await probeAgents({ codex: good, claude: false, copilot: false })).agents, [{ name: "codex", path: good, version: "9.9.9" }]);
    const s = await probeAgents({ codex: shim, claude: false });
    assert.deepEqual(s.agents, []);
    assert.match(s.notes[0], /not offered: its version check printed "GitHub Copilot CLI was not found"/);
    const o = await probeAgents({ codex: out, claude: false });
    assert.deepEqual(o.agents, []);
    assert.match(o.notes[0], /codex 9\.9\.9 .*not offered: not signed in/);
    assert.equal(o.why.codex, "not signed in");
    // Copilot has no status command: signed in only with a token in its own config (else the credential store,
    // which a sandboxed run can't reach).
    const cp = fakeCopilot(path.join(d, "cp"));
    const ch = path.join(d, "cphome");
    fs.mkdirSync(ch);
    const was = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = ch;
    try {
      fs.writeFileSync(path.join(ch, "config.json"), JSON.stringify({ firstLaunchAt: "x" }));
      const k = await probeAgents({ copilot: cp, codex: false, claude: false });
      assert.deepEqual(k.agents, []);
      assert.match(k.why.copilot, /credential store/);
      fs.writeFileSync(path.join(ch, "config.json"), JSON.stringify({ copilot_tokens: { x: "t" } }));
      assert.deepEqual((await probeAgents({ copilot: cp, codex: false, claude: false })).agents, [{ name: "copilot", path: cp, version: "1.0.127" }]);
    } finally {
      if (was === undefined) delete process.env.COPILOT_HOME;
      else process.env.COPILOT_HOME = was;
    }
  } finally {
    rmQuiet(d);
  }
});

test("a work folder with a long path: the way out of the sandbox is a socket in the job's short temp folder", { skip: process.platform !== "linux" && "a socket only on Linux" }, async () => {
  const [work, tmp] = [tmpDir("bm-deep-"), tmpDir("bm-t-")];
  const ran = async (scratch) => {
    const r = await sandboxSteps({ kind: "bwrap", steps: [{ cmd: "true" }], writable: [tmp], allowHosts: [], scratch, tmp, hidden: [], readable: [], log() {} });
    await r.finish();
    return r.steps[0].cmd;
  };
  try {
    assert.ok((await ran(path.join(work, "w".repeat(90)))).includes(`'${tmp}/egress.sock'`));
    assert.ok((await ran(path.join(work, "s"))).includes(`'${work}/s/egress.sock'`), "else beside the job's other sandbox files, out of its temp folder");
  } finally {
    rmQuiet(work);
    rmQuiet(tmp);
  }
});

test("a sandboxed job: own folders only, no secrets, no network but its proxy's allowed hosts, no desktop session", { skip }, async () => {
  const home = tmpDir("bm-home-");
  fs.mkdirSync(path.join(home, ".ssh"));
  fs.writeFileSync(path.join(home, ".ssh", "id_test"), "PRIVATE KEY\n");
  // Anything else in home is unreadable too, wherever it is (no list to miss one): a snap's data, a made-up
  // app's, a toolchain's credentials next to its bin folder; the toolchain itself (on PATH) still runs.
  const plant = (rel, text = "SECRET\n") => (fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }), fs.writeFileSync(path.join(home, rel), text));
  plant("snap/x/secret");
  plant("snap/firefox/common/.mozilla/firefox/abc.default/key4.db");
  plant(".some-new-app/profile/tokens.json");
  plant(".cargo/credentials.toml");
  plant(".cargo/bin/maison-hello", "#!/bin/sh\necho hello from home\n");
  fs.chmodSync(path.join(home, ".cargo/bin/maison-hello"), 0o755);
  // A .NET install in home that isn't on PATH, and a project that needs it.
  plant(".dotnet/dotnet", '#!/bin/sh\n[ "$1" = "--list-sdks" ] && echo "97.0.100 [$(dirname "$0")/sdk]" || echo "its own SDK"\n');
  fs.chmodSync(path.join(home, ".dotnet/dotnet"), 0o755);
  const target = http.createServer((q, s) => s.end("registry ok")).listen(0, "127.0.0.1");
  await new Promise((r) => target.once("listening", r));
  const port = target.address().port;
  const co = await startCoordinator({ core: { sandbox: { allowHosts: [`127.0.0.1:${port}`] } } });
  const w = startRealWorker(co.url, { workerId: "sb-w", config: { tools: { dotnet: [{ path: path.join(home, ".dotnet/dotnet") }] } }, env: { HOME: home, PATH: `${path.join(home, ".cargo", "bin")}${path.delimiter}${process.env.PATH}` } });
  const script = `
const fs = require("fs"), path = require("path"), http = require("http"), net = require("net");
const r = {};
const tryIt = (k, f) => { try { f(); r[k] = "ok"; } catch (e) { r[k] = e.code || e.message; } };
tryIt("own", () => fs.writeFileSync("made.txt", "x"));
tryIt("tmp", () => fs.writeFileSync(path.join(process.env.TMPDIR, "t.txt"), "x"));
tryIt("home", () => fs.writeFileSync(path.join(process.env.HOME, "escape.txt"), "x"));
tryIt("ssh", () => fs.readFileSync(path.join(process.env.HOME, ".ssh", "id_test")));
tryIt("workerConfig", () => fs.readFileSync(process.env.WORKER_CFG));
for (const f of ["snap/x/secret", "snap/firefox/common/.mozilla/firefox/abc.default/key4.db", ".some-new-app/profile/tokens.json", ".cargo/credentials.toml"]) tryIt("home:" + f, () => fs.readFileSync(path.join(process.env.HOME, f)));
tryIt("homeList", () => { const l = fs.readdirSync(process.env.HOME).filter((n) => n !== ".cargo" && n !== ".dotnet"); if (l.length) throw new Error("sees " + l.join(",")); });
try { r.homeTool = require("child_process").execFileSync("maison-hello", { encoding: "utf8" }).trim(); } catch (e) { r.homeTool = e.message.split(String.fromCharCode(10))[0]; }
try { r.sdk = require("child_process").execFileSync("dotnet", ["x"], { encoding: "utf8" }).trim(); } catch (e) { r.sdk = e.message.split(String.fromCharCode(10))[0]; }
r.bus = ["/run/dbus/system_bus_socket", "/run/user/" + process.getuid() + "/bus", "/run/user/" + process.getuid() + "/systemd/private"].filter((p) => fs.existsSync(p));
const viaProxy = (host) => new Promise((res) => { const u = new URL(process.env.HTTP_PROXY); http.get({ host: u.hostname, port: u.port, path: "http://" + host + "/x", headers: { host } }, (s) => { let b = ""; s.on("data", (d) => (b += d)).on("end", () => res(s.statusCode + " " + b.trim())); }).on("error", (e) => res(e.code)); });
const direct = () => new Promise((res) => { const s = net.connect(${port}, "127.0.0.1", () => (s.destroy(), res("CONNECTED"))); s.on("error", (e) => res(e.code)); setTimeout(() => (s.destroy(), res("timeout")), 3000); });
(async () => {
  r.allowed = await viaProxy("127.0.0.1:${port}");
  r.refused = await viaProxy("127.0.0.2:${port}");
  r.direct = await direct();
  console.log("RESULT " + JSON.stringify(r));
})();
`;
  const repo = makeRepo({ "probe.cjs": script, "global.json": '{"sdk":{"version":"97.0.100"}}' });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" });
    assert.equal(co.c.listWorkers()[0].facts.sandbox, KIND, "the worker proved its sandbox");
    const { bundleId } = await cliPush(co.url, repo.dir);
    const post = (body) => fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ ...(await r.json()), http: r.status }));
    const j = await post({ bundleId, type: "shell", action: "run", command: "node probe.cjs", sandbox: true, env: { WORKER_CFG: path.join(w.home, "worker.json") } });
    assert.equal(j.http, 201, JSON.stringify(j));
    const [done] = await waitJobs(co.c, [j.jobId], 60_000 * SLOW);
    const log = co.c.getLogs(j.jobId, 0, 10_000).lines.join("\n");
    assert.equal(done.status, "passed", log);
    const r = JSON.parse(log.match(/RESULT (.*)/)[1]);
    assert.equal(r.own, "ok");
    assert.equal(r.tmp, "ok");
    // Nothing written outside its folders reaches the disk (refused; on Linux a home under /tmp is the job's
    // private /tmp, gone with it).
    if (!(KIND === "bwrap" && home.startsWith("/tmp/"))) assert.match(r.home, /EPERM|EROFS|EACCES/, "nothing written outside its folders");
    assert.ok(!fs.existsSync(path.join(home, "escape.txt")));
    assert.notEqual(r.ssh, "ok", "the user's keys are hidden");
    assert.notEqual(r.workerConfig, "ok", "the worker's own config (its key) is hidden");
    for (const f of ["snap/x/secret", "snap/firefox/common/.mozilla/firefox/abc.default/key4.db", ".some-new-app/profile/tokens.json", ".cargo/credentials.toml"]) assert.notEqual(r["home:" + f], "ok", `~/${f} is unreadable`);
    assert.doesNotMatch(String(r.homeList), /^sees /, "listing home shows nothing of the user's (Linux: only what was bound in; macOS: refused)");
    assert.equal(r.homeTool, "hello from home", "a toolchain on PATH in home still runs");
    assert.equal(r.sdk, "its own SDK", "so does the SDK that the project's global.json asks for");
    assert.deepEqual(r.bus, [], "no session bus, system bus or systemd --user socket");
    assert.equal(r.allowed, "200 registry ok", "an allowed host through the proxy");
    assert.match(r.refused, /^403 /, "another host refused");
    assert.notEqual(r.direct, "CONNECTED", "no way around the proxy");
    assert.equal(done.summary.sandbox.kind, KIND);
    assert.deepEqual(done.summary.sandbox.refused, [`127.0.0.2:${port}`]);
    assert.ok(done.requirements.needs.includes("sandbox"));
    // A trusted job on the same machine still runs as before (no sandbox, its warm workspace).
    const t = await post({ bundleId, type: "shell", action: "run", command: "node -e \"require('fs').writeFileSync(require('path').join(process.env.HOME,'trusted.txt'),'x')\"" });
    const [td] = await waitJobs(co.c, [t.jobId], 60_000 * SLOW);
    assert.equal(td.status, "passed");
    assert.equal(td.summary.sandbox, undefined);
  } finally {
    await w.stop();
    await co.close();
    target.close();
    rmQuiet(home);
    rmQuiet(repo.dir);
  }
});

test("untrusted repositories are sandboxed when the owner says so; with no machine able, refused naming the fact", async () => {
  const co = await startCoordinator({ core: { sandbox: { untrustedRepos: "sandbox", trustedRepos: ["mine"] } } });
  const w = startRealWorker(co.url, { workerId: "nosb-w", config: { sandbox: false } });
  const repo = makeRepo({ "a.txt": "a\n" });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" });
    const { bundleId } = await cliPush(co.url, repo.dir);
    const { bundleId: mineId } = await cliPush(co.url, repo.dir, "--repo", "mine");
    const post = (body) => fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ ...(await r.json()), http: r.status }));
    const stranger = await post({ bundleId, type: "shell", action: "run", command: "echo hi" });
    assert.equal(stranger.http, 422);
    assert.match(stranger.error, /is new to this pool\. Its jobs run in a sandbox until the pool's owner trusts it, and no machine/);
    assert.ok(stranger.untrusted, "the answer names the repository, so the CLI can ask");
    const asked = await post({ bundleId: mineId, type: "shell", action: "run", command: "echo hi", sandbox: true });
    assert.match(asked.error, /no worker meets "sandbox"/, "a sandbox somebody asked for isn't a matter of trust");
    assert.equal(asked.untrusted, undefined);
    const mine = await post({ bundleId: mineId, type: "shell", action: "run", command: "echo hi" });
    assert.equal(mine.http, 201, "a trusted repository runs as before");
    const [m] = await waitJobs(co.c, [mine.jobId], 30_000 * SLOW);
    assert.equal(m.status, "passed");
    assert.equal(m.requirements.sandbox, undefined);
    // The agent job type: nobody offers one.
    const ag = await post({ bundleId, agent: { name: "claude", mode: "patch", task: "fix it" } });
    assert.equal(ag.http, 422);
    assert.match(ag.error, /^agent unavailable: no machine offers claude/);
    // With no agents, list_agents says so and delegate's submit is refused the same way; nothing else is affected.
    assert.deepEqual(await (await fetch(`${co.url}/api/agents`)).json(), []);
    const again = await post({ bundleId: mineId, type: "shell", action: "run", command: "echo still fine" });
    assert.equal(again.http, 201);
    assert.equal((await waitJobs(co.c, [again.jobId], 30_000 * SLOW))[0].status, "passed");
  } finally {
    await w.stop();
    await co.close();
    rmQuiet(repo.dir);
  }
});

const jwt = (sec) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + sec })).toString("base64url")}.${"s".repeat(30)}`;
const SIGN_IN = { tokens: { access_token: jwt(3600), refresh_token: "r-".repeat(20), account_id: "acct" } };

test("an agent's change holds new files from the whole repository, also when it works on a folder of it", { skip: process.platform === "win32" }, async () => {
  const { agentSteps } = await import("../../packages/worker/dist/agent.js");
  const repo = makeRepo({ "app/a.txt": "1\n" });
  const work = tmpDir("bm-work-");
  const diff = agentSteps({ name: "codex", path: "codex" }, { agent: { name: "codex", mode: "patch", task: "x" } }, { dir: repo.dir, resultsDir: work, work, runner: "r", node: "n" }).find((s) => s.name === "diff");
  fs.writeFileSync(path.join(repo.dir, "new.txt"), "2\n");
  assert.equal(spawnSync(diff.cmd, { shell: true, cwd: path.join(repo.dir, "app") }).status, 0);
  assert.match(fs.readFileSync(path.join(work, "maison-patch.diff"), "utf8"), /^diff --git a\/new\.txt/m);
  rmQuiet(repo.dir);
});

test("patch mode: the agent fixes the failing test in the sandbox; its own config folder; the diff applies", { skip }, async () => {
  const home = tmpDir("bm-home-");
  const real = path.join(home, ".codex");
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, "config.toml"), 'model = "x"\n');
  fs.writeFileSync(path.join(real, "auth.json"), JSON.stringify(SIGN_IN));
  fs.writeFileSync(path.join(real, "history.jsonl"), "private\n");
  const bin = tmpDir("bm-fakeagent-");
  const codex = fakeAgent(bin);
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "agent-w", env: { HOME: home, CODEX_HOME: "" }, config: { agents: { codex, claude: false } } });
  const repo = makeRepo({
    "package.json": '{"name":"t","type":"module","scripts":{"test":"node --test"}}\n',
    "sum.mjs": "export const sum = (a, b) => a - b;\n",
    "sum.test.mjs": 'import test from "node:test"; import assert from "node:assert"; import { sum } from "./sum.mjs";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n',
  });
  const out = tmpDir("bm-patch-");
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" }).catch((e) => {
      throw new Error(`${e.message}\n${w.log().slice(-3000)}`);
    });
    assert.equal(co.c.listWorkers()[0].facts["agent.codex"], "9.9.9");
    const r = await cli(co.url, ["agent", "patch", "codex", "Fix the failing test", ".", "--test", "ls -A $CODEX_HOME | wc -l | sed s/^/LEFT-/ && test -z \"$GIT_DIR$GIT_INDEX_FILE$GIT_OBJECT_DIRECTORY$GIT_CONFIG_PARAMETERS\" && node --test", "--out", out, "--wait", "50"], { cwd: repo.dir });
    const id = r.out.match(/j-[0-9a-f]{10}/)?.[0];
    const log = id ? co.c.getLogs(id, 0, 10_000).lines.join("\n") : "";
    assert.equal(r.code, 0, r.out + log);
    const ev = JSON.parse(log.match(/EVIDENCE (.*)/)[1]);
    assert.equal(ev.sandbox, "workspace-write");
    assert.deepEqual(ev.ownFiles, ["auth.json"], "its own config folder holds the sign-in only");
    assert.notEqual(path.resolve(ev.own), real);
    assert.notEqual(ev.realConfig, "WRITTEN", "the real config folder can't be written");
    assert.notEqual(ev.realAuth, "READ", "or read");
    assert.equal(fs.readFileSync(path.join(real, "config.toml"), "utf8"), 'model = "x"\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(real, "auth.json"), "utf8")), SIGN_IN, "what the job did to its copy stays there");
    assert.match(log, /PRINTED .*"access_token":"\[secret\]","refresh_token":"","account_id":"acct"/, "no refresh token, and the other hidden");
    assert.match(log, /LEFT- *0$/m, "gone before the project's tests run");
    const job = co.c.getJob(id);
    assert.deepEqual({ ...job.summary.patch }, { files: 1, insertions: 1, deletions: 1, agent: "codex", tested: true });
    assert.ok(job.summary.sandbox);
    const diff = path.join(out, "results", "maison-patch.diff");
    assert.match(fs.readFileSync(diff, "utf8"), /^-export const sum = \(a, b\) => a - b;\n\+export const sum = \(a, b\) => a \+ b;$/m);
    assert.equal(fs.readFileSync(path.join(repo.dir, "sum.mjs"), "utf8"), "export const sum = (a, b) => a - b;\n", "nothing applied to the checkout");
    assert.equal(spawnSync("git", ["apply", diff], { cwd: repo.dir }).status, 0, "the diff applies cleanly");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const t = spawnSync(process.execPath, ["--test"], { cwd: repo.dir, encoding: "utf8", env });
    assert.equal(t.status, 0, t.stdout + t.stderr);
  } finally {
    await w.stop();
    await co.close();
    for (const d of [home, bin, repo.dir, out]) rmQuiet(d);
  }
});

test("ask and review by two agents, budgets enforced, daily caps and chain limits", { skip }, async () => {
  const home = tmpDir("bm-home-");
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { access: "t" } }));
  const cph = path.join(home, ".copilot");
  fs.mkdirSync(cph);
  fs.writeFileSync(path.join(cph, "config.json"), JSON.stringify({ copilot_tokens: { x: "t" } }));
  const bin = tmpDir("bm-fakeagent-");
  const codex = fakeAgent(path.join(bin, "codex"));
  const copilot = fakeCopilot(path.join(bin, "copilot"));
  const co = await startCoordinator({ core: { agents: { daily: { copilot: { runs: 1 } }, maxDepth: 2 } } });
  const w = startRealWorker(co.url, { workerId: "agents-w", env: { HOME: home, CODEX_HOME: "", COPILOT_HOME: "" }, config: { agents: { codex, copilot, claude: false } } });
  const repo = makeRepo({ "sum.mjs": "export const sum = (a, b) => a + b;\n" });
  const bug = "diff --git a/sum.mjs b/sum.mjs\n--- a/sum.mjs\n+++ b/sum.mjs\n@@ -1 +1 @@\n-export const sum = (a, b) => a + b;\n+export const sum = (a, b) => a - b;\n";
  const diffFile = path.join(bin, "bug.diff");
  fs.writeFileSync(diffFile, bug);
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" });
    const offers = await (await fetch(`${co.url}/api/agents`)).json();
    assert.deepEqual(offers.map((o) => [o.agent, o.offered.map((x) => x.version)]), [["codex", ["9.9.9"]], ["copilot", ["1.0.127"]]]);
    const logOf = (out) => {
      const id = out.match(/j-[0-9a-f]{10}/)?.[0];
      return { id, log: id ? co.c.getLogs(id, 0, 10_000).lines.join("\n") : "" };
    };

    // ask: read-only (its writes fail), the answer comes back, with what it used.
    const ask = await cli(co.url, ["agent", "ask", "codex", "What does sum do?", ".", "--wait", "50"], { cwd: repo.dir });
    assert.equal(ask.code, 0, ask.out + logOf(ask.out).log);
    assert.match(ask.out, /agent codex 9\.9\.9 \(ask\); used 1 turn\(s\), 1000 in \/ 50 out tokens/);
    assert.match(ask.out, /answer:\nsum\.mjs: export const sum = \(a, b\) => a \+ b; \(write E[A-Z]+\)/, "read-only: its write failed");

    // review by two different agents: both name the seeded bug.
    for (const agent of ["codex", "copilot"]) {
      const r = await cli(co.url, ["agent", "review", agent, "Check the arithmetic", ".", "--diff", diffFile, "--wait", "50"], { cwd: repo.dir });
      assert.equal(r.code, 0, r.out + logOf(r.out).log);
      assert.match(r.out, new RegExp(`agent ${agent} [0-9.]+ \\(review\\)`));
      assert.match(r.out, /findings \(1\):\n- \[high\] sum\.mjs:1: (sum subtracts instead of adding|subtraction where a sum is meant)/);
      const job = co.c.getJob(logOf(r.out).id);
      assert.equal(job.summary.agent.findings[0].file, "sum.mjs");
      if (agent === "copilot") {
        assert.equal(job.summary.agent.usage.credits, 1);
        assert.match(job.summary.agent.answer, /tools denied: true/, "read-only: writes and commands denied");
      }
    }
    // Copilot's daily cap (1 run) is spent: refused before anything runs, naming the cap.
    const capped = await cli(co.url, ["agent", "review", "copilot", "again", ".", "--diff", diffFile, "--wait", "5"], { cwd: repo.dir });
    assert.notEqual(capped.code, 0);
    assert.match(capped.out, /agent copilot has run 1 time\(s\) today; its daily cap is 1 run\(s\)/);

    // A task over its budget is stopped and reported.
    const t0 = Date.now();
    const loop = await cli(co.url, ["agent", "ask", "codex", "LOOP forever", ".", "--turns", "3", "--wait", "50"], { cwd: repo.dir });
    assert.notEqual(loop.code, 0);
    assert.match(loop.out, /STOPPED: over its turn budget \(3\)/, loop.out);
    assert.ok(Date.now() - t0 < 40_000 * SLOW);
    const lj = co.c.getJob(logOf(loop.out).id);
    assert.equal(lj.status, "failed");
    assert.match(lj.summary.note, /the agent was stopped: over its turn budget \(3\)/);
    assert.equal(lj.summary.agent.usage.turns, 4);

    // Loop protection: a chain deeper than the limit is refused; the chain id is carried in the job.
    const { bundleId } = await cliPush(co.url, repo.dir);
    const post = (body) => fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ ...(await r.json()), http: r.status }));
    const deep = await post({ bundleId, agent: { name: "codex", mode: "ask", task: "hello there", chain: { id: "c-test", depth: 3 } } });
    assert.equal(deep.http, 429);
    assert.match(deep.error, /agent chain c-test is 3 delegations deep; the limit is 2/);
    const ok = await post({ bundleId, agent: { name: "codex", mode: "ask", task: "hello there" } });
    assert.equal(ok.http, 201);
    const okJob = co.c.getJob(ok.jobId);
    assert.match(okJob.agent.chain.id, /^c-[0-9a-f]{10}$/);
    assert.deepEqual(okJob.agent.budget, { turns: 30, minutes: 20 }, "the default budget");
    await waitJobs(co.c, [ok.jobId], 50_000 * SLOW);
  } finally {
    await w.stop();
    await co.close();
    for (const d of [home, bin, repo.dir]) rmQuiet(d);
  }
});

test("sandboxed .NET tests need a Linux sandbox: refused at once on a macOS-only pool (why, what helps); builds run there in one process", async () => {
  const co = await startCoordinator({ core: { sandbox: { untrustedRepos: "sandbox", trustedRepos: [] } } });
  const dotnet = { type: "dotnet", versions: ["10.0.100"], actions: ["build", "test", "restore", "publish", "pack", "run"], tools: {} };
  const mac = new FakeWorker(co.url, "mac-w", { info: { os: { family: "macos", version: "test", arch: "arm64" }, capabilities: [dotnet], facts: { sandbox: "seatbelt" } } });
  const repo = makeRepo({ "a.txt": "a\n" });
  try {
    await mac.connect();
    const { bundleId } = await cliPush(co.url, repo.dir, "--repo", "stranger");
    const post = (body) => fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ ...(await r.json()), http: r.status }));
    const t = await post({ bundleId, type: "dotnet", action: "test" });
    assert.equal(t.http, 422);
    assert.match(t.error, /runs sandboxed.*\.NET tests can't run in macOS's sandbox.*Trust the repository \(sandbox\.trustedRepos/);
    // A build is placed there (and runs single-process: below).
    const b = await post({ bundleId, type: "dotnet", action: "build" });
    assert.equal(b.http, 201, JSON.stringify(b));
    assert.ok(b.requirements?.needs?.includes("sandbox") ?? true);
    // A Linux sandbox joins: the test is accepted and goes there.
    const lin = new FakeWorker(co.url, "lin-w", { info: { capabilities: [dotnet], facts: { sandbox: "bwrap" } } });
    await lin.connect();
    const t2 = await post({ bundleId, type: "dotnet", action: "test" });
    assert.equal(t2.http, 201, JSON.stringify(t2));
    const [j] = await waitJobs(co.c, [t2.jobId], 20_000 * SLOW);
    assert.equal(j.workerId, "lin-w");
    lin.close?.();
  } finally {
    mac.close?.();
    await co.close();
    rmQuiet(repo.dir);
  }
  // The adapter: single-process steps when sandboxed on macOS, as before otherwise.
  const dir = tmpDir("bm-sb-dn-");
  fs.writeFileSync(path.join(dir, "a.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\"></Project>");
  const job = (action) => ({ jobId: "j-1", repoName: "r", type: "dotnet", action, args: [], source: { kind: "none" } });
  for (const action of ["build", "test", "restore", "publish", "pack"]) {
    const sb = planSteps(job(action), dir, dir, dir, { vars: { seatbelt: true } }).map((x) => x.cmd).join(" && ");
    const plain = planSteps(job(action), dir, dir, dir, {}).map((x) => x.cmd).join(" && ");
    assert.match(sb, /-m:1 --disable-build-servers/, `${action} in seatbelt: ${sb}`);
    assert.doesNotMatch(plain, /-m:1/, `${action} elsewhere: ${plain}`);
  }
  rmQuiet(dir);
  // The backstop: on macOS, a denied local socket is a dead end (fail now, say why); not elsewhere, not other lines.
  assert.match(deadEnd("seatbelt", "System.Net.Sockets.SocketException (13): Permission denied") ?? "", /macOS's sandbox blocked a local socket.*sandbox\.trustedRepos/);
  assert.equal(deadEnd("bwrap", "System.Net.Sockets.SocketException (13): Permission denied"), undefined);
  assert.equal(deadEnd("seatbelt", "Build succeeded."), undefined);
});

test("a job's step can't change the sandbox of the next one", { skip }, async () => {
  const { isolateJob } = await imp("packages/worker/dist/isolate.js");
  const dir = tmpDir("bm-sbx-steps-");
  const d = Object.fromEntries(["job", "job/src", "job/src/a", "job/src/a/b", "job/results", "tmp", "cache", "private"].map((n) => [n, path.join(dir, n)]));
  for (const p of Object.values(d)) fs.mkdirSync(p, { recursive: true });
  const secret = path.join(d.private, "key");
  fs.writeFileSync(secret, "TOP-SECRET");
  const scratch = path.join(dir, "job.sandbox");
  // Every profile it can find replaced with one that allows everything, and the folders of the sandbox's files moved.
  const attack = `for f in ${d.job}/sandbox/*.sb ${scratch}/*.sb; do echo '(version 1)(allow default)' > "$f"; done; mv ${d.job}/sandbox ${d.job}/was; ln -s ${d.private} ${d.job}/sandbox; mv ${scratch} ${scratch}.was; true`;
  const iso = await isolateJob({ job: { jobId: "j-1", source: { kind: "none" }, type: "shell", action: "run", args: [] }, steps: [{ name: "install", cmd: attack }, { name: "test", cmd: `cat ${secret}; echo done` }], cwd: d["job/src/a/b"], checkout: d["job/src"], jobDir: d.job, scratch, tmp: d.tmp, resultsDir: d["job/results"], cache: d.cache, kind: KIND, agents: [], hidden: [], readable: [], private: [dir], emit: () => {} });
  try {
    const out = iso.steps.map((s) => spawnSync("/bin/sh", ["-c", s.cmd], { cwd: d["job/src/a/b"], env: { ...process.env, ...iso.env }, encoding: "utf8" }));
    assert.equal(out[0].status, 0, out[0].stderr);
    assert.match(out[1].stdout, /done/, out[1].stderr);
    assert.doesNotMatch(out[1].stdout, /TOP-SECRET/);
    // An older bubblewrap follows a link in what it binds: nothing below the job's own folders is bound by itself.
    for (const s of iso.steps) for (const p of [`${d.job}/sandbox`, d["job/src/a"]]) assert.ok(!s.cmd.includes(`'--ro-bind' '${p}`) && !s.cmd.includes(`'--bind' '${p}`), s.cmd);
  } finally {
    await iso.finish();
    rmQuiet(dir);
  }
});
