// The sign-in an agent job gets: only the part that soon runs out, never what renews it or the user's other sign-ins.
// One that ran out is renewed by the agent itself, as the user and outside the job. Nothing goes back from a job.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { makeRepo, tmpDir, rmQuiet } from "../helpers.mjs";
import { probeAgents, seedAgentHome } from "../../packages/worker/dist/agent.js";
import { isolateJob } from "../../packages/worker/dist/isolate.js";

const posix = { skip: process.platform === "win32" && "the stand-in is a shell script" };
const jwt = (sec) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + sec })).toString("base64url")}.signature-signature`;
const HOMES = { codex: ["CODEX_HOME", "auth.json"], claude: ["CLAUDE_CONFIG_DIR", ".credentials.json"], copilot: ["COPILOT_HOME", "config.json"] };

/** The user's config of `name` with this sign-in; what a job gets of it. */
async function lend(t, name, signIn, cli = "/x") {
  const [real, job] = [tmpDir("bm-real-"), tmpDir("bm-job-")];
  const [env, file] = HOMES[name];
  const was = process.env[env];
  process.env[env] = real;
  t.after(() => {
    if (was === undefined) delete process.env[env];
    else process.env[env] = was;
    for (const d of [real, job]) rmQuiet(d);
  });
  const text = typeof signIn === "string" ? signIn : JSON.stringify(signIn);
  fs.writeFileSync(path.join(real, file), text);
  const logs = [];
  const r = await seedAgentHome({ name, path: cli, version: "1.0.0" }, job, (l) => logs.push(l));
  return { ...r, logs, text, given: fs.readFileSync(path.join(job, file), "utf8"), kept: fs.readFileSync(path.join(real, file), "utf8") };
}

test("a job gets a sign-in without what renews it, and its values are known to be hidden", async (t) => {
  const access = jwt(3600);
  const codex = await lend(t, "codex", { OPENAI_API_KEY: null, tokens: { id_token: "id-token-of-the-owner", access_token: access, refresh_token: "RENEWS-renews-renews", account_id: "acct" }, last_refresh: "2026-12-01T00:00:00Z" });
  assert.deepEqual(JSON.parse(codex.given), { OPENAI_API_KEY: null, tokens: { id_token: "id-token-of-the-owner", access_token: access, refresh_token: "", account_id: "acct" }, last_refresh: "2026-12-01T00:00:00Z" });
  assert.deepEqual(codex.tokens, ["id-token-of-the-owner", access]);
  const claude = await lend(t, "claude", { claudeAiOauth: { accessToken: "sk-ant-oat-access-access", refreshToken: "RENEWS-renews-renews", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"] }, mcpOAuth: { mail: { accessToken: "the user's mail" } } });
  assert.doesNotMatch(claude.given, /RENEWS|mail/);
  assert.equal(JSON.parse(claude.given).claudeAiOauth.accessToken, "sk-ant-oat-access-access");
  assert.deepEqual(claude.tokens, ["sk-ant-oat-access-access"]);
  // An API key, and Copilot's one token: as they are.
  const key = await lend(t, "codex", { OPENAI_API_KEY: "sk-key-key-key-key-key" });
  assert.deepEqual([key.given, key.tokens], [key.text, ["sk-key-key-key-key-key"]]);
  const copilot = await lend(t, "copilot", '// kept by Copilot\n{"copilot_tokens":{"https://github.com:me":"gho_0123456789012345678"}}');
  assert.deepEqual([copilot.given, copilot.tokens], [copilot.text, ["gho_0123456789012345678"]]);
  for (const r of [codex, claude, key, copilot]) assert.deepEqual([r.kept, r.logs], [r.text, []], "the user's own stays as it was; nothing to renew");
});

test("one that ran out is renewed by the agent itself first; when that fails, it says what to do", posix, async (t) => {
  const bin = tmpDir("bm-cli-");
  t.after(() => rmQuiet(bin));
  const cli = (name, body) => {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path.join(bin, name);
  };
  const old = { tokens: { access_token: jwt(-60), refresh_token: "RENEWS-renews-renews" } };
  const fresh = { tokens: { access_token: jwt(3600), refresh_token: "RENEWS-again-and-again" } };
  const r = await lend(t, "codex", old, cli("renews", `cat > /dev/null; echo "$@" > ${bin}/asked; pwd > ${bin}/where; echo '${JSON.stringify(fresh)}' > "$CODEX_HOME/auth.json"`));
  assert.equal(JSON.parse(r.given).tokens.access_token, fresh.tokens.access_token);
  assert.equal(JSON.parse(r.kept).tokens.refresh_token, "RENEWS-again-and-again", "in the user's own config, by the agent");
  assert.match(fs.readFileSync(path.join(bin, "asked"), "utf8"), /^exec .*-s read-only .*Reply with the word ok\.$/m);
  assert.match(fs.readFileSync(path.join(bin, "where"), "utf8"), /maison-renew-/, "in an empty folder of its own");
  assert.match(r.logs.join(), /had run out; it renewed it/);
  await assert.rejects(lend(t, "codex", old, cli("fails", "exit 1")), /codex's sign-in on this machine has run out: use codex there once/);
  // It answers with an API key, and leaves the old file: the job gets it too, and the agent decides.
  const key = await lend(t, "codex", old, cli("answers", "exit 0"));
  assert.match(key.logs.join(), /answered without renewing it/);
  // Jobs that start together: it is asked once.
  const count = cli("counts", `echo x >> ${bin}/count; sleep 0.2; echo '${JSON.stringify(fresh)}' > "$CODEX_HOME/auth.json"`);
  const real = tmpDir("bm-real-"), was = process.env.CODEX_HOME;
  process.env.CODEX_HOME = real;
  fs.writeFileSync(path.join(real, "auth.json"), JSON.stringify(old));
  try {
    await Promise.all([1, 2, 3].map((n) => seedAgentHome({ name: "codex", path: count, version: "1.0.0" }, path.join(real, `job-${n}`), () => {})));
  } finally {
    if (was === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = was;
    rmQuiet(real);
  }
  assert.equal(fs.readFileSync(path.join(bin, "count"), "utf8"), "x\n");
});

test("the sign-in is gone before the next step, whatever the agent made of its folder: nothing of the user's is deleted", posix, async (t) => {
  const [real, home] = [tmpDir("bm-real-"), tmpDir("bm-home-")];
  const repo = makeRepo({ "a.txt": "a\n" }).dir;
  const was = process.env.CODEX_HOME;
  process.env.CODEX_HOME = real;
  t.after(() => {
    if (was === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = was;
    for (const d of [real, home, repo]) execFileSync("chmod", ["-R", "u+rwx", d]), rmQuiet(d);
  });
  fs.writeFileSync(path.join(home, "auth.json"), "the user's own");
  const until = (sec) => fs.writeFileSync(path.join(real, "auth.json"), JSON.stringify({ tokens: { access_token: jwt(sec), refresh_token: "RENEWS-renews-renews" } }));
  const job = async (name, meddle) => {
    const jobDir = path.join(home, name), scratch = `${jobDir}.sandbox`, at = path.join(jobDir, "agent-home");
    fs.mkdirSync(jobDir);
    const spec = { jobId: "j-1", source: { kind: "none" }, type: "agent", action: "ask", args: [], agent: { name: "codex", mode: "ask", task: "x" } };
    const iso = await isolateJob({ job: spec, steps: [], cwd: repo, checkout: repo, jobDir, scratch, resultsDir: path.join(jobDir, "results"), cache: path.join(jobDir, "cache"), kind: "seatbelt", agents: [{ name: "codex", path: process.execPath, version: "1.0.0" }], hidden: [], readable: [], emit: () => {} });
    iso.onStep(iso.steps[0].name);
    assert.ok(fs.existsSync(path.join(at, "auth.json")), "the agent's own step has it");
    meddle(at);
    iso.onStep("test");
    assert.deepEqual(fs.readdirSync(at), [], `${name}: an empty folder for the next step`);
    assert.ok(!fs.readdirSync(scratch, { recursive: true }).some((f) => f.endsWith("auth.json")));
    const r = { status: "failed", summary: {} };
    await iso.finish(r);
    assert.equal(fs.readFileSync(path.join(home, "auth.json"), "utf8"), "the user's own");
    return r;
  };
  until(3600);
  await job("as-it-was", () => {});
  await job("a-link", (at) => (fs.renameSync(at, `${at}-x`), fs.symlinkSync(home, at)));
  await job("read-only", (at) => (fs.mkdirSync(path.join(at, "a")), fs.writeFileSync(path.join(at, "a", "b"), "x"), fs.chmodSync(path.join(at, "a"), 0o500), fs.chmodSync(at, 0o500)));
  // One that ran out meanwhile: the result says so.
  until(301);
  const now = Date.now;
  t.after(() => (Date.now = now));
  const r = await job("ran-out", () => (Date.now = () => now() + 400_000));
  assert.match(r.summary.note, /codex's sign-in ran out during the job.*Run the job again/);
});

test("sessions need a Codex that asks before it reads files", posix, async (t) => {
  const bin = tmpDir("bm-cli-");
  t.after(() => rmQuiet(bin));
  const offered = async (version, o) => {
    const p = path.join(bin, "codex");
    fs.writeFileSync(p, `#!/bin/sh\n[ "$1" = --version ] && echo "codex-cli ${version}" || echo "Logged in using ChatGPT"\n`, { mode: 0o755 });
    const r = await probeAgents({ codex: p, claude: false, copilot: false }, o);
    return r.why.codex ?? r.agents[0].version;
  };
  assert.match(await offered("0.148.2", { asUser: true }), /sessions need Codex 0\.149\.0 or newer/);
  assert.equal(await offered("0.149.0", { asUser: true }), "0.149.0");
  assert.equal(await offered("0.178.0", { asUser: true }), "0.178.0");
  assert.equal(await offered("0.148.2", {}), "0.148.2", "a job runs in Maison's sandbox");
});
