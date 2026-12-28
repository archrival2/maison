// A plugin whose program writes in its working folder (ownFolder): each run has its own copy of the files sent, and
// what it writes there, and not to the folder in MAISON_OUT, is named in the result. Without it, jobs that sent the same
// files share one folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { folderHash } from "../../packages/shared/dist/index.js";
import { git, rmQuiet, runCli, startCoordinator, startRealWorker, tmpDir, waitFor } from "../helpers.mjs";

// Adds a line to data/count.txt, waits, and keeps a copy; then writes as many more files as it is told to.
const RUN = `import fs from "node:fs";
import path from "node:path";
const [, more, change] = process.argv.slice(2);
if (change !== "no") fs.appendFileSync("data/count.txt", "run\\n");
await new Promise((r) => setTimeout(r, 300));
for (let i = 1; i <= Number(more); i++) fs.writeFileSync("new" + i + ".txt", "x");
fs.mkdirSync("__pycache__"); fs.writeFileSync("__pycache__/a.pyc", "x");
fs.copyFileSync("data/count.txt", path.join(process.env.MAISON_OUT, "result.txt"));
if (change === "copy") fs.cpSync("data", path.join(process.env.MAISON_OUT, "data"), { recursive: true });
`;

async function pool(t, config = {}) {
  const dir = tmpDir("bm-own-");
  const repo = path.join(dir, "project");
  const approvedPlugins = [];
  for (const name of ["own", "common"]) {
    const at = path.join(repo, ".maison", "plugins", name);
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, "run.mjs"), RUN);
    fs.writeFileSync(path.join(at, "plugin.jsonc"), JSON.stringify({
      schemaVersion: 1, kind: "plugin", name, description: "Writes in its folder", tool: "node-script", ...(name === "own" ? { ownFolder: true } : {}),
      params: { file: { type: "file", required: true, description: "a file" }, more: { type: "int", default: 0, description: "how many more" }, change: { type: "string", default: "yes", description: "change it" } },
      command: ["{def}/run.mjs", "{file}", "{more}", "{change}"],
    }));
    approvedPlugins.push({ repo: "project", plugin: name, hash: folderHash(at) });
  }
  fs.mkdirSync(path.join(repo, "in", "data"), { recursive: true });
  fs.writeFileSync(path.join(repo, "in", "a.txt"), "a");
  fs.writeFileSync(path.join(repo, "in", "data", "count.txt"), "start\n");
  git(repo, "init", "-q", "-b", "main");
  const co = await startCoordinator({ core: { approvedPlugins } });
  const w = startRealWorker(co.url, { workerId: "w", maxJobs: 2, config: { tools: { "node-script": [{ path: process.execPath }] }, findTools: false, ...config } });
  t.after(async () => {
    await w.stop();
    await co.close();
    rmQuiet(dir);
  });
  await waitFor(() => co.c.workers.get("w")?.info.tools?.length, { timeoutMs: 60_000, what: "the worker and its programs" });
  let n = 0;
  return {
    co,
    run: async (plugin, ...params) => {
      const out = path.join(dir, `out${++n}`);
      const r = await runCli(["plugin", "run", plugin, "--inputs", "in", "--out", out, "--param", "file=in/a.txt", ...params.flatMap((p) => ["--param", p])], { url: co.url, home: path.join(dir, "home"), cwd: repo, merge: true });
      return { ...r, kept: fs.existsSync(out) ? fs.readFileSync(path.join(out, "result.txt"), "utf8") : undefined };
    },
  };
}

test("each run has its own copy of the files sent, one after the other and at once", { timeout: 120_000 }, async (t) => {
  const p = await pool(t);
  const first = await p.run("own");
  assert.equal(first.code, 0, first.out);
  assert.equal(first.kept, "start\nrun\n");
  for (const r of await Promise.all([p.run("own"), p.run("own")])) assert.equal(r.kept, "start\nrun\n", r.out);
  // The folder that other jobs share isn't touched by them, and a plugin without ownFolder still uses that one.
  assert.equal((await p.run("common", "change=no")).kept, "start\n");
});

test("files a run leaves in its folder are named, and only those", { timeout: 120_000 }, async (t) => {
  const p = await pool(t);
  const says = async (...params) => /not kept: .*/.exec((await p.run("own", ...params)).out)?.[0];
  assert.equal(await says("more=0"), "not kept: data/count.txt. Write it to the folder in MAISON_OUT");
  assert.equal(await says("more=1"), "not kept: data/count.txt, new1.txt. Write them to the folder in MAISON_OUT");
  assert.equal(await says("more=7"), "not kept: data/count.txt, new1.txt, new2.txt, new3.txt, new4.txt (and 3 more). Write them to the folder in MAISON_OUT");
  assert.equal(await says("more=0", "change=no"), undefined);
  // Copied to the results as well: it is kept.
  assert.equal(await says("more=1", "change=copy"), "not kept: new1.txt. Write it to the folder in MAISON_OUT");
});
