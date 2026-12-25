// Sweeps for agents. One `run` (CLI or MCP) with over: split across the pool, placeholders per piece, one
// result, outputs gathered into one folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { FakeWorker, makeRepo, ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli } from "../helpers.mjs";
import { parseOver, usesShardVars } from "../../packages/shared/dist/index.js";
import { shardArgs, shardCommand } from "../../packages/worker/dist/runner.js";

const cli = (url, home, ...args) => runCli(args, { url, home });

test("over: ranges, number lists and value lists; reserved names and bad ranges refused", () => {
  assert.deepEqual(parseOver("n=1..200"), { name: "n", frames: "1-200", count: 200 });
  assert.deepEqual(parseOver("seed = 5-8"), { name: "seed", frames: "5-8", count: 4 });
  assert.deepEqual(parseOver("1..3"), { frames: "1-3", count: 3 });
  assert.deepEqual(parseOver("seed=3,17,40-42"), { name: "seed", frames: "3,17,40-42", count: 5 });
  assert.deepEqual(parseOver("size=small, medium,large"), { name: "size", items: ["small", "medium", "large"], count: 3 });
  assert.deepEqual(parseOver("n=1..3,20..22,7"), { name: "n", frames: "1-3,20-22,7", count: 7 });
  // Leading zeros are part of the value, as in a shell's {008..011}.
  assert.deepEqual(parseOver("id=001,042,7"), { name: "id", items: ["001", "042", "7"], count: 3 });
  assert.deepEqual(parseOver("id=008..011"), { name: "id", items: ["008", "009", "010", "011"], count: 4 });
  assert.deepEqual(parseOver("month=2024-01,2024-02"), { name: "month", items: ["2024-01", "2024-02"], count: 2 });
  assert.throws(() => parseOver("shard=1..4"), /placeholder of its own/);
  assert.throws(() => parseOver("n=9..2"), /backwards/);
  assert.throws(() => parseOver("n="), /no values/);
});

test("a piece's placeholders: {values} {from} {to} {shard} {shards} in the command; {values} as an argument is one per value", async () => {
  const job = { shard: { index: 1, count: 4, start: 5, end: 7 } };
  assert.match(shardCommand("sim {values} {from}-{to} {shard}/{shards}", job), /^sim .?5.? .?6.? .?7.? 5-7 2\/4$/);
  const { planSteps } = await import("../../packages/worker/dist/runner.js");
  const each = planSteps({ jobId: "j", repoName: "r", type: "shell", action: "run", command: "node check.mjs --seed {value} --piece {shard}", args: [], env: {}, timeoutSec: 60, shard: { ...job.shard, valueName: "seed" } }, "/tmp/x", "/tmp/x/res");
  assert.deepEqual(each.map((s) => [s.name, s.cmd, s.each]), [5, 6, 7].map((v) => [`seed=${v}`, `node check.mjs --seed ${v} --piece 2`, String(v)]), "{value}: once per value");
  assert.deepEqual(shardArgs(["--n", "{values}", "out-{shard}.txt"], job), ["--n", "5", "6", "7", "out-2.txt"]);
  assert.deepEqual(shardArgs(["{values}"], { shard: { index: 0, count: 1, items: ["a b", "c"] } }), ["a b", "c"]);
  assert.equal(usesShardVars({ command: "x {from}" }), true);
  assert.equal(usesShardVars({ command: "x {start}", args: ["{items}"] }), false, "the first placeholders work on every worker");
});

