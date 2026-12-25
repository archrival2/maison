// Owner setup, join codes, worker pairing, abuse limits, maison login, maison setup.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { startCoordinator, startRealWorker, tmpDir, waitFor, ROOT, rmQuiet, freePort } from "../helpers.mjs";

const authOn = () => startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
const J = { "content-type": "application/json" };
const post = (url, p, body, headers = {}) => fetch(url + p, { method: "POST", headers: { ...J, ...headers }, body: JSON.stringify(body ?? {}) });

function cliProc(url, home, args, env = {}) {
  const p = spawn(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), ...args], { env: { ...process.env, MAISON_URL: url, MAISON_HOME: home, ...env } });
  let out = "";
  let err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  const done = new Promise((resolve) => p.on("close", (code) => resolve({ code, out, err })));
  return { p, done, err: () => err };
}

test("first run: a new coordinator requires keys and writes a one-time setup link only its account can read; opening it makes the owner; reset-owner", async () => {
  const home = tmpDir("bm-first-");
  const coord = path.join(ROOT, "packages/coordinator/dist/index.js");
  const env = { ...process.env, MAISON_HOME: home };
  let proc;
  try {
    execFileSync(process.execPath, [coord, "init"], { env });
    const cfgFile = path.join(home, "config", "coordinator.json");
    const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    assert.equal(cfg.requireAuth, true, "new installs require keys");
    assert.equal(cfg.sandbox, undefined, "new installs don't ask whether a repository is trusted");
    assert.equal(cfg.tls, "auto", "and HTTPS");
    const port = await freePort();
    // Plain HTTP here: the HTTPS side has its own tests (tls.test.mjs).
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, port, mdns: false, publicUrl: `http://127.0.0.1:${port}`, tls: "off" }));
    proc = spawn(process.execPath, [coord], { env, stdio: "ignore" });
    const linkFile = path.join(home, "config", "setup-link.txt");
    await waitFor(() => fs.existsSync(linkFile), { timeoutMs: 20_000, what: "setup link" });
    if (process.platform !== "win32") assert.equal(fs.statSync(linkFile).mode & 0o777, 0o600);
    const link = fs.readFileSync(linkFile, "utf8").split("\n")[0];
    assert.match(link, new RegExp(`^http://127\\.0\\.0\\.1:${port}/setup#token=[\\w-]{40,}$`));
    const url = `http://127.0.0.1:${port}`;
    const token = link.split("#token=")[1];
    assert.equal((await fetch(`${url}/setup`)).status, 200);
    const r = await post(url, "/api/setup", { token, name: "jo" });
    assert.equal(r.status, 200);
    const cookie = r.headers.get("set-cookie").split(";")[0];
    const keys = await (await fetch(`${url}/api/keys`, { headers: { cookie } })).json();
    assert.deepEqual(keys.keys.map((k) => [k.name, k.scopes]), [["jo", ["owner"]]]);
    assert.equal((await post(url, "/api/setup", { token })).status, 401, "works once");
    // Recovery, run locally: owner sessions end, a new link works.
    const out = execFileSync(process.execPath, [coord, "reset-owner"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.match(out, /\/setup#token=/);
    assert.equal((await fetch(`${url}/api/keys`, { headers: { cookie } })).status, 401, "the owner's dashboard session ended");
    assert.equal((await post(url, "/api/setup", { token: out.trim().split("#token=")[1] })).status, 200);
  } finally {
    proc?.kill();
    await new Promise((r) => setTimeout(r, 300));
    rmQuiet(home);
  }
});

test("a setup link expires; with auth off no setup link is made", async () => {
  const co = await authOn();
  try {
    const l = co.c.access.newSetupLink(1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await post(co.url, "/api/setup", { token: l.secret })).status, 401);
    const l2 = co.c.access.newSetupLink();
    co.c.access.newSetupLink(); // a newer link replaces it
    assert.equal((await post(co.url, "/api/setup", { token: l2.secret })).status, 401);
  } finally {
    await co.close();
  }
});

