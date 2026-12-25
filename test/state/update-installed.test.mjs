// One-step updates with real, built releases: a pool with its worker on one computer and a second machine, both
// installed as a package would (a folder nobody writes to), updated from the dashboard's button. Only systemd is a
// stand-in (test/fake-systemd.mjs). A version whose worker can't start has to go back by itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { freePort, rmQuiet, ROOT, tmpDir, waitFor } from "../helpers.mjs";
import { FakeSystemd } from "../fake-systemd.mjs";

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const node = (args, o = {}) => {
  const r = spawnSync(process.execPath, args, { encoding: "utf8", ...o });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout;
};

/** Another build of `from` in `dir`: its commit, when it was built, and what else is different. */
function variant(from, dir, commit, builtAt, change = () => {}) {
  const m = JSON.parse(fs.readFileSync(path.join(from, "manifest.json"), "utf8")), top = path.join(dir, path.basename(from));
  fs.cpSync(from, top, { recursive: true });
  for (const p of fs.readdirSync(path.join(top, "lib/programs"))) {
    const f = path.join(top, "lib/programs", p);
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replaceAll(JSON.stringify(m.commit), JSON.stringify(commit)).replaceAll(`(${m.commit.slice(0, 12)})`, `(${commit})`));
  }
  change(top);
  for (const f of Object.keys(m.files)) m.files[f] = sha(fs.readFileSync(path.join(top, f)));
  fs.writeFileSync(path.join(top, "manifest.json"), JSON.stringify({ ...m, commit, builtAt }));
  const r = spawnSync("tar", ["-czf", path.join(dir, `${path.basename(from)}.tar.gz`), "-C", dir, path.basename(from)]);
  assert.equal(r.status, 0);
  node([path.join(ROOT, "scripts/release/index.mjs"), dir]);
  return { dir, id: `${m.version}-${commit.slice(0, 7)}`, commit };
}

