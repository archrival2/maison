// What a worker runs for a job (planSteps): it looks from the job's cwd up to the repository root for
// global.json, lockfiles and packageManager, and installs where the lockfile is. And Microsoft.Testing.Platform runs that do not
// reference the TRX extension (found with a real xunit.v3 solution: "Unknown option '--nodeReuse'", "Unknown option
// '--report-trx'").
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, rmQuiet, tmpDir } from "../helpers.mjs";

const { planSteps, jobEnv } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/runner.js")).href);
const job = (o) => ({ jobId: "j-1", repoName: "r", type: "dotnet", action: "test", args: [], env: {}, timeoutSec: 60, ...o });

function tree(files) {
  const dir = tmpDir("bm-plan-");
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  return dir;
}

test("jobs of one machine share NuGet's locks, though each has its own temp folder", () => {
  // Without it, two restores at once write the same package over each other in the shared cache.
  assert.equal(jobEnv("/c", job()).NUGET_SCRATCH, path.join("/c", "nuget", "scratch"));
});

test("dotnet on Microsoft.Testing.Platform: global.json found above cwd; no MSBuild switches or TRX flags the test apps reject", () => {
  const mtp = JSON.stringify({ sdk: { version: "10.0.100" }, test: { runner: "Microsoft.Testing.Platform" } });
  const root = tree({ "global.json": mtp, "tests/A.Tests/A.Tests.csproj": '<PackageReference Include="xunit.v3" />' });
  const results = path.join(root, "results");
  for (const cwd of [root, path.join(root, "tests")]) {
    const [s] = planSteps(job(), cwd, results, root);
    assert.match(s.cmd, /^dotnet test /);
    assert.doesNotMatch(s.cmd, /nodeReuse/, s.cmd);
    assert.doesNotMatch(s.cmd, /--report-trx|--logger/, s.cmd);
    assert.match(s.cmd, /--results-directory/);
  }
  // With the TRX extension referenced (here centrally), TRX is asked for.
  fs.writeFileSync(path.join(root, "Directory.Packages.props"), '<PackageVersion Include="Microsoft.Testing.Extensions.TrxReport" Version="2.0.0" />');
  assert.match(planSteps(job(), path.join(root, "tests"), results, root)[0].cmd, /--report-trx/);

  // VSTest (no MTP opt-in) keeps its loggers and the MSBuild switch.
  const vs = tree({ "A.sln": "" });
  const v = planSteps(job(), vs, results, vs)[0].cmd;
  assert.match(v, /-nodeReuse:false/);
  assert.match(v, /--logger/);
});

test("node: the lockfile and packageManager above cwd decide the package manager, and install runs where the lockfile is", () => {
  const root = tree({
    "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "packages/api/package.json": JSON.stringify({ name: "api", scripts: { test: "node --test" }, dependencies: { shared: "workspace:*" } }),
  });
  const steps = planSteps(job({ type: "node", cwd: "packages/api" }), path.join(root, "packages/api"), path.join(root, "results"), root);
  assert.deepEqual(steps.map((s) => s.name), ["install", "test"]);
  assert.equal(steps[0].cmd, "pnpm install --frozen-lockfile");
  assert.equal(steps[0].cwd, root, "install at the lockfile's folder");
  assert.equal(steps[1].cwd, undefined, "the test runs in the job's cwd");
  assert.match(steps[1].cmd, /^pnpm test/);

  // packageManager without a lockfile (yarn berry style)
  const y = tree({ "package.json": JSON.stringify({ name: "y", packageManager: "yarn@4.5.0", dependencies: { a: "1" }, scripts: { test: "x" } }), "sub/package.json": "{}" });
  const ys = planSteps(job({ type: "node", cwd: "sub" }), path.join(y, "sub"), path.join(y, "results"), y);
  assert.match(ys[0].cmd, /^yarn install/);
  assert.equal(ys[0].cwd, y);
});

