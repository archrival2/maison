#!/usr/bin/env node
// Run the AI failure summary on saved failing logs and check it against what each must name.
//   node scripts/llm-eval.mjs [dir] --url <base url> --model <id> [--timeout 90]
// [dir] defaults to eval/summaries (invented logs, so free of any licence); it holds NN-name.log and NN-name.expected.json ({ failing: [test names, or "compile"], rootCause, keyLocation }).
// Per log: does the summary name an expected failing test or error; does it contradict the deterministic summary
// (Maison's own parser on the same log); latency. Passes with >= 18 of 20 named and 0 contradictions.
// Uses exactly the coordinator's code path: the same input extraction, prompt, settings and contradiction check.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { aiInput, callModel, contradiction, names } = await import(path.join(root, "packages/coordinator/dist/summary.js"));
const { parseTestOutput, parseErrors } = await import(path.join(root, "packages/worker/dist/summarize.js"));

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const dir = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? path.join(root, "eval", "summaries");
const url = opt("--url");
const model = opt("--model");
if (!url || !model) {
  console.error("usage: node scripts/llm-eval.mjs [dir] --url <base url> --model <model id> [--timeout sec] [--json out.json]");
  process.exit(2);
}
const timeoutMs = Number(opt("--timeout", "90")) * 1000;

const logs = fs.readdirSync(dir).filter((f) => f.endsWith(".log")).sort();
const rows = [];
for (const f of logs) {
  const name = f.slice(0, -4);
  const expected = JSON.parse(fs.readFileSync(path.join(dir, `${name}.expected.json`), "utf8"));
  const lines = fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/);
  const parsed = parseTestOutput(lines);
  const det = { failures: parsed.failures, errors: parseErrors(lines), tests: parsed.tests };
  const t0 = Date.now();
  let text = "";
  let err;
  try {
    text = await callModel(url, model, aiInput(lines), { timeoutMs });
  } catch (e) {
    err = e.message;
  }
  const ms = Date.now() - t0;
  const named = !err && expected.failing.some((n) => names(text, n));
  const contra = err ? undefined : contradiction(text, det);
  // Where: does it point at the expected location (file name and line; the line may be off by one)?
  const [kf, kl] = [expected.keyLocation.split(":")[0].split("/").pop(), Number(expected.keyLocation.split(":")[1])];
  const where = text.match(/^\s*where:\s*(.*)$/im)?.[1] ?? "";
  const wm = where.match(/([\w.-]+\.\w+)[:(](\d+)/);
  const whereOk = !!wm && wm[1] === kf && Math.abs(Number(wm[2]) - kl) <= 1;
  rows.push({ log: name, named, whereOk, contradiction: contra ?? null, ms, error: err ?? null, detFailures: det.failures.length, detErrors: det.errors.length, summary: text });
  console.log(`${name.padEnd(30)} ${err ? "ERROR " + err : `${named ? "names it" : "MISSES  "}  ${contra ? "CONTRADICTS: " + contra : "consistent"}  where ${whereOk ? "right" : `off (want ${expected.keyLocation})`}`}  ${(ms / 1000).toFixed(1)} s  (parser: ${det.failures.length} failing, ${det.errors.length} errors)`);
  for (const l of text.split("\n")) console.log(`    ${l}`);
}
const named = rows.filter((r) => r.named).length;
const contras = rows.filter((r) => r.contradiction).length;
const lat = rows.filter((r) => !r.error).map((r) => r.ms).sort((a, b) => a - b);
const pass = named >= Math.ceil(rows.length * 0.9) && contras === 0;
console.log(`\n${named}/${rows.length} name the failing test or error; ${contras} contradiction(s); Where: right in ${rows.filter((r) => r.whereOk).length}/${rows.length}; latency median ${((lat[lat.length >> 1] ?? 0) / 1000).toFixed(1)} s, max ${((lat.at(-1) ?? 0) / 1000).toFixed(1)} s: ${pass ? "PASS" : "FAIL"}`);
if (opt("--json")) fs.writeFileSync(opt("--json"), JSON.stringify({ url, model, named, contradictions: contras, rows }, null, 2));
process.exit(pass ? 0 : 1);