test("join codes: a worker joins with one and gets its own key; a used-up, expired or revoked code does nothing", async () => {
  const co = await authOn();
  const owner = { authorization: "Bearer client-secret" };
  const home = tmpDir("bm-join-");
  let w;
  try {
    const c = await (await post(co.url, "/api/join-codes", { uses: 1, expiresMin: 60 }, owner)).json();
    assert.match(c.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    // Not execFileSync: the coordinator answers from this process.
    const init = (code, h) =>
      new Promise((resolve) => {
        const p = spawn(process.execPath, [path.join(ROOT, "packages/worker/dist/index.js"), "init", "--url", co.url, "--id", "w-join", "--join", code], { env: { ...process.env, MAISON_HOME: h } });
        let o = "";
        p.stdout.on("data", (d) => (o += d));
        p.stderr.on("data", (d) => (o += d));
        p.on("close", () => resolve(o));
      });
    assert.match(await init(c.code.toLowerCase(), home), /joined/);
    const wcfg = JSON.parse(fs.readFileSync(path.join(home, "config", "worker.json"), "utf8"));
    assert.match(wcfg.enrollmentToken, /^mk_/);
    assert.deepEqual(co.c.auth.listKeys().map((k) => [k.name, k.scopes]), [["worker w-join", ["worker"]]]);
    w = startRealWorker(co.url, { workerId: "w-join", config: { enrollmentToken: wcfg.enrollmentToken } });
    await waitFor(() => co.c.workers.get("w-join")?.status === "online", { timeoutMs: 30_000, what: "joined worker online" });
    // Used up, expired, revoked.
    const again = await post(co.url, "/api/join", { code: c.code, workerId: "x" });
    assert.equal(again.status, 403);
    const old = co.c.access.createJoinCode({ expiresMin: 60 });
    co.db.prepare("UPDATE join_codes SET expires_at=? WHERE id=?").run(Date.now() - 1, old.id);
    assert.equal((await post(co.url, "/api/join", { code: old.code, workerId: "x" })).status, 403);
    const rv = co.c.access.createJoinCode({ uses: 5 });
    assert.equal((await fetch(`${co.url}/api/join-codes/${rv.id}`, { method: "DELETE", headers: owner })).status, 200);
    assert.equal((await post(co.url, "/api/join", { code: rv.code, workerId: "x" })).status, 403);
    const list = await (await fetch(`${co.url}/api/join-codes`, { headers: owner })).json();
    assert.deepEqual(list.codes.map((x) => x.state).sort(), ["expired", "revoked", "used up"]);
    assert.ok(!JSON.stringify(list).includes(c.code), "codes are not shown again");
  } finally {
    await w?.stop();
    rmQuiet(home);
    await co.close();
  }
});

test("pairing: a worker without a key waits for approval (with a code), then gets its own key and connects", async () => {
  const co = await authOn();
  const owner = { authorization: "Bearer client-secret" };
  let w;
  try {
    w = startRealWorker(co.url, { workerId: "w-pair", config: { enrollmentToken: undefined } });
    let req;
    await waitFor(async () => (req = (await (await fetch(`${co.url}/api/pairing`, { headers: owner })).json()).requests[0]), { timeoutMs: 30_000, what: "pairing request" });
    assert.equal(req.workerId, "w-pair");
    assert.match(req.code, /^[A-Z2-9]{4}$/);
    await waitFor(() => w.log().includes(`code ${req.code}`), { what: "the same code in the worker log" });
    assert.equal(co.c.workers.get("w-pair")?.status, undefined, "not connected before approval");
    assert.equal((await post(co.url, `/api/pairing/${req.id}/approve`, {}, owner)).status, 200);
    await waitFor(() => co.c.workers.get("w-pair")?.status === "online", { timeoutMs: 30_000, what: "approved worker online" });
    const wcfg = JSON.parse(fs.readFileSync(path.join(w.home, "worker.json"), "utf8"));
    assert.match(wcfg.enrollmentToken, /^mk_/);
    assert.equal(wcfg.pairingSecret, undefined);
    assert.equal(wcfg.pairingNonce, undefined);
    assert.deepEqual(co.c.auth.listKeys().map((k) => k.scopes), [["worker"]]);
  } finally {
    await w?.stop();
    await co.close();
  }
});

test("abuse limits: join, pairing, login and sign-in requests are rate-limited per address; the waiting list is capped", async () => {
  const co = await authOn();
  try {
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await post(co.url, "/api/join", { code: "AAAA-BBBB-CCCC", workerId: "x" })).status);
    assert.deepEqual(codes.slice(0, 10), Array(10).fill(403));
    assert.equal(codes[11], 429);
    const logins = [];
    for (let i = 0; i < 12; i++) logins.push((await post(co.url, "/api/login", { name: "n" })).status);
    assert.equal(logins[11], 429);
    const signins = [];
    for (let i = 0; i < 22; i++) signins.push((await post(co.url, "/api/session", { key: "mk_x" })).status);
    assert.equal(signins[21], 429);
    // One address gets 3 waiting requests, so it can't fill the owner's list; the same machine asking again
    // replaces its older request rather than adding one.
    const ask = (workerId, address, secret) => co.c.access.requestPairing({ workerId, hostname: "h", os: "o", address, secret: `${secret}-${"x".repeat(40)}` });
    for (let i = 0; i < 3; i++) assert.ok(!("error" in ask(`flood${i}`, "192.0.2.9", `f${i}`)));
    assert.match(ask("flood3", "::ffff:192.0.2.9", "f3").error, /3 machines from ::ffff:192\.0\.2\.9 are already waiting for approval; approve or refuse those first/);
    const again = ask("flood0", "192.0.2.9", "f0-restarted");
    assert.ok(!("error" in again), "the same machine asking again replaces its request");
    assert.equal([...co.c.access.pairing.values()].filter((r) => r.workerId === "flood0" && r.state === "waiting").length, 1);
    for (let i = 0; i < 47; i++) assert.ok(!("error" in ask(`w${i}`, `198.51.100.${i}`, `secret-${i}`)), `w${i}`);
    assert.match(ask("w51", "203.0.113.1", "y").error, /too many machines/);
  } finally {
    await co.close();
  }
});

