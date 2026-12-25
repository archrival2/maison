// What the dashboard's pages are told (views.ts, refusals.ts, zip.ts), from real jobs on a real worker: each ending
// with its first error, a split job as one line, refused jobs, one download of what a job made, and running it again.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { cliPush, ROOT, makeRepo, rmQuiet, startCoordinator, startRealWorker, tmpDir, waitFor, waitJobs } from "../helpers.mjs";

const { writeZip } = await import(pathToFileURL(path.join(ROOT, "packages/coordinator/dist/zip.js")).href);

/** The files of a zip as the central directory names them, read by a program that isn't ours. */
const PY = `import sys, zipfile, json, hashlib
z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
print(json.dumps({n: hashlib.sha256(z.read(n)).hexdigest() for n in z.namelist()}))`;
const python = ["python3", "python"].find((p) => { try { execFileSync(p, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } });
const inside = (file) => JSON.parse(execFileSync(python, ["-c", PY, file], { encoding: "utf8" }));
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

test("a zip of several archives: every byte, names in any language, a name used twice; and a download that stops", { skip: python ? false : "no Python to read the zip with" }, async (t) => {
  const dir = tmpDir();
  t.after(() => rmQuiet(dir));
  const files = { "a/noise.bin": crypto.randomBytes(3_000_000), "a/text.txt": Buffer.from("hello\n".repeat(200_000)), "a/é 日本.txt": Buffer.from("x"), "a/empty": Buffer.alloc(0) };
  const sources = [1, 2].map((n) => {
    const d = path.join(dir, `s${n}`);
    fs.mkdirSync(path.join(d, "a"), { recursive: true });
    for (const [name, b] of Object.entries(n === 1 ? files : { "a/text.txt": Buffer.from("second") })) fs.writeFileSync(path.join(d, name), b);
    // Not with the system's tar: Windows' crashes on a name like the one above.
    execFileSync(python, ["-c", "import sys, tarfile\nwith tarfile.open(sys.argv[1], 'w:gz') as t: t.add('a')", `${d}.tgz`], { cwd: d });
    return { file: `${d}.tgz`, encoding: "gzip", prefix: `piece-${n}` };
  });
  const out = fs.createWriteStream(path.join(dir, "o.zip"));
  assert.equal(await writeZip(sources, out), 5);
  await new Promise((r) => out.end(r));
  assert.deepEqual(inside(path.join(dir, "o.zip")), { ...Object.fromEntries(Object.entries(files).map(([n, b]) => [n, sha(b)])), "piece-2/a/text.txt": sha("second") });
  // The browser went away half-way: the writer ends instead of waiting for it.
  const gone = new PassThrough({ highWaterMark: 1024 });
  setTimeout(() => gone.destroy(), 50);
  await assert.rejects(writeZip(sources, gone), /stopped/);
});

test("jobs, a split job, refusals, downloads and running again, as the pages get them", { timeout: 120_000 }, async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "box", maxJobs: 2 });
  const get = async (p) => (await fetch(co.url + p)).json();
  const post = async (p, body) => { const r = await fetch(co.url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }); return { status: r.status, body: await r.json() }; };
  const repo = makeRepo({ "ok.js": "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/r.txt',process.argv.slice(2).join('+'))", "bad.js": "function deep() { null.x }\ndeep()" });
  const job = (command, over = {}) => ({ bundleId, type: "shell", action: "run", command, ...over });
  const { bundleId } = await cliPush(co.url, repo.dir, "--repo", "app");
  try {
    await waitFor(async () => (await get("/api/home")).machines[0]?.online, { timeoutMs: 60_000, what: "the machine" });
    const empty = await get("/api/home");
    assert.deepEqual([empty.open, empty.failed, empty.refused, empty.latest], [[], [], [], []]);

    const good = (await post("/api/jobs", job("node ok.js one", { artifacts: ["out/**"] }))).body, bad = (await post("/api/jobs", job("node bad.js"))).body;
    const split = (await post("/api/jobs", job("node ok.js {items}", { artifacts: ["out/**"], shards: { items: ["a", "b", "c"], size: 1 } }))).body;
    assert.ok(split.groupId, JSON.stringify(split));
    await waitJobs(co.c, [good.jobId, bad.jobId, ...co.c.groupJobs(split.groupId).map((j) => j.id)], 90_000);
    await waitFor(() => [good.jobId, ...co.c.groupJobs(split.groupId).map((j) => j.id)].every((id) => co.c.artifacts.archive(id)), { what: "their files" });

    const home = await get("/api/home");
    assert.deepEqual(home.failed.map((e) => e.id), [bad.jobId]);
    assert.match(home.failed[0].error.text, /^TypeError: /);
    assert.equal(home.failed[0].error.where, "bad.js, line 1, in deep");
    assert.ok(home.bars.length >= 3 && home.bars.every((b) => b.machine === "box" && b.to >= b.from), "bars for the machine");

    // One line for the split job; the filters and the pages of the list.
    const all = await get("/api/entries?limit=10");
    assert.deepEqual(all.entries.map((e) => e.id).sort(), [good.jobId, bad.jobId, split.groupId].sort());
    const s = all.entries.find((e) => e.id === split.groupId);
    assert.deepEqual([s.kind, s.state, s.done, s.total, s.href], ["split", "passed", 3, 3, `/groups/${split.groupId}`]);
    assert.deepEqual((await get("/api/entries?state=failed")).entries.map((e) => e.id), [bad.jobId]);
    assert.deepEqual((await get("/api/entries?machine=nobody")).entries, []);
    const one = await get("/api/entries?limit=1");
    assert.equal(one.more, true);
    const rest = await get(`/api/entries?limit=5&before=${one.entries[0].at}`);
    assert.ok(!rest.entries.some((e) => e.id === one.entries[0].id));

    // Each page, and the machine's.
    const j = await get(`/api/jobs/${bad.jobId}?page=1`);
    assert.deepEqual([j.page.state, j.page.again, j.page.project, j.page.command], ["failed", true, "app", "node bad.js"]);
    assert.equal((await get(`/api/jobs/${bad.jobId}`)).page, undefined, "only the page asks for it");
    const m = await get("/api/machines/box");
    assert.ok(m.online && m.memTotalMB > 0 && m.rank.of === 1 && m.latest.length === 3);
    assert.equal((await fetch(`${co.url}/api/machines/none`)).status, 404);

    // One download for all of it.
    if (python) {
      const dir = tmpDir();
      for (const [p, want] of [[`jobs/${good.jobId}`, 1], [`groups/${split.groupId}`, 3]]) {
        const r = await fetch(`${co.url}/api/${p}/zip`);
        assert.equal(r.status, 200);
        assert.match(r.headers.get("content-disposition"), /filename="app-[jg]-\w+\.zip"/);
        fs.writeFileSync(path.join(dir, "d.zip"), Buffer.from(await r.arrayBuffer()));
        assert.equal(Object.keys(inside(path.join(dir, "d.zip"))).length, want, p);
      }
      rmQuiet(dir);
    }
    assert.equal((await fetch(`${co.url}/api/jobs/${bad.jobId}/zip`)).status, 404, "it kept no files");

    // The split job again, with the same pieces.
    const again = await post(`/api/groups/${split.groupId}/again`);
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.notEqual(again.body.groupId, split.groupId);
    assert.equal(co.c.groupJobs(again.body.groupId).length, 3);

    // A job no machine can take: refused, listed once however often it's tried, and gone when it's taken.
    const need = (n) => job("echo big", { requirements: { needs: [n] } });
    for (const _ of [1, 2]) assert.equal((await post("/api/jobs", need("cores>=4000"))).status, 422);
    assert.equal((await post("/api/jobs", job("x", { plugin: "blender-render" }))).status, 400, "a mistake in the request isn't listed");
    const { refused } = await get("/api/home");
    assert.deepEqual(refused.map((r) => [r.project, r.what]), [["app", "echo big"]], JSON.stringify(refused));
    assert.match(refused[0].error, /cores/);
    assert.equal((await post("/api/jobs", need("cores>=1"))).status < 300, true);
    assert.deepEqual((await get("/api/home")).refused, []);
  } finally {
    await w.stop();
    await co.close();
  }
});
