#!/usr/bin/env node
// Checks user-facing text against docs/writing-style.md's mechanical rules.
//
//   node scripts/lint-prose.mjs            every page this repo publishes (see PAGES)
//   node scripts/lint-prose.mjs FILE...    only these pages
//
// Exits 1 on any error. Sentences over 30 words are warnings. Code blocks and inline code are skipped, and so is
// text in double quotes for the word and phrase rules, when its sentence says it is quoting (a quoted example may
// show what not to write).
//
// An exception needs a marker with a reason. In Markdown:
//   <!-- prose-ok: why --> skips the rest of its line and the next line;
//   <!-- prose-ok-start: why --> ... <!-- prose-ok-end --> skips the lines between.
// In a string checked with lintText, pass { allow: "why" }. Every skipped exception is listed in the output.
//
// Pages not yet rewritten to these rules are in PENDING: their problems are counted, not failed on. A pending page that
// comes out clean fails, so it gets taken off the list and stays clean.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The style guide's word list. "additionally", "ensure", "highlight" and "underscore" are only wrong in some uses; those are
// separate rules below.
export const WORDS = [
  "align with", "aligns with", "boast", "boasts", "bolster", "bolsters", "crucial", "deep dive", "delve", "delves",
  "embark", "empower", "empowers", "enduring", "enhance", "enhances", "enhanced", "essential", "foster", "fosters",
  "garner", "groundbreaking", "harness", "interplay", "intricate", "landscape", "leverage", "leverages",
  "leveraging", "meticulous", "meticulously", "nestled", "notably", "pivotal", "realm", "renowned", "robust",
  "seamless", "seamlessly", "showcase", "showcases", "streamline", "streamlines", "tapestry", "testament",
  "transformative", "unlock", "unlocks", "unleash", "valuable", "vibrant",
  "game-changer", "cutting-edge", "state-of-the-art", "best-in-class",
  // Puffery.
  "powerful", "effortless", "effortlessly", "elegant", "comprehensive", "a wide array of", "a diverse range of",
  // Simple words for readers whose first language isn't English.
  "utilize", "utilizes", "initiate", "initiates",
];

