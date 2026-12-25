// An AI coding agent fixes a failing project using only the pool (maison mcp's run and job tools), not local test
// runs. Opt-in (--agents claude,codex,copilot): the agent must be installed and signed in on this machine, and each
// trial costs. The agent reaches the pool through `maison mcp`, with this CLI's address and key.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { CLI, git } from "../lib.mjs";

const PROMPT =
  "The tests in this repository fail. Do not run tests, node or npm locally. Use the maison MCP tools: run, to build and test this project on the build pool, and job, if run says the job is still running. Fix the bug in the code (do not change the tests), then use run again until the tests pass. End with the final result from run.";

const CART = {
  "package.json": JSON.stringify({ name: "cart", version: "1.0.0", private: true, scripts: { test: "node --test" } }) + "\n",
  // The bug: 100.00 exactly should get the discount (> instead of >=).
  "cart.js":
    "// Shopping cart totals. Prices are in cents.\nfunction subtotal(items) {\n  return items.reduce((sum, it) => sum + it.price * it.qty, 0);\n}\n" +
    "// 10% off orders of 100.00 or more; never discount below zero.\nfunction discount(cents) {\n  return cents > 10000 ? Math.round(cents * 0.1) : 0;\n}\n" +
    "function total(items) {\n  const s = subtotal(items);\n  return s - discount(s);\n}\nmodule.exports = { subtotal, discount, total };\n",
  "cart.test.js":
    'const test = require("node:test");\nconst assert = require("node:assert");\nconst { subtotal, discount, total } = require("./cart");\n' +
    'test("subtotal multiplies price by quantity", () => assert.strictEqual(subtotal([{ price: 250, qty: 4 }]), 1000));\n' +
    'test("no discount below 100.00", () => assert.strictEqual(discount(9999), 0));\n' +
    'test("discount starts at exactly 100.00", () => assert.strictEqual(discount(10000), 1000));\n' +
    'test("total applies the discount", () => assert.strictEqual(total([{ price: 5000, qty: 2 }]), 9000));\n',
};

/** How each agent is started headless with maison mcp as its only MCP server (stdio, this checkout's CLI). */
function agentCommand(agent, dir, cfg) {
  const mcp = { command: process.execPath, args: [CLI, "mcp"] };
  if (agent === "claude") {
    fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { maison: { type: "stdio", ...mcp } } }));
    return ["claude", ["-p", PROMPT, "--mcp-config", cfg, "--strict-mcp-config", "--allowedTools", "mcp__maison__run mcp__maison__job mcp__maison__workers Read Edit Glob Grep", "--output-format", "stream-json", "--verbose"]];
  }
  if (agent === "codex")
    return ["codex", ["exec", "--json", "-C", dir, "--sandbox", "workspace-write", "-c", `mcp_servers.maison.command=${JSON.stringify(mcp.command)}`, "-c", `mcp_servers.maison.args=${JSON.stringify(mcp.args)}`, "-c", "mcp_servers.maison.tool_timeout_sec=70", "-c", 'mcp_servers.maison.default_tools_approval_mode="approve"', PROMPT]];
  if (agent === "copilot") {
    fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { maison: { type: "stdio", ...mcp } } }));
    return ["copilot", ["-p", PROMPT, "--additional-mcp-config", `@${cfg}`, "--allow-tool", "maison", "--allow-tool", "write", "--output-format", "json", "--no-color"]];
  }
}

export default [
  {
    id: "agent-fix-loop",
    title: "a coding agent fixes a failing project through the pool alone",
    local: false,
    needs: async (ctx) => (ctx.opts.agents.length ? undefined : "opt-in: --agents claude,codex,copilot (signed in here; it costs)"),
    async run(ctx) {
      for (const agent of ctx.opts.agents) {
        const dir = ctx.makeRepo(`accept-agent-${agent}`, CART);
        const cmd = agentCommand(agent, dir, path.join(ctx.work, `${agent}-mcp.json`));
        if (!cmd) {
          ctx.skip(`${agent}: fixes the project`, "unknown agent (claude, codex or copilot)");
          continue;
        }
        const t0 = Date.now();
        const r = spawnSync(cmd[0], cmd[1], { cwd: dir, env: ctx.env, encoding: "utf8", timeout: 600_000, input: "", maxBuffer: 64 << 20 });
        if (r.error?.code === "ENOENT") {
          ctx.skip(`${agent}: fixes the project`, `${cmd[0]} is not installed here`);
          continue;
        }
        const transcript = (r.stdout ?? "") + (r.stderr ?? "");
        const runs = (transcript.match(/mcp__maison__run|"(tool|toolName|name)":"(maison[-_/.]?)?run"|maison-run/g) ?? []).length;
        const testsSame = spawnSync("git", ["diff", "--quiet", "HEAD", "--", "cart.test.js"], { cwd: dir }).status === 0;
        const codeChanged = spawnSync("git", ["diff", "--quiet", "HEAD", "--", "cart.js"], { cwd: dir }).status !== 0;
        const final = await ctx.runToVerdict(dir, ["--wait", "50"]);
        ctx.check(`${agent}: used the pool's run tool`, runs > 0, `${runs} mention(s), ${Math.round((Date.now() - t0) / 1000)} s`);
        ctx.check(`${agent}: left the tests alone`, testsSame);
        ctx.check(`${agent}: changed the code`, codeChanged, git(dir, "diff", "--stat").trim());
        ctx.check(`${agent}: the project now passes on the pool`, final.last.code === 0, final.last.out.split("\n")[0]);
      }
    },
  },
];
