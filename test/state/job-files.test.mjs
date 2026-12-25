// What a job or a repository leaves where the worker reads: links to private files, also swapped in while a file is
// packed, named pipes that nobody answers, endless devices, and secrets in files larger than memory should hold.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { ROOT, rmQuiet, tmpDir } from "../helpers.mjs";
import { collect, uploadArtifacts } from "../../packages/worker/dist/artifacts.js";
import { removeTree } from "../../packages/worker/dist/git.js";
import { sweepJobDirs } from "../../packages/worker/dist/maintenance.js";
import { decompressor, openInside, readInside, readTar, Redactor, tarStream } from "../../packages/shared/dist/index.js";

const posix = { skip: process.platform === "win32" && "no such links and pipes on Windows" };
const folder = (t) => {
  const d = tmpDir("bm-files-");
  t.after(() => rmQuiet(d));
  return d;
};

test("a file is read only when it is a regular one inside its folder", posix, (t) => {
  const [job, home] = [folder(t), folder(t)];
  const at = (name) => path.join(job, name);
  fs.writeFileSync(path.join(home, "key"), "PRIVATE");
  fs.writeFileSync(at("a"), "text");
  fs.symlinkSync("a", at("inside"));
  fs.symlinkSync(path.join(home, "key"), at("outside"));
  fs.symlinkSync(home, at("folder"));
  fs.symlinkSync("/dev/zero", at("endless"));
  execFileSync("mkfifo", [at("pipe")]);
  assert.equal(readInside(job, at("a")).toString(), "text");
  assert.equal(readInside(job, at("inside")).toString(), "text", "a link that stays inside, as in a monorepo");
  for (const [name, why] of [["outside", /leads out/], ["folder/key", /leads out/], ["endless", /leads out/], ["pipe", /isn't a regular file/], [".", /isn't a regular file/], ["nothing", /ENOENT/]]) assert.throws(() => readInside(job, at(name)), why, name);
  assert.throws(() => readInside(job, at("a"), 0), /over 0 MB/);
  // The folder itself a link: what it leads to is refused by its own folder.
  fs.symlinkSync(home, at("results"));
  assert.throws(() => readInside(job, at("results/key")), /leads out/);
});

test("a file swapped for a link, or its folder, after it was listed isn't packed", posix, async (t) => {
  const [job, home] = [folder(t), folder(t)];
  fs.mkdirSync(path.join(job, "z"));
  for (const f of ["a.txt", "b.txt", "z/key"]) fs.writeFileSync(path.join(job, f), "mine");
  fs.writeFileSync(path.join(home, "key"), "PRIVATE");
  const packed = async (glob, swap) => {
    const c = collect([{ dir: job, prefix: "" }], [glob]);
    assert.equal(c.files.length, 1);
    swap();
    const out = [];
    for await (const b of tarStream(c.files)) out.push(b);
    return Buffer.concat(out).toString("latin1");
  };
  assert.match(await packed("a.txt", () => {}), /mine/);
  await assert.rejects(packed("b.txt", () => (fs.rmSync(path.join(job, "b.txt")), fs.symlinkSync(path.join(home, "key"), path.join(job, "b.txt")))), /leads out/);
  await assert.rejects(packed("z/*", () => (fs.rmSync(path.join(job, "z"), { recursive: true }), fs.symlinkSync(home, path.join(job, "z")))), /leads out/);
});

test("a program that keeps swapping a folder for a link never has the worker read, change or delete elsewhere", { ...posix, timeout: 60_000 }, async (t) => {
  const [job, home] = [folder(t), folder(t)];
  const d = path.join(job, "d");
  const fill = (dir, text) => (fs.mkdirSync(dir, { recursive: true }), fs.writeFileSync(path.join(dir, "key"), text));
  fill(d, "mine");
  fill(home, "PRIVATE");
  fs.chmodSync(home, 0o755);
  fs.symlinkSync(home, path.join(job, "l"));
  const p = spawn(process.execPath, ["-e", `const fs=require("fs"),[,d,l,x]=process.argv;const mv=(a,b)=>{try{fs.renameSync(a,b)}catch{}};for(;;){mv(d,x);mv(l,d);mv(d,l);mv(x,d)}`, d, path.join(job, "l"), path.join(job, "x")], { stdio: "ignore" });
  t.after(() => p.kill("SIGKILL"));
  const got = { mine: 0, refused: 0 };
  for (const end = Date.now() + 6000; Date.now() < end; ) {
    try {
      const s = readInside(job, path.join(d, "key")).toString();
      got[s] = (got[s] ?? 0) + 1;
      const fd = openInside(job, d, true);
      fs.fchmodSync(fd, 0o700);
      fs.closeSync(fd);
    } catch {
      got.refused++;
    }
  }
  assert.equal(got.PRIVATE, undefined, JSON.stringify(got));
  assert.ok(got.mine > 100 && got.refused > 100, `it was tried: ${JSON.stringify(got)}`);
  assert.equal(fs.statSync(home).mode & 0o777, 0o755);
  let tries = 0;
  for (const end = Date.now() + 4000; Date.now() < end; tries++) {
    try {
      fill(d, "mine");
    } catch {}
    fs.writeFileSync(path.join(home, "key"), "PRIVATE"); // filled through the link, perhaps
    await removeTree(d).catch(() => {});
    assert.ok(fs.existsSync(path.join(home, "key")), `deleted elsewhere, at try ${tries}`);
    try {
      fs.symlinkSync(home, path.join(job, "l")); // gone too, when the link was what was deleted
    } catch {}
  }
});