const PHRASES = [
  [/\b(serves|serve|stands|stand|functions|function) as\b/i, "say what it is: \"is\", not \"serves as\""],
  [/\bnot (only|just)\b/i, "a negative parallelism (\"not only\", \"not just\")"],
  [/\b(it's|it is) not [^.;:]{1,60}[,;] (it's|it is)\b/i, "a negative parallelism (\"it's not X, it's Y\")"],
  [/(^|[.!?]\s+)additionally\b/i, "\"Additionally\" starting a sentence"],
  [/,\s+ensuring\b|\bensuring that\b/i, "\"ensuring\" as filler; make it a sentence with a fact"],
  [/\bhighlight(s|ed|ing)? (the|that|how|its|a|an|what)\b/i, "\"highlight\" as a verb"],
  [/\bunderscor(e|es|ed|ing) (the|that|how|its|a|an|what)\b/i, "\"underscore\" as a verb"],
  [/,\s+(making it|highlighting|underscoring|reflecting|showcasing)\b/i, "a trailing -ing phrase"],
  [/\b(associated with|in connection with)\b/i, "vague association; say the actual relationship"],
  [/\b(many users find|it is widely considered|experts say|widely regarded)\b/i, "vague attribution"],
  [/(^|[.!?]\s+)(in summary|overall|in conclusion|ultimately|in short|to sum up)\b/i, "a summary phrase"],
  [/\b(certainly!|great question|i hope this helps|let me know if|would you like|happy (building|coding|hacking)|you're all set)/i, "a chat leftover"],
  [/(^|[.!?]\s+)here (is|are|'s) (a|an|the|some)\b/i, "a chat leftover (\"Here is a...\")"],
  [/\bclick here\b/i, "link text that doesn't say where it goes"],
];

// Typography. These apply inside quotes too: a curly quote is wrong wherever it is.
const MARKS = [
  [/—/, "an em dash; use a comma, a colon, parentheses or a new sentence"],
  [/ – | -- /, "a dash used as an em dash"],
  [/[‘’“”]/, "a curly quote or apostrophe"],
  [/\p{Extended_Pictographic}/u, "an emoji"],
  [/\(\s*(step )?\d{1,2}[a-z](-\d+[a-z]?)?(\s*,\s*\d{1,2}[a-z](-\d+[a-z]?)?)*\s*\)|\bstep \d{1,2}[a-z](-\d+)?\b/i, "an internal step label"],
  [/\([^()]*\([^()]*\)[^()]*\)/, "parentheses nested two deep"],
  [/\bTODO\b|\[link\]|<insert\b|\b\d{4}-XX-XX\b/, "placeholder text"],
];

const LONG = 30;

// Proper nouns and terms that keep their capital in a sentence-case heading.
const PROPER = new Set(("Maison API CLI MCP HTTP HTTPS TLS SSH DNS mDNS JSON YAML TOML URL GPU GPUs CPU CPUs LLM LoRA " +
  "Windows Linux macOS Mac Apple Android iOS Ubuntu Debian Fedora WSL Docker Podman Node Node.js Git GitHub npm " +
  "Homebrew Python Rust Go Java Gradle Xcode Swift Blender Godot Unity Unreal NVIDIA AMD Intel CUDA ROCm Vulkan Metal " +
  "Ollama OpenAI Claude Code Codex Copilot Grok Build Cursor Antigravity Qwen Kimi opencode MIT NSSM WiX MSI systemd launchd SQLite PowerShell Bash " +
  "Zsh Fish VS Tailscale WireGuard Raspberry Pi ARM I").split(" "));
// Words that, capitalised in the middle of a heading, mean it's in title case.
const COMMON = new Set(("Started Guide Reference Overview Setup Install Installing Configuration Options Commands " +
  "Notes Limits Known Quick Start How What Your Using Running Troubleshooting And Or The For With From Into Of On " +
  "To In A An Is Are Works Work Worker Workers Coordinator Jobs Job Plugins Plugin Agents Agent Secrets Keys Files " +
  "Data Folder Folders Machine Machines Pool Network Networks First Time Steps Next More Other Every New").split(" "));

// Inline code, comments and link targets aren't prose. A table cell holding only a dash means "none".
const strip = (s) => s.replace(/`[^`]*`/g, "X").replace(/<!--.*?-->/g, " ").replace(/\]\([^)]*\)/g, "]")
  .replace(/\|\s*[\u2014\u2013-]\s*(?=\|)/g, "| none ");
// A quoted word is skipped only when its sentence says it is being quoted or named ("the word", "called", "says",
// "such as" ...): putting praise in quotes doesn't hide it.
const MENTION = /\b(the (word|words|phrase|phrases|term|terms|name|names|message|label|text)|words? like|phrases? like|calls?|called|names?|named|says|said|say|reads|prints|shows|quotes?|quoted|such as|e\.g\.|for example|labels?|title|match(es)?|types?|answers?|choose|pick|enter|write)\b|\b(not|never|avoid|don't|instead of)\b/i;
const unquote = (s) => s.split(/(?<=[.!?:;])\s+/).map((part) => (MENTION.test(part.replace(/"[^"\n]*"/g, "")) ? part.replace(/"[^"\n]*"/g, "\"X\"") : part)).join(" ");

function lineProblems(text) {
  const out = [];
  const plain = strip(text);
  for (const [re, why] of MARKS) if (re.test(plain)) out.push(why);
  const words = unquote(plain);
  const lower = words.toLowerCase();
  for (const w of WORDS) {
    const re = new RegExp(`(^|[^a-z-])${w.replace(/[-]/g, "\\-")}($|[^a-z-])`);
    if (re.test(lower)) out.push(`"${w}" is on the style guide's word list`);
  }
  for (const [re, why] of PHRASES) if (re.test(words)) out.push(why);
  return out;
}

function sentences(text) {
  return strip(text).replace(/\]\([^)]*\)/g, "]").split(/(?<=[.!?]["')]?)\s+(?=[A-Z"`(])/)
    .map((s) => s.trim()).filter(Boolean);
}

/** Checks one user-facing string: a help line, an error, a tool description. Returns { errors, warnings }. */
export function lintText(text, { allow } = {}) {
  if (allow) return { errors: [], warnings: [], skipped: [allow] };
  const errors = lineProblems(text.replace(/\s+/g, " "));
  const warnings = sentences(text).filter((s) => s.split(/\s+/).length > LONG)
    .map((s) => `a sentence of ${s.split(/\s+/).length} words: "${s.slice(0, 60)}..."`);
  return { errors, warnings, skipped: [] };
}

function headingProblems(title) {
  const words = strip(title).replace(/^(\d+[a-z]?[.)]?|§\S*)\s+/i, "").replace(/[^\p{L}\p{N}\s'.-]/gu, " ").split(/\s+/).filter(Boolean).slice(1);
  const caps = words.filter((w) => /^\p{Lu}\p{Ll}+$/u.test(w) && !PROPER.has(w));
  if (caps.length >= 2 || caps.some((w) => COMMON.has(w))) return [`a heading in title case: "${title}"`];
  return [];
}

/** The widest a line in a code block may be. */
export const CODE_WIDTH = 100;
/** The widest a line of prose may be, on a page written by hand: the pages wrap at 120. */
export const PROSE_WIDTH = 120;
/** Pages a script writes: their lines are as wide as the text they come from. */
export const GENERATED = new Set(["docs/cli.md"]);

/**
 * Checks a Markdown page. Returns { errors: [{line, why}], warnings, skipped: [{line, why}] }. width: the widest prose
 * line (Infinity for a generated page).
 */
export function lintMarkdown(src, { width = PROSE_WIDTH } = {}) {
  const lines = src.split(/\r?\n/);
  const errors = [];
  const warnings = [];
  const skipped = [];
  const headings = [];
  let fence = null;
  let region = null;
  let skipNext = 0;
  let para = [];
  let prev = "";
  let list = null;

  const flushPara = () => {
    if (!para.length) return;
    const text = para.map((p) => p.text).join(" ");
    for (const s of sentences(text)) {
      const n = s.split(/\s+/).length;
      if (n > LONG) warnings.push({ line: para[0].line, why: `a sentence of ${n} words: "${s.slice(0, 60)}..."` });
    }
    para = [];
  };
  const flushList = () => {
    if (list && list.items >= 3 && list.labelled === list.items) {
      errors.push({ line: list.line, why: "every item of this list starts with a bold label" });
    }
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const raw = lines[i];
    const fenceMark = raw.match(/^\s*(```+|~~~+)/);
    if (fence) {
      if (fenceMark && fenceMark[1][0] === fence[0] && fenceMark[1].length >= fence.length) fence = null;
      // The guide: code lines of at most 100 characters, so a reader never scrolls sideways.
      else if ([...raw].length > CODE_WIDTH && !region) errors.push({ line: n, why: `a code line of ${[...raw].length} characters (at most ${CODE_WIDTH})` });
      continue;
    }
    if (fenceMark) { flushPara(); flushList(); fence = fenceMark[1]; prev = "```"; continue; }

    const start = raw.match(/<!--\s*prose-ok-start:\s*(.+?)\s*-->/);
    if (start) { region = { line: n, why: start[1] }; skipped.push(region); continue; }
    if (region) { if (/<!--\s*prose-ok-end\s*-->/.test(raw)) region = null; continue; }
    const once = raw.match(/<!--\s*prose-ok:\s*(.+?)\s*-->/);
    if (once) { skipped.push({ line: n, why: once[1] }); skipNext = 1; continue; }
    if (skipNext) { skipNext = 0; prev = raw.trim() || prev; continue; }

    const line = raw.trim();
    if (!line) { flushPara(); continue; }
    // A line too wide to read, unless it is a table row or one token that can't be broken, such as a long command.
    const wide = [...raw].length;
    if (wide > width && !line.startsWith("|") && /\s/.test(line.replace(/`[^`]*`/g, "x").replace(/^([-*]|\d+\.)\s+/, "")))
      errors.push({ line: n, why: `a line of ${wide} characters (wrap at ${width})` });

    for (const why of lineProblems(line)) errors.push({ line: n, why });

    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara(); flushList();
      const level = h[1].length;
      if (level >= 4) errors.push({ line: n, why: "a fourth-level heading; use a list" });
      for (const why of headingProblems(h[2])) errors.push({ line: n, why });
      headings.push({ level, line: n });
      prev = line;
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line) && n > 1) {
      errors.push({ line: n, why: "a horizontal rule as a divider" });
      continue;
    }
    for (const m of line.matchAll(/(!?)\[([^\]]*)\]\(/g)) {
      if (m[1] && !m[2].trim()) errors.push({ line: n, why: "an image with no alt text" });
      if (!m[1] && /^(here|this|this link|this page|link|click here)$/i.test(m[2].trim())) {
        errors.push({ line: n, why: `link text "${m[2]}" doesn't say where it goes` });
      }
    }
    const item = line.match(/^([-*+]|\d+[.)])\s+(.*)$/);
    if (item && !/^\s{2,}/.test(raw)) {
      flushPara();
      if (!list) {
        list = { line: n, items: 0, labelled: 0 };
        if (!prev || /^#{1,6}\s/.test(prev)) errors.push({ line: n, why: "a list with no lead-in sentence" });
      }
      list.items++;
      if (/^\*\*[^*]+:\*\*/.test(item[2])) list.labelled++;
    } else if (!item && !/^\s/.test(raw) && !line.startsWith("|") && !line.startsWith(">")) {
      flushList();
      para.push({ line: n, text: line });
    }
    prev = line;
  }
  flushPara(); flushList();

  // A heading with exactly one subheading under it.
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    let subs = 0;
    for (let j = i + 1; j < headings.length && headings[j].level > h.level; j++) {
      if (headings[j].level === h.level + 1) subs++;
    }
    if (subs === 1) errors.push({ line: h.line, why: "a heading with only one subheading" });
  }
  return { errors, warnings, skipped };
}

