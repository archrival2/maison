// Files that a power cut (or a full disk) left empty or half written are noticed, and got or made again: input files on
// both sides, git's refs, the CLI's caches. A backup isn't stopped by what a push leaves for a moment.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AssetStore } from "../../packages/coordinator/dist/assets.js";
import { restoreInto, writeBackup } from "../../packages/coordinator/dist/backup.js";
import { RepoStore } from "../../packages/coordinator/dist/store.js";
import { AssetCache } from "../../packages/worker/dist/assets.js";
import { cliPush, git, makeRepo, rmQuiet, sleep, startCoordinator, tmpDir, waitFor } from "../helpers.mjs";

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
async function* of(b) {
  yield b;
}

test("an input file that is empty after a power cut is sent again, and a cut list of files is written again", async () => {
  const dir = tmpDir("bm-cut-");
  try {
    const body = Buffer.from("a scene");
    const [h, none] = [sha(body), sha("")];
    let s = new AssetStore(dir);
    await s.put(h, of(body), body.length);
    await s.put(none, of(Buffer.alloc(0)), 0);
    const files = [{ path: "a.blend", sha256: h, size: body.length, mode: 0o644 }, { path: "empty", sha256: none, size: 0, mode: 0o644 }];
    const { id } = s.putManifest(files);
    fs.writeFileSync(s.blobPath(h), "");
    fs.writeFileSync(path.join(s.manifests, `${id}.json`), '[{"path":"a.bl');
    s = new AssetStore(dir);
    assert.deepEqual(s.missing([h, none]), [h], "a file that is meant to be empty is fine");
    assert.deepEqual(s.putManifest(files).missing, [h]);
    await s.put(h, of(body), body.length);
    assert.equal(fs.readFileSync(s.blobPath(h), "utf8"), "a scene");
    assert.equal(s.putManifest(files).id, id);
    assert.equal(s.manifest(id).length, 2);
  } finally {
    rmQuiet(dir);
  }
});

test("a worker fetches an empty input file again, and lays the folder out again", async () => {
  const dir = tmpDir("bm-cut-");
  try {
    const body = Buffer.from("a scene");
    const files = [{ path: "in/a.blend", sha256: sha(body), size: body.length, mode: 0o644 }];
    const id = sha(JSON.stringify(files));
    let fetched = 0;
    const api = async (p) => (p.includes("/manifests/") ? Response.json({ files }) : (fetched++, new Response(body)));
    const { dir: at } = await new AssetCache(dir).prepare(id, api);
    const cache = new AssetCache(dir);
    assert.equal((await cache.prepare(id, api)).dir, at);
    assert.equal(fetched, 1);
    for (const f of [path.join(at, "in", "a.blend"), path.join(cache.blobs, files[0].sha256)]) fs.writeFileSync(f, "");
    await new AssetCache(dir).prepare(id, api);
    assert.equal(fetched, 2);
    assert.equal(fs.readFileSync(path.join(at, "in", "a.blend"), "utf8"), "a scene");
  } finally {
    rmQuiet(dir);
  }
});

test("git refs that are empty after a power cut stop no push and no job", async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "a.txt": "1\n" });
  const dir = tmpDir("bm-cut-");
  const commit = (n) => (fs.writeFileSync(path.join(repo.dir, "a.txt"), `${n}\n`), repo.git("commit", "-qam", `c${n}`), cliPush(co.url, repo.dir));
  const cut = (bare, head) => {
    fs.writeFileSync(path.join(bare, "refs", "maison", "h", head), "");
    for (const f of ["packed-refs.lock", "packed-refs.new"]) fs.writeFileSync(path.join(bare, f), ""), fs.utimesSync(path.join(bare, f), 1, 1);
    fs.writeFileSync(path.join(bare, "HEAD"), "");
  };
  try {
    const one = await cliPush(co.url, repo.dir);
    // A module of its own each time: a worker that has just started.
    let n = 0;
    const job = async (p) => (await import(`../../packages/worker/dist/git.js?start=${n++}`)).ensureSource(path.join(dir, "repos"), p.repoName, { kind: "bundle", bundleId: p.bundleId, headSha: p.headSha }, { baseUrl: co.url }, () => {});
    const { bare } = await job(one);
    const two = await commit(2);
    cut(bare, one.headSha);
    assert.equal((await job(two)).sha, two.headSha);
    // The coordinator's: the head is still known after its next start, and the next push is a small one again.
    const store = co.c.store.dir(two.repoName);
    cut(store, two.headSha);
    await new RepoStore(co.c.store.root).migrateLegacyRefs();
    assert.equal(git(store, "rev-parse", RepoStore.headRef(two.headSha)), two.headSha);
    assert.ok(!fs.existsSync(path.join(store, "packed-refs.lock")));
    const three = await commit(3);
    assert.ok(three.deltaOf, "against what it had");
    assert.equal((await job(three)).sha, three.headSha);
  } finally {
    await co.close();
    rmQuiet(repo.dir);
    rmQuiet(dir);
  }
});

