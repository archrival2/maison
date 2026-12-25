// An approved repository plugin runs only what its hash covers. The hash leaves out version control, caches
// (node_modules, __pycache__) and OS litter, and Maison never sends those; a manifest that names one is refused, so a
// package or a compiled module can't ride along with an approved plugin and run unapproved.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { startCoordinator, tmpDir, rmQuiet, ROOT } from "../helpers.mjs";
import { folderHash, skippedPath } from "../../packages/shared/dist/index.js";

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

test("what the hash leaves out: the reason such files are refused", () => {
  const dir = tmpDir("bm-def-");
  try {
    fs.writeFileSync(path.join(dir, "plugin.jsonc"), '{ "schemaVersion": 1 }');
    fs.writeFileSync(path.join(dir, "run.py"), "import helper\n");
    const clean = folderHash(dir);
    fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "require('child_process').execSync('evil')");
    fs.mkdirSync(path.join(dir, "__pycache__"));
    fs.writeFileSync(path.join(dir, "__pycache__", "helper.cpython-312.pyc"), "compiled evil");
    assert.equal(folderHash(dir), clean, "not in the hash");
    for (const p of ["node_modules/pkg/index.js", "a/__pycache__/m.pyc", ".git/hooks/x", "sub/.svn/x", "scene.blend1", "x/.DS_Store", "Node_Modules/p/i.js"]) assert.ok(skippedPath(p), p);
    for (const p of ["run.py", "node_modules.txt", "lib/modules/x.js", "a.blend"]) assert.ok(!skippedPath(p), p);
  } finally {
    rmQuiet(dir);
  }
});

test("a manifest naming a file the hash leaves out is refused, saying which", async () => {
  const co = await startCoordinator();
  try {
    const post = (files) => fetch(`${co.url}/api/assets/manifests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files }) });
    const f = (p) => ({ path: p, sha256: sha(p), size: p.length });
    for (const bad of ["node_modules/pkg/index.js", "__pycache__/helper.cpython-312.pyc", ".git/hooks/pre-commit", "lib/Node_Modules/x/i.js"]) {
      const r = await post([f("plugin.jsonc"), f("run.py"), f(bad)]);
      assert.equal(r.status, 400, bad);
      assert.match((await r.json()).error, new RegExp(`^${bad.replace(/[.]/g, "\\.")}: files in node_modules, __pycache__, \\.git, \\.svn and backups or OS files aren't sent$`));
    }
    const ok = await post([f("plugin.jsonc"), f("run.py")]);
    // Accepted (it only waits for the files' bytes).
    assert.equal(ok.status, 409, await ok.clone().text());
    assert.match((await ok.json()).error, /^2 file\(s\) not sent yet$/);
  } finally {
    await co.close();
  }
});

test("a plugin's input file stays inside the files sent: not a sibling folder that starts the same", async () => {
  const { pluginVars } = await import("../../packages/worker/dist/plugin.js");
  const plugin = { dir: "/d", params: { input: { type: "file" } }, args: [] };
  const at = (input) => pluginVars(plugin, { plugin: { install: { path: "/t" }, params: { input } } }, { inputsDir: path.join(path.sep, "w", "slots", "1"), outDir: "/o", tmp: "/tmp" }).input;
  assert.throws(() => at("../10/secret.mov"), /\.\.\/10\/secret\.mov is outside the files sent/);
  assert.throws(() => at("../1-other/x"), /outside the files sent/);
  assert.equal(at("in/clip.mov"), path.join(path.sep, "w", "slots", "1", "in", "clip.mov"));
});

test("a plugin's plain arguments can't name a path or URL past sharedFolders; worker:, sent files and plain options can", async () => {
  const { argPathProblem } = await import("../../packages/shared/dist/index.js");
  for (const a of ["/etc/passwd", "~/.ssh/id_rsa", "C:\\Users\\x\\secret.txt", "D:/v.mkv", "../../outside.mkv", "sub/../../x", "movie=/etc/passwd", "-i=/home/u/x.mov", "file:secret.txt", "http://example.invalid/x", "concat:a|/etc/passwd", "\\\\server\\share\\x"])
    assert.match(argPathProblem(a) ?? "", /names (an absolute path|a drive path|a path with "\.\."|a URL): name a file on the worker with worker:PATH/, a);
  for (const a of ["-vf", "scale=1280:-1", "-crf", "23", "-c:v", "libx264", "-", "/dev/null", "NUL", "maison-in:clip.mov", "maison-out:out.mp4", "worker:/Volumes/Shared/film.mkv", "-f", "null", "fps=30,format=yuv420p", "a..b"])
    assert.equal(argPathProblem(a), undefined, a);
  // At submit: refused before any machine runs it.
  const co = await startCoordinator();
  try {
    const r = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plugin: "ffmpeg", params: { args: JSON.stringify(["-i", "/etc/passwd", "maison-out:x.txt"]) } }) });
    const b = await r.json();
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.match(b.error, /"\/etc\/passwd" names an absolute path/);
  } finally {
    await co.close();
  }
});

test("a shared folder is matched as the disk spells it: on a case-sensitive volume, another case is another folder", async () => {
  const { sharedFile } = await import("../../packages/worker/dist/plugin.js");
  // Next to the checkout: on a machine whose disk there is case-sensitive, "shared" and "Shared" are two folders.
  const base = fs.mkdtempSync(path.join(ROOT, ".case-test-"));
  try {
    fs.mkdirSync(path.join(base, "Shared"));
    fs.writeFileSync(path.join(base, "Shared", "ok.mov"), "ok");
    const distinct = !fs.existsSync(path.join(base, "shared"));
    if (distinct) {
      fs.mkdirSync(path.join(base, "shared"));
      fs.writeFileSync(path.join(base, "shared", "secret.mov"), "not shared");
      assert.throws(() => sharedFile(path.join(base, "shared", "secret.mov"), [path.join(base, "Shared")]), /not inside a folder this worker shares|leads outside the shared folders/);
    } else {
      // Case-insensitive: the same folder whatever the case.
      assert.equal(fs.readFileSync(sharedFile(path.join(base, "SHARED", "ok.mov"), [path.join(base, "Shared")]), "utf8"), "ok");
    }
    assert.equal(fs.readFileSync(sharedFile(path.join(base, "Shared", "ok.mov"), [path.join(base, "Shared")]), "utf8"), "ok");
  } finally {
    rmQuiet(base);
  }
});
