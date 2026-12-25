// Setup's folder step (scripts/folders.mjs). It asks for the data and work folders showing free space, or takes
// what it is given for unattended installs, refuses folders it must not take over, makes them owner-only,
// and records a separate work folder where the worker reads it (as `maison move-data` does).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ROOT, tmpDir, rmQuiet } from "../helpers.mjs";
import { workFolder } from "@maison/shared";

const F = await import(pathToFileURL(path.join(ROOT, "scripts", "folders.mjs")).href);
const win = process.platform === "win32";
const mode = (p) => fs.statSync(p).mode & 0o777;

/** Unattended: nothing is asked. */
async function run(o) {
  const said = [];
  try {
    const r = await F.choose({ role: "worker", ...o, say: (x) => said.push(x) }, undefined);
    return { code: 0, out: [r.data, r.work], err: said.join("\n") };
  } catch (e) {
    return { code: 1, out: [], err: [...said, e.message].join("\n") };
  }
}

test("folders: unattended (--yes) takes the defaults, makes them owner-only and says how much space is free", async (t) => {
  const base = tmpDir("bm-fold-");
  t.after(() => rmQuiet(base));
  const data = path.join(base, "maison-data");
  const r = await run({ defaultData: data, repo: ROOT });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out, [data, data], "work defaults to the data folder");
  assert.match(r.err, /data folder: .*maison-data \(\d+(\.\d)? GB free\)/);
  assert.match(r.err, /work folder: /);
  assert.ok(fs.existsSync(path.join(data, "config")) && fs.existsSync(path.join(data, "logs")));
  assert.ok(!fs.existsSync(path.join(data, "config", "folders.json")), "nothing recorded when work is the data folder");
  if (!win) {
    assert.equal(mode(data), 0o700);
    assert.equal(mode(path.join(data, "config")), 0o700);
  } else {
    // Only this account, SYSTEM and Administrators, nothing inherited (no Users, no Authenticated Users).
    const acl = spawnSync("icacls", [data], { encoding: "utf8" }).stdout;
    assert.doesNotMatch(acl, /BUILTIN\\Users|Authenticated Users|Everyone|\(I\)/, acl);
    assert.match(acl, /NT AUTHORITY\\SYSTEM:\(OI\)\(CI\)\(F\)/, acl);
    assert.match(acl, /BUILTIN\\Administrators:\(OI\)\(CI\)\(F\)/, acl);
  }
  // A coordinator has no work folder; --work is refused for it.
  const c = await run({ role: "coordinator", data: path.join(base, "co") });
  assert.equal(c.code, 0, c.err);
  assert.doesNotMatch(c.err, /work folder/);
});

