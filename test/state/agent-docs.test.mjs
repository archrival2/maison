// maison init-agent-docs: the "build and test with maison" block in AGENTS.md, CLAUDE.md and
// .github/copilot-instructions.md, added once and kept up to date, everything else in the files untouched.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, rmQuiet, tmpDir, CLI } from "../helpers.mjs";
import { hasAgentDocs, initAgentDocs, removeAgentDocs } from "../../packages/cli/dist/agentDocs.js";

const run = (cwd, ...args) => spawnSync(process.execPath, [CLI, "init-agent-docs", ...args], { cwd, encoding: "utf8", env: { ...process.env, MAISON_URL: "http://127.0.0.1:9" } });
const FILES = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"];

test("init-agent-docs adds the block to the three files once, keeps their content, and replaces an outdated block", () => {
  const dir = tmpDir("bm-docs-");
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Agents\n\nKeep tests fast.\n");
  const r1 = run(dir);
  assert.equal(r1.status, 0, r1.stderr);
  const snippet = fs.readFileSync(path.join(ROOT, "docs/agent-instructions.md"), "utf8");
  const block = snippet.slice(snippet.indexOf("<!-- maison:begin"), snippet.indexOf("<!-- maison:end -->") + "<!-- maison:end -->".length);
  assert.match(block, /maison run/);
  assert.match(block, /\bjob\b/);
  for (const f of FILES) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    assert.ok(text.includes(block), `${f} has the block from docs/agent-instructions.md`);
  }
  assert.ok(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8").startsWith("# Agents\n\nKeep tests fast.\n"), "existing content kept");
  assert.match(r1.stdout, /AGENTS\.md: added/);
  assert.match(r1.stdout, /CLAUDE\.md: created/);

  const before = FILES.map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
  const r2 = run(dir);
  assert.equal(r2.status, 0);
  assert.deepEqual(FILES.map((f) => fs.readFileSync(path.join(dir, f), "utf8")), before, "idempotent");
  assert.match(r2.stdout, /AGENTS\.md: up to date/);

  // An older block (say, from a previous version) is replaced in place.
  const claude = path.join(dir, "CLAUDE.md");
  fs.writeFileSync(claude, "intro\n\n<!-- maison:begin -->\nold advice\n<!-- maison:end -->\n\noutro\n");
  run(dir, dir);
  const text = fs.readFileSync(claude, "utf8");
  assert.ok(text.startsWith("intro\n\n") && text.trimEnd().endsWith("outro"));
  assert.ok(text.includes(block));
  assert.doesNotMatch(text, /old advice/);
  assert.equal(text.match(/maison:begin/g).length, 1);
});

test("taking Maison's part out leaves the project's own text", (t) => {
  const dir = tmpDir("bm-docs-");
  t.after(() => rmQuiet(dir));
  const file = (f) => path.join(dir, f), read = (f) => fs.readFileSync(file(f), "utf8");
  assert.deepEqual([hasAgentDocs(dir), removeAgentDocs(dir)], [false, []]);
  fs.writeFileSync(file("CLAUDE.md"), "# Mine\n\nKeep this.\n");
  const links = process.platform !== "win32";
  if (links) fs.symlinkSync("CLAUDE.md", file("AGENTS.md"));
  initAgentDocs(dir);
  assert.equal(hasAgentDocs(dir), true);
  removeAgentDocs(dir);
  assert.equal(hasAgentDocs(dir), false);
  assert.equal(read("CLAUDE.md"), "# Mine\n\nKeep this.\n");
  if (links) assert.equal(fs.readlinkSync(file("AGENTS.md")), "CLAUDE.md");
  assert.ok(!fs.existsSync(file(".github")), "only Maison's part was in it");

  // Text on both sides of it, Windows line ends, and a .github with more in it.
  fs.rmSync(file("AGENTS.md"), { force: true });
  fs.mkdirSync(file(".github"));
  fs.writeFileSync(file(".github/dependabot.yml"), "x");
  initAgentDocs(dir);
  fs.writeFileSync(file("CLAUDE.md"), (read("CLAUDE.md") + "\nAfter.\n").replace(/\n/g, "\r\n"));
  assert.deepEqual(removeAgentDocs(dir), ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"]);
  assert.equal(read("CLAUDE.md"), "# Mine\r\n\r\nKeep this.\r\n\r\nAfter.\r\n");
  assert.deepEqual([fs.existsSync(file("AGENTS.md")), fs.readdirSync(file(".github"))], [false, ["dependabot.yml"]]);
});