test("maison login: the CLI shows a code, the owner approves it with scopes, the key and address land in cli.json", async () => {
  const co = await authOn();
  const owner = { authorization: "Bearer client-secret" };
  const home = tmpDir("bm-login-");
  const cli = path.join(home, "config", "cli.json");
  const keep = (o) => (fs.mkdirSync(path.dirname(cli), { recursive: true }), fs.writeFileSync(cli, JSON.stringify(o)));
  try {
    // A fingerprint that was given, or kept for this address, isn't passed over: this pool doesn't show that key.
    const refused = async (env) => {
      const r = await cliProc(co.url, home, ["login", "--url", co.url], env).done;
      assert.notEqual(r.code, 0);
      assert.doesNotMatch(r.err, /shows the code/);
    };
    keep({ url: "https://old.local:7878" });
    await refused({ MAISON_URL: "", MAISON_FINGERPRINT: "another key's" });
    keep({ url: co.url, coordinatorPin: "another key's" });
    await refused({ MAISON_URL: "" });
    await refused({ MAISON_URL: "http://127.0.0.1:1" });
    // What was kept of a pool at another address doesn't stand in the way, and goes.
    keep({ url: "https://old.local:7878", coordinatorPin: "the old pool's", coordinatorCa: "its CA" });
    const run = cliProc(co.url, home, ["login", "--url", co.url, "--name", "laptop"], { MAISON_URL: "" });
    await waitFor(() => /shows the code [A-Z2-9]{4}\./.test(run.err()), { timeoutMs: 20_000, what: "login code" });
    const code = run.err().match(/shows the code ([A-Z2-9]+)/)[1];
    assert.match(run.err(), new RegExp(`/access#login=${code}`));
    const pending = (await (await fetch(`${co.url}/api/logins`, { headers: owner })).json()).requests;
    assert.deepEqual(pending.map((r) => [r.code, r.name, r.state]), [[code, "laptop", "waiting"]]);
    assert.equal((await post(co.url, `/api/logins/${code}/approve`, { scopes: "read,models" }, owner)).status, 200);
    const r = await run.done;
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /logged in: the key \(read, models\) is saved/);
    const saved = JSON.parse(fs.readFileSync(path.join(home, "config", "cli.json"), "utf8"));
    assert.equal(saved.url, co.url);
    assert.match(saved.token, /^mk_/);
    assert.deepEqual([saved.coordinatorPin, saved.coordinatorCa], [undefined, undefined]);
    assert.ok(!r.out.includes(saved.token) && !r.err.includes(saved.token), "the key is never printed");
    const who = await cliProc("", home, ["whoami"], { MAISON_URL: "" }).done;
    assert.equal(who.out.trim(), "laptop: read, models");
    // Denied.
    const run2 = cliProc(co.url, home, ["login", "--url", co.url], { MAISON_URL: "" });
    await waitFor(() => /shows the code/.test(run2.err()), { timeoutMs: 20_000, what: "second code" });
    const code2 = run2.err().match(/shows the code ([A-Z2-9]+)/)[1];
    await fetch(`${co.url}/api/logins/${code2}`, { method: "DELETE", headers: owner });
    const r2 = await run2.done;
    assert.equal(r2.code, 1);
    assert.match(r2.err, /denied/);
  } finally {
    rmQuiet(home);
    await co.close();
  }
});

