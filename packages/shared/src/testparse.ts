// Reading build and test output (shared: the worker and the coordinator's summary eval use it).
import fs from "node:fs";
import path from "node:path";
import { readInside } from "./job-files.js";
import type { JobSummary, TestCounts } from "./protocol.js";

type Failure = { name: string; message?: string; location?: string; id?: string };

/** "file:line" from a stack frame or a "test at" line; paths inside a job's checkout are made relative to it. */
export function shortLocation(file: string, line: string | number): string {
  const rel = file
    .replace(/^file:\/\//, "")
    // Godot's project paths (GdUnit4, GUT): the project folder is the job's.
    .replace(/^res:\/\//, "")
    // A job's own checkout (jobs/<id>/src) or a warm workspace (worker/ws/<repo>/<slot>).
    .replace(/^.*?[\\/](?:jobs[\\/]j-[0-9a-f]+[\\/]src|worker[\\/]ws[\\/][^\\/]+[\\/]\d+)[\\/]/, "")
    .replace(/\\/g, "/");
  return `${rel}:${line}`;
}
/** The first "in <file>:line N" (.NET stack frame) in a block of text. */
function dotnetLocation(text: string | undefined): string | undefined {
  const m = text?.match(/ in (.+?):line (\d+)/);
  return m ? shortLocation(m[1].trim(), m[2]) : undefined;
}

const decode = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => (h.toLowerCase() === "d" ? "" : String.fromCodePoint(parseInt(h, 16))))
    .replace(/&#(\d+);/g, (m, d) => (d === "13" ? "" : String.fromCodePoint(Number(d))))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#xD;/g, "").replace(/&#xA;/g, "\n").replace(/&amp;/g, "&");
const clip = (s: string, n = 400) => (s.length > n ? s.slice(0, n) + "…" : s);
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/**
 * Lines as the patterns below can read them quickly: no colors, at most 2,000 characters, no spaces at the end, and at
 * most three blank ones in a row. A pattern that tries again from every character takes minutes on a longer run.
 */
function readable(raw: string[]): string[] {
  let blank = 0;
  return raw.map((l) => stripAnsi(l).slice(0, 2000).trimEnd()).filter((l) => (blank = l ? 0 : blank + 1) <= 3);
}

function findFiles(dir: string, ext: string, out: string[] = [], depth = 0): string[] {
  if (depth > 8) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && e.name !== "node_modules" && e.name !== ".git") findFiles(p, ext, out, depth + 1);
    else if (e.isFile() && e.name.endsWith(ext)) out.push(p);
  }
  return out;
}

/** Whether this run wrote the file: a warm workspace still holds earlier ones' reports. */
const writtenSince = (f: string, since: number) => {
  if (!since) return true;
  const s = fs.statSync(f); // a copy keeps the original's mtime, and on Windows its ctime too
  return Math.max(s.ctimeMs, s.birthtimeMs) >= since;
};

/** The reports under `dir` that `want` takes; one that can't be read, or that a job left as a link out of `root`, is left out. */
function* reports(dir: string, ext: string, root: string, want: (f: string) => boolean): Generator<string> {
  for (const f of findFiles(dir, ext)) {
    let xml: string;
    try {
      if (!want(f)) continue;
      xml = readInside(root, f, 256).toString("utf8");
    } catch {
      continue;
    }
    yield xml;
  }
}

type Ids = { passed: string[]; failed: string[] };
type Report = { tests: TestCounts; failures: Failure[]; again?: string[]; names?: string[]; ids: Ids };
/** id: the same test on every machine (testId). */
type Ran = { test: string; at: string; id: string; failure?: Failure };

/** A test's own name on every machine: where it belongs (an assembly, a module, a package; "" when that isn't known), a tab, its name. */
const testId = (unit: string, name: string) => `${unit}\t${name}`.slice(0, 500);
const MAX_NAMES = 20_000;
const MAX_NAME_CHARS = 4_000_000;

/** What a run says about its tests; nothing at all when it's too much, since half a list would say "new" wrongly. */
function outcomesOf(from: "report" | "output", ids: Ids[]): JobSummary["outcomes"] {
  const [passed, failed] = [[...new Set(ids.flatMap((x) => x.passed))], [...new Set(ids.flatMap((x) => x.failed))]];
  const all = [...passed, ...failed];
  return all.length && all.length <= MAX_NAMES && all.reduce((a, x) => a + x.length, 0) <= MAX_NAME_CHARS ? { from, passed, failed } : undefined;
}

/**
 * A test that failed and passed later in the same run was tried again (a retry add-on). It counts once, as passed, when
 * the tests' own program says so too (`ok`: it ended with 0).
 */
function settle(tests: TestCounts, ran: Ran[], ok: boolean): Report {
  ran = ran.map((r, i) => [r, i] as const).sort(([a, i], [b, j]) => (a.at < b.at ? -1 : a.at > b.at ? 1 : i - j)).map(([r]) => r);
  const lastPass = new Map(ran.flatMap((r, i) => (r.failure ? [] : [[r.test, i] as const])));
  const failures = ran.filter((r, i) => r.failure && !(ok && (lastPass.get(r.test) ?? -1) > i)).map((r) => r.failure!);
  const retried = ran.filter((r) => r.failure && !failures.includes(r.failure));
  const again = retried.map((r) => r.failure!.name);
  // Of two results under one name, the failure counts; one that was tried again did both.
  const bad = new Set(ran.filter((r) => r.failure && failures.includes(r.failure)).map((r) => r.id));
  const ids = { passed: ran.filter((r) => !r.failure && !bad.has(r.id)).map((r) => r.id), failed: [...bad, ...retried.map((r) => r.id)] };
  return { ids, tests: { ...tests, total: tests.total - again.length, failed: tests.failed - again.length }, failures, ...(again.length ? { again: [...new Set(again)] } : {}) };
}

