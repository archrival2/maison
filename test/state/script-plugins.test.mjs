// A person's own script as a plugin: the pool finds Python, Node and sh on each machine, so a project's plugin runs a
// script with nothing copied to the machines. And maison plugin new and check, which write a plugin and read it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { builtinDefinitionsDir, folderHash, loadDefinitions, PLACEHOLDERS } from "../../packages/shared/dist/index.js";
import { checkPlugin } from "../../packages/cli/dist/plugin-new.js";
import { git, ROOT, rmQuiet, runCli, runCliSync, startCoordinator, startRealWorker, tmpDir, waitFor } from "../helpers.mjs";

const PY = `import os, sys
src, out = sys.argv[1:]
name = os.path.basename(src)
print(name)
with open(os.path.join(out, name), "w", encoding="utf-8") as f:
    f.write(f"{name} {os.path.getsize(src)}")
`;
const JS = `import fs from "node:fs";
import path from "node:path";
const [src, out] = process.argv.slice(2), name = path.basename(src);
console.log(name);
fs.writeFileSync(path.join(out, name), \`\${name} \${fs.statSync(src).size}\`);
`;
const SH = `set -eu
name=$(basename "$1")
echo "$name"
echo "$name $(wc -c < "$1" | tr -d ' ')" > "$2/$name"
`;
const SCRIPTS = { "in-python": ["python-script", "run.py", PY], "in-node": ["node-script", "run.mjs", JS], "in-shell": ["shell-script", "run.sh", SH] };

/** A git repository whose folder's name has a space, with `plugins` as its .maison/plugins; and a pool to run them on. */
async function pool(t, plugins = {}) {
  const dir = tmpDir("bm-scripts-");
  const repo = path.join(dir, "my project");
  const root = path.join(repo, ".maison", "plugins");
  fs.mkdirSync(path.join(repo, "in"), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(repo, "in", "café 1.txt"), "hello");
  for (const [name, files] of Object.entries(plugins)) {
    fs.mkdirSync(path.join(root, name));
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name, f), text);
  }
  git(repo, "init", "-q", "-b", "main");
  const approvedPlugins = [];
  const co = await startCoordinator({ core: { approvedPlugins } });
  const w = startRealWorker(co.url, { workerId: "w", maxJobs: 2, config: { findTools: true } });
  t.after(async () => {
    await w.stop();
    await co.close();
    rmQuiet(dir);
  });
  await waitFor(() => co.c.workers.get("w")?.info.tools, { timeoutMs: 120_000, what: "the worker and its programs" });
  const home = path.join(dir, "home");
  return {
    dir, repo, root, home, co,
    approve: (name) => approvedPlugins.push({ repo: "my-project", plugin: name, hash: folderHash(path.join(root, name)) }),
    cli: (cwd, ...args) => runCli(args, { url: co.url, home, cwd, merge: true }),
  };
}

test("a project's plugin runs a Python, a Node and a shell script", { timeout: 240_000 }, async (t) => {
  const plugins = Object.fromEntries(Object.entries(SCRIPTS).map(([name, [tool, file, text]]) => [name, {
    [file]: text,
    "plugin.jsonc": JSON.stringify({ schemaVersion: 1, kind: "plugin", name, description: "Size of each file", tool, split: { by: ["files"], unit: "file", units: "files", each: true, sameBuild: false }, command: [`{def}/${file}`, "{input}", "{out}"], outputs: { globs: ["**"] } }),
  }]));
  const p = await pool(t, plugins);
  const ran = [];
  for (const [name, [tool]] of Object.entries(SCRIPTS)) {
    const found = p.co.c.workers.get("w").info.tools.filter((x) => x.tool === tool);
    if (!found.length && tool === "python-script") continue; // the only one a machine may lack
    assert.ok(found.length, `${tool} was found`);
    p.approve(name);
    const out = path.join(p.home, name);
    const r = await p.cli(p.repo, "plugin", "run", name, "--files", "in", "--out", out);
    assert.equal(r.code, 0, r.out);
    const files = fs.readdirSync(out, { recursive: true }).filter((f) => f.endsWith(".txt"));
    assert.equal(files.length, 1, r.out);
    assert.equal(fs.readFileSync(path.join(out, files[0]), "utf8").trim(), "café 1.txt 5");
    ran.push(tool);
  }
  t.diagnostic(`ran: ${ran.join(", ")}`);
});