test("job environment: no git revision stamped into assemblies for build/test (every push is a new commit, which would rebuild every project); publish and pack keep it", async () => {
  const { jobEnv } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/runner.js")).href);
  for (const action of ["build", "test", "restore"]) {
    const e = jobEnv("/c", job({ action }));
    assert.equal(e.EnableSourceControlManagerQueries, "false", action);
    assert.equal(e.EnableSourceLink, "false", action);
  }
  for (const action of ["publish", "pack"]) assert.equal(jobEnv("/c", job({ action })).EnableSourceControlManagerQueries, undefined, action);
  assert.equal(jobEnv("/c", job({ env: { EnableSourceLink: "true" } })).EnableSourceLink, "true", "a job's own env wins");
});

test("MSBuild node reuse only in workspaces that persist (warm); fresh checkouts keep it off", () => {
  const root = tree({ "A.sln": "" });
  const results = path.join(root, "results");
  for (const action of ["build", "test"]) {
    assert.match(planSteps(job({ action }), root, results, root)[0].cmd, /-nodeReuse:false/, `${action}, fresh`);
    assert.doesNotMatch(planSteps(job({ action }), root, results, root, { nodeReuse: true })[0].cmd, /nodeReuse/, `${action}, warm`);
  }
  assert.equal(jobEnv("/c", job()).MSBUILDDISABLENODEREUSE, "1");
  assert.equal(jobEnv("/c", job(), { nodeReuse: true }).MSBUILDDISABLENODEREUSE, undefined);
});

test("FFmpeg: a damaged packet that it left out is a note; a part it can't read is a failure, although it ends with 0", async () => {
  const { OutputWatch, judge } = await import("../../packages/worker/dist/plugin.js");
  const { loadDefinitions } = await import("../../packages/shared/dist/index.js");
  for (const name of ["ffmpeg", "ffmpeg-encode", "audio-transcode"]) {
    const plugin = loadDefinitions([path.join(ROOT, "plugins")]).plugins.get(name);
    const run = (status, ...lines) => {
      const w = new OutputWatch(plugin);
      w.item = name === "audio-transcode" ? "a.mp3" : undefined;
      w.feed(lines.map((l) => (/premature/.test(l) ? `${l}\n` : `${l}: Invalid data found when processing input\n`)).join(""), "stderr");
      const r = { status, summary: { errors: [], failures: [], steps: [] } };
      judge(plugin, { plugin: { params: {}, install: {} } }, w, r);
      return [r.status, r.summary.note];
    };
    assert.deepEqual(run("passed", "[aist#0:0/mp3 @ 0x1] [dec:mp3float @ 0x2] Error submitting packet to decoder", "Error while decoding stream #0:0", "[aist#0:0/flac @ 0x1] [dec:flac @ 0x2] Decoding error"), ["passed", `the input is damaged or cut short, and FFmpeg left out what it couldn't read${name === "audio-transcode" ? ": a.mp3" : ""}`], name);
    assert.match(run("passed", "[in#0/mov @ 0x1] stream 0, offset 0x5: partial file\n[dec:aac @ 0x2] Error submitting packet to decoder").join(), /^failed,the input is cut short/, name);
    assert.match(run("passed", "[in#0/matroska,webm @ 0x1] File ended prematurely").join(), /^passed,the input is damaged or cut short/, name);
    assert.equal(run("passed", "[in#0/concat @ 0x1] Error during demuxing")[0], "failed", name);
    assert.match(run("failed", "Error submitting packet to decoder", "[in#0 @ 0x1] Error opening input")[1], /can read: .*Error opening input/, name);
  }
});

