// The nightly backup (backups.ts): set up over the API as the settings page does, made in its own process, read back,
// restored with the passphrase, tidied, tried again after a failure, and caught up after a night the computer was off.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { makeRepo, ROOT, rmQuiet, startCoordinator, tmpDir, waitFor } from "../helpers.mjs";

const mod = (n) => import(pathToFileURL(path.join(ROOT, `packages/coordinator/dist/${n}.js`)).href);
const { Backups, lastDue, backupSettingsFile } = await mod("backups");
const { restoreInto } = await mod("backup");
const { openDb } = await mod("db");

const git = (...a) => {
  const r = spawnSync("git", a, { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test("when a backup is due", () => {
  const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();
  assert.equal(lastDue(at(22, 4), "03:30"), at(22, 3, 30));
  assert.equal(lastDue(at(22, 3), "03:30"), at(21, 3, 30));
  assert.equal(lastDue(at(22, 3, 30), "03:30"), at(22, 3, 30));
});

test("over the API: refusals in words, the first backup straight away, what is kept, and a restore", { timeout: 90_000 }, async () => {
  const co = await startCoordinator();
  const dir = tmpDir(), to = path.join(dir, "safe"), pass = crypto.randomBytes(12).toString("hex");
  const call = async (method, p, body) => { const r = await fetch(co.url + p, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json() }; };
  const settled = () => waitFor(async () => { const v = (await call("GET", "/api/backups")).body; return !v.runningSince && v.last && v; }, { timeoutMs: 40_000, what: "the backup" });
  try {
    assert.deepEqual((await call("GET", "/api/home")).body.backup, { on: false });
    const off = (await call("GET", "/api/backups")).body;
    assert.deepEqual([off.ready, off.on, off.folder], [false, false, path.join(co.home, "backups")]);
    assert.equal((await call("POST", "/api/backups/run")).status, 409);
    for (const [body, re] of [
      [{ folder: to, passphrase: "short" }, /at least 12 characters/],
      [{ folder: "relative/x", passphrase: pass }, /whole path/],
      [{ folder: path.join(dir, "no", "such"), passphrase: pass }, /isn't there/],
      [{ folder: to, passphrase: pass, at: "25:00" }, /hours and minutes/],
      [{ folder: to, passphrase: pass, key: {} }, /no backup setting key/],
    ]) {
      const r = await call("PUT", "/api/backups", body);
      assert.equal(r.status, 400);
      assert.match(r.body.error, re);
    }
    assert.equal(fs.existsSync(backupSettingsFile(co.home)), false, "nothing saved by a refusal");

    const bare = path.join(co.home, "coordinator", "repos", "demo.git");
    git("init", "-q", "--bare", bare);
    git("-C", makeRepo().dir, "push", "-q", bare, "HEAD:refs/heads/main");
    git("--git-dir", bare, "gc", "-q", "--prune=now");
    fs.writeFileSync(path.join(path.dirname(bare), ".DS_Store"), "a Mac leaves these");
    assert.equal((await call("PUT", "/api/backups", { folder: to, passphrase: pass, keep: 2 })).status, 200);
    const v = await settled();
    assert.equal(v.last.ok, true, v.last.error);
    assert.deepEqual([v.kept, v.sameDisk], [1, true]);
    // The passphrase is nowhere: not in the file, not in the answer.
    const saved = fs.readFileSync(backupSettingsFile(co.home), "utf8");
    assert.ok(!saved.includes(pass) && !JSON.stringify(v).includes(JSON.parse(saved).key.key));
    if (process.platform !== "win32") assert.equal(fs.statSync(backupSettingsFile(co.home)).mode & 0o777, 0o600);

    // Two more: the oldest goes, and a file that isn't its own stays.
    fs.writeFileSync(path.join(to, "holiday.mbak"), "mine");
    for (let i = 0; i < 2; i++) {
      const before = (await call("GET", "/api/backups")).body.last.at;
      await new Promise((r) => setTimeout(r, 1100));
      await call("POST", "/api/backups/run");
      await waitFor(async () => (await call("GET", "/api/backups")).body.last.at > before, { timeoutMs: 30_000, what: "another" });
    }
    const files = fs.readdirSync(to).sort();
    assert.equal(files.length, 3, files.join());
    assert.ok(files.includes("holiday.mbak") && !files.includes(path.basename(v.last.file)));

    // It opens with the passphrase alone, on another computer.
    const home = tmpDir();
    const r = await restoreInto(path.join(to, files.at(-1)), pass, home);
    assert.deepEqual(r.manifest.includes, ["database", "settings and keys", "repositories"]);
    openDb(path.join(home, "db")).close();
    // After git's tidy-up a repository's refs folder is empty; it must be back all the same.
    assert.match(git("--git-dir", path.join(home, "coordinator", "repos", "demo.git"), "for-each-ref"), /refs\/heads\/main/);
    await assert.rejects(restoreInto(path.join(to, files.at(-1)), `${pass}x`, undefined), /wrong passphrase/);
    rmQuiet(home);

    // The disk goes away: the main page says so, and the last good one is still named.
    fs.renameSync(to, `${to}-gone`);
    await call("POST", "/api/backups/run");
    const b = await waitFor(async () => { const x = (await call("GET", "/api/home")).body.backup; return x.failed && x; }, { what: "the warning" });
    assert.match(b.failed.error, /isn't there/);
    assert.ok(b.lastOk);
    // Off: no warning. The old folder's path again, and on: back to good.
    await call("PUT", "/api/backups", { on: false });
    assert.equal((await call("GET", "/api/home")).body.backup.failed, undefined);
    fs.renameSync(`${to}-gone`, to);
    await call("PUT", "/api/backups", { on: true });
    assert.equal((await settled()).last.ok, true);
  } finally {
    await co.close();
    rmQuiet(dir);
  }
});

test("the clock: once a night, again an hour after a failure, and caught up after a start", { timeout: 60_000 }, async () => {
  const co = await startCoordinator();
  const dir = tmpDir(), to = path.join(dir, "b");
  let now = new Date(2026, 11, 20, 12).getTime();
  const b = new Backups(co.home, () => now);
  const last = () => b.view().last;
  try {
    b.set({ folder: to, passphrase: crypto.randomBytes(12).toString("hex") }, true);
    await b.run();
    const first = last().at;
    const tick = async (t, ran, why) => { now = t; b.tick(); if (b.view().runningSince) await b.run(); assert.equal(last().at === t, ran, why); };
    await tick(first + 3_600_000, false, "not due again the same day");
    const night = new Date(2026, 11, 21, 3, 31).getTime();
    fs.renameSync(to, `${to}x`);
    await tick(night, true, "due at night");
    assert.equal(last().ok, false);
    fs.renameSync(`${to}x`, to);
    await tick(night + 600_000, false, "not every minute");
    await tick(night + 3_700_000, true, "an hour later");
    assert.equal(last().ok, true);
    await b.close();
    // Off for two nights: a new start makes one at once.
    const later = new Backups(co.home, () => now);
    now = new Date(2026, 11, 23, 9).getTime();
    later.tick();
    assert.equal(later.view().runningSince, now);
    await later.run();
    assert.equal(later.view().last.ok, true);
    await later.close();
  } finally {
    await b.close();
    await co.close();
    rmQuiet(dir);
  }
});