test("a value reaches the program as it is, also inside quotes in the command", async () => {
  const { planSteps } = await import("../../packages/worker/dist/runner.js");
  const win = process.platform === "win32";
  const dir = tmpDir("bm-value-");
  fs.writeFileSync(path.join(dir, "show.mjs"), "console.log(JSON.stringify(process.argv.slice(2)));");
  fs.writeFileSync(path.join(dir, "show.sh"), 'node show.mjs "$@"');
  const items = ["a b", "$HOME `id` $(id)", "it's", 'say "hi"', "x\\d+", "a & b", "C:\\my dir\\", 'x\\"y', "*.mjs", "a;touch hurt"];
  const forms = [["{value} \"in {value}\" --a={value}", (v) => [v, `in ${v}`, `--a=${v}`]], ...(win ? [] : [["'one {value}' \\\"{value} \"q\\\" {value}\"", (v) => [`one ${v}`, `"${v}`, `q" ${v}`]], ["{value} # don't {value}", (v) => [v]],
    // Text that is a command again: in "$(...)", in backticks and for another shell.
    ['"$(node show.mjs {value})" "`node show.mjs {value}`" "\\$({value}"', (v) => [JSON.stringify([v]), JSON.stringify([v]), `$(${v}`]],
    ['"$(node show.mjs "in {value}" $(echo ")") {value})"', (v) => [JSON.stringify([`in ${v}`, ")", v])]],
    ['; sh -c "node show.mjs {value} | cat"', (v) => [v]], ["; bash -c 'node show.mjs {value}'", (v) => [v]],
    ["; bash -ec 'node show.mjs \"in {value}\"'", (v) => [`in ${v}`]], ["; sh -c \"node show.mjs '{value}' \\\"{value}\\\"\"", (v) => [v, v]],
    ['; sh show.sh --desc "in {value}" -c "{value}"', (v) => ["--desc", `in ${v}`, "-c", v]],
    ["\n# it's\nnode show.mjs {value} \n# don't", (v) => [v]]])];
  try {
    for (const [form, want] of forms) {
      const own = /^[;\n]/.test(form);
      const steps = planSteps({ jobId: "j", repoName: "r", type: "shell", action: "run", command: own ? form.slice(1) : `node show.mjs ${form}`, args: ["with {value}"].slice(own || form.includes("#") ? 1 : 0), env: {}, timeoutSec: 60, shard: { index: 0, count: 1, items } }, dir, dir);
      for (const [i, s] of steps.entries()) assert.deepEqual(JSON.parse(execSync(s.cmd, { cwd: dir, encoding: "utf8" })), [...want(items[i]), ...(own || form.includes("#") ? [] : [`with ${items[i]}`])], s.cmd);
    }
    assert.deepEqual(fs.readdirSync(dir), ["show.mjs", "show.sh"], "no value ran as a command");
  } finally {
    rmQuiet(dir);
  }
});