test("a new plugin works as it is", { timeout: 240_000 }, async (t) => {
  const p = await pool(t);
  const dir = path.join(p.root, "contact-sheet");
  const made = await p.cli(p.root, "plugin", "new", "contact-sheet");
  assert.equal(made.code, 0, made.out);
  assert.match(made.out, /^Created contact-sheet with a plugin and a Python script that already work\. Change them, then run:\n {2}maison plugin check contact-sheet$/m);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["plugin.jsonc", "run.py"]);
  const def = loadDefinitions([builtinDefinitionsDir(), dir]);
  assert.deepEqual(def.problems, []);
  assert.equal(def.plugins.get("contact-sheet").split.sameBuild, false, "any Python 3 may take a part");

  // A name in use changes nothing.
  fs.writeFileSync(path.join(dir, "run.py"), "mine");
  const again = await p.cli(p.root, "plugin", "new", "contact-sheet");
  assert.equal(again.code, 2);
  assert.match(again.out, /contact-sheet exists already/);
  assert.equal(fs.readFileSync(path.join(dir, "run.py"), "utf8"), "mine");
  for (const bad of ["Contact Sheet", "../x", "render", "blender-render", "run"]) assert.equal((await p.cli(p.root, "plugin", "new", bad)).code, 2, bad);
  assert.deepEqual(fs.readdirSync(p.root), ["contact-sheet"]);

  if (!p.co.c.workers.get("w").info.tools.some((x) => x.tool === "python-script")) return t.diagnostic("no Python here");
  fs.rmSync(dir, { recursive: true });
  await p.cli(p.root, "plugin", "new", "contact-sheet");
  p.approve("contact-sheet");
  fs.writeFileSync(path.join(p.repo, "in", "a.png"), "a");
  fs.writeFileSync(path.join(p.repo, "in", "a.jpg"), "b");
  const out = path.join(p.home, "out");
  const r = await p.cli(p.repo, "contact-sheet", "--files", "in", "--out", out);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readdirSync(out).sort(), ["a.jpg.txt", "a.png.txt", "café 1.txt.txt"]);
  assert.equal(fs.readFileSync(path.join(out, "café 1.txt.txt"), "utf8").trim(), "5 bytes, sha256 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
});