const icacls = (...a) => {
  const r = spawnSync("icacls", a, { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout;
};

test("a data folder another account was let into: it is shut out, of the files in it too", { skip: !win && "Windows access lists" }, async (t) => {
  const base = tmpDir("bm-fold-");
  t.after(() => rmQuiet(base));
  const data = path.join(base, "maison-data"), inner = path.join(data, "config"), file = path.join(inner, "worker.json");
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(file, "{}\n");
  // Stand-ins for that account: Guests, and Everyone.
  icacls(data, "/grant", "*S-1-5-32-546:(OI)(CI)F", "*S-1-1-0:(OI)(CI)M");
  // And a service's account, which keeps its access (here Windows' own installer).
  icacls(data, "/grant", "NT SERVICE\\TrustedInstaller:(OI)(CI)M");
  icacls(file, "/grant", "*S-1-5-32-546:F");
  // A link that account left leads elsewhere: what is there stays as it is.
  const elsewhere = path.join(base, "elsewhere"), there = path.join(elsewhere, "f.txt");
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(there, "x");
  icacls(there, "/grant", "*S-1-5-32-546:F");
  fs.symlinkSync(elsewhere, path.join(data, "link"), "junction");
  const r = await run({ data });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /another account of this PC could use .*maison-data until now\. Check that you know the files in it\.$/m);
  assert.match(icacls(there), /Guests/);
  for (const f of [data, inner, file]) assert.doesNotMatch(icacls(f), /Guests|Everyone/, f);
  for (const f of [data, inner, file]) assert.match(icacls(f), /TrustedInstaller/, f);
  assert.equal(fs.readFileSync(file, "utf8"), "{}\n", "still readable");
  fs.appendFileSync(file, "\n");
  const again = await run({ data });
  assert.equal(again.code, 0, again.err);
  assert.doesNotMatch(again.err, /another account|couldn't check/, "nobody left to shut out");
});

test("a checkout at the top of a drive: other accounts read the code the services run, and can't change it", { skip: !win && "Windows access lists" }, (t) => {
  const base = tmpDir("bm-co-");
  t.after(() => rmQuiet(base));
  const repo = path.join(base, "maison"), mirror = path.join(base, "maison.git"), file = path.join(repo, "packages", "a.js"), mine = path.join(base, "own", "maison");
  for (const d of [path.dirname(file), mirror, mine]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(file, "1\n");
  const restrict = (dir) => {
    const said = [];
    F.restrictCheckout(dir, (x) => said.push(x));
    return said.join("\n");
  };
  const before = icacls(mine);
  assert.equal(restrict(mine).trim(), "", "a folder nobody else can change is left alone");
  assert.equal(icacls(mine), before);
  // As under C:\\, where Authenticated Users may change everything.
  for (const d of [repo, mirror]) icacls(d, "/grant", "*S-1-5-11:(OI)(CI)M");
  assert.match(restrict(repo), /can read .*maison now, not change it[^]*maison\.git now/);
  for (const f of [repo, mirror, file]) {
    const acl = icacls(f);
    assert.doesNotMatch(acl, /Authenticated Users|Everyone/, acl);
    assert.match(acl, /BUILTIN\\Users:(\(\w+\))*\(RX\)/, acl);
    assert.match(acl, /NT AUTHORITY\\SYSTEM:(\(\w+\))*\(F\)/, acl);
  }
  fs.writeFileSync(file, "2\n");
  assert.equal(restrict(repo).trim(), "", "done once");
});

test("folders: a work folder elsewhere is recorded where the worker reads it, owner-only", async (t) => {
  const base = tmpDir("bm-fold-");
  t.after(() => rmQuiet(base));
  const data = path.join(base, "d");
  const work = path.join(base, "big-disk", "maison-work");
  const r = await run({ data, work });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out, [data, work]);
  assert.equal(workFolder(data), work, "the worker's own reading of folders.json");
  if (!win) {
    assert.equal(mode(work), 0o700);
    assert.equal(mode(path.join(data, "config", "folders.json")), 0o600);
  }
  // Rerunning with the same choice is fine (a reinstall); taking the default keeps the recorded work folder.
  assert.equal((await run({ data, work })).code, 0);
  const again = await run({ data });
  assert.deepEqual(again.out, [data, work], again.err);
  // Once the worker has work there, moving it is move-data's job, not the installer's.
  fs.mkdirSync(path.join(work, "worker", "repos"), { recursive: true });
  const moved = await run({ data, work: path.join(base, "elsewhere") });
  assert.equal(moved.code, 1);
  assert.match(moved.err, /maison worker move-data --to /);
  assert.equal(workFolder(data), work, "unchanged");
});

test("folders: refuses a folder holding other things, one inside Maison's own folder, and a file", async (t) => {
  const base = tmpDir("bm-fold-");
  t.after(() => rmQuiet(base));
  const docs = path.join(base, "Documents");
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, "taxes.pdf"), "x");
  const r = await run({ data: docs });
  assert.equal(r.code, 1);
  assert.match(r.err, /already holds other files; choose a new or empty folder, e.g. .*Documents.maison-data/);
  assert.deepEqual(fs.readdirSync(docs), ["taxes.pdf"], "left alone");
  const inRepo = await run({ data: path.join(ROOT, "data"), repo: ROOT });
  assert.equal(inRepo.code, 1);
  assert.match(inRepo.err, /inside Maison's own folder/);
  assert.ok(!fs.existsSync(path.join(ROOT, "data")));
  const file = path.join(base, "f");
  fs.writeFileSync(file, "");
  assert.match((await run({ role: "coordinator", data: file })).err, /is a file, not a folder/);
  // A folder that is already Maison's (a reinstall) is fine even though it isn't empty.
  const old = path.join(base, "old");
  fs.mkdirSync(path.join(old, "config"), { recursive: true });
  fs.writeFileSync(path.join(old, "config", "worker.json"), "{}");
  assert.equal((await run({ data: old })).code, 0);
  assert.ok(fs.existsSync(path.join(old, "config", "worker.json")));
});

test("folders: a folder holding Maison's own earlier data is recognised, described and kept without asking (reinstall, repair, restore)", async (t) => {
  const base = tmpDir("bm-fold-");
  t.after(() => rmQuiet(base));
  const data = path.join(base, "maison-data");
  fs.mkdirSync(path.join(data, "config", "tls"), { recursive: true });
  fs.mkdirSync(path.join(data, "db"));
  fs.mkdirSync(path.join(data, "worker", "repos"), { recursive: true });
  fs.writeFileSync(path.join(data, "config", "coordinator.json"), '{\n  // a comment, as Maison writes them\n  "port": 7878\n}\n');
  fs.writeFileSync(path.join(data, "config", "worker.json"), JSON.stringify({ workerId: "w1", enrollmentToken: "not-a-real-token" }));
  fs.writeFileSync(path.join(data, "config", "tls", "ca.key"), "x");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(data, "db", "maison.db"));
  db.exec("CREATE TABLE jobs (id TEXT); CREATE TABLE keys (id TEXT); INSERT INTO jobs VALUES ('a'),('b'),('c');");
  db.close();
  const before = fs.readdirSync(data).sort();
  const said = [];
  const err = process.stderr.write;
  process.stderr.write = (x) => (said.push(String(x)), true);
  let r;
  try {
    r = await F.choose({ role: "both", defaultData: data }, async (q) => assert.fail(`asked: ${q}`));
  } finally {
    process.stderr.write = err;
  }
  assert.deepEqual(r, { data, work: data });
  assert.match(said.join(""), /existing Maison data found in .*maison-data \(coordinator, 3 jobs, keys present; worker w1\): keeping it/);
  for (const n of before) assert.ok(fs.existsSync(path.join(data, n)), `${n} kept`);
  assert.equal(fs.readFileSync(path.join(data, "config", "tls", "ca.key"), "utf8"), "x");
  // The same, unattended (the installers' path), naming it with --data.
  const u = await run({ data });
  assert.equal(u.code, 0, u.err);
  assert.match(u.err, /existing Maison data found .*: keeping it/);
  // Look-alikes aren't Maison's: another program's logs and cache folders are refused, not taken over.
  const other = path.join(base, "other-app");
  fs.mkdirSync(path.join(other, "logs"), { recursive: true });
  fs.mkdirSync(path.join(other, "cache"));
  assert.match((await run({ data: other })).err, /already holds other files/);
});

