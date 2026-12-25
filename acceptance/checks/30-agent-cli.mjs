// What a coding agent uses: `maison run` to a verdict, bounded waits, clear errors, the size guard,
// concurrent runs, and MCP answers that stay small.
import fs from "node:fs";
import path from "node:path";
import { jobIdIn, takesUnpinned, wid } from "../lib.mjs";

const LIMIT_CALL = 50; // seconds any one call may block
const BUDGET = 1500; // characters of failure output

const nodeRepo = (ctx, name, failing) =>
  ctx.makeRepo(name, {
    "package.json": JSON.stringify({ name, version: "1.0.0", private: true, scripts: { test: "node --test" } }, null, 2),
    "strings.js": "exports.shout = (s) => s.toUpperCase() + '!';\nexports.slug = (s) => s.trim().toLowerCase().replace(/\\s+/g, '-');\n",
    "strings.test.js":
      `const test = require("node:test");\nconst assert = require("node:assert");\nconst { shout, slug } = require("./strings");\n` +
      `test("shout adds an exclamation mark", () => assert.strictEqual(shout("hi"), "HI!"));\n` +
      `test("slug_joins_words_with_dashes", () => assert.strictEqual(slug("  Hello Big World "), ${failing ? '"hello_big_world"' : '"hello-big-world"'}));\n` +
      // Noise, so the failure has to be picked out of a longer log.
      `for (let i = 0; i < 40; i++) test("filler " + i, () => assert.ok(true));\n`,
  });

/** The .NET major every .NET worker has (net8.0 ... net11.0), or undefined. */
export async function dotnetTfm(ctx) {
  const majors = (await ctx.online()).map((w) => (w.capabilities ?? []).find((c) => c.type === "dotnet")?.versions ?? []).filter((v) => v.length).map((v) => Math.max(...v.map((x) => parseInt(x))));
  return majors.length ? `net${Math.min(...majors)}.0` : undefined;
}
export const dotnetRepo = (ctx, name, tfm, failing) =>
  ctx.makeRepo(name, {
    "Calc.slnx": `<Solution>\n  <Project Path="src/Calc/Calc.csproj" />\n  <Project Path="tests/Calc.Tests/Calc.Tests.csproj" />\n</Solution>\n`,
    "src/Calc/Calc.csproj": `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${tfm}</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>\n`,
    "src/Calc/Calculator.cs": "namespace Calc;\npublic static class Calculator { public static int Add(int a, int b) => a + b; public static int Mul(int a, int b) => a * b; }\n",
    "tests/Calc.Tests/Calc.Tests.csproj": `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${tfm}</TargetFramework><IsPackable>false</IsPackable></PropertyGroup>
<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" /><PackageReference Include="xunit" Version="2.9.2" /><PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" /></ItemGroup>
<ItemGroup><ProjectReference Include="../../src/Calc/Calc.csproj" /></ItemGroup></Project>\n`,
    "tests/Calc.Tests/CalcTests.cs":
      `using Xunit;\nnamespace Calc.Tests;\npublic class CalcTests {\n  [Fact] public void Add_TwoNumbers() => Assert.Equal(5, Calculator.Add(2, 3));\n` +
      `  [Fact] public void Multiply_ReturnsProduct() => Assert.Equal(${failing ? 7 : 6}, Calculator.Mul(2, 3));\n}\n`,
  });

async function verdictCases(ctx, cases) {
  for (const c of cases) {
    const r = await ctx.runToVerdict(c.dir);
    const first = r.last.out.split("\n")[0];
    ctx.check(`${c.name}: exit ${c.want}`, r.last.code === c.want, `exit ${r.last.code} after ${r.calls.length} call(s)`);
    ctx.check(`${c.name}: the verdict is the first line`, new RegExp(c.want === 0 ? "pass" : "fail", "i").test(first), first.slice(0, 100));
    ctx.check(`${c.name}: no call blocked over ${LIMIT_CALL} s`, r.maxCall <= LIMIT_CALL + 2, `longest ${r.maxCall.toFixed(1)} s`);
    if (c.failing) {
      ctx.check(`${c.name}: at most ${BUDGET} characters`, r.last.out.length <= BUDGET, `${r.last.out.length}`);
      ctx.check(`${c.name}: names the failing test`, r.last.out.includes(c.failing), r.last.out.split("\n").slice(1, 3).join(" | "));
      ctx.check(`${c.name}: no passing test listed as failed`, !/filler \d+.*(fail|✖)|Add_TwoNumbers.*fail/i.test(r.last.out));
    }
  }
}

