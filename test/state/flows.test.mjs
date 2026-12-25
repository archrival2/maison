// Multi-agent flows. Competing fixes (several agents' patches, each tested, the passing ones ranked), routing
// ("auto": preference, cost, today's quota, free machines) and pipelines (implement, test, cross-review, fix), with
// the chain's limits. Stand-in agents (the real CLIs need sign-ins), in the sandbox like real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ROOT, startCoordinator, startRealWorker, makeRepo, tmpDir, waitFor, rmQuiet, SLOW, runCli } from "../helpers.mjs";

const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const { AgentFlows, patchRisk, clipDiff, usageText, diffFiles } = await imp("packages/coordinator/dist/flows.js");
const { sandboxKind } = await imp("packages/worker/dist/sandbox.js");
const skip = (await sandboxKind()) ? false : `no sandbox on this machine (${process.platform})`;

const cli = (url, args, o = {}) => runCli(args, { url, cwd: o.cwd, merge: true, home: "inherit", env: { MAISON_TOKEN: "" } });

/** Until the group is done: a CLI call returns 3 while it runs. */
async function untilDone(url, first, cwd) {
  let r = first;
  for (let i = 0; i < 10 && r.code === 3; i++) {
    const g = r.out.match(/g-[0-9a-f]{10}/)[0];
    r = await cli(url, ["job", g, "--wait", "50"], { cwd });
  }
  return r;
}

const DIFF = (from, to) => `diff --git a/sum.mjs b/sum.mjs\n--- a/sum.mjs\n+++ b/sum.mjs\n@@ -1 +1 @@\n-${from}\n+${to}\n`;

test("risk, sizes and clipping: a patch that edits tests is risky; big ones are medium; diffs cut at a line", () => {
  assert.deepEqual(patchRisk(DIFF("a", "b")), { level: "low", why: [] });
  const t = "diff --git a/src/x.test.mjs b/src/x.test.mjs\n--- a/src/x.test.mjs\n+++ b/src/x.test.mjs\n@@ -1 +1 @@\n-a\n+b\n";
  assert.equal(patchRisk(t).level, "high");
  assert.match(patchRisk(t).why[0], /edits tests: src\/x\.test\.mjs/);
  assert.equal(patchRisk("diff --git a/tests/a.py b/tests/a.py\n").level, "high");
  const many = ["a", "b", "c", "d"].map((f) => `diff --git a/${f}.js b/${f}.js\n`).join("");
  assert.deepEqual(patchRisk(many, { files: 4, insertions: 4, deletions: 0 }), { level: "medium", why: ["4 files"] });
  assert.deepEqual(diffFiles(many), ["a.js", "b.js", "c.js", "d.js"]);
  const long = Array.from({ length: 100 }, (_, i) => `+line ${i}`).join("\n");
  const c = clipDiff(long, 300, "maison artifacts j-1");
  assert.ok(c.length <= 300, c.length);
  assert.match(c, /\.\.\. \d+ more lines \(maison artifacts j-1\)$/);
  assert.ok(c.split("\n").slice(0, -1).every((l) => /^\+line \d+$/.test(l)), "whole lines only");
  assert.equal(usageText({ turns: 4, inputTokens: 3000, outputTokens: 200, costUsd: 0.123, durationMs: 90_000 }), "4 turns, 3k tokens, $0.12, 1.5 min");
});

// Stand-ins. codex (exec --json) edits sum.mjs by the task: the right fix; "PIPE": a wrong one (tests fail);
// Installed as npm does: a link to a file in its package, which needs another part of the package.
// "WEAK": a fix with a TODO left in; a task with a change already applied (a fix step): the right fix.
function fakeCodex(home) {
  const dir = path.join(home, ".local", "lib", "node_modules", "@openai", "codex");
  const native = path.join(dir, "node_modules", "@openai", "codex-native");
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(path.join(native, "index.js"), "");
  const js = path.join(dir, "codex.cjs");
  fs.writeFileSync(
    js,
    `const fs = require("fs"), path = require("path");
require("./node_modules/@openai/codex-native");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 9.9.9"); process.exit(0); }
if (a[0] === "login") { console.log("Logged in using ChatGPT"); process.exit(0); }
const dir = a[a.indexOf("-C") + 1], prompt = a[a.length - 1], last = a[a.indexOf("-o") + 1];
const emit = (o) => console.log(JSON.stringify(o));
emit({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 50 } });
const f = path.join(dir, "sum.mjs");
const body = /already applied/.test(prompt) ? "a + b" : /PIPE/.test(prompt) ? "a * b" : /WEAK/.test(prompt) ? "a + b; // TODO overflow" : "a + b";
fs.writeFileSync(f, "export const sum = (a, b) => " + body + ";\\n");
const said = "changed sum to " + body + (/already applied/.test(prompt) ? " (fix step; it saw: " + fs.readFileSync(f, "utf8").length + " chars)" : "");
emit({ type: "item.completed", item: { id: "i", type: "agent_message", text: said } });
fs.writeFileSync(last, said);
`,
  );
  const sh = path.join(dir, "bin", "codex"), link = path.join(home, ".local", "bin", "codex");
  for (const f of [sh, link]) fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`, { mode: 0o755 });
  fs.symlinkSync(sh, link);
  return link;
}

// Works, and needs a file of the home folder that no job may read: never offered.
function fakeClaude(home) {
  const f = path.join(home, ".local", "bin", "claude");
  fs.writeFileSync(path.join(home, "needed"), "");
  fs.writeFileSync(f, `#!/bin/sh\n[ "$1" = auth ] && echo '{"loggedIn":true}' && exit 0\ncat "${home}/needed" && echo "9.9.9 (Claude Code)"\n`, { mode: 0o755 });
  return f;
}

