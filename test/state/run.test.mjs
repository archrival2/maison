// `maison run` (push + submit + bounded wait in one command), its exit codes and verdict-first text,
// the push guards, bounded waits, the log budget and the compact worker list (CLI and MCP).
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ROOT, makeRepo, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli, CLI } from "../helpers.mjs";


/** Run the CLI; resolves with exit code, output and how long it took. */
const cli = (url, cwd, args, env = {}) => runCli(args, { url, cwd, env });

/** The node-strings sample as a git repo; `fixed` applies the fix for its deliberate bug. */
function nodeStrings({ fixed = false } = {}) {
  const files = {};
  const src = path.join(ROOT, "samples/node-strings");
  for (const f of ["package.json", "src/strings.js", "test/strings.test.js"]) files[f] = fs.readFileSync(path.join(src, f), "utf8");
  if (fixed) files["src/strings.js"] = files["src/strings.js"].replace("capitalize = (s) => s.toLowerCase()", "capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1)");
  return makeRepo(files);
}

async function pool(t) {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "run-w", maxJobs: 2 });
  t.after(async () => {
    await w.stop();
    await co.close();
  });
  await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 15_000, what: "worker online" });
  return co;
}

test("maison run: one command from push to verdict; exit code matches; failure output is short and names the test", async (t) => {
  const co = await pool(t);

  const ok = await cli(co.url, nodeStrings({ fixed: true }).dir, ["run"]);
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.match(ok.out.split("\n")[0], /^passed: .* on run-w in [\d.]+ s/, "verdict first: passed, worker, time");

  const bad = await cli(co.url, nodeStrings().dir, ["run"]);
  assert.equal(bad.code, 1, bad.out + bad.err);
  const lines = bad.out.trimEnd().split("\n");
  assert.match(lines[0], /^failed: .* on run-w in [\d.]+ s/);
  assert.match(bad.out, /capitalize/, "names the failing test");
  assert.match(bad.out, /test\/strings\.test\.js:7/, "with file:line");
  assert.match(bad.out, /'hello' !== 'Hello'|strictly equal/, "and the message");
  assert.ok(bad.out.length <= 1500, `failure output is ${bad.out.length} characters`);

  const js = await cli(co.url, nodeStrings().dir, ["run", "--json"]);
  assert.equal(js.code, 1);
  const r = JSON.parse(js.out);
  assert.equal(r.verdict, "failed");
  assert.equal(r.exitCode, 1);
  assert.equal(r.task.type, "node");
  assert.equal(r.task.action, "test");
  assert.equal(r.job.failures[0].location, "test/strings.test.js:7");
  assert.ok(r.push.bundleId);
});

