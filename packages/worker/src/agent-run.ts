// The agent runner: runs one agent CLI inside the sandbox, reads what it prints as it goes (Claude's stream-json,
// Codex's --json events, or plain text), counts its turns and tokens, and stops it when it goes over its budget
// (turns, tokens, minutes). It prints the agent's own words to the log, and writes results/maison-agent.json: the
// answer (its last message), the usage, and what it was stopped for. Copied into each job's folder and run with
// the worker's node, so it depends on nothing but node itself.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

type Spec = {
  agent: string;
  mode: string;
  cli: string;
  args: string[];
  stream: "claude" | "codex" | "text";
  out: string;
  lastMessage: string;
  usageFile: string;
  budget: { turns?: number; tokens?: number; minutes?: number };
};

export type AgentUsage = { turns: number; inputTokens: number; outputTokens: number; costUsd?: number; credits?: number; durationMs: number };

const spec: Spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const t0 = Date.now();
const usage: AgentUsage = { turns: 0, inputTokens: 0, outputTokens: 0, durationMs: 0 };
let answer = "";
let text = "";
let stopped: string | undefined;
const seen = new Set<string>();

const child = spawn(spec.cli, spec.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let killTimer: NodeJS.Timeout | undefined;
function stop(why: string) {
  if (stopped) return;
  stopped = why;
  process.stdout.write(`[maison] stopping the agent: ${why}\n`);
  child.kill("SIGTERM");
  killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
}
function check() {
  const b = spec.budget;
  if (b.turns && usage.turns > b.turns) stop(`over its turn budget (${b.turns})`);
  else if (b.tokens && usage.inputTokens + usage.outputTokens > b.tokens) stop(`over its token budget (${b.tokens})`);
}
const timer = spec.budget.minutes ? setTimeout(() => stop(`over its time budget (${spec.budget.minutes} min)`), spec.budget.minutes * 60_000) : undefined;

const say = (s: string) => s.trim() && process.stdout.write(s.endsWith("\n") ? s : s + "\n");

function onClaude(o: any) {
  if (o.type === "assistant" && o.message) {
    const id = o.message.id ?? o.uuid;
    if (id && !seen.has(id)) {
      seen.add(id);
      usage.turns++;
      const u = o.message.usage ?? {};
      usage.inputTokens += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      usage.outputTokens += u.output_tokens ?? 0;
    }
    for (const c of Array.isArray(o.message.content) ? o.message.content : []) {
      if (c.type === "text") say(c.text);
      else if (c.type === "tool_use") say(`[tool] ${c.name} ${JSON.stringify(c.input ?? {}).slice(0, 200)}`);
    }
  } else if (o.type === "result") {
    if (typeof o.result === "string") answer = o.result;
    if (typeof o.num_turns === "number") usage.turns = o.num_turns;
    if (typeof o.total_cost_usd === "number") usage.costUsd = o.total_cost_usd;
    const u = o.usage ?? {};
    if (typeof u.input_tokens === "number") usage.inputTokens = u.input_tokens + (u.cache_creation_input_tokens ?? 0);
    if (typeof u.output_tokens === "number") usage.outputTokens = u.output_tokens;
    if (o.is_error && typeof o.subtype === "string" && /max_turns|budget/.test(o.subtype)) stopped ??= `over its budget (${o.subtype})`;
  }
}

function onCodex(o: any) {
  // Events of `codex exec --json`: turn.completed carries the usage; item.completed an agent message or a command.
  if (o.type === "turn.completed") {
    usage.turns++;
    const u = o.usage ?? {};
    usage.inputTokens += u.input_tokens ?? 0;
    usage.outputTokens += u.output_tokens ?? 0;
  } else if (o.type === "item.completed" && o.item) {
    if (o.item.type === "agent_message" && typeof o.item.text === "string") {
      answer = o.item.text;
      say(o.item.text);
    } else if (o.item.type === "command_execution") say(`[command] ${String(o.item.command ?? "").slice(0, 200)}`);
    else if (o.item.type === "file_change") say(`[edit] ${(o.item.changes ?? []).map((c: any) => c.path).join(", ").slice(0, 200)}`);
  } else if (o.type === "turn.failed" || o.type === "error") say(`[error] ${JSON.stringify(o.error ?? o.message ?? o).slice(0, 300)}`);
}

const rl = readline.createInterface({ input: child.stdout! });
rl.on("line", (l) => {
  if (spec.stream === "text") {
    text += l + "\n";
    return say(l);
  }
  let o: any;
  try {
    o = JSON.parse(l);
  } catch {
    return say(l);
  }
  try {
    if (spec.stream === "claude") onClaude(o);
    else onCodex(o);
  } catch {
    /* an event of a shape this version doesn't know: skipped */
  }
  check();
});
child.stderr!.on("data", (d) => process.stderr.write(d));
child.on("error", (e) => {
  process.stderr.write(`[maison] the agent didn't start: ${e.message}\n`);
});
child.on("close", (code, signal) => {
  if (timer) clearTimeout(timer);
  if (killTimer) clearTimeout(killTimer);
  usage.durationMs = Date.now() - t0;
  if (spec.stream === "text") usage.turns = Math.max(usage.turns, 1);
  try {
    const last = fs.readFileSync(spec.lastMessage, "utf8");
    if (last.trim()) answer = last;
  } catch {}
  if (!answer && spec.stream === "text") answer = text;
  // Copilot's --usage-output-file: premium requests (credits), if it wrote one this version understands.
  try {
    const u = JSON.parse(fs.readFileSync(spec.usageFile, "utf8"));
    const credits = u.totalPremiumRequests ?? u.premiumRequests ?? u.credits;
    if (typeof credits === "number") usage.credits = credits;
    const tok = u.tokenDetails ?? u.tokens;
    if (tok && typeof tok === "object") {
      if (typeof tok.input === "number") usage.inputTokens = tok.input;
      if (typeof tok.output === "number") usage.outputTokens = tok.output;
    }
  } catch {}
  fs.mkdirSync(spec.out, { recursive: true });
  fs.writeFileSync(path.join(spec.out, "maison-agent.json"), JSON.stringify({ agent: spec.agent, mode: spec.mode, answer: answer.slice(0, 100_000), usage, ...(stopped ? { stopped } : {}), exitCode: code, signal }, null, 2));
  process.stdout.write(`[maison] agent ${spec.agent}: ${usage.turns} turn(s), ${usage.inputTokens} in / ${usage.outputTokens} out tokens${usage.costUsd !== undefined ? `, $${usage.costUsd.toFixed(4)}` : ""}${usage.credits !== undefined ? `, ${usage.credits} credit(s)` : ""}, ${Math.round(usage.durationMs / 1000)} s${stopped ? `; stopped: ${stopped}` : ""}\n`);
  process.exit(stopped ? 3 : (code ?? 1));
});
