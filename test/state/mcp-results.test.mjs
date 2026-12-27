// Every tool declares an outputSchema and returns structuredContent that conforms to it, on both
// surfaces (the coordinator's /mcp and `maison mcp` over stdio). The text stays a short summary with the verdict
// first. And tools/list is the same, in the same order, on two connections with one key.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MCP_OUTPUTS, MCP_TOOLS, JobResult, jobResult, SessionResult, sessionResult, AnswerResult, answerResult, PluginsResult, pluginsResult } from "@maison/shared";
import { ROOT, makeRepo, sleep, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, CLI } from "../helpers.mjs";


/** The result conforms to the tool's schema; the tool declared that schema; the text starts with a verdict. */
function conforms(name, r, tools) {
  assert.ok(!r.isError, `${name}: ${r.content?.[0]?.text}`);
  assert.ok(tools.find((t) => t.name === name)?.outputSchema, `${name} declares an outputSchema`);
  const p = MCP_OUTPUTS[name].safeParse(r.structuredContent);
  assert.ok(p.success, `${name}: ${JSON.stringify(p.error?.issues)}\n${JSON.stringify(r.structuredContent)}`);
  return r.structuredContent;
}

async function httpClient(url) {
  const c = new Client({ name: "results-test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  return c;
}

test("each main tool's structured result conforms to its schema, on the coordinator's /mcp and on maison mcp", async (t) => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "res-w", maxJobs: 2 });
  const home = tmpDir("bm-res-");
  const repo = makeRepo({ "package.json": JSON.stringify({ name: "r", scripts: { test: "node -e \"process.exit(0)\"" } }) }).dir;
  let stdio;
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 15_000, what: "worker online" });
    const http = await httpClient(co.url);
    const tools = (await http.listTools()).tools;
    for (const n of Object.keys(MCP_OUTPUTS)) if (!MCP_TOOLS.find((x) => x.name === n)?.local) assert.ok(tools.some((x) => x.name === n), `${n} is offered`);
    for (const x of tools) assert.ok(x.outputSchema, `${x.name} declares an outputSchema`);

    const ws = conforms("workers", await http.callTool({ name: "workers", arguments: {} }), tools);
    assert.equal(ws.workers[0].workerId, "res-w");
    assert.ok(ws.workers[0].toolchains.some((x) => x.name === "node"));
    conforms("workers", await http.callTool({ name: "workers", arguments: { detail: true } }), tools);

    // Not spawnSync: the coordinator runs in this process and must keep answering.
    const push = await new Promise((res) => {
      const p = spawn(process.execPath, [CLI, "push", "--json"], { cwd: repo, env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home } });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("close", (status) => res({ status, stdout, stderr }));
    });
    assert.equal(push.status, 0, push.stderr);
    const bundleId = JSON.parse(push.stdout).bundleId;
    const sub = await http.callTool({ name: "submit_job", arguments: { bundleId, type: "node", action: "test" } });
    const s = conforms("submit_job", sub, tools);
    assert.match(s.jobId, /^j-/);
    assert.match(sub.content[0].text, /^(queued|running|passed): /, "text: the verdict first, not JSON");
    const dry = conforms("submit_job", await http.callTool({ name: "submit_job", arguments: { bundleId, type: "node", action: "test", dryRun: true } }), tools);
    assert.equal(dry.verdict, "accepted");

    const job = await http.callTool({ name: "job", arguments: { jobId: s.jobId, wait: 50 } });
    const j = conforms("job", job, tools);
    assert.equal(j.verdict, "passed", job.content[0].text);
    assert.equal(j.worker, "res-w");
    assert.match(job.content[0].text, /^passed: /);

    const lj = conforms("list_jobs", await http.callTool({ name: "list_jobs", arguments: {} }), tools);
    assert.equal(lj.jobs[0].jobId, s.jobId);
    assert.equal(lj.jobs[0].verdict, "passed");
    const lm = conforms("list_models", await http.callTool({ name: "list_models", arguments: {} }), tools);
    assert.ok(Array.isArray(lm.models));
    // A running job: the next call is named.
    const slow = conforms("submit_job", await http.callTool({ name: "submit_job", arguments: { bundleId, type: "shell", action: "run", command: "node -e \"setTimeout(()=>{},3000)\"" } }), tools);
    const r1 = conforms("job", await http.callTool({ name: "job", arguments: { jobId: slow.jobId, wait: 0 } }), tools);
    assert.ok(["queued", "running"].includes(r1.verdict));
    assert.match(r1.next, /call job with jobId "j-/);
    assert.equal(conforms("job", await http.callTool({ name: "job", arguments: { jobId: slow.jobId, wait: 50 } }), tools).verdict, "passed");

    // The rest of the coordinator's tools.
    const lg = conforms("get_logs", await http.callTool({ name: "get_logs", arguments: { jobId: s.jobId } }), tools);
    assert.equal(lg.done, true);
    assert.ok(lg.totalLines > 0 && lg.log.length > 0);
    const page = conforms("get_logs", await http.callTool({ name: "get_logs", arguments: { jobId: s.jobId, offset: 0, limit: 2 } }), tools);
    assert.deepEqual([page.offset, page.nextOffset], [0, 2]);
    const none = conforms("list_artifacts", await http.callTool({ name: "list_artifacts", arguments: { jobId: s.jobId } }), tools);
    assert.equal(none.status, "none asked");
    const art = conforms("submit_job", await http.callTool({ name: "submit_job", arguments: { bundleId, type: "shell", action: "run", command: "node -e \"require('fs').writeFileSync('out.txt','hi')\"", artifacts: ["out.txt"] } }), tools);
    assert.equal(conforms("job", await http.callTool({ name: "job", arguments: { jobId: art.jobId, wait: 50 } }), tools).verdict, "passed");
    const la = conforms("list_artifacts", await http.callTool({ name: "list_artifacts", arguments: { jobId: art.jobId, wait: 30 } }), tools);
    assert.equal(la.status, "stored", JSON.stringify(la));
    assert.deepEqual(la.files.map((f) => f.path), ["out.txt"]);
    const cancelled = conforms("submit_job", await http.callTool({ name: "submit_job", arguments: { bundleId, type: "shell", action: "run", command: "node -e \"setTimeout(()=>{},20000)\"" } }), tools);
    const cn = conforms("cancel", await http.callTool({ name: "cancel", arguments: { jobId: cancelled.jobId } }), tools);
    assert.equal(cn.ok, true, cn.message);
    await waitFor(() => !["queued", "assigned", "running"].includes(co.c.getJob(cancelled.jobId)?.status), { timeoutMs: 15_000, what: "the cancelled job ends" });
    const rb = conforms("rebench_worker", await http.callTool({ name: "rebench_worker", arguments: { workerId: "no-such-worker" } }), tools);
    assert.equal(rb.ok, false);
    const lr = conforms("list_plugins", await http.callTool({ name: "list_plugins", arguments: {} }), tools);
    assert.ok(lr.plugins.length > 0 && lr.plugins.every((r) => Array.isArray(r.params)));
    conforms("list_agents", await http.callTool({ name: "list_agents", arguments: {} }), tools);
    const ls = conforms("list_sessions", await http.callTool({ name: "list_sessions", arguments: {} }), tools);
    assert.deepEqual(ls.shared, []);
    const ask = conforms("ask_local_model", await http.callTool({ name: "ask_local_model", arguments: { prompt: "hi" } }), tools);
    assert.equal(ask.status, "unavailable", "no model in the test pool");
    await http.close();

    // maison mcp: run and job are answered there; the rest forwarded, with the coordinator's data.
    stdio = new Client({ name: "results-test", version: "0" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo, env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home }, stderr: "pipe" });
    await stdio.connect(transport);
    const stools = (await stdio.listTools()).tools;
    const run = conforms("run", await stdio.callTool({ name: "run", arguments: { wait: 50 } }), stools);
    assert.equal(run.verdict, "passed");
    conforms("job", await stdio.callTool({ name: "job", arguments: { jobId: run.jobId, wait: 0 } }), stools);
    for (const n of ["workers", "list_jobs", "list_models", "list_plugins", "list_agents", "list_sessions"]) conforms(n, await stdio.callTool({ name: n, arguments: {} }), stools);
    conforms("get_logs", await stdio.callTool({ name: "get_logs", arguments: { jobId: run.jobId } }), stools);
    const out = path.join(home, "fetched");
    const fa = conforms("fetch_artifacts", await stdio.callTool({ name: "fetch_artifacts", arguments: { id: art.jobId, out } }), stools);
    assert.deepEqual(fa.jobs.map((j) => [j.status, j.files]), [["downloaded", 1]]);
    assert.equal(fs.readFileSync(path.join(out, "out.txt"), "utf8"), "hi");
    for (const x of stools) assert.ok(x.outputSchema, `${x.name} declares an outputSchema over stdio`);
  } finally {
    if (stdio) await Promise.race([stdio.close(), sleep(5000)]);
    await w.stop();
    await co.close();
    rmQuiet(home);
    rmQuiet(repo);
  }
});