test("maison run: bounded wait returns the job and the command to continue (exit 3); waits are capped at 50 s", async (t) => {
  const co = await pool(t);
  const repo = makeRepo({ "package.json": JSON.stringify({ name: "slow", scripts: { test: 'node -e "setTimeout(() => {}, 30000)"' } }) });
  const r = await cli(co.url, repo.dir, ["run", "--wait", "1"]);
  assert.equal(r.code, 3, r.out + r.err);
  assert.ok(r.ms < 15_000, `returned after ${r.ms} ms`);
  const id = r.out.match(/\b(j-[0-9a-f]+)\b/)?.[1];
  assert.ok(id, r.out);
  assert.match(r.out, new RegExp(`maison job ${id} --wait 25`));
  assert.match(r.out.split("\n")[0], /^(queued|running)/);

  const again = await cli(co.url, repo.dir, ["job", id, "--wait", "1"]);
  assert.equal(again.code, 3, again.out + again.err);
  assert.match(again.out, new RegExp(`maison job ${id} --wait 25`));

  const capped = await cli(co.url, repo.dir, ["job", id, "--wait", "0", "--json"]);
  assert.equal(JSON.parse(capped.out).status, "running");
  await cli(co.url, repo.dir, ["cancel", id]);
  await waitFor(() => co.c.getJob(id)?.status === "cancelled", { timeoutMs: 40_000, what: "cancelled" });
  const note = await cli(co.url, repo.dir, ["job", id, "--wait", "999"]);
  assert.match(note.err, /at most 50 s/, "a longer wait is capped, and says so");
  assert.equal(note.code, 2, "cancelled is exit 2");

  // MCP: the tools that wait say so in their schema.
  const mcp = new Client({ name: "t", version: "0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${co.url}/mcp`)));
  const { tools } = await mcp.listTools();
  assert.equal(tools.find((x) => x.name === "job").inputSchema.properties.wait.maximum, 50);
  assert.equal(tools.find((x) => x.name === "get_logs").inputSchema.properties.waitSec.maximum, 50);
  await mcp.close();
});

test("maison run --timeout and the MCP run tool's timeout stop the job and fail it on its timeout; a wait returns within its seconds", async (t) => {
  const co = await pool(t);
  const repo = makeRepo({ "package.json": JSON.stringify({ name: "sleepy", scripts: { test: 'node -e "setTimeout(() => {}, 60000)"' } }) });
  const r = await cli(co.url, repo.dir, ["run", "--timeout", "10", "--wait", "45"]);
  const id = r.out.match(/\b(j-[0-9a-f]+)\b/)?.[1];
  assert.equal(co.c.getJob(id)?.timeoutSec, 10, "stored as given, not the default");
  assert.equal(co.c.getJob(id)?.status, "timeout", r.out + r.err);
  assert.equal(r.code, 2, r.out + r.err);
  assert.ok(r.ms < 40_000, `ended on its timeout, after ${r.ms} ms`);

  // The CLI's MCP server (maison mcp, stdio): its run tool.
  const home = tmpDir("bm-mcp-");
  const mcp = new Client({ name: "t", version: "0" });
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo.dir, env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home }, stderr: "pipe" }));
  try {
    const res = await mcp.callTool({ name: "run", arguments: { path: repo.dir, timeout: 10, wait: 45 } }, undefined, { timeout: 60_000 });
    const text = res.content.map((c) => c.text).join("\n");
    const mid = text.match(/\b(j-[0-9a-f]+)\b/)?.[1];
    assert.equal(co.c.getJob(mid)?.timeoutSec, 10, text);
    assert.equal(co.c.getJob(mid)?.status, "timeout", text);
  } finally {
    await Promise.race([mcp.close(), new Promise((r) => setTimeout(r, 5000))]);
    rmQuiet(home);
  }

  // A bounded wait returns within its seconds, the last answer and the printing included.
  const slow = await cli(co.url, repo.dir, ["run", "--wait", "1"]);
  const sid = slow.out.match(/\b(j-[0-9a-f]+)\b/)?.[1];
  const w = await cli(co.url, repo.dir, ["job", sid, "--wait", "6"]);
  assert.equal(w.code, 3, w.out + w.err);
  // The CLI's own start (node loading it: a second on a slow machine) is not part of the wait.
  const startup = (await cli(co.url, repo.dir, ["version"])).ms;
  // Its seconds plus room for the requests themselves on a busy machine (wsl: 6252 ms); far from the 50 s cap.
  assert.ok(w.ms - startup < 7500, `--wait 6 returned after ${w.ms} ms (the CLI takes ${startup} ms to start)`);
  await cli(co.url, repo.dir, ["cancel", sid]);
  // Its end reaches the coordinator after the cancel: wait for it, or it lands after the database is closed.
  await waitFor(() => !["queued", "assigned", "running"].includes(co.c.getJob(sid)?.status), { timeoutMs: 30_000, what: `${sid} ended after its cancel` });
});

