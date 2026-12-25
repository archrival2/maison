// Releases on the coordinator, the `current` link, `maison update` and the Windows restart rights. The
// coordinator keeps a release only when each archive matches its release.json; `maison update` unpacks a release
// beside the version in use, checks it against its manifest, moves the link, restarts the services and waits for the
// new commit, and goes back when a service doesn't come up. Services are stand-ins (systemctl answers from the test);
// the folders, the link, tar and the coordinator are real.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { ROOT, startCoordinator, tmpDir, rmQuiet } from "../helpers.mjs";
import { update, pickRelease, okLine } from "../../packages/cli/dist/update.js";
import { ensureCurrent, layoutOf, pointCurrent, verifyTree } from "../../packages/cli/dist/install.js";
import { fromPackage } from "../../packages/shared/dist/index.js";

/** The folder `current` points at, by name: a symlink is relative, a Windows junction absolute. */
const linked = (base) => path.basename(fs.realpathSync(path.join(base, "current")));
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

/** A release tree maison-<version>/ with a manifest, in `dir`. */
function makeTree(dir, version, commit, extra = {}) {
  const top = path.join(dir, `maison-${version}`);
  const files = { "lib/worker.mjs": `// ${commit}\n`, "lib/coordinator.mjs": `// ${commit}\n`, "bin/maison": "#!/bin/sh\n", ...extra };
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(top, f)), { recursive: true });
    fs.writeFileSync(path.join(top, f), c);
  }
  fs.writeFileSync(path.join(top, "manifest.json"), JSON.stringify({ name: "maison", version, commit, tag: `step-${commit.slice(0, 4)}`, files: Object.fromEntries(Object.entries(files).map(([f, c]) => [f, sha(Buffer.from(c))])) }));
  return top;
}

/** A built release in its own folder: the tree, its .tar.gz and release.json, as scripts/release writes them. */
function makeRelease(version, commit) {
  const dir = tmpDir("bm-rel-");
  makeTree(dir, version, commit);
  const file = `maison-${version}.tar.gz`;
  assert.equal(spawnSync("tar", ["-czf", file, `maison-${version}`], { cwd: dir }).status, 0);
  const data = fs.readFileSync(path.join(dir, file));
  fs.writeFileSync(path.join(dir, "release.json"), JSON.stringify({ name: "maison", version, commit, tag: `step-${commit.slice(0, 4)}`, archives: [{ file, bytes: data.length, sha256: sha(data) }] }));
  return { dir, file, data, id: `${version}-${commit.slice(0, 7)}` };
}

const put = (co, p, body) => fetch(`${co.url}${p}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body });

test("the coordinator keeps a release only when its archives match release.json", async () => {
  const co = await startCoordinator();
  const rel = makeRelease("0.9.0", "abcdef1234");
  try {
    const early = await put(co, `/api/releases/${rel.id}/${rel.file}`, rel.data);
    assert.equal(early.status, 409, "the archive before its release.json");
    const wrongId = await put(co, `/api/releases/0.9.0-0000000/release.json`, fs.readFileSync(path.join(rel.dir, "release.json")));
    assert.equal(wrongId.status, 400);
    assert.match((await wrongId.json()).error, /is for 0\.9\.0-abcdef1, not 0\.9\.0-0000000/);
    // maison update list, upload and rm are commands: no release goes by those names.
    for (const tag of ["list", "upload", "rm"]) {
      const index = { ...JSON.parse(fs.readFileSync(path.join(rel.dir, "release.json"), "utf8")), tag };
      const named = await put(co, `/api/releases/${rel.id}/release.json`, Buffer.from(JSON.stringify(index)));
      assert.equal(named.status, 400);
      assert.equal((await named.json()).error, `a release can't be named ${tag}: maison update ${tag} is a command. Give it another tag or version.`);
    }
    assert.equal((await put(co, `/api/releases/${rel.id}/release.json`, fs.readFileSync(path.join(rel.dir, "release.json")))).status, 200);
    const bad = await put(co, `/api/releases/${rel.id}/${rel.file}`, Buffer.from("not it"));
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /SHA-256 .* is not the/);
    let list = await (await fetch(`${co.url}/api/releases`)).json();
    assert.equal(list.releases[0].complete, false);
    const ok = await put(co, `/api/releases/${rel.id}/${rel.file}`, rel.data);
    assert.equal(ok.status, 200);
    list = await (await fetch(`${co.url}/api/releases`)).json();
    assert.deepEqual(list.releases.map((r) => [r.id, r.tag, r.complete]), [[rel.id, "step-abcd", true]]);
    const got = Buffer.from(await (await fetch(`${co.url}/api/releases/${rel.id}/${rel.file}`)).arrayBuffer());
    assert.ok(got.equals(rel.data));
    assert.equal((await (await fetch(`${co.url}/api/releases/${rel.id}/${rel.file}.sha256`)).text()).trim(), `${sha(rel.data)}  ${rel.file}`);
    assert.equal((await fetch(`${co.url}/api/releases/${rel.id}/../../config`)).status, 404);
    assert.equal((await fetch(`${co.url}/api/releases/${rel.id}`, { method: "DELETE" })).status, 200);
    assert.deepEqual((await (await fetch(`${co.url}/api/releases`)).json()).releases, []);
  } finally {
    await co.close();
    rmQuiet(rel.dir);
  }
});