test("groups as data: all-OS fails when one OS fails, a compete flow passes on its own verdict, a dry run is accepted", () => {
  const found = "adds on linux: 4 commits from a1b2c3d (passed) to b2c3d4e (failed)\nbroken by c3d4e5f";
  assert.equal(jobResult({ groupId: "g-1", kind: "bisect", done: true, verdict: "passed", text: found, jobs: [] }).answer, found);
  assert.equal(jobResult({ groupId: "g-1", kind: "shards", done: true, verdict: "passed", text: "x", jobs: [] }).answer, undefined);
  const all = jobResult({ groupId: "g-1", kind: "all-os", done: true, jobs: [{ jobId: "j-1", status: "passed", os: "linux", worker: "a" }, { jobId: "j-2", status: "failed", os: "windows", worker: null }] });
  assert.equal(all.verdict, "failed");
  assert.deepEqual(all.jobs.map((j) => j.verdict), ["passed", "failed"]);
  assert.equal(jobResult({ groupId: "g-2", flow: "compete", done: true, verdict: "passed", jobs: [{ jobId: "j-3", status: "failed" }, { jobId: "j-4", status: "passed" }] }).verdict, "passed");
  const running = jobResult({ groupId: "g-3", kind: "shards", done: false, tests: true, jobs: [{ jobId: "j-5", status: "running" }] }, "call job");
  assert.deepEqual([running.verdict, running.next, running.tests], ["running", "call job", undefined]);
  assert.equal(jobResult({ dryRun: true }).verdict, "accepted");
  for (const r of [all, running, jobResult({ dryRun: true }), jobResult({ jobId: "j-9", status: "queued", waitingBecause: "no free slot" }, "n")]) assert.ok(JobResult.safeParse(r).success, JSON.stringify(r));
});

