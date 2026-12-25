// AI failure summaries from a local model server (settings from tests against a local server).
// Asynchronous and fail-open: the verdict is final before any of this runs, and nothing here can fail a job.
import type { JobSummary } from "@maison/shared";
import { directUpstream, type UpResponse } from "./upstream.js";

export const PROMPT = `You are given the console output of a failed CI build/test run. Summarize the failure for a developer in AT MOST 3 lines, exactly in this form:
Failed: <failing test name(s), or "build/compile" if the build failed before tests ran>
Cause: <the most likely root cause, one sentence, based only on the log>
Where: <file:line most relevant to the cause, or "unknown">
Do not speculate beyond what the log supports. Do not add any other text.

--- LOG ---
{{LOG}}
--- END LOG ---`;

/** "hf:Org/Repo/Qwen4-35B-A3B-IQ4_XS-00001-of-00002.gguf" -> "Qwen4-35B-A3B-IQ4_XS". */
export const modelName = (id: string) => id.split("/").pop()!.replace(/(-\d{5}-of-\d{5})?\.gguf$/i, "");

export const INPUT_MAX = 12_000;
export const TIMEOUT_MS = 90_000;
const FAILURE = /error|fail|✖|exception|timed out|assert|expected|actual/i;

/** Failure sections first (2 lines before, 12 after each matching line), then the log tail; at most 12,000 characters. */
export function aiInput(lines: string[], max = INPUT_MAX): string {
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (!FAILURE.test(l)) return;
    for (let k = Math.max(0, i - 2); k <= Math.min(lines.length - 1, i + 12); k++) keep.add(k);
  });
  const sections: string[] = [];
  let prev = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i !== prev + 1 && sections.length) sections.push("...");
    sections.push(lines[i]);
    prev = i;
  }
  let head = sections.join("\n");
  if (head.length > max * 0.75) head = head.slice(0, max * 0.75);
  const room = max - head.length - 20;
  const tail: string[] = [];
  let n = 0;
  for (let i = lines.length - 1; i >= 0 && n + lines[i].length + 1 <= room; i--) {
    tail.unshift(lines[i]);
    n += lines[i].length + 1;
  }
  return head ? `${head}\n--- tail ---\n${tail.join("\n")}` : tail.join("\n");
}

/** The request body of a summary (the model and the engine's summaryParams are added per server). */
export function summaryRequest(log: string): Record<string, unknown> {
  return { messages: [{ role: "user", content: PROMPT.replace("{{LOG}}", log) }], temperature: 0, max_tokens: 200, stream: false };
}

/** The summary text from a server's answer; throws on any failure (refused, dropped, bad reply). */
export async function readSummary(r: UpResponse): Promise<string> {
  const body = await r.text();
  if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${body.slice(0, 200)}`);
  const j = JSON.parse(body) as { choices?: { message?: { content?: unknown } }[] };
  const text = j.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("empty reply");
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim().split("\n").slice(0, 3).join("\n").slice(0, 1200);
}

/** One summary from a server at a URL (scripts/llm-eval.mjs), with the settings the eval chose. */
export async function callModel(url: string, model: string, log: string, opts: { timeoutMs?: number; params?: Record<string, unknown> } = {}): Promise<string> {
  const r = await directUpstream(url.replace(/\/+$/, "")).request("/chat/completions", JSON.stringify({ ...summaryRequest(log), model, ...(opts.params ?? { reasoning_effort: "none" }) }), AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS));
  return readSummary(r);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** The test's own name: "Ns.Class.Method(x)" -> "Method", "file.py::test_x" -> "test_x", "suite › case" -> "case". */
const base = (name: string) => name.replace(/\(.*$/, "").split(/::| › | > |\//).pop()!.split(".").pop()!.trim();

/** Does the AI text name this test or error (full name, or its method name without parameters)? */
export function names(ai: string, name: string): boolean {
  const t = norm(ai);
  if (name === "compile") return /compile|build/.test(t);
  return [name, base(name)].some((n) => norm(n).length > 2 && t.includes(norm(n)));
}

/**
 * Where the AI summary disagrees with the deterministic one: it calls a test failure a build failure or the other way
 * round, says nothing failed, or names none of the tests the parser found failing. Undefined when consistent.
 */
export function contradiction(ai: string, det: Pick<JobSummary, "failures" | "errors" | "tests">): string | undefined {
  const failed = (ai.match(/^\s*failed:\s*(.*)$/im)?.[1] ?? "").trim();
  if (!failed) return "no Failed: line";
  const f = norm(failed);
  if (/^(none|nothing|no failures?|n a|passed)\b/.test(f)) return "says nothing failed";
  const saysBuild = /^build\b|compil/.test(f);
  const tests = det.failures ?? [];
  if (tests.length && saysBuild && !(det.errors ?? []).length) return `says the build failed; ${tests.length} test(s) failed`;
  if (!tests.length && (det.errors ?? []).length && !(det.tests?.total ?? 0) && !saysBuild && /test|should|_/.test(failed))
    return "names tests; the build failed before tests ran";
  if (tests.length && !saysBuild && !tests.some((t) => names(failed, t.name))) return `names none of the failing tests (${tests.slice(0, 3).map((t) => t.name).join(", ")})`;
  return undefined;
}

export interface AiSummary {
  text: string;
  model: string;
  workerId: string;
  ms: number;
  at: string;
}