test("pickRelease: by id, tag, version or commit; with none, the coordinator's own commit", () => {
  const r = (id, commit, tag, complete = true) => ({ id, version: id.split("-")[0], commit, tag, archives: [], complete, uploadedAt: "" });
  const list = [r("0.2.0-bbbbbbb", "bbbbbbb9", "step-b"), r("0.2.0-aaaaaaa", "aaaaaaa9", "step-a"), r("0.2.0-ccccccc", "ccccccc9", "step-c", false)];
  assert.equal(pickRelease(list, "step-a").id, "0.2.0-aaaaaaa");
  assert.equal(pickRelease(list, "0.2.0").id, "0.2.0-bbbbbbb", "a version: the newest upload");
  assert.equal(pickRelease(list, "aaaaaaa").id, "0.2.0-aaaaaaa");
  assert.equal(pickRelease(list, undefined, "aaaaaaa9").id, "0.2.0-aaaaaaa");
  assert.throws(() => pickRelease(list, "step-c"), /no release matches step-c\. The coordinator has 0\.2\.0-bbbbbbb \(step-b\), 0\.2\.0-aaaaaaa \(step-a\)/, "an incomplete release is never picked");
  assert.throws(() => pickRelease(list, undefined, "1234567"), /the coordinator runs 1234567, and it has no release of that commit/);
});

/**
 * A machine with a tarball install: <base>/maison-0.8.0-1111111 behind `current`, a worker service (a systemd user
 * unit that runs through current), and its data folder. `reports` says which commit the coordinator sees the worker
 * on after a restart.
 */
function machine(co, { reports }) {
  const root = tmpDir("bm-upd-");
  const base = path.join(root, "opt");
  const home = path.join(root, "home");
  const data = path.join(root, "data");
  fs.mkdirSync(base, { recursive: true });
  const old = makeTree(base, "0.8.0", "1111111aaa");
  fs.renameSync(old, path.join(base, "maison-0.8.0-1111111"));
  pointCurrent(base, path.join(base, "maison-0.8.0-1111111"));
  const unit = path.join(home, ".config", "systemd", "user", "maison-worker.service");
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  fs.writeFileSync(unit, `ExecStart="/usr/bin/node" "${path.join(base, "current", "lib", "worker.mjs")}" run\n`);
  fs.mkdirSync(path.join(data, "config"), { recursive: true });
  fs.writeFileSync(path.join(data, "config", "worker.json"), JSON.stringify({ workerId: "w-upd" }));
  const ran = [];
  let restarts = 0;
  const io = {
    say: () => {},
    out: () => {},
    probe: { platform: "linux" },
    env: {},
    home,
    program: async () => ({ status: 0, stdout: "", stderr: "" }),
    run: (cmd, args) => {
      ran.push([cmd, ...args].join(" "));
      if (/tar(\.exe)?$/i.test(cmd)) return spawnSync(cmd, args, { encoding: "utf8" });
      if (cmd === "systemctl" && args.includes("is-active")) return { status: 0, stdout: "active\n", stderr: "" };
      if (cmd === "systemctl" && args.includes("restart")) restarts++;
      return { status: 0, stdout: "", stderr: "" };
    },
  };
  // The coordinator's releases for real; what it says of the worker from the test.
  const client = {
    base: co.url,
    get: async (p) => {
      if (p.startsWith("/api/workers/")) {
        const commit = reports(restarts);
        return { status: 200, body: Buffer.from(JSON.stringify({ workerId: "w-upd", online: true, commit })) };
      }
      const r = await fetch(`${co.url}${p}`);
      return { status: r.status, body: Buffer.from(await r.arrayBuffer()) };
    },
  };
  const tree = path.join(base, "maison-0.8.0-1111111");
  return { root, base, home, data, io, client, ran, tree };
}

