// The release builds from this checkout into one folder for every OS (Maison's code and its npm libraries;
// no Node, no native module), every program in it starts with this Node, and its manifest's hashes are the files'.
// The full check of a release on a machine (a pool, a job, a clean Linux) is scripts/release/smoke.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { tmpDir, rmQuiet, freePort, track, waitFor, ROOT } from "../helpers.mjs";

const run = (cmd, args, o = {}) =>
  new Promise((resolve) => {
    const c = spawn(cmd, args, { ...o, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("close", (code) => resolve({ code, out }));
  });

test("release: one folder for every OS, its programs start with this Node, its manifest matches", async () => {
  const dir = tmpDir("bm-release-");
  try {
    const b = await run(process.execPath, [path.join(ROOT, "scripts/release/build.mjs"), "--out", dir]);
    assert.equal(b.code, 0, b.out);
    const rel = fs.readdirSync(dir).find((f) => f.startsWith("maison-") && fs.statSync(path.join(dir, f)).isDirectory());
    const root = path.join(dir, rel);
    const m = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
    assert.deepEqual(m.targets, ["any"]);
    assert.equal(m.nodeMin, "22.19.0");
    // Nothing native, no Node, no third-party program inside.
    const all = Object.keys(m.files);
    assert.ok(!all.some((f) => /\.(node|exe|dll|so|dylib)$/i.test(f)), all.filter((f) => /\.(node|exe|dll|so|dylib)$/i.test(f)).join(", "));
    for (const [f, sha] of Object.entries(m.files)) assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(root, f))).digest("hex"), sha, f);
    assert.ok(m.files["share/gnome-shell/maison-indicator@maison/metadata.json"], "the GNOME indicator");
    const news = JSON.parse(fs.readFileSync(path.join(root, "share/changes.json"), "utf8"));
    assert.ok(news.length > 10 && news.every((c) => c.version && c.text), "what changed, for an update");
    for (const p of ["coordinator", "worker", "helper"]) {
      const r = await run(process.execPath, [path.join(root, "lib", "maison.mjs"), p, "--version"]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, new RegExp(`^maison-${p} ${m.version} \\(`));
    }
    const help = await run(process.execPath, [path.join(root, "lib", "maison.mjs"), "--help"]);
    assert.equal(help.code, 0, help.out);
    // The launcher sends a program's own commands to it, and everything else (help included) to the CLI.
    const list = await run(process.execPath, [path.join(root, "lib", "maison.mjs"), "worker", "--help"]);
    assert.match(list.out, /^maison worker: /, list.out);
    const runHelp = await run(process.execPath, [path.join(root, "lib", "maison.mjs"), "worker", "run", "--help"]);
    assert.match(runHelp.out, /^maison worker run: /, "worker run --help is the CLI's help, and starts no worker");
    // The bundles carry their packages' notices.
    assert.match(fs.readFileSync(path.join(root, "lib", "programs", "coordinator.mjs"), "utf8"), /Third-party software in this file/);
    // A pool from this release makes its nightly backup, which it does by starting its own program again.
    const home = path.join(dir, "home"), to = path.join(dir, "backups"), port = await freePort();
    const env = { ...process.env, MAISON_HOME: home, MAISON_PORT: String(port) };
    const init = await run(process.execPath, [path.join(root, "lib", "maison.mjs"), "coordinator", "init", "--port", String(port)], { env });
    assert.equal(init.code, 0, init.out);
    const cfg = path.join(home, "config", "coordinator.json");
    fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, "utf8")), host: "127.0.0.1", mdns: false }));
    fs.mkdirSync(to);
    const { newBackupKey } = await import(pathToFileURL(path.join(ROOT, "packages/coordinator/dist/backup.js")).href);
    fs.writeFileSync(path.join(home, "config", "backup.json"), JSON.stringify({ on: true, folder: to, at: "03:30", keep: 7, key: newBackupKey(crypto.randomBytes(12).toString("hex")) }));
    const co = track(spawn(process.execPath, [path.join(root, "lib", "maison.mjs"), "coordinator", "run"], { env, stdio: "ignore" }));
    const ended = new Promise((r) => co.on("close", r));
    try {
      const state = path.join(home, "coordinator", "backup-state.json");
      const last = await waitFor(() => fs.existsSync(state) && JSON.parse(fs.readFileSync(state, "utf8")).last, { timeoutMs: 60_000, what: "the backup" });
      assert.equal(last.ok, true, last.error);
      assert.equal(fs.readdirSync(to).length, 1);
    } finally {
      co.kill("SIGTERM");
      await ended;
    }
    // Both archives, each with its hash.
    for (const ext of ["tar.gz", "zip"]) assert.ok(fs.existsSync(path.join(dir, `${rel}.${ext}.sha256`)), ext);
    // The zip is a real one on every OS (Linux's tar writes a tar file under that name), with every file in the folder.
    const zip = fs.readFileSync(path.join(dir, `${rel}.zip`));
    const end = zip.length - 22;
    assert.equal(zip.readUInt32LE(0), 0x04034b50, "a zip's first bytes");
    assert.equal(zip.readUInt32LE(end), 0x06054b50, "a zip's end record");
    const zipped = {};
    for (let at = zip.readUInt32LE(end + 16); at < end; ) {
      const [size, name, extra] = [zip.readUInt32LE(at + 24), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30)];
      zipped[zip.toString("utf8", at + 46, at + 46 + name)] = size;
      at += 46 + name + extra;
    }
    assert.deepEqual(zipped, Object.fromEntries([...all, "manifest.json"].map((f) => [`${rel}/${f}`, fs.statSync(path.join(root, f)).size])));
    // Every tarball entry belongs to 0:0, so a root `tar -x` elsewhere gives no file to the builder's uid there.
    // Read straight from the tar headers: uid and gid are octal fields at bytes 108 and 116 of each 512-byte header.
    const tar = zlib.gunzipSync(fs.readFileSync(path.join(dir, `${rel}.tar.gz`)));
    const owners = new Set();
    let entries = 0;
    for (let off = 0; off + 512 <= tar.length; ) {
      const h = tar.subarray(off, off + 512);
      if (h.every((b) => b === 0)) break;
      const field = (at, len) => h.subarray(at, at + len).toString("latin1").replace(/\0.*$/s, "").trim();
      const name = field(0, 100);
      owners.add(`${parseInt(field(108, 8), 8) || 0}:${parseInt(field(116, 8), 8) || 0} ${field(265, 32)}/${field(297, 32)}`.trim());
      entries++;
      const size = parseInt(field(124, 12), 8) || 0;
      off += 512 + Math.ceil(size / 512) * 512;
      assert.ok(name, "a named entry");
    }
    assert.ok(entries > 20, `${entries} entries`);
    assert.deepEqual([...owners].map((o) => o.split(" ")[0]), ["0:0"], [...owners].join(", "));
  } finally {
    rmQuiet(dir);
  }
});

