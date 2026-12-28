// maison render SCENE --from RUN: renders a scene that an earlier run kept, which stays on the pool. Blender is the
// stand-in (test/fixtures/fake-blender), whose pictures hold the scene's hash.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ROOT, git, rmQuiet, runCli, startCoordinator, startRealWorker, stdioClient, tmpDir, waitFor } from "../helpers.mjs";

const BLENDER = path.join(ROOT, "test/fixtures/fake-blender/blender" + (process.platform === "win32" ? ".cmd" : ""));
const OWNER = "client-secret";
const sha = (id) => crypto.createHash("sha256").update(JSON.stringify({ id })).digest("hex");

/** A project whose make.mjs writes the files it is given ("path=text"), and waits when told to. */
async function pool(t) {
  const dir = tmpDir("bm-from-");
  const work = path.join(dir, "game");
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, "make.mjs"), `import fs from "node:fs"; import path from "node:path";
for (const a of process.argv.slice(2)) {
  if (a.startsWith("wait=")) { await new Promise((r) => setTimeout(r, Number(a.slice(5)))); continue; }
  const [f, text] = a.split("=");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, f.endsWith(".blend") ? JSON.stringify(text === "MISSING" ? { uses: ["gone.png"] } : { id: text }) : text);
}
`);
  git(work, "init", "-q", "-b", "main");
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: OWNER } });
  const w = startRealWorker(co.url, { workerId: "w", maxJobs: 2, config: { tools: { blender: [{ path: BLENDER }] }, findTools: false }, env: { MAISON_ENROLLMENT_TOKEN: "enroll-secret" } });
  t.after(async () => {
    await w.stop();
    await co.close();
    rmQuiet(dir);
  });
  await waitFor(() => co.c.workers.get("w")?.info.tools?.length, { timeoutMs: 60_000, what: "the worker and Blender" });
  const cli = (args) => runCli(args, { url: co.url, home: path.join(dir, "home"), cwd: work, merge: true, env: { MAISON_TOKEN: OWNER } });
  const id = (r) => (/\bg-[0-9a-f]{10}\b/.exec(r.out) ?? /\bj-[0-9a-f]{10}\b/.exec(r.out))?.[0];
  let n = 0;
  return {
    co, dir, work, cli,
    /** Runs make.mjs, keeping `keep`; gives the run's ID once its files are stored. */
    make: async (files, { keep = "blend/*", more = [] } = {}) => {
      const r = await cli(["run", "--command", `node make.mjs ${files.join(" ")}`, ...(keep ? ["--artifacts", keep] : []), ...more]);
      const run = id(r);
      assert.ok(run, r.out);
      const jobs = () => (run.startsWith("g-") ? co.c.groupJobs(run) : [co.c.getJob(run)]);
      if (keep) await waitFor(() => jobs().every((j) => j.artifactRecord), { what: "the files are stored" });
      return run;
    },
    render: async (scene, from, more = []) => {
      const out = path.join(dir, `r${++n}`);
      const r = await cli(["render", scene, "--from", from, "--frames", "1-3", "--out", out, ...more]);
      const files = fs.existsSync(out) ? fs.readdirSync(out, { recursive: true }).map(String).filter((f) => f.endsWith(".png")).sort() : [];
      return { ...r, files, text: files.map((f) => fs.readFileSync(path.join(out, f), "utf8")) };
    },
  };
}

test("a scene that a run kept is rendered, and nothing is sent", { timeout: 120_000 }, async (t) => {
  const p = await pool(t);
  const run = await p.make(["blend/run.blend=one"]);
  const before = fs.readdirSync(p.co.c.assets.blobs).length;
  const r = await p.render("blend/run.blend", run);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.files.length, 3, r.out);
  for (const x of r.text) assert.ok(x.startsWith(sha("one")), x);
  assert.doesNotMatch(r.out, /sending/);
  assert.ok(fs.readdirSync(p.co.c.assets.blobs).length <= before + 1, "only the scene was added");
  // The MCP tool takes it too.
  const { call } = await stdioClient(t, p.co.url, p.work, { env: { MAISON_TOKEN: OWNER } });
  assert.match((await call("render", { scene: "blend/run.blend", from: run, frames: "1-2", wait: 40 })).text, /^passed/);
});