/** Parse Visual Studio TRX files (dotnet test --logger trx / --report-trx). */
export function parseTrx(dir: string, since = 0, root = dir, ok = false): Report | undefined {
  let any = false;
  const tests: TestCounts = { total: 0, passed: 0, failed: 0, skipped: 0 };
  const ran: Ran[] = [];
  const names: string[] = [];
  for (const xml of reports(dir, ".trx", root, (f) => writtenSince(f, since))) {
    any = true;
    const c = xml.match(/<Counters\b([^>]*)\/?>/)?.[1] ?? "";
    const attr = (n: string) => Number(c.match(new RegExp(`\\b${n}="(\\d+)"`))?.[1] ?? 0);
    const total = attr("total");
    const passed = attr("passed");
    const failed = attr("failed") + attr("error") + attr("timeout") + attr("aborted");
    tests.total += total;
    tests.passed += passed;
    tests.failed += failed;
    // VSTest leaves skipped tests out of "executed" (notExecuted is often 0), so derive them.
    tests.skipped += Math.max(attr("notExecuted") + attr("inconclusive"), total - passed - failed, 0);
    // A test's class and assembly: each attempt has a file of its own, and so has each project.
    const owner = new Map([...xml.matchAll(/<UnitTest\b[^>]*?\bid="([^"]*)"[^>]*>[\s\S]*?<TestMethod\b([^>]*)>/g)].map((m) => [m[1], ["codeBase", "className"].map((a) => decode(m[2].match(new RegExp(`\\b${a}="([^"]*)"`))?.[1] ?? ""))]));
    for (const m of xml.matchAll(/<UnitTestResult\b([^>]*?)(?:\/>|>([\s\S]*?)<\/UnitTestResult>)/g)) {
      const name = decode(m[1].match(/testName="([^"]*)"/)?.[1] ?? "?");
      const [dll, cls] = owner.get(m[1].match(/testId="([^"]*)"/)?.[1] ?? "") ?? ["", ""];
      // Its assembly and framework, not their folder, which each machine and each configuration has of its own.
      const unit = [dll.split(/[\\/]/).pop()!.replace(/\.(dll|exe)$/i, ""), dll.match(/.*[\\/](net(?:\d|coreapp|standard)[\w.-]*)[\\/]/i)?.[1]].filter(Boolean).join(" ");
      const owned = cls.split(",")[0]!;
      const run = { test: `${dll} ${cls} ${name}`, id: testId(unit, owned && !name.startsWith(`${owned}.`) ? `${owned}.${name}` : name), at: m[1].match(/startTime="([^"]*)"/)?.[1] ?? "" };
      names.push(name);
      if (/outcome="Passed"/.test(m[1])) ran.push(run);
      if (!/outcome="Failed"/.test(m[1])) continue;
      m[2] ??= "";
      const msg = m[2].match(/<Message>([\s\S]*?)<\/Message>/)?.[1];
      const location = dotnetLocation(decode(m[2].match(/<StackTrace>([\s\S]*?)<\/StackTrace>/)?.[1] ?? ""));
      ran.push({ ...run, failure: { name, id: run.id, message: msg ? clip(decode(msg).trim()) : undefined, ...(location ? { location } : {}) } });
    }
  }
  return any ? { ...settle(tests, ran, ok), names } : undefined;
}

/** Parse JUnit XML reports (the common format most test frameworks can write). `unit`: the module they are of. */
export function parseJunit(dir: string, since = 0, kept: string[] = [], root = dir, ok = false, unit = ""): Report | undefined {
  const tests: TestCounts = { total: 0, passed: 0, failed: 0, skipped: 0 };
  const ran: Ran[] = [];
  let file = 0;
  for (const xml of reports(dir, ".xml", root, (f) => writtenSince(f, since) || kept.some((k) => f.startsWith(k)))) {
    if (!/<testsuites?\b/.test(xml.slice(0, 4096))) continue;
    file++;
    for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const attrs = m[1];
      // What a test prints can hold tags too; as CDATA they stand there as they are.
      const body = (m[2] ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c: string) => `<![CDATA[${c.replaceAll("<", "\u0002")}]]>`);
      const attr = (n: string) => { const v = attrs.match(new RegExp(`\\b${n}="([^"]*)"`))?.[1]; return v === undefined ? undefined : decode(v); };
      tests.total++;
      // A Godot test script as the class: named by the script (test_calc.test_add).
      const cls = attr("classname");
      const owner = cls && /\.gd$/.test(cls) ? path.basename(cls, ".gd") : cls;
      const name = attr("name") ?? "?";
      const full = owner && !name.startsWith(owner) ? `${owner}.${name}` : name;
      const run = { test: `${file} ${attr("classname")} ${attr("name")}`, at: "", id: testId(unit, full) };
      const fail = body.match(/<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/);
      if (fail) {
        tests.failed++;
        const msg = fail[2].match(/\bmessage="([^"]*)"/)?.[1];
        // CTest leaves <failure> bare and puts the test's output in <system-out> beside it.
        const outs = [...body.matchAll(/<system-(?:out|err)>([\s\S]*?)<\/system-(?:out|err)>/g)].map((o) => o[1]);
        // CDATA sections (GUT, GdUnit4) hold the text as is.
        const text = readable([fail[3] ?? "", ...outs].map((t) => t.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c: string) => `\u0000${c}\u0001`)).map((t) => t.split(/\u0000|\u0001/).map((part, i) => (i % 2 ? part : decode(part))).join("")).join("\n").replaceAll("\u0002", "<").split("\n")).join("\n");
        const file = attr("file");
        const line = attr("line");
        // "path:line: " in the failure text (pytest's own report line) beats the attributes (pytest's line is the
        // test's first line, counted from 0).
        const said = text.match(/^([\w./\\-]+\.\w+):(\d+): /m);
        // A JVM stack trace: the frame in the test's own class (else the first outside the test frameworks and the JDK).
        const frames = [...text.matchAll(/^\s*at ([\w.$]+)\.[\w$<>]+\(([\w$]+\.(?:java|kt|scala|groovy)):(\d+)\)/gm)];
        const frame = frames.find((f) => cls && (f[1] === cls || f[1].startsWith(`${cls}$`))) ?? frames.find((f) => !/^(org\.junit|junit\.|org\.opentest4j|org\.assertj|org\.hamcrest|java\.|javax\.|jdk\.|sun\.|org\.gradle|org\.apache\.maven|kotlin\.)/.test(f[1]));
        // GUT: the script is the classname, the line only "at line N" in the text.
        const gut = cls && /\.gd$/.test(cls) ? text.match(/^\s*at line (\d+)\s*$/m) : null;
        const at = gut ? shortLocation(cls!, gut[1]) : said ? shortLocation(said[1], said[2]) : frame ? `${frame[2]}:${frame[3]}` : file && line ? shortLocation(file, line) : (dotnetLocation(text) ?? (() => { const l = text.match(/([\w./\\:-]{1,300}\.\w+):(\d+)/); return l ? shortLocation(l[1], l[2]) : undefined; })());
        const lines = text.split("\n").map((l) => l.replace(/^\s*[\w./\\:-]+\.\w+:\d+:\s*/, "").trim()).filter((l) => l && !/^at line \d+$/.test(l));
        // GdUnit4 breaks one assertion over lines ("Expecting:", "6", "but was", "5", "at 'test' in file:line").
        const ends = lines.findIndex((l) => /^at '.*' in \S+:\d+$/.test(l));
        const own = lines[0] === "Expecting:" ? lines.slice(0, ends < 0 ? 6 : ends).join(" ") : lines.slice(0, 3).join(" | ");
        // A one-word message ("Failed"), or GdUnit4's "FAILED: file:line", says less than the output's own lines.
        const message = msg && !/^\w+$/.test(msg.trim()) && !/^FAILED: \S+:\d+$/.test(decode(msg).trim()) ? decode(msg) : own || (msg ? decode(msg) : "");
        ran.push({ ...run, failure: { name: full, id: run.id, ...(message ? { message: clip(message.trim()) } : {}), ...(at ? { location: at } : {}) } });
      } else if (/<skipped\b/.test(body)) tests.skipped++;
      else tests.passed++, ran.push(run);
    }
  }
  return tests.total ? settle(tests, ran, ok) : undefined;
}