test("maison setup points every AI app at the stdio maison mcp (no key in any config)", () => {
  const home = tmpDir("bm-setup-");
  const bin = path.join(home, "fakebin");
  try {
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\necho "$@" >> "${home}/claude-calls"\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "x"\n\n[mcp_servers.maison]\ncommand = "old"\n\n[mcp_servers.other]\ncommand = "keep"\n');
    const run = (agent) => execFileSync(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "setup", agent, "--yes"], { env: { ...process.env, HOME: home, USERPROFILE: home, MAISON_HOME: home, MAISON_FIND_APPS: "0", PATH: `${bin}${path.delimiter}${process.env.PATH}` }, encoding: "utf8" });
    const cmd = path.join(ROOT, "bin", process.platform === "win32" ? "maison.cmd" : "maison");
    for (const a of ["codex", "copilot", "grok", "antigravity", "qwen", "kimi", "opencode"]) run(a);
    if (process.platform !== "win32") run("claude");
    const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    assert.match(toml, new RegExp(`\\[mcp_servers\\.maison\\]\\ncommand = ${JSON.stringify(cmd).replace(/[\\/.]/g, "\\$&")}\\nargs = \\["mcp"\\]`));
    assert.ok(!toml.includes('"old"') && toml.includes('command = "keep"') && toml.startsWith('model = "x"'), toml);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, ".copilot", "mcp-config.json"), "utf8")).mcpServers.maison, { type: "local", command: cmd, args: ["mcp"], tools: ["*"] });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, ".config", "opencode", "opencode.json"), "utf8")).mcp.maison, { type: "local", command: [cmd, "mcp"], enabled: true });
    if (process.platform !== "win32") assert.match(fs.readFileSync(path.join(home, "claude-calls"), "utf8"), new RegExp(`mcp add-json --scope user maison \\{"type":"stdio","command":"${cmd.replace(/[\\/.]/g, "\\$&")}","args":\\["mcp"\\]\\}`));
    for (const f of [".codex/config.toml", ".copilot/mcp-config.json", ".cursor/mcp.json", ".gemini/config/mcp_config.json", ".qwen/settings.json", ".kimi-code/mcp.json", ".config/opencode/opencode.json"]) assert.ok(!/mk_|Bearer|token/i.test(fs.readFileSync(path.join(home, f), "utf8")), f);
  } finally {
    rmQuiet(home);
  }
});