test("what an agent writes isn't a test result; a command that ended with 0 says why it failed; a .NET piece whose classes never ran fails", async () => {
  const { runSteps } = await import("../../packages/worker/dist/runner.js");
  const dir = tmpDir("bm-said-");
  fs.writeFileSync(path.join(dir, "say.mjs"), "console.log(process.argv[2].replaceAll('|', '\\n'))");
  const say = (name, text, o = {}) => ({ name, cmd: `node say.mjs "${text}"`, ...o });
  const run = async (type, ...steps) => {
    const r = await runSteps({ job: { jobId: "j-1", repoName: "r", type, action: "test", args: [], env: {}, timeoutSec: 60 }, steps, cwd: dir, env: process.env, resultsDir: dir, emit: () => {} }).done;
    return [r.status, r.summary.tests?.failed, r.summary.note];
  };
  const bad = "Tests: 1 failed, 2 passed, 3 total";
  const good = "Tests: 3 passed, 3 total";
  assert.deepEqual(await run("agent", say("agent codex (ask)", bad)), ["passed", undefined, undefined]);
  assert.deepEqual(await run("agent", say("agent codex (patch)", bad), say("diff", "x"), say("test", good)), ["passed", 0, undefined]);
  assert.equal((await run("agent", say("agent codex (patch)", good), say("test", bad)))[0], "failed");
  assert.deepEqual(await run("shell", say("command", bad)), ["failed", 1, "the command ended with 0, but its output shows failed tests"]);
  // Which classes ran is read from the report: the console lines of projects that run at once get mixed.
  const piece = (...names) => {
    fs.writeFileSync(path.join(dir, "r.trx"), `<TestRun><Results>${names.map((n) => `<UnitTestResult testName="${n}" outcome="Passed" />`).join("")}</Results><Counters total="${names.length}" passed="${names.length}" failed="0" /></TestRun>`);
    return run("dotnet", say("test", "x", { expected: ["N.A", "Cart"] }));
  };
  assert.equal((await piece("N.A.x(s: &quot;p&#xA;q&quot;)", "Cart.total"))[0], "passed");
  assert.match((await piece("N.A.x", "Cartoon.x")).join(), /^failed,0,listed, but none of their tests ran: Cart /);
  assert.match((await piece()).join(), /^failed,.*listed, but none of their tests ran: N\.A, Cart /);
  rmQuiet(dir);
});

test("a line that comes in two parts is one line, whatever stderr says in between: for the test counts and for a render's frames", async () => {
  const { runSteps } = await import("../../packages/worker/dist/runner.js");
  const { OutputWatch } = await import("../../packages/worker/dist/plugin.js");
  const dir = tmpDir("bm-lines-");
  fs.writeFileSync(path.join(dir, "t.js"), `process.stdout.write("test result: FAI"); setTimeout(() => process.stderr.write("a warning\\n"), 100); setTimeout(() => { process.stdout.write("LED. 12 passed; 3 failed; 0 ignored"); process.exitCode = 1; }, 200);`);
  const watch = new OutputWatch({ progress: { item: "Saved: '(.+)'" }, failures: [] });
  const job = { jobId: "j-1", repoName: "r", type: "rust", action: "test", args: [], env: {}, timeoutSec: 60 };
  const r = await runSteps({ job, steps: [{ name: "test", cmd: "node t.js" }], cwd: dir, env: process.env, resultsDir: dir, emit: () => {} }).done;
  assert.deepEqual([r.summary.tests?.passed, r.summary.tests?.failed], [12, 3]);

  watch.feed("Saved: '/o/0001.png'\nSaved: '/o/00", "stdout");
  watch.feed("a warning\n", "stderr");
  watch.feed("02.png'\n", "stdout");
  watch.end();
  assert.equal(watch.done, 2);
  rmQuiet(dir);
});

test("a job's arguments reach the program as given: a backslash too", { skip: process.platform === "win32" && "cmd keeps a bare backslash" }, async () => {
  const { q } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/adapters.js")).href);
  const { execSync } = await import("node:child_process");
  for (const a of ["Test\\w+", "a\\:b", "C:\\x", "plain/path-1.txt"]) assert.equal(execSync(`printf %s ${q(a)}`, { encoding: "utf8" }), a);
  assert.equal(q("plain/path-1.txt"), "plain/path-1.txt");
});