// Every page the repo publishes. Paths are relative to the repo root.
export function pages() {
  const out = ["README.md", "CONTRIBUTING.md", "SECURITY.md", "CHANGELOG.md"];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, e.name);
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith(".md")) out.push(rel);
    }
  };
  walk("docs");
  return out.filter((p) => fs.existsSync(path.join(root, p))).sort();
}

// Pages written before the style guide and not yet rewritten: their problems are counted but don't fail. Keep it empty.
export const PENDING = new Set([]);

/** The errors on heading lines that no page may have, rewritten yet or not: step labels and nested parentheses. */
export function headingErrors(text, r = lintMarkdown(text)) {
  const lines = text.split("\n");
  return r.errors.filter((e) => /step label|nested two deep/.test(e.why) && /^#{1,6} /.test(lines[e.line - 1] ?? ""));
}

/** Lints the given pages. Returns { failed, report } where report is the text to print. */
export function lintPages(list = pages()) {
  const out = [];
  let failed = false;
  const pending = [];
  for (const rel of list) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    const r = lintMarkdown(text, GENERATED.has(rel) ? { width: Infinity } : {});
    if (PENDING.has(rel)) {
      // Even before its rewrite, a page's headings carry no step labels and no parentheses inside parentheses.
      for (const e of headingErrors(text, r)) { failed = true; out.push(`${rel}:${e.line}: ${e.why} (in a heading)`); }
      if (!r.errors.length) {
        failed = true;
        out.push(`${rel}: clean, so take it off PENDING in scripts/lint-prose.mjs`);
      } else pending.push(`${rel} (${r.errors.length})`);
      continue;
    }
    for (const e of r.errors) { failed = true; out.push(`${rel}:${e.line}: ${e.why}`); }
    for (const w of r.warnings) out.push(`${rel}:${w.line}: warning: ${w.why}`);
    for (const s of r.skipped) out.push(`${rel}:${s.line}: skipped: ${s.why}`);
  }
  if (pending.length) out.push(`not yet rewritten, problems counted only: ${pending.join(", ")}`);
  return { failed, report: out.join("\n") };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const list = args.length ? args.map((a) => path.relative(root, path.resolve(a)).split(path.sep).join("/")) : pages();
  const { failed, report } = lintPages(list);
  if (report) console.log(report);
  process.exitCode = failed ? 1 : 0;
}