test("folders: on macOS a folder on a disk that isn't connected is refused, not created on the startup disk", { skip: process.platform !== "darwin" }, async () => {
  const r = await run({ data: "/Volumes/maison-test-not-mounted-disk/maison-data" });
  assert.equal(r.code, 1);
  assert.match(r.err, /\/Volumes\/maison-test-not-mounted-disk isn't mounted/);
});

test("folders: asked on a terminal, showing free space; a typed answer replaces the default; low space is confirmed", async (t) => {
  const base = tmpDir("bm-fold-");
  t.after(() => rmQuiet(base));
  const typed = path.join(base, "typed-data");
  const asked = [];
  const answers = [typed, "", "y"];
  const low = F.LOW.work;
  F.LOW.work = Number.MAX_SAFE_INTEGER; // every disk is "low" for the work folder now
  t.after(() => (F.LOW.work = low));
  const r = await F.choose({ role: "worker", defaultData: path.join(base, "default-data") }, async (q) => (asked.push(q), answers.shift() ?? ""));
  assert.deepEqual(r, { data: typed, work: typed });
  assert.match(asked[0], /^Data folder: settings, keys, the job database and logs \(small\)\n  \[.*default-data\] \(\d+(\.\d)? GB free\): $/);
  assert.match(asked[1], /^Work folder: workspaces, clones, job folders and caches \(large; another disk is fine\)\n  \[.*typed-data\] \(.* GB free\): $/);
  assert.match(asked[2], /only .* GB free there .*use it anyway\? \[y\/N\]/);
  assert.equal(asked.length, 3);
  // A refused answer is explained and asked again.
  const busy = path.join(base, "busy");
  fs.mkdirSync(busy);
  fs.writeFileSync(path.join(busy, "x"), "");
  const again = [busy, path.join(base, "fine")];
  F.LOW.work = low;
  const r2 = await F.choose({ role: "coordinator", defaultData: path.join(base, "d2") }, async () => again.shift() ?? "");
  assert.equal(r2.data, path.join(base, "fine"));
});

test("folders: what was found comes before warnings; a work folder with no work may change, said so", async (t) => {
  const base = tmpDir("bm-fold-");
  t.after(() => rmQuiet(base));
  const data = path.join(base, "d");
  const w1 = path.join(base, "w1");
  assert.equal((await run({ data, work: w1 })).code, 0);
  fs.writeFileSync(path.join(data, "config", "worker.json"), JSON.stringify({ workerId: "z" }));
  // Only the starter folders in w1: changing it goes through, and says so (after the found line, as warnings do).
  const w2 = path.join(base, "w2");
  const low = F.LOW.work;
  F.LOW.work = Number.MAX_SAFE_INTEGER;
  t.after(() => (F.LOW.work = low));
  const said = [];
  const err = process.stderr.write;
  process.stderr.write = (x) => (said.push(String(x)), true);
  try {
    await F.choose({ role: "worker", data, work: w2 }, undefined);
  } finally {
    process.stderr.write = err;
  }
  const text = said.join("");
  const found = text.indexOf("existing Maison data found");
  const warn = text.indexOf("warning:");
  const changed = text.indexOf(`work folder changed from ${w1} to ${w2} (${w1} had no work; you can delete it)`);
  assert.ok(found >= 0 && warn > found && changed > found, text);
  assert.equal(workFolder(data), w2);
});

test("from an empty home, the default data folder is accepted though setup's own probe cache is already in it", async (t) => {
  const { KeptResults, keptFile } = await import("@maison/shared/kept");
  const { homePaths } = await import("@maison/shared");
  const base = tmpDir("folders-8s4-");
  t.after(() => rmQuiet(base));
  const home = path.join(base, "Application Support", "maison");
  const was = process.env.MAISON_HOME;
  process.env.MAISON_HOME = home;
  t.after(() => (was === undefined ? delete process.env.MAISON_HOME : (process.env.MAISON_HOME = was)));
  // What `maison setup prereqs` does first: it keeps its results in the default data folder.
  new KeptResults(keptFile(homePaths())).keep("git", "2.47.0");
  assert.deepEqual(fs.readdirSync(home), ["worker"]);
  assert.deepEqual(fs.readdirSync(path.join(home, "worker")), ["probe-cache.json"]);
  assert.equal(F.problem(home, "data"), undefined);
  const asked = [];
  const r = await F.choose({ role: "coordinator", defaultData: home }, async (q) => (asked.push(q), ""));
  assert.equal(r.data, home, asked.join("\n"));
  assert.equal(asked.length, 1, "asked once, and the default taken");
  assert.doesNotMatch(asked.join("\n"), /already holds other files/);
  // Anything else beside it is still someone else's: refused.
  fs.writeFileSync(path.join(home, "worker", "notes.txt"), "");
  assert.match(F.problem(home, "data"), /already holds other files/);
  fs.rmSync(path.join(home, "worker", "notes.txt"));
  fs.writeFileSync(path.join(home, "photo.jpg"), "");
  assert.match(F.problem(home, "data"), /already holds other files/);
  fs.rmSync(path.join(home, "photo.jpg"));
  // Maison commands that ran before setup leave their own files in config: still Maison's folder.
  fs.mkdirSync(path.join(home, "config"), { recursive: true });
  assert.equal(F.problem(home, "data"), undefined, "an empty config beside the cache");
  for (const n of ["resolved-hosts.json", "found-coordinator.json"]) fs.writeFileSync(path.join(home, "config", n), "{}");
  assert.equal(F.problem(home, "data"), undefined);
  assert.equal(F.problem(home, "work"), undefined);
  fs.writeFileSync(path.join(home, "config", "notes.txt"), "");
  assert.match(F.problem(home, "data"), /already holds other files/);
  fs.rmSync(path.join(home, "config"), { recursive: true });

  // Another folder typed instead (from a new empty home): the cache moves there, and the default folder goes.
  const home2 = path.join(base, "home2", "maison");
  new KeptResults(keptFile(homePaths(home2))).keep("git", "2.47.0");
  fs.writeFileSync(path.join(base, "home2", "keep-me"), "");
  const chosen = path.join(base, "maison-data");
  const r2 = await F.choose({ role: "coordinator", defaultData: home2 }, async () => chosen);
  assert.equal(r2.data, chosen);
  assert.ok(fs.existsSync(path.join(chosen, "worker", "probe-cache.json")), "the cache is in the chosen folder");
  assert.equal(new KeptResults(keptFile(homePaths(chosen))).kept("git", 24)?.v, "2.47.0", "and reads back from there");
  assert.equal(fs.existsSync(home2), false, "no Maison folder left that the user didn't choose");
  assert.ok(fs.existsSync(path.join(base, "home2", "keep-me")), "only the default folder itself, not its parent");

  // A default folder that holds anything else keeps it: only the cache file goes.
  const home3 = path.join(base, "home3", "maison");
  new KeptResults(keptFile(homePaths(home3))).keep("git", "2.47.0");
  fs.mkdirSync(path.join(home3, "config"));
  fs.writeFileSync(path.join(home3, "config", "cli.json"), "{}");
  const r3 = await F.choose({ role: "worker", defaultData: home3, data: path.join(base, "d3"), work: path.join(base, "w3") }, undefined);
  assert.equal(r3.work, path.join(base, "w3"));
  assert.ok(fs.existsSync(path.join(base, "w3", "worker", "probe-cache.json")), "a worker's cache goes to its work folder");
  assert.deepEqual(fs.readdirSync(home3), ["config"]);
  assert.ok(fs.existsSync(path.join(home3, "config", "cli.json")));
});
