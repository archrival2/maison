// Summaries only from tested models. Before a model may write AI failure summaries, the coordinator runs the
// eval set (eval/summaries: 20 invented failing logs) on it through the same code path a
// summary takes, and records the result per server and model. It passes with the failing test or error named in at
// least 18 of 20 and no contradiction of Maison's own parser (the bar). A model that fails can still answer /v1 and
// ask_local_model; it just writes no summaries, and says why. A changed eval set means testing again.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "./sqlite.js";
import { parseErrors, parseTestOutput, type JobSummary } from "@maison/shared";
import { aiInput, contradiction, names } from "./summary.js";
import type { Target } from "./models.js";
import { shippedFile } from "@maison/shared";

export interface EvalCase {
  name: string;
  input: string;
  failing: string[];
  det: Pick<JobSummary, "failures" | "errors" | "tests">;
}

export interface EvalResult {
  state: "passed" | "failed" | "running" | "untested";
  named?: number;
  total?: number;
  contradictions?: number;
  at?: number;
  /** Why the last attempt didn't finish (a server error stops it; it is tried again later). */
  problem?: string;
}

/** eval/summaries at the top of the Maison checkout. */
export function builtinEvalDir(): string {
  return shippedFile("share/eval/summaries", () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "eval", "summaries"));
}

export function loadEvalSet(dir: string): { cases: EvalCase[]; hash: string } {
  const h = crypto.createHash("sha256");
  const cases: EvalCase[] = [];
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".log")).sort();
  } catch {}
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    const expected = JSON.parse(fs.readFileSync(path.join(dir, f.replace(/\.log$/, ".expected.json")), "utf8")) as { failing: string[] };
    h.update(f).update(text).update(JSON.stringify(expected.failing));
    const lines = text.split(/\r?\n/);
    const parsed = parseTestOutput(lines);
    cases.push({ name: f.slice(0, -4), input: aiInput(lines), failing: expected.failing, det: { failures: parsed.failures, errors: parseErrors(lines), tests: parsed.tests } });
  }
  return { cases, hash: h.digest("hex").slice(0, 16) };
}

/** The bar: at least 90 % named (18 of 20) and no contradiction. */
export const passes = (named: number, total: number, contradictions: number) => total > 0 && named >= Math.ceil(total * 0.9) && contradictions === 0;

export class SummaryEvals {
  readonly cases: EvalCase[];
  readonly hash: string;
  private running?: string;
  private queue: Target[] = [];
  /** Attempts that stopped on a server error: not retried before `until`. */
  private stopped = new Map<string, { until: number; why: string }>();

  constructor(
    private db: Db,
    private o: {
      dir?: string;
      /** One summary through the summary path (limits, portable parameters); throws on failure. */
      summarize: (t: Target, input: string) => Promise<string>;
      log?: (s: string) => void;
      retryMs?: number;
    },
  ) {
    const set = loadEvalSet(o.dir ?? builtinEvalDir());
    this.cases = set.cases;
    this.hash = set.hash;
  }

  static key(t: Pick<Target, "key" | "model">) {
    return `${t.key}/${t.model}`;
  }

  status(t: Pick<Target, "key" | "model">): EvalResult {
    const k = SummaryEvals.key(t);
    if (this.running === k || this.queue.some((q) => SummaryEvals.key(q) === k)) return { state: "running" };
    const r = this.db.prepare("SELECT named, total, contradictions, passed, ran_at FROM model_evals WHERE model_key=? AND set_hash=?").get(k, this.hash) as { named: number; total: number; contradictions: number; passed: number; ran_at: number } | undefined;
    const stop = this.stopped.get(k);
    if (!r) return { state: "untested", ...(stop ? { problem: stop.why } : {}) };
    return { state: r.passed ? "passed" : "failed", named: r.named, total: r.total, contradictions: r.contradictions, at: r.ran_at };
  }

  /** Test this model unless it was (with this eval set), is being, or stopped on an error a moment ago. */
  ensure(t: Target) {
    if (!this.cases.length || !t.loaded) return;
    const k = SummaryEvals.key(t);
    const s = this.status(t);
    if (s.state !== "untested") return;
    const stop = this.stopped.get(k);
    if (stop && stop.until > Date.now()) return;
    this.queue.push(t);
    void this.drain();
  }

  /** Wait for queued evals (tests). */
  async idle() {
    while (this.running || this.queue.length) await new Promise((r) => setTimeout(r, 20));
  }

  private async drain() {
    if (this.running) return;
    for (let t; (t = this.queue.shift()); ) {
      const k = SummaryEvals.key(t);
      this.running = k;
      try {
        await this.run(t, k);
      } catch (e: any) {
        this.stopped.set(k, { until: Date.now() + (this.o.retryMs ?? 10 * 60_000), why: `its result couldn't be kept: ${e.message}` });
        this.o.log?.(`eval of ${t.model} on ${t.key}: its result couldn't be kept: ${e.message}; trying again later`);
      } finally {
        this.running = undefined;
      }
    }
  }

  private async run(t: Target, k: string) {
    const t0 = Date.now();
    this.o.log?.(`testing ${t.model} on ${t.key} for AI summaries (${this.cases.length} logs)`);
    let named = 0;
    let contradictions = 0;
    const rows: { name: string; named: boolean; contradiction?: string; ms: number }[] = [];
    for (const c of this.cases) {
      const s0 = Date.now();
      let text: string;
      try {
        text = await this.o.summarize(t, c.input);
      } catch (e: any) {
        const why = `stopped at ${c.name}: ${e?.message ?? e}`;
        this.stopped.set(k, { until: Date.now() + (this.o.retryMs ?? 10 * 60_000), why });
        this.o.log?.(`eval of ${t.model} on ${t.key} ${why}; trying again later`);
        return;
      }
      const ok = c.failing.some((n) => names(text, n));
      const why = contradiction(text, c.det);
      if (ok) named++;
      if (why) contradictions++;
      rows.push({ name: c.name, named: ok, ...(why ? { contradiction: why } : {}), ms: Date.now() - s0 });
    }
    const passed = passes(named, this.cases.length, contradictions);
    this.stopped.delete(k);
    this.db
      .prepare("INSERT OR REPLACE INTO model_evals (model_key, set_hash, named, total, contradictions, passed, ran_at, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(k, this.hash, named, this.cases.length, contradictions, passed ? 1 : 0, Date.now(), JSON.stringify(rows));
    this.o.log?.(`eval of ${t.model} on ${t.key}: ${named}/${this.cases.length} named, ${contradictions} contradiction(s) in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${passed ? "passed; it may write AI summaries" : "failed; it won't write AI summaries"}`);
  }
}