test("check says what a plugin does, or what to fix", (t) => {
  const base = tmpDir("bm-check-");
  t.after(() => rmQuiet(base));
  const cli = (...args) => runCliSync(["plugin", ...args], { cwd: base });
  /** A new plugin with a change; what check says about it. */
  const after = (change) => {
    fs.rmSync(path.join(base, "sizes"), { recursive: true, force: true });
    assert.equal(cli("new", "sizes").status, 0);
    const dir = path.join(base, "sizes");
    const edit = (f, from, to) => {
      const text = fs.readFileSync(path.join(dir, f), "utf8");
      assert.ok(text.includes(from), `${f} has ${from}`);
      fs.writeFileSync(path.join(dir, f), text.replace(from, to));
    };
    change?.({ dir, def: (from, to) => edit("plugin.jsonc", from, to), put: (f, text) => fs.writeFileSync(path.join(dir, f), text) });
    return cli("check", "sizes");
  };
  const good = after();
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /^sizes is ready\. It runs Python, once for each file\.\n/);
  assert.match(good.stdout, /move the folder to the project's \.maison\/plugins folder/);
  assert.equal(runCliSync(["plugin", "check"], { cwd: path.join(base, "sizes") }).status, 0, "the current folder");

  const wrong = [
    ["no plugin.jsonc", ({ dir }) => fs.rmSync(path.join(dir, "plugin.jsonc")), /There is no plugin\.jsonc in/],
    ["a mistake in the JSON", (p) => p.def('"kind": "plugin",', '"kind": "plugin"'), /not valid JSON/],
    ["a misspelled placeholder", (p) => p.def('"{input}"', '"{inptu}"'), /the command uses \{inptu\}, which is no parameter and no placeholder/],
    ["a misspelled condition", (p) => p.def('"{input}"', '{ "if": "sise", "then": ["{input}"] }'), /the command uses \{sise\}/],
    ["a file that isn't there", (p) => p.def("{def}/run.py", "{def}/other.py"), /the command runs other\.py, which isn't in the folder/],
    ["a program nobody knows", (p) => p.def('"python-script"', '"pyhton"'), /uses tool pyhton, which no definition describes/],
    ["a built-in plugin's name", (p) => p.def('"name": "sizes"', '"name": "blender-render"'), /blender-render is taken by a plugin that comes with Maison/],
    ["a built-in plugin's command", (p) => p.def('"command": "sizes"', '"command": "render"'), /render is taken by a plugin that comes with Maison/],
    ["Windows line endings", (p) => p.put("run.sh", "echo a\r\necho b\r\n"), /run\.sh has Windows line endings\. Save it with LF/],
    ["too big", (p) => p.put("big.bin", Buffer.alloc(21 << 20)), /The folder has more than 20 MB, the most a plugin can have/],
    ["an engine", (p) => p.put("e.jsonc", '{ "schemaVersion": 1, "kind": "engine", "name": "x" }'), /e\.jsonc: A plugin can't bring an engine/],
    ["a program", (p) => p.put("t.jsonc", '{ "schemaVersion": 1, "kind": "tool", "name": "x" }'), /t\.jsonc: A plugin can't bring the description of a program yet/],
    ...(process.platform === "win32" ? [] : [["a link", ({ dir }) => fs.symlinkSync("run.py", path.join(dir, "l.py")), /l\.py is a link, and links aren't sent/]]),
  ];
  for (const [what, change, says] of wrong) {
    const r = after(change);
    assert.equal(r.status, 1, `${what}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, says, what);
  }
  const two = after((p) => (p.def('"{input}"', '"{inptu}"'), p.put("run.sh", "a\r\n")));
  for (const both of [/inptu/, /run\.sh/]) assert.match(two.stdout, both, "all at once");
});

test("the placeholders check knows are the ones the format's page lists, and every built-in plugin passes", () => {
  const page = fs.readFileSync(path.join(ROOT, "docs/file-format.md"), "utf8");
  const table = page.slice(page.indexOf("| Placeholder | Value |")).split("\n\n")[0].split("\n").slice(2);
  const listed = table.flatMap((l) => [...l.split("|")[1].matchAll(/\{(\w+)/g)].map((m) => m[1])).filter((n) => n !== "param");
  assert.deepEqual([...PLACEHOLDERS].sort(), [...new Set(listed)].sort());
  for (const r of loadDefinitions([builtinDefinitionsDir()]).plugins.values())
    assert.deepEqual(checkPlugin(r.dir).problems.filter((p) => !/is taken by a plugin that comes with/.test(p)), [], r.name);
});

test("the guide shows the file that a new plugin starts with", (t) => {
  const base = tmpDir("bm-guide-");
  t.after(() => rmQuiet(base));
  assert.equal(runCliSync(["plugin", "new", "contact-sheet"], { cwd: base }).status, 0);
  const body = fs.readFileSync(path.join(base, "contact-sheet", "plugin.jsonc"), "utf8").trim();
  const guide = fs.readFileSync(path.join(ROOT, "docs/plugins.md"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(guide.includes("```jsonc\n" + body + "\n```"), "docs/plugins.md must show it as it is");
});
