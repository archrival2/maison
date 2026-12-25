// docs/writing-style.md's lint: every published page passes it, and each rule catches what it says it does.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../helpers.mjs";
import { headingErrors, lintMarkdown, lintText, lintPages, pages, PENDING } from "../../scripts/lint-prose.mjs";

const errs = (md) => lintMarkdown(md).errors.map((e) => e.why);
const only = (md, re) => assert.ok(errs(md).some((w) => re.test(w)), `expected ${re} for:\n${md}\ngot ${errs(md)}`);
const clean = (md) => assert.deepEqual(errs(md), [], md);

test("every published page passes, and the pending list holds only pages that still fail", () => {
  const { failed, report } = lintPages();
  assert.equal(failed, false, report);
  for (const p of PENDING) assert.ok(pages().includes(p), `${p} is pending but isn't a published page`);
  assert.ok(pages().includes("docs/writing-style.md"));
});

test("words from the style guide's list, as whole words, outside code and quotes that say they quote", () => {
  only("We leverage the pool.", /"leverage"/);
  only("A robust, seamless setup.", /"robust"/);
  only("Additionally, it runs.", /Additionally/);
  only("It runs, ensuring that jobs finish.", /ensuring/);
  only("This highlights the problem.", /highlight/);
  only("It underscores the need.", /underscore/);
  clean("Use letters, digits and underscores.");
  clean("Run `maison leverage` once.");
  clean("The dashboard calls it \"robust mode\".");
  only("Our \"seamless\" sync is fast.", /"seamless"/); // praise in quotes, with nothing saying it's a quote
  clean("Never write \"seamless\" in a page.");
  clean("A robustness check.");
  clean("It runs additional checks.");
});

test("constructions: negative parallelisms, serves as, summaries, chat leftovers, trailing -ing", () => {
  only("It is not only fast but also small.", /negative parallelism/);
  only("It's not a queue, it's a pool.", /negative parallelism/);
  only("The coordinator serves as the hub.", /serves as/);
  only("Jobs run. In summary, it works.", /summary/);
  only("Overall, the pool is fine.", /summary/);
  only("I hope this helps.", /chat leftover/);
  only("Here is a list of commands.", /chat leftover/);
  only("It splits the suite, making it easy to scale.", /trailing -ing/);
  only("Many users find it fast.", /vague attribution/);
});

test("typography: em dashes, dashes used as them, curly quotes, emoji, placeholders", () => {
  only("It runs — fast.", /em dash/);
  only("It runs -- fast.", /dash used as an em dash/);
  only("It runs – fast.", /dash used as an em dash/);
  only("It’s fast.", /curly/);
  only("Done \u{1F680}", /emoji/);
  only("See [link] for more.", /placeholder/);
  only("TODO: write this.", /placeholder/);
  clean("| Option | Default |\n|---|---|\n| `--wait` | — |");
  clean("Ranges such as 3-5 and x86-64 are fine.");
});

test("step labels and parentheses inside parentheses", () => {
  only("## Hardware details (5l)", /step label/);
  only("This came in step 7g.", /step label/);
  only("Pieces (7g-3) run in order.", /step label/);
  only("An agent's job (6a, 6b) runs.", /step label/);
  only("Pieces (each a job (a piece)) run.", /nested two deep/);
  clean("See the [guide](guide.md#benchmarks-7g-3) (in docs).");
  clean("Use ([gpus.md](gpus.md)) for that.");
});

test("a step label or nested parentheses in a heading fails on every page, even one not yet rewritten", () => {
  assert.deepEqual(headingErrors("# Desktop indicators (5k)\n\nBody (5k) text.\n").map((e) => e.line), [1]);
  assert.deepEqual(headingErrors("## Sweeps (one (or more) values)\n").length, 1);
  assert.deepEqual(headingErrors("## Sweeps\n\nIn step 5g.\n"), []);
  for (const p of PENDING) assert.deepEqual(headingErrors(fs.readFileSync(path.join(ROOT, p), "utf8")).map((e) => `${p}:${e.line}`), []);
});

test("headings: sentence case, no fourth level, never one subheading alone", () => {
  only("# Getting Started\n\nText.", /title case/);
  only("# Install The Worker On Windows\n\nText.", /title case/);
  clean("# Install a worker on Windows\n\nText.");
  clean("## 1. The format\n\nText.");
  clean("# Use Blender plugins\n\nText.");
  only("# Top\n\nText.\n\n#### Deep\n\nText.", /fourth-level/);
  only("# Top\n\nText.\n\n## Only child\n\nText.", /only one subheading/);
  clean("# Top\n\nText.\n\n## One\n\nText.\n\n## Two\n\nText.");
});

test("lists need a lead-in, and not every item may start with a bold label", () => {
  only("# Title\n\n- one\n- two", /no lead-in/);
  clean("# Title\n\nThe two kinds:\n\n- one\n- two");
  only("The parts:\n\n- **A:** one\n- **B:** two\n- **C:** three", /bold label/);
  clean("The parts:\n\n- **A:** one\n- two\n- three");
});

test("links and images: link text says where it goes, images have alt text, no horizontal rules", () => {
  only("For more, see [here](a.md).", /doesn't say where/);
  only("Click here to start.", /doesn't say where/);
  only("![](shot.png)", /alt text/);
  clean("See the [install guide](install.md). ![The dashboard's Jobs page](jobs.png)");
  only("Text.\n\n---\n\nMore.", /horizontal rule/);
});

test("code blocks are skipped; long sentences are warnings, not errors", () => {
  clean("Run:\n\n```sh\nmaison run --leverage # — TODO\n```\n");
  // On lines of 10 words: a sentence is counted across lines.
  const long = Array.from({ length: 35 }, (_, i) => `w${i}`).join(" ").replace(/ (w\d*9) /g, " $1\n") + ".";
  const r = lintMarkdown(long);
  assert.deepEqual(r.errors, []);
  assert.match(r.warnings[0].why, /35 words/);
});

test("exceptions need a reason, and each one is reported", () => {
  const r = lintMarkdown("<!-- prose-ok: a product name -->\nIt is seamless.\n\nPlain.");
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.skipped.map((s) => s.why), ["a product name"]);
  const region = lintMarkdown("<!-- prose-ok-start: quoted log -->\nrobust — crucial\n<!-- prose-ok-end -->\nIt is robust.");
  assert.equal(region.errors.length, 1);
  assert.equal(region.skipped[0].why, "quoted log");
  only("<!-- prose-ok -->\nIt is seamless.", /seamless/);
});

test("lintText checks one message the same way", () => {
  assert.deepEqual(lintText("The worker is offline. Run maison setup service to start it.").errors, []);
  assert.match(lintText("Certainly! The robust worker — offline.").errors.join("; "), /robust.*em dash|em dash.*robust/);
  assert.deepEqual(lintText("It is seamless.", { allow: "the product's name" }).skipped, ["the product's name"]);
});

test("a prose line wider than 120 characters fails, except a table row, one unbreakable token, or a generated page", () => {
  const long = `${"word ".repeat(30).trim()}`;
  assert.deepEqual(errs(long), [`a line of ${long.length} characters (wrap at 120)`]);
  assert.deepEqual(errs(`| ${long} |`), []);
  assert.deepEqual(errs(`   \`${"x".repeat(130)} y\``), [], "one code span, too long to break");
  assert.deepEqual(lintMarkdown(long, { width: Infinity }).errors, []);
});
