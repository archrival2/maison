// The documentation holds together. Every relative link in a published page reaches a file that exists, and
// a link to a heading reaches a heading that exists; docs/README.md lists every page in docs/; the README stays short.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../helpers.mjs";
import { pages } from "../../scripts/lint-prose.mjs";

/** GitHub's anchor for a heading: lower case, punctuation dropped, spaces as hyphens. */
export const anchorOf = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^\p{L}\p{N}\- _]/gu, "")
    .replace(/ /g, "-");

/** The anchors of a markdown file's headings, outside code blocks, numbered as GitHub numbers repeats. */
function anchors(file) {
  const seen = new Map();
  const out = new Set();
  let fence = false;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (/^\s*```/.test(line)) fence = !fence;
    const m = !fence && line.match(/^#{1,6} (.*)$/);
    if (!m) continue;
    const a = anchorOf(m[1].replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"));
    const n = seen.get(a) ?? 0;
    seen.set(a, n + 1);
    out.add(n ? `${a}-${n}` : a);
  }
  for (const m of fs.readFileSync(file, "utf8").matchAll(/<a (?:name|id)="([^"]+)"/g)) out.add(m[1]);
  return out;
}

/** The relative links of a page, outside code blocks and inline code. */
function links(text) {
  const out = [];
  let fence = false;
  text.split("\n").forEach((line, i) => {
    if (/^\s*```/.test(line)) fence = !fence;
    if (fence) return;
    for (const m of line.replace(/`[^`]*`/g, "").matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const href = m[1];
      if (/^[a-z][a-z+.-]*:/i.test(href) || href.startsWith("//") || href === "...") continue; // https:, mailto:, an example
      out.push({ href, line: i + 1 });
    }
  });
  return out;
}

test("the anchor rule matches GitHub's for the headings Maison uses", () => {
  assert.equal(anchorOf("Install a worker"), "install-a-worker");
  assert.equal(anchorOf("Every OS at once (`--all-os`)"), "every-os-at-once---all-os");
  assert.equal(anchorOf("7b. Engine profiles"), "7b-engine-profiles");
  assert.equal(anchorOf("What the MCP tools return"), "what-the-mcp-tools-return");
});

test("every relative link in the README, the docs and the project pages reaches a file and a heading that exist", () => {
  const extra = ["packaging/README.md", "THIRD-PARTY.md"].filter((p) => fs.existsSync(path.join(ROOT, p)));
  const broken = [];
  for (const rel of [...pages(), ...extra]) {
    const file = path.join(ROOT, rel);
    for (const { href, line } of links(fs.readFileSync(file, "utf8"))) {
      const [p, hash] = href.split("#");
      const target = p ? path.resolve(path.dirname(file), decodeURIComponent(p)) : file;
      if (!fs.existsSync(target)) {
        broken.push(`${rel}:${line}: ${href} (no such file)`);
        continue;
      }
      if (hash && target.endsWith(".md") && !anchors(target).has(hash)) broken.push(`${rel}:${line}: ${href} (no such heading)`);
    }
  }
  assert.deepEqual(broken, []);
});

test("docs/README.md lists every page in docs/, and the README stays short", () => {
  const index = fs.readFileSync(path.join(ROOT, "docs", "README.md"), "utf8");
  const missing = fs
    .readdirSync(path.join(ROOT, "docs"))
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .filter((f) => !index.includes(`](${f})`));
  assert.deepEqual(missing, [], "add each page to docs/README.md");
  const lines = fs.readFileSync(path.join(ROOT, "README.md"), "utf8").split("\n").length;
  assert.ok(lines <= 200, `the README has ${lines} lines; keep it near 150 and move detail into docs/`);
});