test("an installed release starts the version an update put in the user's folder; the installer's next one wins", async () => {
  const dir = tmpDir("bm-handover-"), was = process.env.MAISON_VERSIONS;
  try {
    const b = await run(process.execPath, [path.join(ROOT, "scripts/release/build.mjs"), "--out", dir]);
    assert.equal(b.code, 0, b.out);
    const root = path.join(dir, "Program Files", "Maison"), base = path.join(dir, "versions"), next = path.join(base, "maison-0.2.0-feedfac");
    fs.cpSync(path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith("maison-") && fs.statSync(path.join(dir, f)).isDirectory())), root, { recursive: true });
    const manifest = path.join(root, "manifest.json"), m = JSON.parse(fs.readFileSync(manifest, "utf8"));
    fs.cpSync(root, next, { recursive: true });
    for (const p of ["cli", "worker"]) {
      const f = path.join(next, "lib/programs", `${p}.mjs`);
      fs.writeFileSync(f, fs.readFileSync(f, "utf8").replaceAll(JSON.stringify(m.commit), '"feedfacefeed"').replaceAll(`(${m.commit.slice(0, 12)})`, "(feedfacefeed)"));
    }
    process.env.MAISON_VERSIONS = base;
    fs.writeFileSync(path.join(base, ".package"), JSON.stringify({ root, builtAt: m.builtAt }));
    const { layoutOf, useVersion } = await import(pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href);
    const version = async (...a) => (await run(process.execPath, [path.join(root, "lib", ...a), "--version"], { env: process.env })).out;
    const own = await version("worker.mjs");
    assert.ok(!/feedface/.test(own) && own.startsWith("maison-worker "), own);
    const l = layoutOf(root);
    assert.deepEqual([l.kind, l.now], ["package", fs.realpathSync(root)]);
    useVersion(l, next);
    assert.match(await version("worker.mjs"), /feedface/, "a service");
    assert.match(await version("maison.mjs"), /feedface/, "the maison command");
    assert.equal(layoutOf(next).tree, fs.realpathSync(root), "the new version knows whose stand-in it is");
    useVersion(layoutOf(next), layoutOf(next).tree);
    assert.equal(await version("worker.mjs"), own, "back to the installed one");
    useVersion(layoutOf(root), next);
    fs.writeFileSync(manifest, JSON.stringify({ ...m, builtAt: "2099-01-01T00:00:00.000Z" }));
    assert.equal(await version("worker.mjs"), own, "another installer ran");
  } finally {
    if (was === undefined) delete process.env.MAISON_VERSIONS;
    else process.env.MAISON_VERSIONS = was;
    rmQuiet(dir);
  }
});