test("every tool of the catalogue has an output schema, and the helpers' results conform to theirs", () => {
  assert.deepEqual(Object.keys(MCP_OUTPUTS).sort(), MCP_TOOLS.map((t) => t.name).sort());
  const usage = { turns: 2, inputTokens: 10, outputTokens: 5, durationMs: 1200 };
  const events = [{ seq: 0, kind: "user", text: "fix it" }, { seq: 1, kind: "assistant", text: "x".repeat(5000) }, { seq: 2, kind: "approval", text: "may I?", approval: { id: "a-1", title: "Run npm", timeoutAt: 0 } }];
  const sr = sessionResult({ id: "s-1", agent: "claude", status: "approval", title: "t", usage }, "mac-mini", events, [{ id: "a-1", title: "Run npm", timeoutAt: 0 }]);
  assert.ok(SessionResult.safeParse(sr).success, JSON.stringify(sr));
  assert.deepEqual(sr.events.map((e) => e.kind), ["user", "assistant"], "approvals are in approvals, not in events");
  assert.ok(sr.events[1].text.length < 2100, "each event is clipped");
  assert.deepEqual(sr.approvals, [{ approvalId: "a-1", title: "Run npm" }]);
  for (const a of [answerResult(undefined), answerResult({ id: "r-1", status: "running" }), answerResult({ id: "r-2", status: "done", text: "42", model: "m", workerId: "w" })]) assert.ok(AnswerResult.safeParse(a).success, JSON.stringify(a));
  const rr = pluginsResult({ plugins: [{ name: "x", description: "d", from: "repository", params: { n: { type: "int", default: 3, required: true, description: "n" } }, split: { by: ["range"] }, runsOn: [], notOn: ["w: no tool"] }], problems: [] });
  assert.ok(PluginsResult.safeParse(rr).success, JSON.stringify(rr));
  assert.deepEqual(rr.plugins[0].params, [{ name: "n", type: "int", required: true, default: "3", description: "n" }]);
  assert.equal(rr.problems, undefined);
});

test("tools/list is the same, in the same order, on two connections with the same key", async () => {
  const co = await startCoordinator();
  try {
    const a = await httpClient(co.url);
    const b = await httpClient(co.url);
    const la = (await a.listTools()).tools;
    const lb = (await b.listTools()).tools;
    assert.ok(la.length > 5);
    assert.deepEqual(lb, la);
    await a.close();
    await b.close();
  } finally {
    await co.close();
  }
});