async function uploaded(co, version, commit) {
  const rel = makeRelease(version, commit);
  await put(co, `/api/releases/${rel.id}/release.json`, fs.readFileSync(path.join(rel.dir, "release.json")));
  assert.equal((await put(co, `/api/releases/${rel.id}/${rel.file}`, rel.data)).status, 200);
  rmQuiet(rel.dir);
  return rel;
}

test("maison update: unpacks and checks the release, moves current, restarts the worker and waits for its commit; --rollback goes back", async () => {
  const co = await startCoordinator();
  await uploaded(co, "0.9.0", "abcdef1234");
  const m = machine(co, { reports: (n) => (n ? "abcdef1" : "1111111") });
  try {
    const checked = await update({ ref: "step-abcd", check: true, data: m.data, tree: m.tree, pollSec: 0.05 }, m.io, m.client);
    assert.equal(checked.changed, false);
    assert.equal(fs.realpathSync(path.join(m.base, "current")), fs.realpathSync(m.tree), "--check changes nothing");

    const r = await update({ ref: "step-abcd", data: m.data, tree: m.tree, pollSec: 0.05 }, m.io, m.client);
    assert.deepEqual([r.from, r.to, r.changed, r.services], ["maison-0.8.0-1111111", "maison-0.9.0-abcdef1", true, ["worker"]]);
    assert.equal(okLine(r), "OK: maison abcdef1 running");
    assert.equal(linked(m.base), "maison-0.9.0-abcdef1");
    if (process.platform !== "win32") assert.equal(fs.readlinkSync(path.join(m.base, "current")), "maison-0.9.0-abcdef1", "a relative link");
    assert.equal(verifyTree(path.join(m.base, "current")).commit, "abcdef1234");
    assert.ok(m.ran.includes("systemctl --user restart maison-worker.service"));
    assert.equal(fs.readFileSync(path.join(m.base, ".previous"), "utf8").trim(), "maison-0.8.0-1111111");
    assert.match(fs.readFileSync(path.join(m.data, "logs", "deploys.log"), "utf8"), /running maison-0\.9\.0-abcdef1 \(abcdef1\)/);
    assert.deepEqual(fs.readdirSync(m.base).filter((n) => n.startsWith(".unpack")), [], "nothing left from unpacking");

    // Again: already there, nothing restarted.
    const n = m.ran.length;
    const again = await update({ ref: "step-abcd", data: m.data, tree: path.join(m.base, "maison-0.9.0-abcdef1"), pollSec: 0.05 }, m.io, m.client);
    assert.equal(again.changed, false);
    assert.ok(!m.ran.slice(n).some((c) => c.includes("restart")));

    const back = await update({ rollback: true, data: m.data, tree: path.join(m.base, "maison-0.9.0-abcdef1"), pollSec: 0.05 }, m.io, { ...m.client, get: async () => ({ status: 200, body: Buffer.from(JSON.stringify({ online: true, commit: "1111111" })) }) });
    assert.equal(back.to, "maison-0.8.0-1111111");
    assert.equal(linked(m.base), "maison-0.8.0-1111111");
  } finally {
    await co.close();
    rmQuiet(m.root);
  }
});

test("maison update keeps the version before when the versions folder is reached through a link", async () => {
  const co = await startCoordinator();
  await uploaded(co, "0.9.0", "abcdef1234");
  const m = machine(co, { reports: (n) => (n ? "abcdef1" : "1111111") });
  try {
    const link = path.join(m.root, "link");
    fs.symlinkSync(m.base, link, "junction");
    await update({ ref: "0.9.0", data: m.data, tree: path.join(link, "maison-0.8.0-1111111"), pollSec: 0.05 }, m.io, m.client);
    assert.deepEqual(fs.readdirSync(m.base).filter((n) => n.startsWith("maison-")).sort(), ["maison-0.8.0-1111111", "maison-0.9.0-abcdef1"]);
  } finally {
    await co.close();
    rmQuiet(m.root);
  }
});

