// Screenshots of a desktop program on several machines, through each machine's per-user helper (as the
// signed-in user), compared like the web pages. A machine has the "desktop" tool only while its helper is connected,
// has screenshots turned on and its self-test passed; machines without one never get a piece, and one named says why.
// The desktop is a stand-in (test/fixtures/fake-desktop): no window is shown and no screen is read.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, running, runCli } from "../helpers.mjs";
import { decodePng } from "../../packages/worker/dist/imgdiff.js";
import { parseShotArgs, pickProgram, runtimeId } from "../../packages/worker/dist/helpertool.js";

const HELPER = path.join(ROOT, "packages/worker/dist/helper/index.js");
const FAKE = path.join(ROOT, "test/fixtures/fake-desktop");

function cli(url, home, cwd, ...args) {
  // A stuck piece fails readably within --wait, not by the test's own timeout (track A saw one 300 s hang).
  if (/^screenshot/.test(args[0] ?? "") && !args.includes("--wait")) args = [...args, "--wait", "90"];
  return runCli(args, { url, home, cwd });
}

/** A helper for `machine`, started and stopped by the test, with the fake desktop. */
// The test coordinator asks no one for a key: programs sent with a job run only with allowWithoutAuth.
function startHelper(url, machine, { screenshots = { enabled: true, sent: true, allowWithoutAuth: true }, env = {}, leftover } = {}) {
  const home = tmpDir("bm-shelper-");
  if (leftover) fs.mkdirSync(path.join(home, "shots", leftover), { recursive: true });
  fs.writeFileSync(path.join(home, "helper.json"), JSON.stringify({ schemaVersion: 1, machine, helperId: `${machine}-me`, features: { screenshots } }));
  const e = { ...process.env, MAISON_HELPER_HOME: home, MAISON_HOME: path.join(home, "no-worker"), MAISON_URL: url, MAISON_HELPER_CAPTURE: path.join(FAKE, "capture.mjs"), FAKE_DESKTOP_DIR: path.join(home, "desktop"), FAKE_DESKTOP_ID: machine, ...env };
  delete e.NODE_TEST_CONTEXT;
  const p = spawn(process.execPath, [HELPER, "serve"], { env: e, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return {
    home,
    log: () => out,
    async stop() {
      if (running(p)) {
        p.kill("SIGTERM");
        await new Promise((r) => p.once("exit", r));
      }
      rmQuiet(home);
    },
  };
}

test("helper tools: the plugin's command is read, and each machine starts its own platform's build", () => {
  assert.deepEqual(parseShotArgs(["--out", "o/x.png", "--program", "app", "--settle", "500", "--", "a b"]), { out: "o/x.png", program: "app", settleMs: 500, args: ["a b"] });
  assert.match(parseShotArgs(["--program", "app"]).why, /needs --out FILE and --program PATH/);
  assert.match(parseShotArgs(["--out", "x", "--program", "a", "--what", "1"]).why, /"--what"/);
  assert.equal(runtimeId("win32", "x64"), "win-x64");
  assert.equal(runtimeId("darwin", "arm64"), "osx-arm64");
  const d = tmpDir("bm-rid-");
  try {
    for (const f of ["win-x64/Sample.exe", "osx-arm64/Sample", "Sample"]) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      fs.writeFileSync(path.join(d, f), "");
    }
    assert.equal(pickProgram(d, "Sample", "win32", "x64"), "win-x64/Sample.exe");
    assert.equal(pickProgram(d, "Sample", "darwin", "arm64"), "osx-arm64/Sample");
    assert.equal(pickProgram(d, "Sample", "linux", "x64"), "Sample", "no folder of its own: the shared one");
    assert.match(pickProgram(d, "Other", "linux", "x64").why, /none of linux-x64\/Other, Other is among the files sent/);
    assert.match(pickProgram(d, "../x", "linux", "x64").why, /leaves the files sent/);
    // A Mac app is a folder; its program is inside.
    const mac = (files, name) => pickProgram(files, name, "darwin", "arm64");
    const bundle = ["Game.app/Contents/Info.plist", "Game.app/Contents/MacOS/Game", "Game.app/Contents/MacOS/crash-handler"];
    for (const name of ["Game", "Game.app", "Game.app/Contents/MacOS/Game"]) assert.equal(mac(bundle, name), bundle[1], name);
    assert.equal(mac(["osx-arm64/My Game.app/Contents/MacOS/game-bin", ...bundle], "My Game"), "osx-arm64/My Game.app/Contents/MacOS/game-bin", "the only program there");
    assert.match(mac(["Game.app/Contents/MacOS/a", "Game.app/Contents/MacOS/b"], "Game").why, /among the files sent/);
    // Kept files have their folder's name: the one in it counts, two don't.
    assert.equal(pickProgram(["out/Game.exe", "out/readme.txt"], "Game", "win32", "x64"), "out/Game.exe");
    assert.equal(mac(bundle.map((f) => `out/${f}`), "Game"), `out/${bundle[1]}`);
    assert.match(pickProgram(["a/Game", "b/Game"], "Game", "linux", "x64").why, /Game is there more than once: a\/Game, b\/Game/);
  } finally {
    rmQuiet(d);
  }
});

test("desktop screenshots: through each machine's helper, compared; machines without a working helper never get one", { timeout: 240_000 }, async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-cli-");
  const app = tmpDir("bm-app-");
  const out = tmpDir("bm-shots-");
  fs.cpSync(path.join(FAKE, "app"), app, { recursive: true });
  // a, b: helpers that take screenshots; c: no helper; d: a helper whose desktop allows no pictures; e: one that
  // runs only programs inside its folders.
  // f: no desktop at all (a container, say). The others have one, whatever machine runs the tests.
  const workers = ["a", "b", "c", "d", "e", "f"].map((id) => startRealWorker(co.url, { workerId: id, maxJobs: 2, env: { MAISON_DESKTOP: id === "f" ? "no: a container" : "yes" }, config: { findTools: false } }));
  const helpers = [
    startHelper(co.url, "a"),
    startHelper(co.url, "b"),
    startHelper(co.url, "d", { env: { FAKE_DESKTOP_DENIED: "1" } }),
    startHelper(co.url, "e", { screenshots: { enabled: true, folders: [app] } }),
  ];
  try {
    await waitFor(() => ["a", "b", "c", "d", "e", "f"].every((id) => co.c.workers.get(id)?.status === "online"), { what: "6 workers online", timeoutMs: 60_000 });
    await waitFor(() => ["a", "b", "d", "e"].every((m) => co.c.helpers.find(m)?.features.find((f) => f.name === "screenshots")?.probe), { what: "helpers' self-tests", timeoutMs: 60_000 });
    const probe = (m) => co.c.helpers.find(m).features.find((f) => f.name === "screenshots").probe;
    assert.equal(probe("a").ok, true, JSON.stringify(probe("a")));
    assert.equal(probe("a").how, "test capture");
    assert.equal(probe("d").ok, false);
    assert.match(probe("d").detail, /not allowed to take pictures of the screen/);

    // Every machine that can, by default: a and b. The look differs on b (a yellow patch in its corner), so b fails
    // the comparison with a, the baseline (the first by name), and the job's output comes back all the same.
    let r = await cli(co.url, home, app, "screenshot-app", "app", "--inputs", app, "--out", out, "--settle", "10", "--wait", "200");
    const logs = () => helpers.map((h) => h.log().slice(-3000)).join("\n----\n");
    assert.equal(r.code, 1, r.out + r.err + logs());
    assert.match(r.out + r.err, /1 of 2 machines differ|differ/, r.out + r.err + logs());
    const cmp = JSON.parse(fs.readFileSync(path.join(out, "compare.json"), "utf8"));
    assert.deepEqual(cmp.machines, ["a", "b"], JSON.stringify(cmp));
    assert.deepEqual(cmp.comparisons[0].box, [0, 0, 20, 10], "b's own patch, found where it was drawn");
    const shot = decodePng(fs.readFileSync(path.join(out, "a", "app.png")));
    assert.deepEqual([shot.width, shot.height], [120, 80], "the program's own window: its look.json, read from the files sent");
    assert.ok(fs.existsSync(path.join(out, "diff", "b", "app.png")), "the difference drawn");
    const jobs = [...co.c.db.prepare("SELECT worker_id FROM jobs WHERE plugin_json LIKE '%screenshot-app%' AND shard_json IS NOT NULL").all()].map((x) => x.worker_id).sort();
    assert.deepEqual(jobs, ["a", "b"], "c (no helper), d (its self-test failed), e (only its own folders) and f (no desktop) got no piece");

    // Same look everywhere: passes.
    fs.writeFileSync(path.join(app, "look.json"), JSON.stringify({ width: 64, height: 48, color: [10, 120, 60] }));
    rmQuiet(out);
    r = await cli(co.url, home, app, "screenshot-app", "app", "--inputs", app, "--out", out, "--settle", "10", "--name", "same", "--wait", "200");
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(fs.existsSync(path.join(out, "b", "same.png")));

    // Named, each says why it can't.
    for (const [m, why] of [
      ["c", /c: no helper is running there \(not installed, or stopped\); on a machine with a desktop, open Maison, choose Extras and turn on pictures of your apps/],
      ["f", /f: no desktop \(a container\)/],
      ["d", /d: the helper on d can't take screenshots: not allowed to take pictures of the screen/],
      ["e", /e: the helper on e runs only programs inside its folders .*features\.screenshots\.sent/],
    ]) {
      r = await cli(co.url, home, app, "screenshot-app", "app", "--inputs", app, "--machines", `a,${m}`, "--wait", "0", "--no-download");
      assert.notEqual(r.code, 0, `${m}: ${r.out}`);
      assert.match(r.out + r.err, why);
      assert.doesNotMatch(r.out + r.err, /sending|sent \d+ file/, "refused before any file is sent");
    }

    // e runs a program inside its folders, given by its full path (nothing sent).
    const exe = path.join(app, process.platform === "win32" ? "app.cmd" : "app");
    rmQuiet(out);
    r = await cli(co.url, home, app, "screenshot-app", exe, "--machines", "e", "--out", out, "--settle", "10", "--name", "local", "--wait", "200");
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual([decodePng(fs.readFileSync(path.join(out, "e", "local.png"))).width], [64]);
    // ...and not one outside them: the helper refuses.
    r = await cli(co.url, home, app, "screenshot-app", process.execPath, "--machines", "e", "--out", out, "--wait", "200");
    assert.notEqual(r.code, 0);
    assert.match(r.out + r.err, /is not inside the folders screenshots may start programs from/);
  } finally {
    for (const h of helpers) await h.stop();
    for (const w of workers) await w.stop?.();
    await co.close();
    rmQuiet(home);
    rmQuiet(app);
    rmQuiet(out);
  }
});

test("whether pictures can be taken is found out with no window; a no is asked again when it's turned on", { timeout: 60_000 }, async () => {
  const co = await startCoordinator();
  const probe = () => co.c.helpers.find("a")?.features.find((f) => f.name === "screenshots")?.probe;
  const h = startHelper(co.url, "a", { screenshots: { enabled: true, folders: [os.tmpdir()] }, env: { FAKE_DESKTOP_DENIED: "1" } });
  // On Linux, the real check: a Wayland desktop is known without starting anything.
  const w = process.platform === "linux" && startHelper(co.url, "b", { screenshots: { enabled: true, folders: [os.tmpdir()] }, env: { MAISON_HELPER_CAPTURE: "", DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" } });
  try {
    await waitFor(() => probe(), { what: "what the helper found", timeoutMs: 20_000 });
    assert.deepEqual([probe().ok, probe().detail], [false, "not allowed to take pictures of the screen"]);
    assert.ok(!/screenshot: started/.test(h.log()), "no program was started for it");
    if (w) {
      const b = () => co.c.helpers.find("b")?.features.find((f) => f.name === "screenshots")?.probe;
      await waitFor(() => b(), { what: "the Wayland answer", timeoutMs: 20_000 });
      assert.match(b().detail, /^a Wayland desktop doesn't let programs/);
      assert.ok(!/screenshot: started/.test(w.log()));
    }
  } finally {
    await h.stop();
    if (w) await w.stop();
    await co.close();
  }
});

test("a program sent for a screenshot leaves nothing: not when fetching it fails halfway, nor what a restart left", { timeout: 60_000 }, async () => {
  const co = await startCoordinator();
  const h = startHelper(co.url, "a", { leftover: "run-before" });
  const shots = path.join(h.home, "shots");
  try {
    await waitFor(() => co.c.helpers.find("a")?.features.find((f) => f.name === "screenshots")?.probe, { what: "the helper's self-test", timeoutMs: 30_000 });
    await waitFor(() => !fs.readdirSync(shots).length, { what: "what a restart left to go", timeoutMs: 20_000 });
    const files = ["app/one", "app/two"].map((p) => {
      const sha256 = crypto.createHash("sha256").update(p).digest("hex");
      fs.writeFileSync(co.c.assets.blobPath(sha256), p);
      return { path: p, sha256, size: p.length, mode: 0o644 };
    });
    const manifest = co.c.assets.putManifest(files).id;
    fs.rmSync(co.c.assets.blobPath(files[1].sha256));
    const r = await co.c.helpers.screenshot("a", { program: "app/one", args: [], manifest, settleMs: 10 }, 30_000);
    assert.equal(r.ok, false);
    assert.match(r.error, /app\/two: HTTP 404/);
    assert.deepEqual(fs.readdirSync(shots), []);
  } finally {
    await h.stop();
    await co.close();
  }
});