// copilot (-p): a review flags a "- b" sum or a TODO in the change (high); a patch fixes sum with a larger edit.
function fakeCopilot(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const js = path.join(dir, "copilot.cjs");
  fs.writeFileSync(
    js,
    `const fs = require("fs"), path = require("path");
const a = process.argv.slice(2);
// Like the real one: it unpacks itself before anything else.
const cache = path.join(process.env.XDG_CACHE_HOME || path.join(process.env.HOME, ".cache"), "copilot");
fs.mkdirSync(cache, { recursive: true });
fs.writeFileSync(path.join(cache, "part"), "x");
if (a[0] === "--version") { console.log("GitHub Copilot CLI 1.0.127."); process.exit(0); }
const prompt = a[a.indexOf("-p") + 1];
const m = prompt.match(/Review the change in (\\S+) \\(/);
if (m) {
  const d = fs.readFileSync(m[1], "utf8");
  const f = [];
  if (/^\\+.*a - b/m.test(d)) f.push({ file: "sum.mjs", line: 1, severity: "high", title: "subtraction where a sum is meant" });
  if (/^\\+.*TODO/m.test(d)) f.push({ file: "sum.mjs", line: 1, severity: "high", title: "a TODO left in the fix" });
  if (/^\\+.*a \\+ b/m.test(d)) f.push({ file: "sum.mjs", line: 1, severity: "low", title: "could use a doc comment" });
  console.log("Reviewed.\\n\\u0060\\u0060\\u0060json\\n" + JSON.stringify({ findings: f }) + "\\n\\u0060\\u0060\\u0060");
} else if (!a.includes("--deny-tool")) {
  fs.writeFileSync(path.join(process.cwd(), "sum.mjs"), "// Adds two numbers.\\nexport function sum(a, b) {\\n  return a + b;\\n}\\n");
  console.log("rewrote sum");
} else console.log("an answer from copilot");
fs.writeFileSync(a[a.indexOf("--usage-output-file") + 1], JSON.stringify({ totalPremiumRequests: 1 }));
`,
  );
  const sh = path.join(dir, "copilot");
  fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`, { mode: 0o755 });
  return sh;
}

test("competing fixes ranked with diffs and costs in 2,000 characters; routing; pipelines with the chain's limits", { skip }, async () => {
  const home = tmpDir("bm-home-");
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { access: "t" } }));
  fs.mkdirSync(path.join(home, ".copilot"));
  fs.writeFileSync(path.join(home, ".copilot", "config.json"), JSON.stringify({ copilot_tokens: { x: "t" } }));
  const bin = tmpDir("bm-fakeagent-");
  const codex = fakeCodex(home);
  const claude = fakeClaude(home);
  const copilot = fakeCopilot(path.join(bin, "copilot"));
  // copilot is cheaper (picked first for "auto"); a chain may start 3 agent jobs; chains at most 2 deep.
  const co = await startCoordinator({ core: { agents: { cost: { copilot: 0.5 }, chainJobs: 3, maxDepth: 2 } } });
  const w = startRealWorker(co.url, { workerId: "flow-w", env: { HOME: home, CODEX_HOME: "", COPILOT_HOME: "" }, config: { agents: { codex, copilot, claude }, maxConcurrentJobs: 3 } });
  const repo = makeRepo({
    "package.json": '{"name":"t","type":"module","scripts":{"test":"node --test"}}\n',
    "sum.mjs": "export const sum = (a, b) => a - b;\n",
    "sum.test.mjs": 'import test from "node:test"; import assert from "node:assert"; import { sum } from "./sum.mjs";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n',
  });
  const logs = (out) => [...new Set(out.match(/j-[0-9a-f]{10}/g) ?? [])].map((id) => `${id}:\n${co.c.getLogs(id, 0, 10_000).lines.join("\n")}`).join("\n");
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" }).catch((e) => {
      throw new Error(`${e.message}\n${w.log().slice(-3000)}`);
    });
    const { facts } = co.c.listWorkers({ onlineOnly: true })[0].info ?? co.c.listWorkers({ onlineOnly: true })[0];
    assert.equal(facts["agent.codex"], "9.9.9", w.log().slice(-3000));
    assert.equal(facts["agent.copilot"], "1.0.127", w.log().slice(-3000));
    if (process.platform !== "darwin") assert.match(facts["agentnote.claude"], /it doesn't start in the sandbox: .*needed/);

    // Competing fixes for the seeded failing test: two agents, each patch tested, both pass; the smaller first.
    const c = await untilDone(co.url, await cli(co.url, ["agent", "compete", "Fix the failing test", ".", "--test", "node --test", "--wait", "50"], { cwd: repo.dir }), repo.dir);
    assert.equal(c.code, 0, c.out + logs(c.out));
    const text = c.out.trim();
    assert.ok(text.length <= 2000, `${text.length} characters`);
    assert.match(text, /^Competing fixes g-[0-9a-f]{10}: 2 of 2 candidates pass `node --test`$/m);
    assert.match(text, /^1\. {2}codex {2}passed {2}\+1 -1 in 1 file {2}risk low {2}1 turn, 1k tokens, [0-9.]+ min {2}j-[0-9a-f]{10}$/m, text);
    assert.match(text, /^2\. {2}copilot {2}passed {2}\+4 -1 in 1 file {2}risk low {2}1 turn, 1 credit, [0-9.]+ min {2}j-[0-9a-f]{10}$/m, text);
    assert.match(text, /^--- codex \(j-[0-9a-f]{10}\):\ndiff --git a\/sum\.mjs b\/sum\.mjs$/m, "the diffs, best first");
    assert.match(text, /^\+export const sum = \(a, b\) => a \+ b;$/m);
    assert.match(text, /^--- copilot \(j-[0-9a-f]{10}\):$/m);
    assert.match(text, /^used in all: /m);
    const gid = text.match(/g-[0-9a-f]{10}/)[0];
    const g = await (await fetch(`${co.url}/api/groups/${gid}`)).json();
    assert.equal(g.kind, "agents");
    assert.equal(g.ranked.length, 2);
    const chains = new Set(g.jobs.map((j) => co.c.getJob(j.jobId).agent.chain.id));
    assert.equal(chains.size, 1, "the candidates share one chain");
    assert.equal(fs.readFileSync(path.join(repo.dir, "sum.mjs"), "utf8"), "export const sum = (a, b) => a - b;\n", "nothing applied to the checkout");

    // An agent the pool doesn't offer: refused, nothing started.
    const before = co.c.listJobs(100).length;
    const un = await cli(co.url, ["agent", "compete", "Fix it", ".", "--test", "node --test", "--agents", "codex,claude"], { cwd: repo.dir });
    assert.notEqual(un.code, 0);
    assert.match(un.out, /agent unavailable: no machine offers claude/);
    assert.equal(co.c.listJobs(100).length, before);

    // Routing: auto picks the cheaper agent (copilot, cost 0.5).
    const auto = await cli(co.url, ["agent", "ask", "auto", "What does sum do?", ".", "--wait", "50"], { cwd: repo.dir });
    assert.equal(auto.code, 0, auto.out);
    assert.match(auto.out, /agent copilot 1\.0\.127 \(ask\)/);
    assert.match(auto.out, /an answer from copilot/);

    // A pipeline: codex's first change fails the tests, its fix passes, copilot reviews (nothing blocking): done.
    const p = await untilDone(co.url, await cli(co.url, ["agent", "pipeline", "PIPE: fix the failing test", ".", "--test", "node --test", "--agent", "codex", "--wait", "50"], { cwd: repo.dir }), repo.dir);
    assert.equal(p.code, 0, p.out + logs(p.out));
    const pt = p.out.trim();
    assert.ok(pt.length <= 2000, `${pt.length} characters`);
    assert.match(pt, /^Pipeline g-[0-9a-f]{10} \(codex implements, copilot reviews, at most 2 fix rounds\): done: the tests pass and the review found nothing blocking \(1 minor\)$/m, pt);
    assert.match(pt, /^1\. implement {2}codex {2}failed \(1 test failed\) {2}\+1 -1 in 1 file/m);
    assert.match(pt, /^2\. fix 1 {2}codex {2}passed {2}\+1 -1 in 1 file/m);
    assert.match(pt, /^3\. review of fix 1 {2}copilot {2}passed {2}1 finding\(s\): \[low\] sum\.mjs:1 could use a doc comment/m);
    assert.match(pt, /^--- the change \(j-[0-9a-f]{10}, tests pass; the whole change so far\):$/m);
    assert.match(pt, /^\+export const sum = \(a, b\) => a \+ b;$/m);
    const fixJob = co.c.getJob(pt.match(/^2\. fix 1 .*(j-[0-9a-f]{10})$/m)[1]);
    assert.match(fixJob.agent.task, /already applied/);
    assert.match(fixJob.agent.task, /`node --test` fails/);
    assert.ok(fixJob.agent.diff.includes("a * b"), "the fix starts from the first change");

    // The chain's limit stops a pipeline: the review flags the TODO, codex fixes it (the chain's 3rd job), and the
    // review of that fix would be the 4th (limit 3).
    const s = await untilDone(co.url, await cli(co.url, ["agent", "pipeline", "WEAK: fix the failing test", ".", "--test", "node --test", "--agent", "codex", "--reviewer", "copilot", "--wait", "50"], { cwd: repo.dir }), repo.dir);
    assert.equal(s.code, 1, s.out + logs(s.out));
    assert.match(s.out, /: stopped: agent chain c-[0-9a-f]{10} has started 3 agent jobs; the limit is 3 \(agents\.chainJobs\)$/m, s.out);
    assert.match(s.out, /^3\. fix 1 {2}codex {2}passed/m);
    assert.match(s.out, /2\. review {2}copilot {2}passed {2}2 finding\(s\): \[high\] sum\.mjs:1 a TODO left in the fix/);

    // One whose jobs get a secret: its later steps too.
    const send = (method, p, body) => fetch(co.url + p, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
    const first = co.c.getJob(g.jobs[0].jobId);
    await send("PUT", "/api/secrets/TOKEN", { value: "the-value", repos: [first.repoName] });
    const ws = await send("POST", "/api/jobs", { bundleId: first.source.bundleId, repoName: first.repoName, agent: { name: "codex", mode: "patch", task: "PIPE: fix", test: "node --test" }, flow: { kind: "pipeline", reviewer: "copilot" }, requirements: { secrets: ["TOKEN"] } });
    await waitFor(() => co.c.flows.ended(ws.groupId), { timeoutMs: 40_000 * SLOW, what: `the pipeline with a secret: ${JSON.stringify(ws)}` });
    assert.deepEqual(co.c.groupJobs(ws.groupId).map((j) => j.agent.flow.step), ["implement", "fix", "review"]);

    // Depth: a flow asked for by an agent already 3 deep (limit 2) is refused before anything starts.
    const deep = await fetch(`${co.url}/api/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bundleId: g.jobs[0].source?.bundleId ?? co.c.getJob(g.jobs[0].jobId).source.bundleId, agent: { name: "codex", mode: "patch", task: "fix it", test: "node --test", chain: { id: "c-deep", depth: 3 } }, flow: { kind: "pipeline" } }),
    });
    assert.equal(deep.status, 429);
    assert.match((await deep.json()).error, /agent chain c-deep is 3 delegations deep; the limit is 2/);
  } finally {
    await w.stop();
    await co.close();
    for (const d of [home, bin, repo.dir]) rmQuiet(d);
  }
});