test("deleting a folder: links in it aren't followed, and one that isn't there is no error", async (t) => {
  const [job, home] = [folder(t), folder(t)];
  fs.mkdirSync(path.join(job, "d", "e", "f"), { recursive: true });
  for (const f of ["d/a", "d/e/b", "d/e/f/c"]) fs.writeFileSync(path.join(job, f), "x");
  fs.writeFileSync(path.join(home, "key"), "PRIVATE");
  if (process.platform !== "win32") fs.symlinkSync(home, path.join(job, "d", "e", "l"));
  await removeTree(path.join(job, "d"));
  assert.deepEqual(fs.readdirSync(job), []);
  assert.ok(fs.existsSync(path.join(home, "key")));
  await removeTree(path.join(job, "d"));
  await removeTree(path.join(job, "no", "such", "folder"));
});

test("a pipe nobody answers, where the worker reads: it goes on without it", posix, (t) => {
  const url = (p) => JSON.stringify(pathToFileURL(path.join(ROOT, p)).href);
  // In a program of its own: one that waits on a pipe can't time itself out.
  const goesOn = (what, file, code) => {
    const d = folder(t);
    fs.mkdirSync(path.dirname(path.join(d, file)), { recursive: true });
    execFileSync("mkfifo", [path.join(d, file)]);
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const d = ${JSON.stringify(d)};\n${code}`], { encoding: "utf8", timeout: 10_000 });
    assert.equal(r.status, 0, `${what}: ${r.signal ?? ""} ${r.stderr}`);
  };
  goesOn("planning", "package.json", `const m = await import(${url("packages/worker/dist/adapters.js")}); m.nodeTestSplit(d); m.nodeInstall(d, d);`);
  goesOn("clean-up", "j-0000000001/.maison-keep-until", `const m = await import(${url("packages/worker/dist/maintenance.js")}); await m.sweepJobDirs({ jobsDir: d, running: () => new Set(), log: () => {} });`);
  goesOn("a tally", "out/report.json", `const m = await import(${url("packages/worker/dist/plugin.js")}); m.readTally({ tally: { json: "{out}/report.json", values: "a" } }, d + "/out");`);
});

test("a finished job's folder goes also when the job made it read-only", posix, async (t) => {
  const jobs = folder(t);
  const d = path.join(jobs, "j-0000000001", "src", "deep");
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "f"), "x");
  fs.chmodSync(d, 0o500);
  fs.chmodSync(path.dirname(d), 0o500);
  fs.mkdirSync(path.join(jobs, "j-0000000001", "shut"));
  fs.writeFileSync(path.join(jobs, "j-0000000001", "shut", "f"), "x");
  fs.chmodSync(path.join(jobs, "j-0000000001", "shut"), 0);
  assert.equal(await sweepJobDirs({ jobsDir: jobs, running: () => new Set(), log: () => {} }), 1);
  assert.deepEqual(fs.readdirSync(jobs), []);
});

test("a secret that begins with a shorter one is replaced whole, wherever its text is cut", () => {
  const secrets = ["hunter22", "hunter22-PRODUCTION-KEY", "KEY-and-more"];
  const text = "a hunter22-PRODUCTION-KEY b hunter22 c hunter22-PROD d hunter22-PRODUCTION-KEY-and-more";
  const whole = new Redactor(secrets).redact(text);
  assert.doesNotMatch(whole, /hunter|PRODUCTION/);
  for (let i = 0; i <= text.length; i++)
    for (let j = i; j <= text.length; j++) {
      const r = new Redactor(secrets);
      const out = r.push(text.slice(0, i)) + r.push(text.slice(i, j)) + r.push(text.slice(j)) + r.end();
      assert.equal(out, whole, `cut at ${i} and ${j}`);
    }
});

test("a secret is replaced in a file of any size, also cut in two by the reading, and with letters beyond ASCII", async (t) => {
  const job = folder(t);
  const [secret, other] = ["hunter2-secret", "pässwörd-ü"];
  const fd = fs.openSync(path.join(job, "big.log"), "w");
  const line = Buffer.alloc(1024 * 1024, "x");
  for (let i = 0; i < 65; i++) fs.writeSync(fd, line);
  // Across the edge of a piece, and at the very end.
  fs.writeSync(fd, `${secret} ü`, 3 * 1024 * 1024 - 5);
  fs.writeSync(fd, `${other}${secret}`, 65 * 1024 * 1024);
  fs.closeSync(fd);
  fs.writeFileSync(path.join(job, "big.bin"), Buffer.concat([Buffer.alloc(9000), Buffer.from(secret)]));
  const got = [];
  const names = [];
  const r = await uploadArtifacts({
    jobId: "j-1",
    globs: ["big.*"],
    roots: [{ dir: job, prefix: "" }],
    maxMB: 100,
    tmp: folder(t),
    post: async (b) => {
      if (b.stream) await readTar(Readable.from(b.stream).pipe(decompressor(b.headers["x-maison-encoding"])), async (e) => (names.push(e.path), (c) => got.push(c)));
      return { ok: true, status: 200, text: "" };
    },
    log: () => {},
    redact: new Redactor([secret, other].map((v) => Buffer.from(v).toString("latin1"))),
  });
  assert.equal(r.status, "stored", r.message);
  const sent = Buffer.concat(got);
  assert.deepEqual(names, ["big.log"], "a binary file with a secret isn't sent");
  assert.equal(sent.includes(secret) || sent.includes(other), false);
  assert.equal(sent.subarray(3 * 1024 * 1024 - 5).subarray(0, 11).toString(), "[secret] ü");
  assert.equal(sent.subarray(-16).toString(), "[secret][secret]");
});