test("files that are never sent don't keep the others from a render, and waiting for a run's files is part of --wait", { timeout: 120_000 }, async (t) => {
  const p = await pool(t);
  // Blender leaves the earlier save of a scene beside it.
  const run = await p.make(["blend/run.blend=two", "blend/run.blend1=one", "blend/node_modules/a.txt=x"], { keep: "blend/**" });
  const r = await p.render("blend/run.blend", run);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.text[0].startsWith(sha("two")));
  const { stages } = p.co.c;
  const real = stages.keptFiles.bind(stages);
  stages.keptFiles = async (id) => (await new Promise((r) => setTimeout(r, 7000)), real(id));
  const start = Date.now();
  const slow = await p.cli(["render", "blend/run.blend", "--from", run, "--frames", "1-2000", "--out", path.join(p.dir, "slow"), "--wait", "7"]);
  const took = Date.now() - start;
  assert.equal(slow.code, 3, slow.out);
  assert.ok(took < 12_500, `${took} ms`);
  await p.cli(["cancel", /\bg-[0-9a-f]{10}\b/.exec(slow.out)[0]]);
});

test("the pieces of a split run each kept a scene: all are there, and two with one name are refused", { timeout: 120_000 }, async (t) => {
  const p = await pool(t);
  const both = await p.make(["blend/{n}.blend=scene-{n}", "blend/same.txt=x"], { more: ["--over", "n=a,b"] });
  assert.ok(both.startsWith("g-"));
  const r = await p.render("blend/b.blend", both);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.text[0].startsWith(sha("scene-b")));
  const wrong = await p.render("blend/c.blend", both);
  assert.equal(wrong.code, 2);
  assert.ok(wrong.out.includes(`no blend/c.blend among the files that ${both} kept. It has: blend/a.blend, blend/b.blend`), wrong.out);
  const clash = await p.make(["blend/run.blend=scene-{n}"], { more: ["--over", "n=a,b"] });
  const no = await p.render("blend/run.blend", clash);
  assert.equal(no.code, 2);
  assert.ok(no.out.includes(`several jobs of ${clash} kept blend/run.blend: give the j- ID of one`), no.out);
  const one = p.co.c.groupJobs(clash)[0].id;
  assert.equal((await p.render("blend/run.blend", one)).code, 0);
});

test("a run without a scene to give says why", { timeout: 120_000 }, async (t) => {
  const p = await pool(t);
  const says = async (from, re, more) => {
    const r = await p.render("blend/run.blend", from, more);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, re);
  };
  const none = await p.make(["blend/a.txt=x"]);
  await says(none, new RegExp(`${none} kept no \\.blend file`));
  const unasked = await p.make(["blend/run.blend=x"], { keep: "" });
  await says(unasked, new RegExp(`${unasked} kept no files \\(run it with --artifacts\\)`));
  await says("j-0123456789", /no such run j-0123456789/);
  await says("nonsense", /nonsense: expected the ID of a run/);
  const run = await p.make(["blend/run.blend=x"]);
  await says(run, /--from and --inputs can't be used together/, ["--inputs", "."]);
  // A key that may only submit isn't told what others' runs kept.
  const { key } = p.co.c.auth.createKey("sender", ["submit"]);
  const asked = await fetch(`${p.co.url}/api/assets/manifests`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ from: run }) });
  assert.equal(asked.status, 403);
  assert.doesNotMatch(await asked.text(), /run\.blend/);
  const busy = await p.make(["blend/run.blend=x", "wait=20000"], { more: ["--wait", "0"], keep: "" });
  await says(busy, new RegExp(`${busy} is still running`));
  await p.cli(["cancel", busy]);
  p.co.c.artifacts.remove(run);
  await says(run, new RegExp(`the files that ${run} kept are deleted`));
});

test("a texture that the run didn't keep fails the render before its first frame", { timeout: 120_000 }, async (t) => {
  const p = await pool(t);
  const run = await p.make(["blend/run.blend=MISSING"]);
  const r = await p.render("blend/run.blend", run);
  assert.equal(r.code, 1, r.out);
  assert.equal(r.files.length, 0);
});
