// An encrypted backup of a running coordinator restores into an empty install (another "machine": another
// data folder) with its jobs, keys and repositories; the keys workers pin are the same, so nothing re-pairs; the public
// address follows the new machine. A wrong passphrase, a cut-short file and a non-empty target are refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { ROOT, cliPush, makeRepo, rmQuiet, tmpDir, waitFor, freePort } from "../helpers.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";

const COORD = path.join(ROOT, "packages/coordinator/dist/index.js");
const step = (m) => console.error(`[backup-test] ${new Date().toISOString()} ${m}`);
const coord = (home, ...args) => spawnSync(process.execPath, [COORD, ...args], { env: { ...process.env, MAISON_HOME: home, MAISON_BACKUP_PASSPHRASE: "" }, encoding: "utf8", timeout: 120_000 });

/** A coordinator process on `home`, plain HTTP on 127.0.0.1 (the HTTPS side has its own tests), auth off. */
async function runCoordinator(home, publicHost) {
  const port = await freePort();
  const file = path.join(home, "config", "coordinator.json");
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...cfg, host: "127.0.0.1", port, mdns: false, requireAuth: false, tls: "off", publicUrl: `http://${publicHost ?? "127.0.0.1"}:${port}` }));
  const p = spawn(process.execPath, [COORD], { env: { ...process.env, MAISON_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  p.stdout.on("data", (d) => (log += d));
  p.stderr.on("data", (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(5000) }).catch(() => undefined))?.ok, { timeoutMs: 30_000, what: `coordinator up\n${log}` });
  return {
    url,
    log: () => log,
    stop: () =>
      new Promise((r) => {
        if (p.exitCode !== null || p.signalCode !== null) return r();
        p.once("exit", r);
        p.kill("SIGTERM");
        setTimeout(() => (p.kill("SIGKILL"), r()), 10_000).unref();
      }),
  };
}

test("backup of a running coordinator, restore into an empty install: jobs, keys and repositories come back; same pinned key; address follows the machine", async () => {
  const a = tmpDir("bm-bk-a-");
  const b = tmpDir("bm-bk-b-");
  const c = tmpDir("bm-bk-c-");
  const work = tmpDir("bm-bk-w-");
  const passFile = path.join(work, "pass");
  fs.writeFileSync(passFile, "correct horse battery staple\n");
  let ca;
  let cb;
  try {
    assert.equal(coord(a, "init").status, 0);
    // The coordinator's own TLS keys exist (as with tls "auto"): they must travel with it.
    const pinA = ensureTls(path.join(a, "config"), "https://old-coordinator.example").pin;
    assert.equal(coord(a, "key", "create", "ci-bot", "--scopes", "submit").status, 0);
    // A public address naming another machine: the restored copy must move off it.
    ca = await runCoordinator(a, "old-coordinator.example");
    step("coordinator A up");
    const repo = makeRepo({ "README.md": "backup me\n" });
    const pushed = await cliPush(ca.url, repo.dir);
    step("pushed");
    const sub = await (await fetch(`${ca.url}/api/jobs`, { method: "POST", signal: AbortSignal.timeout(20000), headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId: pushed.bundleId, type: "shell", action: "run", command: "echo hi" }) })).json();
    assert.ok(sub.jobId, JSON.stringify(sub));
    step("job submitted");

    // Backed up while it runs (VACUUM INTO: a consistent snapshot while the coordinator writes).
    const file = path.join(work, "pool.maisonbk");
    const bk = coord(a, "backup", file, "--passphrase-file", passFile);
    assert.equal(bk.status, 0, bk.stderr);
    assert.match(bk.stdout, /backup written: .*encrypted with your passphrase; without it the backup can't be restored/);
    const bytes = fs.readFileSync(file);
    assert.ok(!bytes.includes(Buffer.from("ci-bot")) && !bytes.includes(Buffer.from("BEGIN PRIVATE KEY")), "nothing readable without the passphrase");
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    step("backup written");
    await ca.stop();
    step("A stopped");

    // Refused: a wrong passphrase (nothing written), a cut-short file, a target that already holds a coordinator.
    fs.writeFileSync(path.join(work, "wrong"), "not the passphrase at all\n");
    const wrong = coord(c, "restore", file, "--passphrase-file", path.join(work, "wrong"));
    assert.equal(wrong.status, 65, wrong.stderr);
    assert.match(wrong.stderr, /wrong passphrase/);
    assert.deepEqual(fs.readdirSync(c), []);
    const cut = path.join(work, "cut.maisonbk");
    fs.writeFileSync(cut, bytes.subarray(0, bytes.length - 40));
    const short = coord(c, "restore", cut, "--passphrase-file", passFile);
    assert.equal(short.status, 65, short.stderr);
    assert.match(short.stderr, /damaged backup/);
    assert.deepEqual(fs.readdirSync(c), []);
    const busy = coord(a, "restore", file, "--passphrase-file", passFile);
    assert.equal(busy.status, 78);
    assert.match(busy.stderr, /already holds a coordinator/);

    // Into an empty install ("another machine").
    const r = coord(b, "restore", file, "--passphrase-file", passFile);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /restored \d+ files into/);
    assert.match(r.stdout, /public address: http:\/\/old-coordinator\.example:\d+ -> http:\/\/[\w-]+\.local:\d+ \(this machine\)/);
    const cfgB = JSON.parse(fs.readFileSync(path.join(b, "config", "coordinator.json"), "utf8"));
    assert.doesNotMatch(cfgB.publicUrl, /old-coordinator/);
    assert.equal(fs.readFileSync(path.join(b, "config", "tls", "ca.key"), "utf8"), fs.readFileSync(path.join(a, "config", "tls", "ca.key"), "utf8"));
    assert.equal(ensureTls(path.join(b, "config"), cfgB.publicUrl).pin, pinA, "the same key: workers and CLIs that pinned it keep trusting it");
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(b, "config", "coordinator.json")).mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(path.join(b, "config", "worker.json")));

    step("restored");
    cb = await runCoordinator(b);
    step("coordinator B up");
    const job = await (await fetch(`${cb.url}/api/jobs/${sub.jobId}`, { signal: AbortSignal.timeout(20000) })).json();
    step("job read");
    assert.equal(job.jobId, sub.jobId);
    const heads = await (await fetch(`${cb.url}/api/repos/${pushed.repoName}/heads`, { signal: AbortSignal.timeout(20000) })).json();
    assert.ok(heads.heads.some((h) => h.sha === pushed.headSha || h === pushed.headSha || JSON.stringify(h).includes(pushed.headSha)), JSON.stringify(heads));
    step("heads read");
    await cb.stop();
    step("B stopped");
    const keys = coord(b, "key", "list");
    assert.match(keys.stdout, /ci-bot/);
  } finally {
    await ca?.stop();
    await cb?.stop();
    for (const d of [a, b, c, work]) rmQuiet(d);
  }
});