test("maison run --over: one call, pieces across the pool, one result, outputs gathered in one folder", async () => {
  const co = await startCoordinator();
  const a = startRealWorker(co.url, { workerId: "a", maxJobs: 2 });
  const b = startRealWorker(co.url, { workerId: "b", maxJobs: 2 });
  const repo = makeRepo({
    "sweep.mjs": `import fs from "node:fs";
fs.mkdirSync("out", { recursive: true });
fs.writeFileSync("out/last.txt", process.argv.at(-1));
for (const n of process.argv.slice(2)) { fs.writeFileSync("out/result-" + n + ".txt", String(Number(n) * Number(n))); console.log("n=" + n + " square=" + Number(n) * Number(n)); }
`,
  });
  const home = tmpDir("bm-cli-");
  const out = path.join(tmpDir("bm-out-"), "results");
  try {
    await waitFor(() => co.c.workers.size === 2 && [...co.c.workers.values()].every((w) => w.status === "online"), { timeoutMs: 30_000, what: "two workers" });
    const r = await cli(co.url, home, "run", repo.dir, "--over", "n=1..12", "--shards", "4", "--command", "node sweep.mjs {n}", "--artifacts", "out/**", "--out", out, "--wait", "50");
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^passed: /);
    assert.match(r.out, /4 pieces/);
    const logs = fs.readdirSync(path.join(out, "logs")).sort();
    assert.deepEqual(logs, ["piece-1.log", "piece-2.log", "piece-3.log", "piece-4.log"]);
    assert.equal(fs.readFileSync(path.join(out, "logs", "piece-2.log"), "utf8"), "n=4 square=16\nn=5 square=25\nn=6 square=36\n");
    const files = fs.readdirSync(path.join(out, "out")).sort((x, y) => parseInt(x.slice(7)) - parseInt(y.slice(7)));
    // A name that every piece used: each one's file is there, in a folder of its own.
    assert.deepEqual([1, 2, 3, 4].map((n) => fs.readFileSync(path.join(out, `piece-${n}`, "out", "last.txt"), "utf8")), ["3", "6", "9", "12"]);
    assert.match(r.out, /16 files from 4 pieces -> .*out\/last\.txt: made by several pieces, so each piece's is in piece-1\/ and so on/);
    assert.equal(files.length, 12);
    assert.equal(fs.readFileSync(path.join(out, "out", "result-12.txt"), "utf8"), "144");
    const g = co.c.groupJobs(co.c.listJobs(20).find((j) => j.groupId)?.groupId);
    assert.equal(new Set(g.map((j) => j.workerId)).size, 2, "both machines took pieces");

    // The same folder again: an earlier run's logs stay without --force, and a log that can't be read isn't left out quietly.
    const { getLogs } = co.c;
    co.c.getLogs = function (id, ...a) {
      if (this.getJob(id).shard?.index === 1) throw new Error("the disk is gone");
      return getLogs.call(this, id, ...a);
    };
    fs.rmSync(path.join(out, "logs", "piece-2.log"));
    const again = (...o) => cli(co.url, home, "run", repo.dir, "--over", "n=5..8", "--shards", "4", "--command", "node sweep.mjs {n}", "--out", out, "--wait", "50", ...o);
    const kept = await again();
    assert.equal(kept.code, 2, kept.out + kept.err);
    assert.match(kept.out, /3 already there, not overwritten .*piece-1\.log, piece-3\.log, piece-4\.log\n.*1 could not be read whole and is not there: piece-2\.log \(/);
    assert.match(fs.readFileSync(path.join(out, "logs", "piece-1.log"), "utf8"), /^n=1 /);
    assert.ok(!fs.existsSync(path.join(out, "logs", "piece-2.log")));
    co.c.getLogs = getLogs;
    const forced = await again("--force", "--json");
    assert.equal(forced.code, 0, forced.out + forced.err);
    assert.equal(fs.readFileSync(path.join(out, "logs", "piece-1.log"), "utf8"), "n=5 square=25\n");

    // Not waited for: what to run next names the whole split.
    const left = JSON.parse((await cli(co.url, home, "run", repo.dir, "--over", "n=1..2", "--command", "node -e \"setTimeout(() => {}, 3000)\" {n}", "--wait", "0", "--json")).out);
    assert.equal(left.continueWith, `maison job ${left.job.groupId} --wait 25`);

    // A value list, with an argument that is exactly {size}: one argument per value.
    const l = await cli(co.url, home, "run", repo.dir, "--over", "size=7,x y,\\d+", "--shard-size", "2", "--command", "node -e \"console.log(JSON.stringify(process.argv.slice(1)))\"", "--arg", "{size}", "--wait", "50", "--out", path.join(out, "list"));
    assert.equal(l.code, 0, l.out + l.err);
    assert.match(l.out, /2 pieces/);
    assert.deepEqual(fs.readdirSync(path.join(out, "list", "logs")).sort(), ["piece-1.log", "piece-2.log"]);
    // {size} is one value: the command runs once per value.
    assert.equal(fs.readFileSync(path.join(out, "list", "logs", "piece-1.log"), "utf8"), '["7"]\n["x y"]\n');
    assert.equal(fs.readFileSync(path.join(out, "list", "logs", "piece-2.log"), "utf8"), '["\\\\d+"]\n', "a value isn't a file name: its backslash stays");

    // Refusals before anything is pushed or queued.
    const bad = await cli(co.url, home, "run", repo.dir, "--shards", "3", "--command", "x");
    assert.equal(bad.code, 2);
    assert.match(bad.err, /use over to split a command/, "shards with a command and no over: a test split doesn't take a command");
    const both = await cli(co.url, home, "run", repo.dir, "--over", "n=1..4", "--shards", "2", "--shard-size", "2", "--command", "x");
    assert.match(both.err, /not both/);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    await co.close();
    rmQuiet(home);
  }
});

test("pieces using the newer placeholders never go to a worker that doesn't fill them", async () => {
  const co = await startCoordinator();
  const old = new FakeWorker(co.url, "old", { features: ["jobAck", "shards", "plugins", "stages"] });
  const repo = makeRepo();
  try {
    await old.connect();
    const { cliPush } = await import("../helpers.mjs");
    const { bundleId } = await cliPush(co.url, repo.dir);
    const post = (body) => fetch(co.url + "/api/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const fresh = await post({ bundleId, type: "shell", action: "run", command: "echo {from}", shards: { frames: "1-4" } });
    assert.equal(fresh.status, 409, JSON.stringify(fresh.body));
    const classic = await post({ bundleId, type: "shell", action: "run", command: "echo {start}", shards: { frames: "1-4" } });
    assert.ok(classic.body.groupId, "the first placeholders still go to it");
  } finally {
    old.ws?.close();
    await co.close();
  }
});

const CHECK = `// Fails for seeds divisible by 7.
const seed = Number(process.argv[2]);
if (seed % 7 === 0) { console.error("seed " + seed + ": invariant broken"); process.exit(1); }
console.log("seed " + seed + " ok");
`;

test("a sweep runs every value and names the ones that failed; --fail-fast stops; finished pieces count", async () => {
  const co = await startCoordinator();
  const a = startRealWorker(co.url, { workerId: "a", maxJobs: 2 });
  const repo = makeRepo({ "check.mjs": CHECK });
  const home = tmpDir("bm-cli-");
  try {
    await waitFor(() => [...co.c.workers.values()].some((w) => w.status === "online"), { timeoutMs: 30_000, what: "worker" });
    const r = await cli(co.url, home, "run", repo.dir, "--over", "seed=1..30", "--shard-size", "4", "--command", "node check.mjs {seed}", "--wait", "50");
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /^failed: .*\(node check\.mjs \{seed\}\): failed for seed=7,14,21,28; 26 of 30 items passed/, r.out);
    assert.doesNotMatch(r.out, /cancelled/);
    assert.match(r.out, /seed=7: seed 7: invariant broken/);
    const ff = await cli(co.url, home, "run", repo.dir, "--over", "seed=1..30", "--shard-size", "2", "--shards", "15", "--command", "node check.mjs {seed}", "--fail-fast", "--wait", "50");
    assert.match(ff.err, /not both/, "shards and shard size together are refused");
    const f2 = await cli(co.url, home, "run", repo.dir, "--over", "seed=1..30", "--shard-size", "2", "--command", "node check.mjs {seed}", "--fail-fast", "--wait", "50");
    assert.equal(f2.code, 1, f2.out + f2.err);
    const m = f2.out.match(/; (\d+) of 30 items done/);
    assert.ok(m, f2.out);
    assert.ok(Number(m[1]) >= 6, `finished pieces' items count (${m[1]})`);
  } finally {
    await a.stop();
    await co.close();
    rmQuiet(home);
  }
});

test("MCP run: a relative out lands under the client's root, an absolute one exactly there", async (t) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { ListRootsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const { pathToFileURL } = await import("node:url");
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "a", maxJobs: 2 });
  const repo = makeRepo({ "check.mjs": CHECK });
  const home = tmpDir("bm-mcp-");
  const elsewhere = tmpDir("bm-mcp-cwd-");
  const client = new Client({ name: "test-agent", version: "0" }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(repo.dir).href, name: "repo" }] }));
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, "packages/cli/dist/index.js"), "mcp"], cwd: elsewhere, env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home }, stderr: "pipe" });
  try {
    await waitFor(() => [...co.c.workers.values()].some((x) => x.status === "online"), { timeoutMs: 30_000, what: "worker" });
    await client.connect(transport);
    const call = async (args) => (await client.callTool({ name: "run", arguments: { command: "node check.mjs {seed}", over: "seed=1..10", wait: 50, ...args } })).content[0].text;
    const rel = await call({ out: "results" });
    assert.match(rel, /failed for seed=7; 9 of 10 items passed/, rel);
    assert.ok(fs.existsSync(path.join(repo.dir, "results", "logs")), rel);
    assert.deepEqual(fs.readdirSync(repo.dir).filter((f) => / /.test(f)), [], "no folder named after a label");
    const abs = path.join(tmpDir("bm-abs-"), "sweep-out");
    await call({ out: abs, path: repo.dir });
    assert.ok(fs.existsSync(path.join(abs, "logs")));
    assert.deepEqual(fs.readdirSync(elsewhere), [], "nothing written where the server started");
  } finally {
    await Promise.race([client.close(), new Promise((r) => setTimeout(r, 5000))]);
    try {
      if (transport.pid) process.kill(transport.pid, "SIGKILL");
    } catch {}
    await w.stop();
    await co.close();
    rmQuiet(home);
  }
});
