// Stand-ins for Claude Code, Codex and Copilot CLI that speak each one's protocol, and a real helper to run them.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, rmQuiet, running, tmpDir, track } from "./helpers.mjs";

const HELPER = path.join(ROOT, "packages/worker/dist/helper/index.js");

// One stand-in for all three, by its first argument. "EDIT <name>" asks to write <name>.txt; on allow it writes it.
const FAKE = `
const fs = require("fs"), path = require("path"), readline = require("readline");
const as = process.argv[2], a = process.argv.slice(3);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (a[0] === "--version") { console.log(as === "claude" ? "9.9.9 (Claude Code)" : as === "codex" ? "codex-cli 9.9.9" : "GitHub Copilot CLI 9.9.9"); process.exit(0); }
if (as === "claude" && a[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (as === "codex" && a[0] === "login") { console.log("Logged in using ChatGPT"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
const edit = (text) => (text.match(/EDIT (\\w+)/) || [])[1];
const write = (name) => fs.writeFileSync(path.join(process.cwd(), name + ".txt"), "made by " + as + "\\n");
if (as === "claude") {
  const resume = a.includes("--resume") ? a[a.indexOf("--resume") + 1] : undefined;
  const sid = resume ? "fork-of-" + resume : "claude-sess-1";
  let pending, turns = 0;
  out({ type: "system", subtype: "init", session_id: sid });
  rl.on("line", (l) => {
    const m = JSON.parse(l);
    if (m.type === "control_response") {
      const r = m.response.response; const p = pending; pending = undefined;
      if (r.behavior === "allow") write(p);
      return finish(r.behavior === "allow" ? "wrote " + p + ".txt" : "not allowed to write " + p + ".txt");
    }
    if (m.type === "control_request" && m.request.subtype === "interrupt") return out({ type: "control_response", response: { subtype: "success", request_id: m.request_id } });
    if (m.type !== "user") return;
    const text = m.message.content.map((c) => c.text).join("");
    const e = edit(text);
    if (e) { pending = e; return out({ type: "control_request", request_id: "r" + turns, request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: e + ".txt" } } }); }
    finish(resume && turns === 0 ? "resumed " + resume : "you said: " + text);
  });
  function finish(text) {
    turns++;
    out({ type: "assistant", session_id: sid, message: { id: "m" + turns, role: "assistant", content: [{ type: "text", text }] } });
    out({ type: "result", subtype: "success", session_id: sid, usage: { input_tokens: 100, output_tokens: 10 }, total_cost_usd: 0.01 * turns });
  }
} else {
  // JSON-RPC (Codex's app-server, ACP)
  let next = 100; const waiting = {};
  const req = (method, params) => new Promise((r) => { const id = next++; waiting[id] = r; out({ jsonrpc: "2.0", id, method, params }); });
  const note = (method, params) => out({ jsonrpc: "2.0", method, params });
  rl.on("line", async (l) => {
    const m = JSON.parse(l);
    if (m.id !== undefined && !m.method) { waiting[m.id] && waiting[m.id](m.result); return; }
    const reply = (result) => out({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") return reply(as === "codex" ? { userAgent: "fake" } : { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    if (as === "codex") {
      if (m.method === "thread/start") return reply({ thread: { id: "th-1" } });
      if (m.method === "thread/fork") return reply({ thread: { id: "fork-of-" + m.params.threadId } });
      if (m.method === "turn/start") {
        reply({ turn: { id: "t1" } });
        note("turn/started", { threadId: "th-1", turn: { id: "t1" } });
        const text = m.params.input.map((i) => i.text).join(""); const e = edit(text);
        let said = "you said: " + text;
        if (e) { const r = await req("item/fileChange/requestApproval", { itemId: "i1", threadId: "th-1", turnId: "t1", reason: "write " + e + ".txt" }); if (r.decision === "accept") { write(e); said = "wrote " + e + ".txt"; } else said = "not allowed to write " + e + ".txt"; }
        note("item/completed", { item: { type: "agentMessage", id: "a", text: said } });
        note("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 500, outputTokens: 20, totalTokens: 520 } } });
        return note("turn/completed", { threadId: "th-1", turn: { id: "t1", items: [] } });
      }
    } else {
      if (m.method === "session/new") return reply({ sessionId: "cp-1" });
      if (m.method === "session/load") return reply({});
      if (m.method === "session/prompt") {
        const text = m.params.prompt.map((p) => p.text).join(""); const e = edit(text);
        let said = "you said: " + text;
        if (e) {
          const r = await req("session/request_permission", { sessionId: "cp-1", toolCall: { toolCallId: "tc", title: "Write " + e + ".txt", kind: "edit" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] });
          if (r.outcome.outcome === "selected" && r.outcome.optionId === "yes") { write(e); said = "wrote " + e + ".txt"; } else said = "not allowed to write " + e + ".txt";
        }
        note("session/update", { sessionId: "cp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: said } } });
        return reply({ stopReason: "end_turn" });
      }
    }
    if (m.id !== undefined) out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no " + m.method } });
  });
}
`;

export function fakeAgents(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const js = path.join(dir, "fake-agent.cjs");
  fs.writeFileSync(js, FAKE);
  const out = {};
  for (const as of ["claude", "codex", "copilot"]) {
    if (process.platform === "win32") {
      out[as] = path.join(dir, `${as}.cmd`);
      fs.writeFileSync(out[as], `@echo off\r\n"${process.execPath}" "${js}" ${as} %*\r\n`);
    } else {
      out[as] = path.join(dir, as);
      fs.writeFileSync(out[as], `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} ${as} "$@"\n`, { mode: 0o755 });
    }
  }
  return out;
}

export function startHelper(url, machine, config, env = {}, { cmd = "serve", home = tmpDir("bm-mhelper-") } = {}) {
  fs.writeFileSync(path.join(home, "helper.json"), JSON.stringify({ schemaVersion: 1, machine, helperId: `${machine}-me`, ...config }));
  const e = { ...process.env, MAISON_HELPER_HOME: home, MAISON_HOME: path.join(home, "no-worker"), MAISON_URL: url, ...env };
  delete e.NODE_TEST_CONTEXT;
  const p = track(spawn(process.execPath, [HELPER, cmd], { env: e, stdio: ["ignore", "pipe", "pipe"] }));
  let log = "";
  p.stdout.on("data", (d) => (log += d));
  p.stderr.on("data", (d) => (log += d));
  return {
    home,
    p,
    log: () => log,
    async stop() {
      if (running(p)) {
        p.kill("SIGTERM");
        await new Promise((r) => p.once("exit", r));
      }
      rmQuiet(home);
    },
  };
}