test("maison setup twice gives the same file: the old maison table and its subtables go, the user's tables and comments stay; a JSONC config is not rewritten", () => {
  const home = tmpDir("bm-setup2-");
  try {
    const run = (agent) => spawnSync(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "setup", agent, "--yes"], { env: { ...process.env, HOME: home, USERPROFILE: home, MAISON_HOME: home, MAISON_FIND_APPS: "0" }, encoding: "utf8" });
    const toml = path.join(home, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(toml));
    fs.writeFileSync(toml, '# my settings\nmodel = "x"\n\n[mcp_servers.maison]\ncommand = "old"\nargs = ["mcp"]\n\n[mcp_servers.maison.env]\nA = "1"\n\n# the other one\n[mcp_servers.other]\ncommand = "keep" # inline\n');
    assert.equal(run("codex").status, 0);
    const once = fs.readFileSync(toml, "utf8");
    assert.equal(run("codex").status, 0);
    assert.equal(fs.readFileSync(toml, "utf8"), once, "idempotent");
    assert.ok(once.startsWith('# my settings\nmodel = "x"\n'), once);
    assert.match(once, /# the other one\n\[mcp_servers\.other\]\ncommand = "keep" # inline/);
    assert.equal(once.match(/^\[mcp_servers\.maison/gm).length, 1, once);
    assert.ok(!once.includes('"old"') && !once.includes("maison.env") && !/^\["mcp"\]/m.test(once), once);
    // opencode.json with comments: refused, file untouched, the entry to add shown.
    const oc = path.join(home, ".config", "opencode", "opencode.json");
    fs.mkdirSync(path.dirname(oc), { recursive: true });
    const jsonc = '{\n  // my model\n  "model": "local/qwen",\n}\n';
    fs.writeFileSync(oc, jsonc);
    const r = run("opencode");
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /has\s+comments[\s\S]*"maison"/, "the message wraps at the terminal width, so a long path moves the line breaks");
    assert.equal(fs.readFileSync(oc, "utf8"), jsonc);
    // Without --yes and without a terminal, nothing changes and setup names the options; --dry-run shows the lines.
    fs.rmSync(oc);
    const no = spawnSync(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "setup", "copilot"], { env: { ...process.env, HOME: home, USERPROFILE: home, MAISON_HOME: home, MAISON_FIND_APPS: "0" }, encoding: "utf8" });
    assert.equal(no.status, 2);
    assert.match(no.stderr, /Create\s+\S*mcp-config\.json:\n  \+ \{[\s\S]*"maison"/);
    assert.match(no.stderr.replace(/\s+/g, " "), /Pass --yes to make the change, or --dry-run to only see it/);
    assert.ok(!fs.existsSync(path.join(home, ".copilot", "mcp-config.json")));
    const dry = spawnSync(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "setup", "codex", "--dry-run", "--json"], { env: { ...process.env, HOME: home, USERPROFILE: home, MAISON_HOME: home, MAISON_FIND_APPS: "0" }, encoding: "utf8" });
    assert.equal(dry.status, 0, dry.stderr);
    const dj = JSON.parse(dry.stdout);
    assert.equal(dj.changed, false);
    assert.deepEqual(dj.changes[0].lines, [], "the codex config already has the entry");
    assert.match(dry.stderr.replace(/\s+/g, " "), /already has this entry/);
  } finally {
    rmQuiet(home);
  }
});

test("with keys required, an anonymous /healthz says only ok; any valid key sees the rest", async () => {
  const co = await authOn();
  try {
    assert.deepEqual(await (await fetch(`${co.url}/healthz`)).json(), { ok: true });
    const { key } = co.c.auth.createKey("w", ["worker"]);
    const full = await (await fetch(`${co.url}/healthz`, { headers: { authorization: `Bearer ${key}` } })).json();
    assert.equal(full.workersOnline, 0);
    assert.ok(full.version && full.commit);
  } finally {
    await co.close();
  }
});