function sumCounts(a: TestCounts | undefined, b: TestCounts): TestCounts {
  if (!a) return b;
  return { total: a.total + b.total, passed: a.passed + b.passed, failed: a.failed + b.failed, skipped: a.skipped + b.skipped };
}

/** Take a short message from the lines following a failure marker. */
function messageAfter(lines: string[], i: number, stop?: RegExp): string | undefined {
  const out: string[] = [];
  for (let j = i + 1; j < Math.min(lines.length, i + 12) && out.length < 4; j++) {
    const l = lines[j].trim();
    if (!l) continue;
    if (stop?.test(lines[j])) break;
    if (/^(Error Message:|Stack Trace:)$/.test(l)) continue;
    if (/^at |^\s*at /.test(l)) break;
    out.push(l);
  }
  return out.length ? clip(out.join(" | ")) : undefined;
}

/**
 * pnpm -r and turbo put each package's lines behind its name, mixed when they run at once: "a test: Tests: 2 passed",
 * "a:test: Tests: 2 passed". Such lines without the name, package by package, after all others.
 */
function byPackage(lines: string[]): string[] {
  const packages = new Map<string, string[]>();
  for (const l of lines) {
    const m = l.match(/^(?:(\S+ [\w:.-]+)\$ |(\S+:[\w.-]+): cache (?:hit|miss|bypass))/);
    if (m) packages.set(`${m[1] ?? m[2]}: `, []);
  }
  if (!packages.size) return lines;
  const others = lines.filter((l) => {
    for (const name of [/^\S+ [\w:.-]+: /, /^\S+:[\w.-]+: /].map((r) => `${l} `.match(r)?.[0]))
      if (name && packages.get(name)?.push(l.slice(name.length))) return false;
    return true;
  });
  return [...others, ...[...packages.values()].flat()];
}

/**
 * Parse console output of common test runners. One log can hold several runs (a workspace's packages, two commands):
 * their counts are added up.
 * shortcut: a test that prints another run's summary at the start of a line has it counted too, when that is ever seen.
 */