test("maison run refuses a path outside git and an oversized snapshot (exit 2, nothing uploaded); no worker for the job is exit 2", async (t) => {
  const co = await pool(t);
  const notGit = tmpDir("bm-plain-");
  fs.writeFileSync(path.join(notGit, "package.json"), "{}");
  const r1 = await cli(co.url, notGit, ["run", notGit]);
  assert.equal(r1.code, 2, r1.out + r1.err);
  assert.match(r1.out + r1.err, /not inside a git repository/);

  const big = makeRepo({ "package.json": JSON.stringify({ name: "big", scripts: { test: "true" } }) });
  fs.writeFileSync(path.join(big.dir, "blob.bin"), Buffer.alloc(300 * 1024, 7));
  const r2 = await cli(co.url, big.dir, ["run", "--repo", "big"], { MAISON_PUSH_MAX_MB: "0.1" });
  assert.equal(r2.code, 2, r2.out + r2.err);
  assert.match(r2.out + r2.err, /limit/);
  assert.match(r2.out + r2.err, /blob\.bin/, "names the biggest files");
  assert.equal((await (await fetch(`${co.url}/api/repos/big/heads`)).json()).heads.length, 0, "nothing uploaded");

  // An OS the test worker (this machine) doesn't have.
  const otherOs = process.platform === "win32" ? "linux" : "windows";
  const r3 = await cli(co.url, nodeStrings({ fixed: true }).dir, ["run", "--os", otherOs]);
  assert.equal(r3.code, 2, r3.out + r3.err);
  assert.match(r3.out.split("\n")[0], /^error: .*no registered worker/);
  assert.ok(r3.ms < 15_000, "does not wait for a worker that can never come");
  assert.equal(co.c.listJobs(5)[0].status, "cancelled", "the job is not left queued");

  const none = makeRepo({ "README.md": "x\n" });
  const r4 = await cli(co.url, none.dir, ["run"]);
  assert.equal(r4.code, 2);
  assert.match(r4.out + r4.err, /--type/);
});