export default [
  {
    id: "run-verdict-node",
    title: "maison run on a passing and a failing Node project: exit code, verdict first, the failing test named",
    async run(ctx) {
      await verdictCases(ctx, [
        { name: "node passing", dir: nodeRepo(ctx, "accept-node-pass", false), want: 0 },
        { name: "node failing", dir: nodeRepo(ctx, "accept-node-fail", true), want: 1, failing: "slug_joins_words_with_dashes" },
      ]);
      const j = ctx.cli(nodeRepo(ctx, "accept-node-json", false), "run", ".", "--wait", "50", "--json");
      let o;
      try {
        o = JSON.parse(j.stdout);
      } catch {}
      ctx.check("--json gives a structured result: the verdict, the exit code and the job", o?.verdict === "passed" && o?.exitCode === 0 && /"j-[0-9a-f]{6,}"/.test(JSON.stringify(o)), j.stdout.slice(0, 100));
    },
  },
  {
    id: "run-verdict-dotnet",
    title: "maison run on a passing and a failing .NET solution: exit code, verdict first, the failing test named",
    needs: async (ctx) => ((await dotnetTfm(ctx)) ? undefined : "no online worker has the .NET SDK"),
    async run(ctx) {
      const tfm = await dotnetTfm(ctx);
      await verdictCases(ctx, [
        { name: ".NET passing", dir: dotnetRepo(ctx, "accept-dotnet-pass", tfm, false), want: 0 },
        { name: ".NET failing", dir: dotnetRepo(ctx, "accept-dotnet-fail", tfm, true), want: 1, failing: "Multiply_ReturnsProduct" },
      ]);
    },
  },
  {
    id: "sandboxed-build",
    title: "maison run --sandbox on every machine that sandboxes (not on-request ones): Node passes; .NET passes in a Linux sandbox, and in macOS's a build passes and tests are refused up front",
    needs: async (ctx) => ((await ctx.online((w) => w.facts?.sandbox && w.facts.sandbox !== "none" && takesUnpinned(w))).length ? undefined : "no machine sandboxes jobs"),
    async run(ctx) {
      const tfm = await dotnetTfm(ctx);
      const node = nodeRepo(ctx, "sandboxed-node", false);
      const dn = tfm ? dotnetRepo(ctx, "sandboxed-dotnet", tfm, false) : undefined;
      for (const w of await ctx.online((w) => w.facts?.sandbox && w.facts.sandbox !== "none" && takesUnpinned(w))) {
        const a = await ctx.runToVerdict(node, ["--sandbox", "--worker", wid(w), "--wait", "50"]);
        ctx.check(`${wid(w)} (${w.facts.sandbox}): Node passes sandboxed`, a.last.code === 0, a.last.out.split("\n")[0]);
        if (!dn || !(w.capabilities ?? []).some((c) => c.type === "dotnet")) continue;
        if (w.facts.sandbox === "seatbelt") {
          // macOS's sandbox: a build runs (single-process); tests are refused at once, saying why and what helps.
          const b = await ctx.runToVerdict(dn, ["--sandbox", "--action", "build", "--worker", wid(w), "--wait", "50"], 300);
          ctx.check(`${wid(w)} (seatbelt): a .NET build passes sandboxed`, b.last.code === 0, b.last.out.split("\n").slice(0, 2).join(" | "));
          if (b.last.code === 3) ctx.cancel(b.id);
          const t = await ctx.runToVerdict(dn, ["--sandbox", "--worker", wid(w), "--wait", "50"], 60);
          ctx.check(`${wid(w)} (seatbelt): sandboxed .NET tests are refused up front (exit 2, no job)`, t.last.code === 2 && !t.id && t.first.sec < 15, `exit ${t.last.code} after ${t.first.sec.toFixed(1)} s, ${t.id ?? "no job"}`);
          ctx.check("...saying why and what helps", /macOS's sandbox/.test(t.last.out) && /sandbox\.trustedRepos/.test(t.last.out), t.last.out.split("\n")[0]);
          if (t.id) ctx.cancel(t.id);
          // The backstop, for a command the coordinator can't see into: it fails within a minute, saying why.
          const c = await ctx.runToVerdict(dn, ["--sandbox", "--type", "shell", "--command", "dotnet test -nologo", "--worker", wid(w), "--wait", "50"], 120);
          const secs = c.calls.reduce((x, y) => x + y, 0);
          ctx.check(`${wid(w)} (seatbelt): a custom dotnet test command fails fast, saying why`, c.last.code === 1 && secs < 90 && /macOS's sandbox blocked a local socket/.test(c.last.out + ctx.logs(c.id)), `exit ${c.last.code} after ${secs.toFixed(0)} s: ${c.last.out.split("\n")[0]}`);
          if (c.last.code === 3) ctx.cancel(c.id);
          continue;
        }
        // A failed build's reason, not a timeout: give it 5 minutes at most.
        const b = await ctx.runToVerdict(dn, ["--sandbox", "--worker", wid(w), "--wait", "50"], 300);
        ctx.check(`${wid(w)} (${w.facts.sandbox}): .NET build and tests pass sandboxed`, b.last.code === 0, b.last.out.split("\n").slice(0, 2).join(" | "));
        if (b.last.code === 3) ctx.cancel(b.id);
      }
    },
  },
  {
    id: "bounded-waits",
    title: "a long job returns within 50 s with exit 3 and the command to continue; --wait is capped",
    async run(ctx) {
      const dir = ctx.makeRepo("accept-slow", {
        "package.json": JSON.stringify({ name: "slow", private: true, scripts: { test: "node --test" } }),
        "slow.test.js": `require("node:test")("slow", async () => { await new Promise((r) => setTimeout(r, 150000)); });\n`,
      });
      const r = ctx.cli(dir, "run", ".");
      const id = jobIdIn(r.out);
      ctx.check("it returns within 50 s with exit 3", r.code === 3 && r.sec <= LIMIT_CALL + 2, `exit ${r.code} after ${r.sec.toFixed(1)} s`);
      ctx.check("the default wait is about 25 s", r.sec >= 20 && r.sec <= 32, `${r.sec.toFixed(1)} s`);
      ctx.check("it gives the job id and the command to continue", !!id && /maison job\s+j-[0-9a-f]+/.test(r.out), r.out.split("\n").slice(0, 2).join(" | "));
      const capped = ctx.cli(dir, "job", id, "--wait", "500");
      ctx.check("--wait 500 is capped at 50 s", capped.sec <= LIMIT_CALL + 2, `${capped.sec.toFixed(1)} s, exit ${capped.code}`);
      ctx.cancel(id);
    },
  },
  {
    id: "clear-errors",
    title: "a folder that isn't a git repository, and an unknown worker: exit 2, saying so",
    async run(ctx) {
      const plain = path.join(ctx.work, "not-a-repo");
      fs.mkdirSync(plain, { recursive: true });
      fs.writeFileSync(path.join(plain, "x.txt"), "x");
      const a = ctx.cli(plain, "run", ".");
      ctx.check("not a git repository: exit 2", a.code === 2, `exit ${a.code}`);
      ctx.check("...saying so", /git|repo/i.test(a.out), a.out.trim().split("\n")[0]);
      const b = ctx.cli(nodeRepo(ctx, "accept-noworker", false), "run", ".", "--worker", "no-such-worker-xyz", "--wait", "10");
      ctx.check("an unknown worker: exit 2", b.code === 2, `exit ${b.code}`);
      ctx.check("...naming it", /no-such-worker-xyz/.test(b.out), b.out.trim().split("\n")[0]);
      ctx.cancel(jobIdIn(b.out));
    },
  },
  {
    id: "size-guard",
    title: "a snapshot over the size limit is refused before upload, exit 2, no job",
    async run(ctx) {
      const dir = nodeRepo(ctx, "accept-huge", false);
      const mb = Number(process.env.ACCEPT_HUGE_MB ?? 250);
      // Random bytes, so compression can't shrink it under the limit (default 200 MB).
      const fd = fs.openSync(path.join(dir, "data.bin"), "w");
      const chunk = Buffer.alloc(1 << 20);
      for (let i = 0; i < mb; i++) {
        for (let k = 0; k < chunk.length; k += 4) chunk.writeUInt32LE((Math.random() * 2 ** 32) >>> 0, k);
        fs.writeSync(fd, chunk);
      }
      fs.closeSync(fd);
      const r = ctx.cli(dir, "run", ".", "--wait", "10");
      ctx.check(`a ${mb} MB snapshot is refused: exit 2`, r.code === 2, `exit ${r.code} after ${r.sec.toFixed(1)} s`);
      ctx.check("...saying it is too large", /size|MB|large|limit/i.test(r.out), r.out.trim().split("\n")[0]);
      ctx.check("...and no job was made", !jobIdIn(r.out));
      fs.rmSync(path.join(dir, "data.bin"));
    },
  },
  {
    id: "concurrent-runs",
    title: "two maison run at once in one repository both pass, as two jobs",
    async run(ctx) {
      const dir = nodeRepo(ctx, "accept-concurrent", false);
      const [a, b] = await Promise.all([ctx.cliAsync(dir, "run", ".", "--wait", "50"), ctx.cliAsync(dir, "run", ".", "--wait", "50")]);
      ctx.check("both pass", a.code === 0 && b.code === 0, `exit ${a.code} and ${b.code}`);
      ctx.check("as two jobs", jobIdIn(a.out) && jobIdIn(b.out) && jobIdIn(a.out) !== jobIdIn(b.out));
    },
  },
  {
    id: "log-budget",
    title: "MCP get_logs keeps to its budget, keeps head and tail, says what it left out; offsets reach the middle",
    async run(ctx) {
      const dir = ctx.makeRepo("accept-chatty", {
        "package.json": JSON.stringify({ name: "chatty", private: true, scripts: { test: "node chatty.js" } }),
        "chatty.js": `for (let i = 0; i < 5000; i++) console.log("line " + i + " " + "x".repeat(60));\nconsole.log("THE-LAST-LINE");\n`,
      });
      const r = await ctx.runToVerdict(dir, ["--wait", "50"]);
      const { call } = await ctx.mcp();
      const text = await call("get_logs", { jobId: r.id });
      ctx.check("about 4,000 characters", text.length > 0 && text.length <= 4500, `${text.length}`);
      ctx.check("head and tail kept", /line 0 /.test(text) && /THE-LAST-LINE/.test(text));
      ctx.check("says how much it left out", /omitted|skipped|more lines|truncated/i.test(text));
      const mid = await call("get_logs", { jobId: r.id, offset: 2500 });
      ctx.check("an offset reaches the middle", /line 2500 /.test(mid), mid.slice(0, 80));
    },
  },
  {
    id: "workers-compact",
    title: "MCP workers is one line per worker by default, the full record with detail",
    async run(ctx) {
      const { call } = await ctx.mcp();
      const ids = (await ctx.workers()).map(wid);
      const compact = await call("workers", {});
      const lines = compact.split("\n").filter((l) => ids.some((id) => l.startsWith(id + " ") || l.startsWith(id + "\t")));
      ctx.check("not JSON", compact.length > 0 && !/^\s*[[{]/.test(compact), `${compact.length} characters`);
      ctx.check("one line per worker", lines.length === ids.length, `${lines.length} lines for ${ids.length} workers`);
      ctx.check("each says its status", lines.every((l) => /online|offline|disconnected|busy|paused/i.test(l)), (lines[0] ?? "").slice(0, 120));
      const full = await call("workers", { detail: true });
      ctx.check("detail gives the full record", full.length > compact.length * 2 && /capabilities|memTotal|bench/i.test(full), `${full.length} characters`);
    },
  },
];
