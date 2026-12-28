// maison blender SCRIPT.py: a Python script run in Blender on the pool. Its folder is sent, its arguments arrive as
// typed, the files it writes to the folder in MAISON_OUT come back, and an error names the script's file and line.
// Blender is a stand-in (test/fixtures/fake-blender) that runs the real wrapper with this machine's Python.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, rmQuiet, runCli, startCoordinator, startRealWorker, stdioClient, tmpDir, waitFor } from "../helpers.mjs";
import { sandboxKind } from "../../packages/worker/dist/sandbox.js";

const BLENDER = path.join(ROOT, "test/fixtures/fake-blender/blender" + (process.platform === "win32" ? ".cmd" : ""));
const FILES = {
  "scripts/args.py": `import json, os, sys
json.dump(sys.argv[sys.argv.index("--") + 1:], open(os.path.join(os.environ["MAISON_OUT"], "args.json"), "w"))
`,
  "scripts/scene.py": `import json, os
from lib import cloth
import helper
out = os.path.join(os.environ["MAISON_OUT"], "blend")
os.makedirs(out)
open(os.path.join(out, "run.blend"), "w").write(helper.NAME + json.load(open("data/x.json"))["pose"])
print("éß漢")
`,
  "scripts/helper.py": `NAME = "scene "\n`,
  "scripts/bad.py": `from lib import cloth
import json
cloth.drape("q")
`,
  "scripts/lib/__init__.py": "",
  "scripts/lib/cloth.py": `def drape(pose):
    if pose == "q":
        raise ValueError('no pose "q"\\nin the file')
`,
  "scripts/deep.py": `import json
json.loads("{")
`,
  "scripts/syntax.py": `x = 1
y = = 2
`,
  "scripts/exit.py": `import sys
a = sys.argv[-1]
sys.exit(int(a) if a.isdigit() else a)
`,
  "scripts/exists.py": `import os
os.makedirs("data")
`,
  "scripts/moved.py": `import os
os.chdir(os.environ["MAISON_OUT"])
print("step 1 ", end="", flush=True)
1 / 0
`,
  "scripts/reads.py": `import os
print(sorted(os.listdir("data")), "blender-out" in os.listdir("."))
`,
  "scripts/left.py": `open("data/new.npz", "w").write("x")
`,
  "data/x.json": `{"pose": "carry"}`,
};