test("logs: character budget, head + tail with the omitted lines counted; compact worker list (CLI and MCP)", async (t) => {
  const co = await pool(t);
  const repo = makeRepo({ "package.json": JSON.stringify({ name: "chatty", scripts: { test: `node -e "for (let i = 0; i < 2000; i++) console.log('line ' + i + ' ' + 'x'.repeat(40))"` } }) });
  const r = await cli(co.url, repo.dir, ["run", "--json"]);
  assert.equal(r.code, 0, r.out + r.err);
  const id = JSON.parse(r.out).job.jobId;

  const logs = await cli(co.url, repo.dir, ["logs", id]);
  assert.ok(logs.out.length <= 4300, `CLI logs printed ${logs.out.length} characters`);
  assert.match(logs.out, /… \d+ lines omitted \(lines \d+-\d+\) …/);
  assert.match(logs.out, /line 1999 /, "keeps the tail");
  const all = await cli(co.url, repo.dir, ["logs", id, "--budget", "0"]);
  assert.match(all.out, /line 1000 /, "--budget 0 prints everything");

  const mcp = new Client({ name: "t", version: "0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${co.url}/mcp`)));
  const text = async (name, args) => (await mcp.callTool({ name, arguments: args })).content[0].text;
  const page = await text("get_logs", { jobId: id, limit: 2000 });
  assert.ok(page.length <= 4300, `get_logs returned ${page.length} characters`);
  assert.match(page, /… \d+ lines omitted \(lines \d+-\d+\) …/);
  const small = await text("get_logs", { jobId: id, budget: 500 });
  assert.ok(small.length <= 800);

  const compact = await text("workers", {});
  assert.equal(compact.trim().split("\n").length, 1, compact);
  assert.match(compact, /^run-w +\S+ .*online.*0\/2 busy.*up to date/);
  const detail = JSON.parse(await text("workers", { detail: true }));
  assert.equal(detail[0].workerId, "run-w");
  await mcp.close();

  const ws = await cli(co.url, repo.dir, ["workers"]);
  assert.match(ws.out.trim(), /^run-w +\S+ .*online.*0\/2 busy.*up to date/);
  assert.equal(JSON.parse((await cli(co.url, repo.dir, ["workers", "--json"])).out)[0].workerId, "run-w");
});

test("verdict text: compiler errors as file:line, a fallback for unknown output, and the 1,500-character budget", async () => {
  const { formatVerdict, inferTask, workerLine } = await import(pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href);
  assert.equal(
    workerLine({ workerId: "w", os: "windows 11 Pro (10.0.26300) x64", online: true, load: { running: 1, maxConcurrentJobs: 4 }, upToDate: true, capabilities: [{ type: "dotnet", versions: ["10.0.100"] }, { type: "shell", versions: [] }] }),
    "w  windows x64  online  1/4 busy  up to date  dotnet 10.0",
  );
  assert.equal(workerLine({ workerId: "lap", os: "linux 6 x64", online: true, placement: "on-request" }), "lap  linux x64  online  on request only  version unknown");
  const base = { jobId: "j-0123456789", repo: "calc", task: "dotnet/build", worker: "pc-1", durationSec: 12.3 };

  const build = formatVerdict({ ...base, status: "failed", errors: ["/data/worker/jobs/j-0123456789/src/Calc/Calculator.cs(3,50): error CS1002: ; expected [/data/worker/jobs/j-0123456789/src/Calc/Calc.csproj]"] }, { tail: [] });
  assert.match(build, /^failed: calc dotnet\/build on pc-1 in 12\.3 s/);
  assert.match(build, /Calc\/Calculator\.cs:3: error CS1002: ; expected/);
  assert.doesNotMatch(build, /jobs\/j-/, "paths relative to the checkout");
  const again = formatVerdict(
    { ...base, status: "failed", errors: ["/w/jobs/j-0123456789/src/Calc/Calculator.cs(3,50): error CS1002: ; expected [/w/jobs/j-0123456789/src/Calc/Calc.csproj]"] },
    { tail: ["/w/jobs/j-0123456789/src/Calc/Calculator.cs(3,50): error CS1002: ; expected [/w/jobs/j-0123456789/src/Calc/Calc.csproj]", "    1 Error(s)"] },
  );
  assert.equal(again.match(/CS1002/g).length, 1, "the log tail does not repeat an error already listed");

  const weird = formatVerdict({ ...base, status: "failed", outputTail: ["all good so far", "FATAL: disk quota exceeded", "bye"] }, { tail: ["starting", "FATAL: disk quota exceeded", "bye"] });
  assert.match(weird, /FATAL: disk quota exceeded/);

  const huge = formatVerdict(
    { ...base, status: "failed", tests: { total: 40, passed: 0, failed: 40, skipped: 0 }, failures: Array.from({ length: 40 }, (_, i) => ({ name: `Test${i}`, message: "x".repeat(400), location: `T.cs:${i}` })) },
    { tail: Array.from({ length: 50 }, (_, i) => "tail ".repeat(30) + i) },
  );
  assert.ok(huge.length <= 1500, `${huge.length} characters`);
  assert.match(huge, /Test0 .*T\.cs:0/);
  assert.match(huge, /maison logs j-0123456789/);

  const t = (files) => {
    const d = tmpDir("bm-infer-");
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      fs.writeFileSync(path.join(d, f), c);
    }
    return inferTask(d);
  };
  assert.equal(t({ "a.slnx": "" }).type, "dotnet");
  assert.equal(t({ "src/App/App.csproj": "" }).type, "dotnet");
  assert.equal(t({ "package.json": JSON.stringify({ scripts: { test: "x" } }) }).type, "node");
  assert.equal(t({ "package.json": JSON.stringify({ scripts: {} }) }), undefined, "no test script: can't tell");
  assert.equal(t({ "README.md": "" }), undefined);
});

test("worker: failing tests carry file:line (node:test and dotnet)", async () => {
  const { parseTestOutput } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/summarize.js")).href);
  const node = parseTestOutput([
    "✖ failing tests:",
    "",
    "test at test/strings.test.js:7:1",
    "✖ capitalize (0.28975ms)",
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
  ]);
  assert.deepEqual(node.failures[0], { name: "capitalize", id: "\tcapitalize", message: "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:", location: "test/strings.test.js:7" });
  const dn = parseTestOutput([
    "  Failed Calc.Tests.CalculatorTests.Subtract_ReturnsDifference [3 ms]",
    "  Error Message:",
    "   Assert.Equal() Failure: Values differ",
    "  Stack Trace:",
    "     at Calc.Tests.CalculatorTests.Subtract_ReturnsDifference() in /w/jobs/j-ab12/src/Calc.Tests/CalculatorTests.cs:line 14",
  ]);
  assert.equal(dn.failures[0].location, "Calc.Tests/CalculatorTests.cs:14");
});

test("a worker that was never registered is refused at once (CLI before pushing, HTTP and MCP), naming the known ones", async (t) => {
  const co = await pool(t);
  const repo = nodeStrings({ fixed: true });
  const r = await cli(co.url, repo.dir, ["run", "--repo", "typo", "--worker", "no-such-worker-xyz", "--wait", "10"]);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out + r.err, /unknown worker no-such-worker-xyz; known: run-w/);
  assert.ok(r.ms < 10_000);
  assert.equal((await (await fetch(`${co.url}/api/repos/typo/heads`)).json()).heads.length, 0, "refused before pushing");

  const pushed = JSON.parse((await cli(co.url, repo.dir, ["push", "--json"])).out);
  const http = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId: pushed.bundleId, type: "node", action: "test", requirements: { workerId: "nope" } }) });
  assert.equal(http.status, 400);
  assert.match((await http.json()).error, /unknown worker nope; known: run-w/);

  const mcp = new Client({ name: "t", version: "0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${co.url}/mcp`)));
  const res = await mcp.callTool({ name: "submit_job", arguments: { bundleId: pushed.bundleId, type: "node", action: "test", requirements: { workerId: "nope" } } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /unknown worker nope/);
  await mcp.close();
});

test("logs with no offset show the start and the end of the whole log within the budget (MCP and CLI)", async (t) => {
  const co = await pool(t);
  const repo = makeRepo({ "package.json": JSON.stringify({ name: "long", scripts: { test: `node -e "for (let i = 0; i < 5000; i++) console.log('row ' + i)"` } }) });
  const id = JSON.parse((await cli(co.url, repo.dir, ["run", "--json"])).out).job.jobId;
  const total = co.c.getJob(id).logLines;
  const last = co.c.getLogs(id, total - 1, 1).lines[0];

  const mcp = new Client({ name: "t", version: "0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${co.url}/mcp`)));
  const page = (await mcp.callTool({ name: "get_logs", arguments: { jobId: id } })).content[0].text;
  await mcp.close();
  const [header, ...body] = page.split("\n");
  const text = body.join("\n");
  assert.match(text, /^\[maison\] assigned to run-w/, "starts at line 0");
  assert.ok(text.includes("row 4999"), "includes the end of the output");
  assert.ok(text.endsWith(last), "ends with the last line of the log");
  assert.ok(text.length <= 4000, `${text.length} characters of log text`);
  assert.match(text, /… \d+ lines omitted \(lines \d+-\d+\) …/);
  assert.match(header, /offset \d+/, "says how to page the omitted lines");

  const c = await cli(co.url, repo.dir, ["logs", id]);
  assert.match(c.out, /^\[maison\] assigned to run-w/);
  assert.ok(c.out.trimEnd().endsWith(last));
  assert.ok(c.out.length <= 4100, `${c.out.length}`);
});