test("installed machines update from the dashboard, go back by themselves, and go back when asked", { skip: process.platform !== "linux" && "systemd's stand-in is for Linux", timeout: 170_000 }, async () => {
  const dir = tmpDir("bm-installed-"), port = await freePort(), url = `http://127.0.0.1:${port}`;
  const boxes = [];
  /** A computer: its own home, data and package folder, and systemd. */
  const box = (name, release) => {
    const d = path.join(dir, name), root = path.join(d, "opt"), data = path.join(d, "data"), versions = path.join(d, "versions");
    fs.cpSync(release, root, { recursive: true });
    fs.mkdirSync(path.join(data, "config"), { recursive: true });
    // Which folder is a package's: on a real computer /opt/maison is known.
    fs.mkdirSync(versions);
    fs.writeFileSync(path.join(versions, ".package"), JSON.stringify({ root, builtAt: JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")).builtAt }));
    const env = { MAISON_HOME: data, MAISON_VERSIONS: versions, MAISON_FAKE_BENCH: "1000", MAISON_GPU_BENCH: "0", MAISON_NVIDIA_SMI: path.join(d, "none"), MAISON_GPU_LOAD: "nvidia", MAISON_PODMAN: path.join(d, "none") };
    const s = new FakeSystemd(d);
    const b = { name, root, data, versions, env, s, start: (role) => (s.unit(`maison-${role}`, path.join(root, "lib", `${role}.mjs`), { ...env, MAISON_LOG_FILE: path.join(data, "logs", `${role}.log`) }), s.systemctl("start", `maison-${role}`)), cli: (...a) => node([path.join(root, "lib/maison.mjs"), ...a], { env: { ...env, HOME: s.home, PATH: s.path } }) };
    fs.mkdirSync(path.join(data, "logs"), { recursive: true });
    fs.writeFileSync(path.join(data, "config/worker.json"), JSON.stringify({ workerId: name, coordinatorUrl: url, labels: [], maxConcurrentJobs: 1, minDiskFreeMB: 0, findTools: false, backOff: { thresholdPct: 100 } }));
    boxes.push(b);
    return b;
  };
  const api = async (body) => {
    const r = await fetch(`${url}/api/updates`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
    const v = await r.json();
    assert.ok(r.ok, v.error);
    return v;
  };
  const until = (phase) => waitFor(async () => { const v = await api().catch(() => undefined); return v?.phase === phase && v; }, { what: phase, timeoutMs: 60_000, everyMs: 200 });
  const upload = async (r) => { for (const f of ["release.json", ...fs.readdirSync(r.dir).filter((x) => x.endsWith(".tar.gz"))]) { const a = await fetch(`${url}/api/releases/${r.id}/${f}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: fs.readFileSync(path.join(r.dir, f)) }); assert.ok(a.ok, await a.text()); } };
  const running = async () => Object.fromEntries((await (await fetch(`${url}/api/workers`)).json()).filter((w) => w.online).map((w) => [w.workerId, String(w.commit ?? w.version).slice(0, 7)]));
  try {
    node([path.join(ROOT, "scripts/release/build.mjs"), "--out", path.join(dir, "a")], { stdio: "pipe" });
    const a = fs.readdirSync(path.join(dir, "a")).find((f) => fs.existsSync(path.join(dir, "a", f, "manifest.json"))), first = path.join(dir, "a", a);
    const oldCommit = JSON.parse(fs.readFileSync(path.join(first, "manifest.json"), "utf8")).commit.slice(0, 7);
    const later = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
    const bad = variant(first, path.join(dir, "bad"), "baadbaad00", later(1), (top) => fs.writeFileSync(path.join(top, "lib/programs/worker.mjs"), 'throw new Error("a missing part");\n'));
    const good = variant(first, path.join(dir, "good"), "c0ffee1234", later(2), (top) => fs.appendFileSync(path.join(top, "share/gnome-shell/maison-indicator@maison/extension.js"), "\n// the new one\n"));

    const hub = box("hub", first), desk = box("desk", first);
    hub.cli("coordinator", "init", "--port", String(port));
    const cfg = path.join(hub.data, "config/coordinator.json");
    fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, "utf8")), host: "127.0.0.1", publicUrl: url, mdns: false, requireAuth: false, plainHttp: true }));
    hub.start("coordinator");
    await waitFor(() => fetch(`${url}/healthz`).then((r) => r.ok, () => false), { what: "the pool", timeoutMs: 30_000 });
    hub.start("worker");
    // The desk's user has the indicator on, with a copy of its own of an old one.
    const files = path.join(desk.s.home, ".local/share"), extension = path.join(files, "gnome-shell/extensions/maison-indicator@maison/extension.js");
    for (const f of [extension, path.join(desk.s.home, ".config/maison-indicator/connection.json")]) fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, "{}");
    const indicator = () => fs.existsSync(extension) && fs.readFileSync(extension, "utf8");
    desk.start("worker");
    await waitFor(async () => Object.keys(await running()).length === 2, { what: "both workers", timeoutMs: 30_000 });

    // A version whose worker can't start: the pool's computer comes back on the old one, and the other isn't touched.
    await upload(bad);
    assert.equal((await api({ do: "start" })).phase, "running");
    const f = await until("failed");
    assert.equal(f.failed.machine, "hub", JSON.stringify(f));
    assert.equal(f.failed.reason, "Maison's worker didn't start.");
    assert.equal(f.failed.line, "Error: a missing part");
    await waitFor(async () => (await running()).hub === oldCommit, { what: "the version before", timeoutMs: 30_000 });
    assert.equal((await (await fetch(`${url}/healthz`)).json()).commit.slice(0, 7), oldCommit);

    // The next one is fine: both get it, and so does the command.
    await upload(good);
    await api({ do: "start" });
    const done = await until("done");
    assert.deepEqual(done.machines.map((m) => [m.id, m.step]), [["hub", "done"], ["desk", "done"]]);
    assert.deepEqual(await running(), { hub: "c0ffee1", desk: "c0ffee1" });
    assert.match(desk.cli("worker", "--version"), /c0ffee1234/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(desk.root, "manifest.json"), "utf8")).commit.slice(0, 7), oldCommit, "the package's own folder is as it was");
    assert.ok(done.canGoBack);
    await waitFor(() => /the new one/.test(indicator()), { what: "the new indicator" });

    await api({ do: "back" });
    await until("ready");
    assert.deepEqual(await running(), { hub: oldCommit, desk: oldCommit });
    assert.doesNotMatch(String(indicator()), /the new one/);

    // A new package wins over the versions beside it.
    desk.cli("update", good.id, "--data", desk.data);
    assert.match(desk.cli("worker", "--version"), /c0ffee1234/);
    const m = path.join(desk.root, "manifest.json");
    fs.writeFileSync(m, JSON.stringify({ ...JSON.parse(fs.readFileSync(m, "utf8")), builtAt: later(3) }));
    assert.doesNotMatch(desk.cli("worker", "--version"), /c0ffee1234/);
  } catch (e) {
    for (const b of boxes) for (const l of ["logs/update.log", "logs/coordinator.log", "logs/worker.log"]) try { console.error(`== ${b.name} ${l}\n${fs.readFileSync(path.join(b.data, l), "utf8").slice(-2500)}`); } catch {}
    for (const b of boxes) console.error(`== ${b.name} journal\n${b.s.journal("maison-worker").slice(-800)}`);
    throw e;
  } finally {
    for (const b of boxes) b.s.stopAll();
    rmQuiet(dir);
  }
});