test("maison update refuses to go back to a version that can't read this machine's database or config, and changes nothing", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const co = await startCoordinator();
  await uploaded(co, "0.9.0", "abcdef1234");
  const m = machine(co, { reports: (n) => (n ? "abcdef1" : "1111111") });
  const back = { ...m.client, get: async () => ({ status: 200, body: Buffer.from(JSON.stringify({ online: true, commit: "1111111" })) }) };
  const newTree = path.join(m.base, "maison-0.9.0-abcdef1");
  try {
    await update({ ref: "0.9.0", data: m.data, tree: m.tree, pollSec: 0.05 }, m.io, m.client);
    assert.equal(linked(m.base), "maison-0.9.0-abcdef1");
    // The new version migrated the database past what 0.8.0 knows (it has no schemas in its manifest: up to 22).
    const dbFile = path.join(m.data, "db", "maison.db");
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const db = new DatabaseSync(dbFile);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); PRAGMA user_version = 23");
    const refused = async (re) => {
      const restarts = m.ran.filter((c) => c.includes("restart")).length;
      await assert.rejects(update({ rollback: true, data: m.data, tree: newTree, pollSec: 0.05 }, m.io, back), (e) => {
        assert.match(e.message, re);
        assert.equal(e.code, 2, "refused before changing anything: 2");
        return true;
      });
      assert.equal(linked(m.base), "maison-0.9.0-abcdef1", "current is where it was");
      assert.equal(m.ran.filter((c) => c.includes("restart")).length, restarts, "nothing restarted");
    };
    // Read while the coordinator still has it open, in WAL mode.
    await refused(/^maison-0\.8\.0-1111111 can't use this machine's database: it is schema 23, and maison-0\.8\.0-1111111 knows up to 22\. There is no copy of the database from before the upgrade, so stay on this version\.$/);
    db.close();
    fs.writeFileSync(`${dbFile}.v22.bak`, "");
    await refused(/knows up to 22\. The copy taken before the upgrade is .*maison\.db\.v22\.bak, from \d{4}-\d\d-\d\d \d\d:\d\d: to go back with it, stop the coordinator, put that file in place of maison\.db \(what happened since is lost\) and run this again\.$/);
    // Back on schema 22 (the copy put in place), a config file 0.8.0 can't read stops it next.
    const again = new DatabaseSync(dbFile);
    again.exec("PRAGMA user_version = 22");
    again.close();
    fs.writeFileSync(path.join(m.data, "config", "worker.json"), JSON.stringify({ schemaVersion: 2, workerId: "w-upd" }));
    await refused(/^maison-0\.8\.0-1111111 can't read this machine's worker\.json: it is schemaVersion 2, and maison-0\.8\.0-1111111 reads up to 1\. Stay on this version\.$/);
    // A release that says what it knows: going back to one that knows 23 is fine.
    const mf = path.join(m.tree, "manifest.json");
    const man = JSON.parse(fs.readFileSync(mf, "utf8"));
    fs.writeFileSync(mf, JSON.stringify({ ...man, schemas: { database: 23, "worker-config": 2 } }));
    const r = await update({ rollback: true, data: m.data, tree: newTree, pollSec: 0.05 }, m.io, back);
    assert.equal(r.to, "maison-0.8.0-1111111");
  } finally {
    await co.close();
    rmQuiet(m.root);
  }
});

