// The worker packs a job's artifacts as itself, after the job. A sandboxed job can
// replace its results folder with a link to the worker's home: nothing is read through it. Secrets are replaced in a
// copy that is sent; the job's files are never rewritten, so a link can't lead the worker to change a file elsewhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { tmpDir, rmQuiet } from "../helpers.mjs";
import { collect, uploadArtifacts } from "../../packages/worker/dist/artifacts.js";
import { decompressor, readTar, Redactor } from "../../packages/shared/dist/index.js";
import { Readable } from "node:stream";

const link = (target, at) => fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");

async function unpack(stream, encoding) {
  const out = {};
  await readTar(Readable.from(stream).pipe(decompressor(encoding)), async (e) => {
    const bufs = [];
    out[e.path] = bufs;
    return (chunk) => bufs.push(chunk);
  });
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Buffer.concat(v).toString()]));
}

test("a results folder that is a link (or junction) to the worker's home: nothing read through it", async () => {
  const home = tmpDir("bm-home-");
  const job = tmpDir("bm-job-");
  try {
    fs.mkdirSync(path.join(home, ".ssh"));
    fs.writeFileSync(path.join(home, ".ssh", "id_ed25519"), "PRIVATE KEY\n");
    fs.writeFileSync(path.join(home, "worker.json"), '{"key":"mk_secret"}');
    link(home, path.join(job, "results"));
    const c = collect([{ dir: path.join(job, "results"), prefix: "results/" }], ["results/**"]);
    assert.deepEqual(c.files, []);
    assert.match(c.notes.join(), /results\/ is a link: nothing from it is kept/);
    // Through upload: "none", saying why; nothing posted as an archive.
    const posts = [];
    const r = await uploadArtifacts({ jobId: "j-1", globs: ["results/**"], roots: [{ dir: path.join(job, "results"), prefix: "results/" }], maxMB: 10, post: async (b) => (posts.push(b), { ok: true, status: 200, text: "" }), log: () => {} });
    assert.equal(r.status, "none");
    assert.match(r.message, /results\/ is a link/);
    assert.ok(posts.every((p) => p.json), "no archive sent");
    // A link one level down is not followed either (as before).
    fs.rmSync(path.join(job, "results"));
    fs.mkdirSync(path.join(job, "results"));
    link(home, path.join(job, "results", "deeper"));
    assert.deepEqual(collect([{ dir: path.join(job, "results"), prefix: "results/" }], ["results/**"]).files, []);
  } finally {
    rmQuiet(job);
    rmQuiet(home);
  }
});

test("secrets are replaced in a copy: the job's files, and anything a link points at, stay as they were", async () => {
  const job = tmpDir("bm-job-");
  const elsewhere = tmpDir("bm-else-");
  try {
    fs.mkdirSync(path.join(job, "results"));
    fs.writeFileSync(path.join(job, "results", "log.txt"), "token=hunter2-secret ok\n");
    fs.writeFileSync(path.join(elsewhere, "owner.txt"), "the owner's file mentions hunter2-secret\n");
    if (process.platform !== "win32") fs.symlinkSync(path.join(elsewhere, "owner.txt"), path.join(job, "results", "owner.txt"));
    let sent;
    const r = await uploadArtifacts({
      jobId: "j-2",
      globs: ["results/**"],
      roots: [{ dir: path.join(job, "results"), prefix: "results/" }],
      maxMB: 10,
      post: async (b) => {
        if (b.stream) sent = await unpack(b.stream, b.headers["x-maison-encoding"]);
        return { ok: true, status: 200, text: "" };
      },
      log: () => {},
      tmp: path.join(elsewhere, "tmp"),
      redact: new Redactor(["hunter2-secret"]),
    });
    assert.equal(r.status, "stored", r.message);
    assert.deepEqual(Object.keys(sent), ["results/log.txt"]);
    assert.equal(sent["results/log.txt"], "token=[secret] ok\n");
    assert.equal(fs.readFileSync(path.join(job, "results", "log.txt"), "utf8"), "token=hunter2-secret ok\n", "the job's file is not rewritten");
    assert.equal(fs.readFileSync(path.join(elsewhere, "owner.txt"), "utf8"), "the owner's file mentions hunter2-secret\n");
  } finally {
    rmQuiet(job);
    rmQuiet(elsewhere);
  }
});

test("the coordinator away while the files are sent: they are sent again, whole; a file that can't be read isn't", async () => {
  const job = tmpDir("bm-job-");
  try {
    fs.writeFileSync(path.join(job, "frame.png"), "pixels");
    const o = { jobId: "j-3", globs: ["*.png"], roots: [{ dir: job, prefix: "" }], maxMB: 10, log: () => {} };
    let tries = 0, sent;
    const r = await uploadArtifacts({
      ...o,
      post: async (b) => {
        if (++tries === 1) throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
        sent = await unpack(b.stream, b.headers["x-maison-encoding"]);
        return { ok: true, status: 201, text: "" };
      },
    });
    assert.equal(r.status, "stored", r.message);
    assert.deepEqual([tries, sent], [2, { "frame.png": "pixels" }]);

    // Nobody there: the file being read is closed before the next try.
    fs.writeFileSync(path.join(job, "big.png"), crypto.randomBytes(8_000_000));
    const open = () => fs.readdirSync("/proc/self/fd").filter((n) => { try { return fs.readlinkSync(`/proc/self/fd/${n}`).endsWith("big.png"); } catch { return false; } }).length;
    let began, left;
    await uploadArtifacts({
      ...o,
      globs: ["big.png"],
      post: async (b) => {
        if (began) return (left = process.platform === "linux" ? open() : 0), { ok: true, status: 201, text: "" };
        await once(b.stream, "readable");
        began = true;
        throw new TypeError("fetch failed");
      },
    });
    assert.equal(left, 0);

    // Refused for what they are: once, and said.
    const said = [];
    const no = await uploadArtifacts({ ...o, post: async (b) => (said.push("json" in b ? b.json.status : "files"), { ok: "json" in b, status: 400, text: "damaged" }) });
    assert.equal(no.status, "failed");
    assert.deepEqual(said, ["files", "failed"]);
  } finally {
    rmQuiet(job);
  }
});