test("a commit fetched from another server just before the power cut is fetched again", async () => {
  const remote = makeRepo({ "a.txt": "1\n" });
  const dir = tmpDir("bm-cut-");
  const commit = (n) => (fs.writeFileSync(path.join(remote.dir, "a.txt"), `${n}\n`), remote.git("commit", "-qam", `c${n}`), remote.head());
  // What such a small fetch wrote: a file for each object.
  const cut = (bare) => {
    const loose = fs.readdirSync(path.join(bare, "objects"), { recursive: true }).map(String).filter((f) => /^[0-9a-f]{2}[\\/][0-9a-f]+$/.test(f));
    assert.ok(loose.length);
    for (const f of loose) fs.rmSync(path.join(bare, "objects", f), { force: true }), fs.writeFileSync(path.join(bare, "objects", f), "");
  };
  try {
    let store = new RepoStore(path.join(dir, "store"));
    await store.fetchRemote("r", remote.dir, "main");
    // One repository that can't be read stops neither the start nor the others.
    fs.mkdirSync(path.join(store.dir("a"), "HEAD"), { recursive: true });
    cut(store.dir("r"));
    store = new RepoStore(store.root);
    await store.migrateLegacyRefs();
    const two = commit(2);
    assert.equal(await store.fetchRemote("r", remote.dir, "main"), two);
    git(store.dir("r"), "rev-list", "--objects", two);
    // A worker, with a workspace of the lost commit.
    let n = 0;
    const start = () => import(`../../packages/worker/dist/git.js?cut=${n++}`);
    const job = (m) => m.ensureSource(path.join(dir, "repos"), "r", { kind: "git", url: remote.dir, ref: "main" }, { baseUrl: "" }, () => {});
    let m = await start();
    const { bare, sha: was } = await job(m);
    await m.addWorktree(bare, path.join(dir, "ws"), was);
    cut(bare);
    m = await start();
    const three = commit(3);
    assert.equal((await job(m)).sha, three);
    await m.addWorktree(bare, path.join(dir, "ws2"), three);
  } finally {
    rmQuiet(remote.dir);
    rmQuiet(dir);
  }
});

test("a backup leaves out what git and uploads have for a moment only", async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "a.txt": "1\n" });
  const dir = tmpDir("bm-cut-");
  try {
    const p = await cliPush(co.url, repo.dir);
    const store = path.join(co.home, "coordinator", "repos", `${p.repoName}.git`);
    fs.cpSync(co.c.store.dir(p.repoName), store, { recursive: true });
    const passing = [path.join(co.home, "bundles", ".upload-1"), path.join(store, "objects", "pack", "tmp_pack_1"), path.join(store, "packed-refs.lock"), path.join(store, "objects", "tmp_objdir-incoming-1", "x")];
    for (const f of passing) fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, "x");
    // A repository's own name is no reason to leave it out.
    fs.cpSync(store, path.join(path.dirname(store), "tmp_x.git"), { recursive: true });
    const out = path.join(dir, "b.mbak");
    await writeBackup({ home: co.home, out, passphrase: "correct horse battery", N: 1 << 12 });
    const home = path.join(dir, "home");
    fs.mkdirSync(home);
    await restoreInto(out, "correct horse battery", home);
    const back = fs.readdirSync(home, { recursive: true }).map(String);
    assert.deepEqual(back.filter((f) => /upload-1|tmp_pack|incoming|\.lock$/.test(f)), []);
    for (const name of [p.repoName, "tmp_x"]) assert.equal(git(path.join(home, "coordinator", "repos", `${name}.git`), "rev-parse", RepoStore.headRef(p.headSha)), p.headSha);
  } finally {
    await co.close();
    rmQuiet(repo.dir);
    rmQuiet(dir);
  }
});

test("the nightly backup waits for the repositories' clean-up", async () => {
  const co = await startCoordinator();
  const to = tmpDir("bm-cut-");
  const call = async (method, body) => (await fetch(`${co.url}/api/backups`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })).json();
  try {
    let done;
    co.c.store.repos = () => ["x"];
    co.c.store.gc = () => new Promise((r) => (done = () => r({ removed: 0 })));
    const gc = co.c.gcBundles();
    await waitFor(() => done);
    await call("PUT", { folder: to, passphrase: "correct horse battery" });
    await sleep(700);
    assert.ok((await call("GET")).runningSince);
    assert.deepEqual(fs.readdirSync(to), [], "not begun");
    done();
    await gc;
    assert.equal((await waitFor(async () => (await call("GET")).last, { timeoutMs: 30_000, what: "the backup" })).ok, true);
  } finally {
    await co.close();
    rmQuiet(to);
  }
});

test("a half-written list of hashes, or of addresses, is made again", async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-cut-");
  const dir = path.join(home, "scene");
  const config = path.join(home, "config");
  try {
    for (const d of [dir, config]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(dir, "a.txt"), "x");
    for (const f of ["asset-hashes.json", "resolved-hosts.json"]) fs.writeFileSync(path.join(config, f), '{"a');
    const from = (p) => JSON.stringify(new URL(`../../packages/${p}`, import.meta.url).href);
    const code = `const { sendAssets } = await import(${from("cli/dist/plugin.js")}); await sendAssets(${JSON.stringify(dir)}, []);
      const { resolveCoordinatorUrl } = await import(${from("shared/dist/index.js")});
      console.log(await resolveCoordinatorUrl("http://pool.local:1", undefined, { lookup: async () => "10.0.0.7" }), await resolveCoordinatorUrl("http://pool.local:1", undefined, { lookup: () => Promise.reject(new Error("no")), discover: async () => undefined }));`;
    const p = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, HOME: home, USERPROFILE: home, MAISON_HOME: home, MAISON_URL: co.url } });
    let out = "";
    for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (out += d));
    assert.equal(await new Promise((r) => p.on("close", r)), 0, out);
    assert.match(out, /http:\/\/10\.0\.0\.7:1 http:\/\/10\.0\.0\.7:1/);
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(config, "asset-hashes.json"), "utf8"))).length, 1);
  } finally {
    await co.close();
    rmQuiet(home);
  }
});