test("maison update goes back when the worker doesn't come up on the new commit, and refuses a damaged release", async () => {
  const co = await startCoordinator();
  await uploaded(co, "0.9.0", "abcdef1234");
  const m = machine(co, { reports: () => "1111111" });
  const previous = path.join(m.base, ".previous");
  fs.writeFileSync(previous, "maison-0.7.0-0000000\n");
  try {
    await assert.rejects(update({ ref: "0.9.0", data: m.data, tree: m.tree, timeoutSec: 0.3, pollSec: 0.05 }, m.io, m.client), (e) => {
      assert.match(e.message, /ROLLED BACK to maison-0\.8\.0-1111111: the worker didn't come up on abcdef1 within 0\.3 s \(w-upd is online on 1111111\)/);
      assert.equal(e.code, 1, "it ran, failed and went back: 1");
      return true;
    });
    assert.equal(linked(m.base), "maison-0.8.0-1111111");
    assert.equal(m.ran.filter((c) => c.includes("restart")).length, 2, "restarted on the new one, then on the old one again");
    assert.equal(fs.readFileSync(previous, "utf8"), "maison-0.7.0-0000000\n", "going back doesn't mean the version that just failed");

    // A file of the unpacked tree changed: refused before anything moves.
    const bad = path.join(m.base, "maison-0.9.0-abcdef1", "lib", "worker.mjs");
    fs.appendFileSync(bad, "changed\n");
    await assert.rejects(update({ ref: "0.9.0", data: m.data, tree: m.tree, pollSec: 0.05 }, m.io, m.client), /is there but damaged \(lib\/worker\.mjs doesn't match the manifest/);
    assert.equal(linked(m.base), "maison-0.8.0-1111111");
  } finally {
    await co.close();
    rmQuiet(m.root);
  }
});

test("maison update refuses a tree without the current link, and a service that doesn't run through it", async () => {
  const co = await startCoordinator();
  const m = machine(co, { reports: () => "x" });
  try {
    (process.platform === "win32" ? fs.rmdirSync : fs.rmSync)(path.join(m.base, "current")); // a junction is removed as a folder
    await assert.rejects(update({ data: m.data, tree: m.tree }, m.io, m.client), /isn't behind a current link.*Run maison setup service once/);
    await assert.rejects(update({ data: m.data, tree: m.tree }, m.io, m.client), (e) => (assert.equal(e.code, 2, "a refusal changes nothing: 2"), true));
    await assert.rejects(update({ ref: "nope", data: m.data, tree: m.tree }, m.io, m.client), (e) => (assert.equal(e.code, 2), true));
    pointCurrent(m.base, m.tree);
    fs.writeFileSync(path.join(m.home, ".config", "systemd", "user", "maison-worker.service"), `ExecStart="/usr/bin/node" "${path.join(m.tree, "lib", "worker.mjs")}" run\n`);
    await assert.rejects(update({ data: m.data, tree: m.tree }, m.io, m.client), /the worker service runs another Maison, not .*current\. Run maison setup service --role worker once/);
    assert.deepEqual(layoutOf(undefined), { kind: "checkout" });
  } finally {
    await co.close();
    rmQuiet(m.root);
  }
});

test("a package's folder is known on every system: only then can the dashboard update what an installer installed", () => {
  for (const dir of ["/opt/maison", "/Library/Maison", "C:\\Program Files\\Maison", "d:\\program files\\Maison"]) assert.equal(fromPackage(dir), true, dir);
  for (const dir of ["/opt/maison-0.2.0", "/home/jo/.local/opt/maison/maison-0.2.0", "C:\\Users\\jo\\AppData\\Local\\Programs\\Maison\\maison-0.2.0"]) assert.equal(fromPackage(dir), false, dir);
});

test("ensureCurrent makes the link for an unpacked release, and leaves other folders alone", () => {
  const root = tmpDir("bm-cur-");
  try {
    const t = makeTree(root, "0.2.0", "abc1234");
    assert.equal(ensureCurrent(t), path.join(root, "current"));
    assert.equal(linked(root), "maison-0.2.0");
    assert.equal(layoutOf(t).current, path.join(root, "current"));
    const other = path.join(root, "x", "elsewhere");
    fs.mkdirSync(other, { recursive: true });
    assert.equal(ensureCurrent(other), undefined, "not a release folder: no link");
  } finally {
    rmQuiet(root);
  }
});

test("maison update exits 2 for what it can't do, with the command that can, and changes nothing (the real CLI)", () => {
  // From a checkout: refused before anything is read from a coordinator. --check and --rollback the same.
  for (const extra of [[], ["--check"], ["--rollback"], ["--json"]]) {
    const r = spawnSync(process.execPath, [path.join(ROOT, "packages", "cli", "dist", "index.js"), "update", ...extra], { encoding: "utf8", env: { ...process.env, MAISON_URL: "" } });
    assert.equal(r.status, 2, `update ${extra.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout + r.stderr, /git checkout: update it with git, as docs\/checkout\.md in it says/);
  }
});

test("maison update takes its subcommands and a release alike; maison releases is gone", () => {
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, "packages", "cli", "dist", "index.js"), ...args], { encoding: "utf8", env: { ...process.env, MAISON_URL: "" } });
  assert.match(cli("update", "list", "--help").stdout, /^\s*maison update list \[--json\]/m);
  assert.match(cli("update", "--help").stdout, /maison update list\|upload\|rm/);
  // A release name is still the release, not an unknown subcommand.
  assert.match(cli("update", "v0.3.0").stdout + cli("update", "v0.3.0").stderr, /git checkout: update it with git, as docs\/checkout\.md in it says/);
  const gone = cli("releases", "list");
  assert.equal(gone.status, 2);
  assert.match(gone.stderr, /releases isn't a command/);
});

test("maison update rm of an unknown release: exit 2, the coordinator's sentence with its full stop", async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-relrm-");
  try {
    const r = await new Promise((res) => {
      const p = spawn(process.execPath, [path.join(ROOT, "packages", "cli", "dist", "index.js"), "update", "rm", "0.0.1", "--yes"], { env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home } });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("close", (status) => res({ status, out }));
    });
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /no release 0\.0\.1\. Run maison update list to see them\.\n/);
  } finally {
    await co.close();
    rmQuiet(home);
  }
});

for (const platform of ["linux", "darwin"]) test(`maison update going back puts the older database back while the coordinator is stopped, and says where the newer one, with its jobs, is kept: ${platform}`, { skip: platform === "darwin" && process.platform === "win32" && "no user ids there" }, async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const co = await startCoordinator();
  await uploaded(co, "0.9.0", "abcdef1234");
  const m = machine(co, { reports: () => "1111111" }); // the worker never comes up on the new version
  m.io.probe.platform = platform;
  for (const role of ["coordinator", "worker"]) {
    const unit = path.join(m.home, ...(platform === "linux" ? [".config", "systemd", "user", `maison-${role}.service`] : ["Library", "LaunchAgents", `io.github.archrival2.maison.${role}.plist`]));
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, `ExecStart="/usr/bin/node" "${path.join(m.base, "current", "lib", `${role}.mjs`)}" run\n`);
  }
  fs.writeFileSync(path.join(m.data, "config", "coordinator.json"), JSON.stringify({ port: 1 }));
  const file = path.join(m.data, "db", "maison.db");
  fs.mkdirSync(path.dirname(file));
  const sql = (f, q) => {
    const db = new DatabaseSync(f);
    try {
      return /^select/.test(q) ? db.prepare(q).all().map((r) => r.id) : db.exec(q);
    } finally {
      db.close();
    }
  };
  sql(file, "create table jobs (id text); insert into jobs values ('before'); pragma user_version = 22");
  const { run } = m.io;
  // The new coordinator starts, upgrades the database and records a job. It has the file open for as long as it runs.
  let open, stopping = 0;
  m.io.run = (cmd, args) => {
    if (args.join().includes("coordinator")) {
      if (args.some((a) => a === "restart" || a === "kickstart") && !fs.existsSync(`${file}.v22.bak`)) {
        fs.copyFileSync(file, `${file}.v22.bak`);
        sql(file, "insert into jobs values ('since'); pragma user_version = 23");
        open = new DatabaseSync(file);
      }
      if (args.includes("stop")) open = void open.close();
      if (args.includes("bootout")) stopping = 2;
      if (args.includes("print") && stopping && !--stopping) open = void open.close(); // launchd doesn't wait for its end
      else if (args.includes("print") && !open) return { status: 113, stdout: "", stderr: "" };
    }
    return run(cmd, args);
  };
  const rename = fs.renameSync;
  let fail = true;
  t.mock.method(fs, "renameSync", (a, b) => {
    if (a.startsWith(file)) assert.ok(!open, "the database isn't moved while the coordinator has it open");
    if (fail && a === `${file}.back`) throw new Error("no space left");
    return rename(a, b);
  });
  const { get } = m.client;
  const client = { ...m.client, get: async (p) => (p === "/healthz" ? { status: 200, body: Buffer.from(JSON.stringify({ ok: true, commit: "abcdef1234", version: "0.9.0" })) } : get(p)) };
  const words = [];
  m.io.say = (x) => words.push(x);
  try {
    // It can't be swapped: the newer one stays in its place, whole, and the coordinator is started all the same.
    await assert.rejects(update({ ref: "0.9.0", data: m.data, tree: m.tree, timeoutSec: 0.3, pollSec: 0.05 }, m.io, client), /ROLLED BACK to maison-0\.8\.0-1111111/);
    assert.match(words.join("\n"), /restarting the coordinator after going back failed too: the other version of the database couldn't be put in place: no space left/);
    assert.deepEqual(sql(file, "select id from jobs"), ["before", "since"]);
    assert.match(m.ran.filter((c) => c.includes("coordinator") && !/is-active|print/.test(c)).at(-1), /systemctl --user start|launchctl bootstrap/);
    sql(file, "delete from jobs where id = 'since'; pragma user_version = 22");
    fs.rmSync(`${file}.v22.bak`);
    open?.close();
    fail = false;
    let said = "";
    await assert.rejects(update({ ref: "0.9.0", data: m.data, tree: m.tree, timeoutSec: 0.3, pollSec: 0.05 }, m.io, client), (e) => ((said = e.message), true));
    assert.match(said, /^ROLLED BACK to maison-0\.8\.0-1111111: the worker/);
    const aside = said.match(/jobs recorded since are only in (.+)$/)?.[1];
    assert.ok(aside?.startsWith(`${file}.rolled-back-`), said);
    assert.deepEqual(sql(file, "select id from jobs"), ["before"]);
    assert.deepEqual(sql(aside, "select id from jobs"), ["before", "since"]);
  } finally {
    await co.close();
    rmQuiet(m.root);
  }
});

test("a roll back that fails gets the newer database, with its jobs, back too; a macOS agent that isn't loaded is loaded", { skip: process.platform === "win32" && "no user ids there" }, async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const co = await startCoordinator();
  await uploaded(co, "0.9.0", "abcdef1234");
  const m = machine(co, { reports: () => "abcdef1" }); // the worker stays on the newer version
  m.io.probe.platform = "darwin";
  for (const role of ["coordinator", "worker"]) {
    const unit = path.join(m.home, "Library", "LaunchAgents", `io.github.archrival2.maison.${role}.plist`);
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, path.join(m.base, "current", "lib", `${role}.mjs`));
  }
  const file = path.join(m.data, "db", "maison.db");
  const make = (f, job, v) => {
    const db = new DatabaseSync(f);
    db.exec(`create table jobs (id text); insert into jobs values ('${job}'); pragma user_version = ${v}`);
    db.close();
  };
  const jobs = (f) => {
    const db = new DatabaseSync(f);
    const r = db.prepare("select id from jobs").all().map((x) => x.id);
    db.close();
    return r;
  };
  fs.mkdirSync(path.dirname(file));
  const { run } = m.io;
  let kick = 0;
  m.io.run = (cmd, args) => {
    if (args.includes("print")) return { status: 113, stdout: "", stderr: "" };
    if (args.includes("kickstart") && args.join().includes("worker") && kick++) return { status: 113, stdout: "", stderr: "Could not find service" };
    return run(cmd, args);
  };
  const client = (commit) => ({ ...m.client, get: async (p) => (p === "/healthz" ? { status: 200, body: Buffer.from(JSON.stringify({ ok: true, commit })) } : m.client.get(p)) });
  try {
    fs.writeFileSync(path.join(m.data, "config", "coordinator.json"), JSON.stringify({ port: 1 }));
    await update({ ref: "0.9.0", data: m.data, tree: m.tree, pollSec: 0.05 }, m.io, client("abcdef1234"));
    make(file, "since", 23);
    make(`${file}.v22.bak`, "before", 22);
    let said = "";
    // By hand, without --data: the folder that setup was given.
    fs.mkdirSync(path.join(m.root, ".config", "maison"), { recursive: true });
    fs.writeFileSync(path.join(m.root, ".config", "maison", "cli.json"), JSON.stringify({ data: m.data }));
    Object.assign(m.io, { cliHome: m.root, env: {} });
    await assert.rejects(update({ rollback: true, restoreDatabase: true, tree: path.join(m.base, "maison-0.9.0-abcdef1"), timeoutSec: 0.3, pollSec: 0.05 }, m.io, client("1111111aaa")), (e) => ((said = e.message), true));
    assert.match(said, /^ROLLED BACK to maison-0\.9\.0-abcdef1: the worker.*The job database is the newer one again; jobs recorded in between are only in /);
    assert.deepEqual(jobs(file), ["since"]);
    assert.deepEqual(jobs(said.match(/only in (.+)$/)[1]), ["before"]);
    assert.match(m.ran.at(-1), /launchctl bootstrap .*maison\.worker\.plist/);
  } finally {
    await co.close();
    rmQuiet(m.root);
  }
});