/** `first`: the first summary alone (of dotnet and cargo all of them), without what a test printed of another run. */
export function parseTestOutput(raw: string[]): { tests?: TestCounts; first?: TestCounts; failures: Failure[]; ids: Ids } {
  const lines = byPackage(readable(raw));
  const text = lines.join("\n");
  let tests: TestCounts | undefined;
  let first: TestCounts | undefined;
  const add = (c: TestCounts, always = false) => {
    tests = sumCounts(tests, c);
    if (!first || always) first = sumCounts(first, c);
  };
  const failures: Failure[] = [];
  const passed = new Set<string>();
  const failed = new Set<string>();
  const seen = new Set<string>();
  const addFail = (name: string, i: number, stop?: RegExp, location?: string, given?: string | null, id = testId("", name.trim())) => {
    name = name.trim();
    if (!name || seen.has(name)) return;
    seen.add(name);
    // null: the parser knows there is no message (nothing is taken from the lines after).
    const message = given === null ? undefined : (given ?? messageAfter(lines, i, stop));
    failures.push({ name, id, ...(message !== undefined ? { message } : {}), ...(location ? { location } : {}) });
  };
  // node:test, cargo and cargo-nextest name each test that passed, too.
  for (const l of lines) {
    const m = l.match(/^\s*✔ (.+?) \([\d.]+m?s\)\s*$/) ?? l.match(/^\s*ok \d+ - (.+?)(\s+# (?:SKIP|TODO).*)?$/) ?? l.match(/^test (\S+) \.\.\. ok$/) ?? l.match(/^\s*PASS \[\s*[\d.]+s\](?: \(\d+\/\d+\))? (?:\S+ )?(\S+)\s*$/);
    if (m && !m[2]) passed.add(testId("", m[1].trim()));
  }
  /** VSTest: the "in <file>:line N" of the first stack frame after a failure, before the next test. */
  const dotnetAfter = (i: number) => {
    const block: string[] = [];
    for (let j = i + 1; j < Math.min(lines.length, i + 40); j++) {
      if (/^\s+(Passed|Failed|Skipped) \S/.test(lines[j])) break;
      block.push(lines[j]);
    }
    return dotnetLocation(block.join("\n"));
  };
  /**
   * node:test's TAP reporter (Node 22 when output isn't a terminal): the YAML block after "not ok" has the
   * location ('file:line:col') and the error, on one line (error: 'msg') or as a block (error: |-, then indented).
   */
  const tapBlock = (i: number): { location?: string; message?: string } | undefined => {
    // Works with or without the YAML's indentation (log lines may arrive trimmed): the block ends at "..." or the
    // next test line; a "|-" message ends at the next of node:test's own keys.
    // Blank lines may come between (the worker splits its output where the chunks it reads end).
    let start = i + 1;
    while (start < lines.length && start < i + 4 && !lines[start].trim()) start++;
    if (!/^\s*---\s*$/.test(lines[start] ?? "")) return undefined;
    const KEY = /^\s*(duration_ms|type|location|failureType|error|code|name|expected|actual|operator|stack|exitCode|signal|cause|errno|syscall|path):/;
    const END = /^\s*(\.\.\.|ok \d+|not ok \d+|# Subtest:|1\.\.\d+)(\s|$)/;
    let location: string | undefined;
    let message: string | undefined;
    for (let j = start + 1; j < Math.min(lines.length, start + 200); j++) {
      const l = lines[j];
      if (END.test(l)) break;
      const loc = l.match(/^\s*location:\s*'(.+):(\d+):\d+'\s*$/);
      if (loc) location = shortLocation(loc[1], loc[2]);
      const one = l.match(/^\s*error:\s*(['"])(.*)\1\s*$/);
      if (one) message = one[1] === "'" ? one[2].replace(/''/g, "'") : one[2];
      if (/^\s*error:\s*\|-?\s*$/.test(l)) {
        const body: string[] = [];
        for (j++; j < lines.length && !KEY.test(lines[j]) && !END.test(lines[j]); j++) if (lines[j].trim()) body.push(lines[j].trim());
        j--;
        message = body.join(" ");
      }
    }
    return { location, message: message ? clip(message) : undefined };
  };
  /** node:test prints "test at <file>:<line>:<col>" right before each entry of its failing-tests list. */
  const nodeBefore = (i: number) => {
    for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
      const m = lines[j].match(/^\s*test at (.+):(\d+):\d+\s*$/);
      if (m) return shortLocation(m[1], m[2]);
      if (lines[j].trim()) return undefined;
    }
    return undefined;
  };

  // dotnet test (VSTest console): "Failed!  - Failed:     1, Passed:     2, Skipped:     0, Total:     3"
  for (const m of text.matchAll(/(?:Passed|Failed)!\s+-\s+Failed:\s+(\d+),\s+Passed:\s+(\d+),\s+Skipped:\s+(\d+),\s+Total:\s+(\d+)/g))
    add({ failed: +m[1], passed: +m[2], skipped: +m[3], total: +m[4] }, true);
  // dotnet test (Microsoft.Testing.Platform): "total: 3 / failed: 1 / succeeded: 2 / skipped: 0"
  if (!tests) {
    // (Looked for from the heading on: a solution with many projects lists each of them before the numbers.)
    for (const run of text.split("Test run summary:").slice(1)) {
      const mtp = run.match(/total:\s*(\d+)\s+failed:\s*(\d+)\s+succeeded:\s*(\d+)\s+skipped:\s*(\d+)/);
      if (mtp) add({ total: +mtp[1], failed: +mtp[2], passed: +mtp[3], skipped: +mtp[4] });
    }
  }
  lines.forEach((l, i) => {
    let m;
    if ((m = l.match(/^\s+Failed (\S.*?) \[[\d.<> ]+m?s\]\s*$/))) addFail(m[1], i, /^\s+(Passed|Failed) /, dotnetAfter(i)); // VSTest
    else if ((m = l.match(/^\s*failed (\S.*?) \([\d.]+m?s\)\s*$/))) addFail(m[1], i, /^\s*(passed|failed) /); // MTP
  });

  // node:test (spec reporter "ℹ tests 3" or TAP "# tests 3")
  const runs: Record<string, number>[] = [];
  for (const l of lines) {
    const m = l.match(/^[#ℹ]\s+(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)/);
    if (m?.[1] === "tests") runs.push({});
    if (m && runs.length) runs.at(-1)![m[1]] ??= +m[2];
  }
  for (const r of runs)
    if (r.pass !== undefined) add({ total: r.tests, passed: r.pass, failed: (r.fail ?? 0) + (r.cancelled ?? 0), skipped: (r.skipped ?? 0) + (r.todo ?? 0) });
  // Each run lists its failing tests at its end, with their places. Between two lists stand the next run's own lines.
  const isList = (l: string) => /^✖ failing tests:/.test(l);
  const failingIdx = lines.findIndex(isList);
  const lastList = lines.findLastIndex(isList);
  lines.forEach((l, i) => {
    let m;
    if (failingIdx >= 0 && i > failingIdx && (m = l.match(/^\s*✖ (.+?) \([\d.]+m?s\)\s*$/)) && (i > lastList || nodeBefore(i))) addFail(m[1], i, /^\s*(✖|✔|test at )/, nodeBefore(i));
    else if ((m = l.match(/^\s*not ok \d+ - (.+?)(\s+#.*)?$/))) {
      const y = tapBlock(i);
      if (y) addFail(m[1], i, undefined, y.location, y.message ?? null);
      else addFail(m[1], i, /^\s*(ok|not ok) \d+/);
    }
  });
  if (failingIdx < 0)
    lines.forEach((l, i) => {
      const m = l.match(/^\s*✖ (.+?) \([\d.]+m?s\)\s*$/);
      if (m) addFail(m[1], i, /^\s*(✖|✔|▶)/);
    });

  // Jest: "Tests:       1 failed, 2 passed, 3 total". Vitest: "      Tests  1 failed | 2 passed (3)"
  for (const j of text.matchAll(/^(?:Tests:\s+(.*?)(\d+) total|\s*Tests\s+(.*)\((\d+)\)\s*$)/gm)) {
    const n = (k: string) => +((j[1] ?? j[3]).match(new RegExp(`(\\d+) ${k}`))?.[1] ?? 0);
    add({ total: +(j[2] ?? j[4]), passed: n("passed"), failed: n("failed"), skipped: n("skipped") + n("todo") });
  }
  lines.forEach((l, i) => {
    let m;
    if ((m = l.match(/^\s*● (.+)$/))) {
      // Jest writes what a file's tests printed, and its own warnings, under the same mark.
      const printed = m[1] === "Console" && /^\s*console\.\w+/.test(lines.slice(i + 1, i + 5).find((x) => x) ?? "");
      if (!printed && !/^(Test suite failed to run|(Validation|Deprecation) Warning:?)$/.test(m[1])) addFail(m[1], i, /^\s*●/);
    } else if ((m = l.match(/^\s*(?:×|FAIL)\s+(\S.*?)(?:\s+\d+m?s)?$/)) && / > /.test(m[1])) addFail(m[1], i);
  });

  // Mocha: "2 passing (5ms)", then "1 pending" and "1 failing" when there are any, then the failing ones.
  const mocha = lines.flatMap((l, i) => (/^\s*\d+ passing/.test(l) ? [i] : []));
  mocha.forEach((at, k) => {
    const end = mocha[k + 1] ?? lines.length;
    const n = (what: string) => {
      const i = lines.slice(at, Math.min(end, at + 5)).findIndex((l) => new RegExp(`^\\s*\\d+ ${what}`).test(l));
      return { i: at + i, n: i < 0 ? 0 : parseInt(lines[at + i], 10) };
    };
    const [passed, failed, skipped] = [n("passing").n, n("failing"), n("pending").n];
    add({ total: passed + failed.n + skipped, passed, failed: failed.n, skipped });
    let left = failed.n;
    for (let i = failed.i + 1; left > 0 && i < end; i++) {
      const m = lines[i].match(/^\s+\d+\) (.+)$/);
      if (m) addFail(m[1], i), left--;
    }
  });

  // pytest: "==== 1 failed, 2 passed in 0.12s ====". A run that a test started and that shows up in its output ends
  // before the outer one does, and isn't counted.
  let open = 0;
  const held: TestCounts[] = [];
  for (const l of lines) {
    if (/^=+ test session starts =+$/.test(l)) open++;
    const py = l.match(/^=+ (.+) in [\d.]+s\b[^=]*=*$/)?.[1];
    if (!py) continue;
    const inner = --open > 0;
    const n = (k: string) => +(py.match(new RegExp(`(\\d+) ${k}`))?.[1] ?? 0);
    const c = { passed: n("passed") + n("xpassed"), failed: n("failed") + n("error"), skipped: n("skipped") + n("xfailed") };
    const total = c.passed + c.failed + c.skipped;
    if (inner) held.push({ ...c, total });
    else {
      if (total) add({ ...c, total });
      open = held.length = 0;
    }
  }
  // One that never ended (a crash) held these: they weren't inside it.
  for (const c of held) if (c.total) add(c);
  lines.forEach((l, i) => {
    const m = l.match(/^FAILED (\S+)(?: - (.*))?$/);
    if (m) {
      if (!seen.has(m[1])) failures.push({ name: m[1], id: testId("", m[1]), message: m[2] ? clip(m[2]) : undefined });
      seen.add(m[1]);
    }
  });

  // cargo: "test result: FAILED. 2 passed; 1 failed; 0 ignored"
  // cargo-nextest: "Summary [   0.010s] 2 tests run: 1 passed, 1 failed, 0 skipped" (its sections also hold
  // libtest's own "test result:" lines, indented, one per test: not counted).
  const nx = text.match(/^\s*Summary \[[^\]]*\] (\d+) tests? run: (\d+) passed(?:[^,\n]*)?(?:, (\d+) failed)?(?:, (\d+) skipped)?/m);
  if (nx) add({ total: +nx[1] + +(nx[4] ?? 0), passed: +nx[2], failed: +(nx[3] ?? 0), skipped: +(nx[4] ?? 0) });
  // (After nextest's summary, cargo test's own lines are the documentation tests'.)
  for (const m of text.slice(nx?.index ?? 0).matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/gm))
    add({ passed: +m[1], failed: +m[2], skipped: +m[3], total: +m[1] + +m[2] + +m[3] }, true);
  // The panic is in the test's "---- name stdout ----" block (cargo test) or under its "FAIL [..] (n/m) crate name"
  // line (cargo-nextest, whose stdout/stderr sections hold libtest's own lines, indented): "panicked at
  // src/lib.rs:16:9:" and the message after it.
  const panicAfter = (start: number, end: (l: string) => boolean): { location?: string; message?: string } => {
    for (let j = start + 1; j < lines.length && j < start + 80; j++) {
      if (end(lines[j])) break;
      const p = lines[j].match(/panicked at (\S+?):(\d+):\d+:?\s*(.*)$/);
      if (!p) continue;
      const msg: string[] = p[3] ? [p[3]] : [];
      for (let k = j + 1; k < lines.length && k < j + 6 && lines[k].trim() && !/^\s*note: /.test(lines[k]); k++) msg.push(lines[k].trim());
      return { location: shortLocation(p[1], p[2]), message: msg.length ? clip(msg.join(" | ")) : undefined };
    }
    return {};
  };
  const nextest = /^\s*FAIL \[\s*[\d.]+s\](?: \(\d+\/\d+\))? (?:\S+ )?(\S+)\s*$/;
  const blocks = new Map<string, number>();
  lines.forEach((l, i) => {
    const m = l.match(/^\s*---- (\S+) stdout ----$/);
    if (m && !blocks.has(m[1])) blocks.set(m[1], i);
  });
  lines.forEach((l, i) => {
    let m = l.match(/^test (\S+) \.\.\. FAILED$/);
    if (m) {
      const start = blocks.get(m[1]) ?? -1;
      const p = start < 0 ? {} : panicAfter(start, (x) => /^---- \S+ stdout ----$/.test(x.trim()) || /^failures:$/.test(x.trim()));
      return addFail(m[1], i, undefined, p.location, p.message);
    }
    if ((m = l.match(nextest))) {
      const p = panicAfter(i, (x) => /^─{4,}/.test(x.trim()) || /^\s*(PASS|FAIL|SKIP|SIGSEGV|TIMEOUT) \[/.test(x));
      addFail(m[1], i, undefined, p.location, p.message);
    }
  });

  // Swift Testing: "✘ Test name() recorded an issue at File.swift:9:5: Expectation failed: ...", with "Its own name" in
  // place of name() when it has one, and "with 1 argument n → 2" before "at" when it takes some; XCTest:
  // "/path/File.swift:12: error: -[Mod.Class testX] : XCTAssertEqual failed: ..." (Linux: "Class.testX : ...").
  lines.forEach((l, i) => {
    let m = l.match(/^\s*✘ Test (?:"(.+?)"|(\S+?\))) recorded an issue(?: with \d+ arguments? .*?)? at (\S+?):(\d+):\d+: (.*)$/);
    if (m) return addFail(m[1] ?? m[2], i, undefined, shortLocation(m[3], m[4]), clip(m[5].trim()));
    m = l.match(XCT);
    if (m) addFail(m[3] ? `${m[3]}.${m[4]}` : m[5], i, undefined, shortLocation(m[1], m[2]), clip(m[6].trim()));
  });
  // XCTest counts each class, then each bundle, then "All tests" (or "Selected tests"), which holds the others; one
  // such count for each run. "2 failures" can be one test's.
  const counts = [...text.matchAll(/(?:^Test Suite '(All|Selected) tests' .*\n\s*)?Executed (\d+) tests?, with (?:(\d+) tests? skipped and )?(\d+) failures?/gm)].map((m) => ({ all: !!m[1], n: +m[2], skipped: +(m[3] ?? 0), failed: +m[4] }));
  const xc = (counts.some((c) => c.all) ? counts.filter((c) => c.all) : counts.slice(-1)).reduce((a, c) => ({ n: a.n + c.n, skipped: a.skipped + c.skipped, failed: a.failed + c.failed }), { n: 0, skipped: 0, failed: 0 });
  if (xc.n) {
    const failed = Math.min(xc.failed, text.match(/^Test Case .+ failed \(/gm)?.length ?? xc.failed, xc.n - xc.skipped);
    add({ total: xc.n, failed, passed: xc.n - failed - xc.skipped, skipped: xc.skipped });
  }
  const st = [...text.matchAll(/^\s*[✘✔] Test run with (\d+) tests?\b.*? (?:passed|failed) after/gm)].reduce((a, m) => a + +m[1], 0);
  if (st) {
    const failed = (text.match(/^\s*✘ Test (?:".+?"|\S+?\))(?: with \d+ test cases?)? failed after/gm) ?? []).length;
    add({ total: st, failed, passed: st - failed, skipped: 0 });
  }

  // go test. Subtests (t.Run) are "Parent/sub"; a parent fails when a subtest does, so only tests without subtests
  // count, and a parent is a failure of its own only when it reported something itself. Two packages may each have a
  // TestNew: a package's "ok" or "FAIL" line comes after its tests, so a test is known by how many came before it.
  if (/^\s*--- (FAIL|PASS|SKIP): /m.test(text)) {
    const results = new Map<string, { status: string; line: number }>();
    let ended = 0;
    const pkgAt = lines.map((l) => (/^(ok  |FAIL)\t/.test(l) ? ended++ : ended));
    lines.forEach((l, i) => {
      const m = l.match(/^\s*--- (FAIL|PASS|SKIP): (\S+)/);
      const id = m && `${pkgAt[i]} ${m[2]}`;
      if (id && !results.has(id)) results.set(id, { status: m[1], line: i });
    });
    const names = [...results.keys()];
    const parents = new Set(names.flatMap((n) => [...n.matchAll(/\//g)].map((m) => n.slice(0, m.index))));
    const hasSubs = (n: string) => parents.has(n);
    const pkgs = new Map<number, string>();
    lines.forEach((l, i) => {
      if (/^(ok  |FAIL)\t/.test(l) && !pkgs.has(pkgAt[i])) pkgs.set(pkgAt[i], l.split("\t")[1]);
    });
    // A test's own "file_test.go:13: message" lines (and their indented continuation): with -v after its
    // "=== RUN"/"=== CONT" line, without -v indented under its "--- FAIL" line.
    const said = new Map<string, { location: string; message: string[] }>();
    const note = (name: string, at: RegExpMatchArray) => {
      if (!said.has(name)) said.set(name, { location: shortLocation(at[2], at[3]), message: [at[4].trim()] });
    };
    let current: string | undefined;
    let under: { name: string; depth: number } | undefined;
    lines.forEach((l, i) => {
      const run = l.match(/^\s*=== (?:RUN|CONT|NAME)\s+(\S+)/);
      if (run) return void ((current = `${pkgAt[i]} ${run[1]}`), (under = undefined));
      const res = l.match(/^(\s*)--- (?:FAIL|PASS|SKIP): (\S+)/);
      if (res) return void ((under = { name: `${pkgAt[i]} ${res[2]}`, depth: res[1].length }), (current = undefined));
      const at = l.match(/^(\s+)([\w./\\-]+\.go):(\d+): (.*)$/);
      if (at) {
        const owner = under && at[1].length > under.depth ? under.name : current;
        if (owner) note(owner, at);
        return;
      }
      // A continuation line of the last message (indented deeper than its file:line).
      const owner = under?.name ?? current;
      const last = owner && said.get(owner);
      if (last && last.message.length < 6 && /^\s{5,}\S/.test(l) && !/^\s*(---|===) /.test(l) && i > 0 && /\.go:\d+: |^\s{5,}\S/.test(lines[i - 1])) last.message.push(l.trim());
    });
    const leaf = names.filter((n) => !hasSubs(n));
    const c = (k: string) => leaf.filter((n) => results.get(n)!.status === k).length;
    add({ passed: c("PASS"), failed: c("FAIL"), skipped: c("SKIP"), total: leaf.length });
    const goId = (id: string) => testId(pkgs.get(Number(id.split(" ")[0])) ?? "", id.slice(id.indexOf(" ") + 1));
    for (const [id, r] of results) if (r.status !== "SKIP") (r.status === "PASS" ? passed : failed).add(goId(id));
    for (const [id, r] of results) {
      if (r.status !== "FAIL" || (hasSubs(id) && !said.has(id))) continue;
      const own = said.get(id);
      const name = id.slice(id.indexOf(" ") + 1);
      // The second failing TestNew is listed with its package, which its FAIL line names.
      const pkg = pkgs.get(Number(id.split(" ")[0]));
      addFail(seen.has(name) && pkg ? `${name} (${pkg})` : name, r.line, undefined, own?.location, own ? clip(own.message.join(" | ")) : null, goId(id));
    }
  }

  for (const f of failures) if (f.id) failed.add(f.id);
  return { tests, first, failures, ids: { passed: [...passed].filter((x) => !failed.has(x)), failed: [...failed] } };
}

/** A failed XCTest assertion, which looks like a compiler's error. */
const XCT = /^(\S+?\.swift):(\d+): error: (?:-\[(\S+) (\S+)\]|(\S+)) : (.*)$/;

/** Compiler / tool errors worth surfacing. */
export function parseErrors(raw: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const l = stripAnsi(r).slice(0, 2000).trim();
    if (
      /: (fatal )?error [A-Z]+\d+:/.test(l) || // MSBuild / C# / TS (tsc) / Visual C++
      // "a.cpp:12:5: error: ..." (gcc, clang, swiftc), "A.java:7: error: ..." (javac), and the linker's
      (/^(\S.*?:\d+(:\d+)?|(clang|gcc|g\+\+|c\+\+|cc1|collect2|ld)\S*): (fatal )?error: /.test(l) && !XCT.test(l)) ||
      /: undefined reference to |^"[^"]+", referenced from:$/.test(l) ||
      /^e: \S/.test(l) || // kotlinc
      /^\[ERROR\] \S.*:\[\d+,\d+\] /.test(l) || // Maven's compiler
      /error TS\d+:/.test(l) ||
      /^npm (ERR!|error) /.test(l) ||
      /^ERR_PNPM_/.test(l) ||
      /^error(\[E\d+\])?: /.test(l) || // rustc
      /^\S+\.go:\d+:\d+: /.test(l) ||
      /^(Error|SyntaxError|TypeError|ReferenceError): /.test(l)
    ) {
      // MSBuild repeats errors in its summary with a [project] suffix: dedupe on the part before it.
      const key = l.replace(/\s+\[[^\]]+\]$/, "");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clip(l, 300));
      if (out.length >= 20) break;
    }
  }
  return out;
}

export function summarize(opts: {
  type: string;
  action: string;
  lines: string[];
  resultsDir?: string;
  /** Report formats to read from resultsDir (the type's adapter says; TRX when not given). */
  results?: ("trx" | "junit")[];
  /** More folders holding reports (the adapter's reportDirs, resolved). */
  reportDirs?: string[];
  /** The folder the job's steps ran in, and the checkout it is in: reports outside that aren't read. */
  cwd?: string;
  root?: string;
  /** When the job's steps began (ms): older files in reportDirs are an earlier run's. */
  since?: number;
  steps: JobSummary["steps"];
  ok: boolean;
  note?: string;
  /** The output holds no tests, whatever it looks like. */
  noTests?: boolean;
  /** Classes (a test's name up to its last dot) that should have run: those that didn't come back as `never`. */
  expected?: string[];
}): JobSummary & { never?: string[] } {
  const summary: JobSummary & { never?: string[] } = { failures: [], errors: [], steps: opts.steps, note: opts.note };
  const formats = opts.results ?? ["trx"];
  // Gradle leaves the reports of a test task it needn't run again alone, and those still hold; another task's or
  // module's old ones don't. Task :a:test writes a/build/test-results/test.
  const kept = opts.lines.flatMap((l) => {
    const task = l.match(/^> Task :(\S+) UP-TO-DATE/)?.[1].split(":");
    return task ? [path.resolve(opts.cwd ?? ".", ...task.slice(0, -1), "build", "test-results", task.at(-1)!) + path.sep] : [];
  });
  const fromDir = (d: string, root: string, since?: number, unit = "") => (formats.includes("trx") ? parseTrx(d, since, root, opts.ok) : undefined) ?? (formats.includes("junit") ? parseJunit(d, since, kept, root, opts.ok, unit) : undefined);
  const reports = [...(opts.resultsDir ? [fromDir(opts.resultsDir, path.dirname(opts.resultsDir))] : []), ...(opts.reportDirs ?? []).map((d) => fromDir(d, opts.root ?? opts.cwd ?? d, opts.since, path.relative(opts.root ?? opts.cwd ?? d, d).replace(/\\/g, "/")))].filter((r) => !!r);
  const trx = reports.length ? { tests: reports.map((r) => r!.tests).reduce((a, b) => sumCounts(a, b)), failures: reports.flatMap((r) => r!.failures) } : undefined;
  const parsed = opts.noTests ? { failures: [], ids: { passed: [], failed: [] } } : parseTestOutput(opts.lines);
  if (trx && trx.tests.total > 0) {
    summary.tests = trx.tests;
    summary.outcomes = outcomesOf("report", reports.map((r) => r!.ids));
    const again = [...new Set(reports.flatMap((r) => r!.again ?? []))];
    if (again.length) summary.note = [summary.note, `${again.length === 1 ? "one test" : `${again.length} tests`} failed at first and passed when run again: ${again.slice(0, 3).join(", ")}${again.length > 3 ? ", ..." : ""}`].filter(Boolean).join("; ");
    summary.failures = (trx.failures.length ? trx.failures : parsed.failures).slice(0, 20);
    // TRX and the console list the same tests: take a location from the console when TRX has none.
    for (const f of summary.failures) f.location ??= parsed.failures.find((p) => p.name === f.name || f.name.endsWith(p.name))?.location;
  } else {
    // A command that ended with 0 doesn't fail because a test printed another run's failures.
    summary.tests = opts.ok && !parsed.first?.failed ? (parsed.tests?.failed ? parsed.first : parsed.tests) : parsed.tests;
    summary.failures = parsed.failures;
    summary.outcomes = outcomesOf("output", [parsed.ids]);
  }
  if (!summary.outcomes) delete summary.outcomes;
  if (opts.expected) {
    // By the names that the list had too. Without a report only "none at all" is known.
    const names = reports.flatMap((r) => r!.names ?? []);
    const ran = new Set(names.flatMap((n) => [...n.matchAll(/\./g)].map((m) => n.slice(0, m.index))));
    summary.never = !names.length && summary.tests?.total ? [] : opts.expected.filter((c) => !ran.has(c));
  }
  summary.failures = summary.failures.slice(0, 20);
  if (!opts.ok) summary.errors = parseErrors(opts.lines);
  if (!opts.ok && !summary.failures.length && !summary.errors.length)
    // One huge output line (minified JS, a base64 blob) must not travel and be stored whole.
    summary.tail = opts.lines.map(stripAnsi).filter((l) => l.trim()).slice(-25).map((l) => clip(l, 300));
  return summary;
}