async function pool(t, { core = {}, cfg = {}, key } = {}) {
  const dir = tmpDir("bm-bscript-");
  const work = path.join(dir, "my game");
  for (const [f, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
    fs.writeFileSync(path.join(work, f), text);
  }
  const co = await startCoordinator({ core, cfg });
  const w = startRealWorker(co.url, { workerId: "w", maxJobs: 2, config: { tools: { blender: [{ path: BLENDER }] }, findTools: false, sandboxReadable: [path.dirname(BLENDER)] }, env: { MAISON_ENROLLMENT_TOKEN: cfg.enrollmentToken ?? "" } });
  const token = key && co.c.auth.createKey(key, ["submit", "read"]).key;
  t.after(async () => {
    await w.stop();
    await co.close();
    rmQuiet(dir);
  });
  await waitFor(() => co.c.workers.get("w")?.info.tools?.length, { timeoutMs: 60_000, what: "the worker and Blender" });
  const home = path.join(dir, "home");
  let n = 0;
  const run = async (script, args = [], o = []) => {
    const out = path.join(dir, `out${++n}`);
    const r = await runCli(["blender", `scripts/${script}.py`, "--out", out, ...o, ...(args.length ? ["--", ...args] : [])], { url: co.url, home, cwd: work, merge: true, ...(token ? { env: { MAISON_TOKEN: token } } : {}) });
    return { ...r, read: (f) => fs.readFileSync(path.join(out, f), "utf8") };
  };
  return { co, dir, work, home, run };
}

test("a script gets its arguments as typed, imports its neighbours, reads the folder sent, and its results come back", { timeout: 120_000 }, async (t) => {
  const p = await pool(t);
  const args = ["run", "20", "a b", "--fast", "--worker", "x", "--help"];
  const a = await p.run("args", args);
  assert.equal(a.code, 0, a.out);
  assert.equal(p.co.c.listJobs(1)[0].plugin.gpu, false, "no graphics card is kept for it");
  assert.deepEqual(JSON.parse(a.read("args.json")), args);
  assert.deepEqual(JSON.parse((await p.run("args")).read("args.json")), []);
  const s = await p.run("scene", [], ["--inputs", "."]);
  assert.equal(s.code, 0, s.out);
  assert.equal(s.read("blend/run.blend"), "scene carry");
  assert.doesNotMatch(s.out, /not kept/);
  // The folder for the results is sent too when the user names it: a script may read there what it then replaces.
  const both = await runCli(["blender", "scripts/reads.py", "--inputs", ".", "--out", "data"], { url: p.co.url, home: p.home, cwd: p.work, merge: true });
  assert.equal(both.code, 0, both.out);
  const log = await runCli(["logs", p.co.c.listJobs(1)[0].id], { url: p.co.url, home: p.home, cwd: p.work, merge: true });
  assert.match(log.out, /\['x\.json'\] False/);
  // Without a folder named, the results go to blender-out.
  const d = await runCli(["blender", "scripts/args.py"], { url: p.co.url, home: p.home, cwd: p.work, merge: true });
  assert.equal(d.code, 0, d.out);
  assert.ok(fs.existsSync(path.join(p.work, "blender-out", "args.json")));
  // Only a .py file.
  const no = await runCli(["blender", "data/x.json"], { url: p.co.url, home: p.home, cwd: p.work, merge: true });
  assert.notEqual(no.code, 0);
  assert.match(no.out, /not a \.py file/);
});

test("a script that fails says where, once; one that leaves files elsewhere names them", { timeout: 120_000 }, async (t) => {
  const p = await pool(t);
  const fails = async (script, args, re) => {
    const r = await p.run(script, args, ["--inputs", "."]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, re);
    assert.doesNotMatch(r.out, /run\.py|runpy/);
  };
  await fails("bad", [], /scripts\/lib\/cloth\.py:3: ValueError: no pose "q" in the file/);
  // An error inside Python's own library, also in a part that has no file (<frozen os>): the script's line that led there.
  await fails("exists", [], /scripts\/exists\.py:2: FileExistsError/);
  await fails("deep", [], /scripts\/deep\.py:2: .*JSONDecodeError/);
  // From another folder, and after a line that hasn't ended.
  await fails("moved", [], /^scripts\/moved\.py:4: ZeroDivisionError/m);
  await fails("syntax", [], /scripts\/syntax\.py:2: SyntaxError: invalid syntax/);
  await fails("exit", ["3"], /scripts\/exit\.py:3: the script ended with exit code 3/);
  await fails("exit", ["no such pose"], /scripts\/exit\.py:3: no such pose/);
  assert.equal((await p.run("exit", ["0"])).code, 0);
  // The script's fault, so it isn't tried on another machine.
  assert.ok(p.co.c.listJobs(50).every((j) => j.attempts <= 1));
  const left = await p.run("left", [], ["--inputs", "."]);
  assert.equal(left.code, 0, left.out);
  assert.match(left.out, /not kept: data\/new\.npz\. Write it to the folder in MAISON_OUT/);
});

test("the MCP tool blender takes the folder to send, and so does render", { timeout: 120_000 }, async (t) => {
  const p = await pool(t);
  const { client, call } = await stdioClient(t, p.co.url, p.work);
  const { tools } = await client.listTools();
  const props = (n) => Object.keys(tools.find((x) => x.name === n).inputSchema.properties);
  for (const k of ["script", "args", "inputs", "wait"]) assert.ok(props("blender").includes(k), k);
  assert.ok(props("render").includes("inputs"));
  assert.match((await call("blender", { script: "scripts/scene.py", inputs: ".", args: ["a"], wait: 40 })).text, /^passed/);
  assert.match((await call("blender", { script: "scripts/args.py", wait: 0 })).text, /j-[0-9a-f]+/);
});

const KIND = await sandboxKind();
test("a script is any program: another person's runs in the sandbox where the pool asks for that, and can still write in its folder", { skip: !KIND && `no sandbox here (${process.platform})`, timeout: 120_000 }, async (t) => {
  const p = await pool(t, { core: { sandbox: { untrustedRepos: "sandbox" } }, cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" }, key: "someone" });
  const r = await p.run("left", [], ["--inputs", "."]);
  assert.match(r.out, /not kept: data\/new\.npz/, r.out.slice(-900));
  assert.ok(p.co.c.listJobs(5)[0].requirements.sandbox);
});