test("backup refuses a short passphrase and a folder with no coordinator", () => {
  const a = tmpDir("bm-bk-s-");
  try {
    fs.writeFileSync(path.join(a, "p"), "short\n");
    const none = coord(a, "backup", path.join(a, "x.maisonbk"), "--passphrase-file", path.join(a, "p"));
    assert.notEqual(none.status, 0);
    execFileSync(process.execPath, [COORD, "init"], { env: { ...process.env, MAISON_HOME: a } });
    const r = coord(a, "backup", path.join(a, "x.maisonbk"), "--passphrase-file", path.join(a, "p"));
    assert.equal(r.status, 65);
    assert.match(r.stderr, /at least 12 characters/);
    assert.ok(!fs.existsSync(path.join(a, "x.maisonbk")));
  } finally {
    rmQuiet(a);
  }
});

test("init and restore create a missing data folder, but only when the folder it goes in exists", async () => {
  const top = tmpDir("bm-bk-n-");
  try {
    const home = path.join(top, "new-home");
    const init = coord(home, "init");
    assert.equal(init.status, 0, init.stderr + init.stdout);
    assert.ok(fs.existsSync(path.join(home, "config", "coordinator.json")), "init made the install");
    if (process.platform !== "win32") assert.equal(fs.statSync(home).mode & 0o777, 0o700);

    const deep = path.join(top, "not-mounted", "home");
    const refused = coord(deep, "init");
    assert.equal(refused.status, 75);
    assert.match(refused.stderr, /create it first/);
    assert.ok(!fs.existsSync(path.join(top, "not-mounted")), "nothing created on the way");

    const run = await runCoordinator(home); // creates the database
    await run.stop();
    const passFile = path.join(top, "pass");
    fs.writeFileSync(passFile, "correct horse battery staple\n");
    const file = path.join(top, "b.maisonbk");
    const bk = coord(home, "backup", file, "--passphrase-file", passFile);
    assert.equal(bk.status, 0, bk.stderr);
    const into = path.join(top, "restored");
    const r = coord(into, "restore", file, "--passphrase-file", passFile);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(fs.existsSync(path.join(into, "config", "coordinator.json")));
    const r2 = coord(path.join(top, "missing", "restored"), "restore", file, "--passphrase-file", passFile);
    assert.equal(r2.status, 75);
    assert.ok(!fs.existsSync(path.join(top, "missing")));
  } finally {
    rmQuiet(top);
  }
});