test("a pipeline that ends with a serious finding or failing tests after its last fix hasn't passed; one the review clears has", () => {
  const flow = { kind: "pipeline", implementer: "codex", reviewer: "copilot", rounds: 1 };
  const change = (id, step, round, status) => ({ id, status, agent: { name: "codex", mode: "patch", flow: { ...flow, step, round } }, summary: {} });
  const review = (id, round, ...findings) => ({ id, status: "passed", agent: { name: "copilot", mode: "review", flow: { ...flow, step: "review", round } }, summary: { agent: { findings } } });
  const bad = { severity: "high", title: "deletes user data" };
  const verdict = (...jobs) => {
    const f = Object.create(AgentFlows.prototype);
    f.diff = (j) => (j.agent.mode === "patch" ? "diff --git a/x b/x\n+1" : undefined);
    const ended = f.next(jobs[0], jobs.at(-1), jobs);
    f.ended = () => ended;
    return [f.state("g-1", jobs), ended];
  };
  const start = [change("j1", "implement", 0, "passed"), review("j2", 0, bad)];
  const [open, why] = verdict(...start, change("j3", "fix", 1, "passed"), review("j4", 1, bad));
  assert.equal(open, "failed");
  assert.match(why, /^unsolved: the review found 1 issue\(s\) and no fix rounds are left/);
  assert.equal(verdict(...start, change("j3", "fix", 1, "failed"))[0], "failed");
  assert.equal(verdict(...start, change("j3", "fix", 1, "passed"), review("j4", 1))[0], "passed");
});
