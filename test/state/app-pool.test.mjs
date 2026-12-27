// An app that stays open on several machines (packages/coordinator/src/apps.ts): one job per machine in one group, steps
// for all of them, and each picture stored as soon as it's taken. Real workers and helpers over HTTPS with keys, as it
// requires; the desktop is a stand-in (test/fixtures/fake-desktop/desk.mjs), so no window is shown and no screen is read.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, SLOW } from "../helpers.mjs";
import { startHelper } from "../fake-agents.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";
import { decodePng, encodePng } from "../../packages/worker/dist/imgdiff.js";

const FAKE = path.join(ROOT, "test/fixtures/fake-desktop");
const OS = { win32: "windows", darwin: "macos", linux: "linux" }[process.platform];
const APP = `import fs from "node:fs";
import path from "node:path";
console.log("the game is up " + process.argv.slice(2).join(" "));
setInterval(() => {
  if (!fs.existsSync(process.env.FAKE_DESKTOP_DIR)) process.exit();
  if (!fs.existsSync(path.join(process.env.FAKE_DESKTOP_DIR, "crash"))) return;
  console.error("no such player");
  process.exit(3);
}, 50);
`;
const lives = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** A pool that asks for keys, and machines whose helpers have the app feature set as given (none: no helper). */
async function pool(t, machines, o = {}) {
  const root = tmpDir("bm-apps-");
  const tls = o.open ? undefined : ensureTls(path.join(root, "tls"), "https://127.0.0.1");
  const cfg = { ...(tls ? { publicUrl: "https://127.0.0.1", requireAuth: true } : {}), enrollmentToken: "enroll", clientToken: "client" };
  const start = () => startCoordinator({ ...(tls ? { tls } : {}), cfg: { ...cfg, ...(p.co ? { port: p.co.port } : {}) }, home: path.join(root, "co"), core: o.core });
  const p = { root, workers: {}, helpers: {}, desks: {}, keys: {} };
  p.co = await start();
  p.owner = p.co.c.auth.createKey("me", ["owner"]).key;
  for (const [id, apps] of Object.entries(machines)) {
    p.workers[id] = startRealWorker(p.co.url, { workerId: id, maxJobs: 2, config: { enrollmentToken: p.co.c.auth.createKey(`worker ${id}`, ["worker"], undefined, id).key } });
    if (!apps) continue;
    p.desks[id] = path.join(root, `desk-${id}`);
    fs.mkdirSync(p.desks[id]);
    p.keys[id] = p.co.c.auth.createKey(`helper ${id}`, ["helper"]).key;
    p.startHelper = (m, features) => startHelper(p.co.url, m, { key: p.keys[m], features }, { MAISON_HELPER_DESK: path.join(FAKE, "desk.mjs"), MAISON_HELPER_CAPTURE: path.join(FAKE, "capture.mjs"), FAKE_DESKTOP_DIR: p.desks[m], FAKE_DESKTOP_ID: m });
    p.helpers[id] = p.startHelper(id, { apps });
  }
  p.call = (where, body, key = p.owner, raw = false) =>
    new Promise((resolve, reject) => {
      const u = new URL(p.co.url + where);
      const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body);
      const done = (res) => {
        const parts = [];
        res.on("data", (d) => parts.push(d));
        res.on("end", () => {
          const b = Buffer.concat(parts);
          resolve({ status: res.statusCode, headers: res.headers, body: raw ? b : JSON.parse(b.toString() || "{}") });
        });
      };
      const r = https.request(u, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${key}`, "content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json" }, ca: tls?.ca }, done);
      r.on("error", reject);
      r.end(data);
    });
  p.open = (body, key) => p.call("/api/apps?wait=45", body, key);
  p.do = (id, body) => p.call(`/api/apps/${id}/do?wait=45`, body);
  p.log = (jobId) => p.co.c.getLogs(jobId, 0, 5000).lines.join("\n");
  p.logs = () => Object.entries(p.helpers).map(([m, h]) => `-- ${m}\n${h.log().slice(-2500)}`).join("\n");
  p.set = (m, s) => fs.writeFileSync(path.join(p.desks[m], "state.json"), JSON.stringify(s));
  p.ended = (m) => (fs.existsSync(path.join(p.desks[m], "ended")) ? fs.readFileSync(path.join(p.desks[m], "ended"), "utf8").trim().split("\n").map(Number) : []);
  p.restart = async (while_ = async () => {}) => {
    await p.co.close({ keep: true });
    await while_();
    p.co = await start();
  };
  /** The files of an app, in the coordinator's store. */
  p.send = async (files) => {
    const list = [];
    for (const [name, text] of Object.entries(files)) {
      const b = Buffer.from(text);
      const sha256 = crypto.createHash("sha256").update(b).digest("hex");
      await p.co.c.assets.putPiece(sha256, b.length, 0, (async function* () { yield b; })());
      list.push({ path: name, sha256, size: b.length, mode: 0o644 });
    }
    return p.co.c.assets.putManifest(list).id;
  };
  t.after(async () => {
    for (const w of Object.values(p.workers)) await w.stop();
    for (const h of Object.values(p.helpers)) await h.stop();
    await p.co.close();
    rmQuiet(root);
  });
  await waitFor(() => Object.keys(machines).every((m) => p.co.c.workers.get(m)?.status === "online"), { what: "the workers", timeoutMs: 60_000 * SLOW });
  await waitFor(() => Object.keys(p.helpers).every((m) => p.co.c.helpers.find(m) && (!machines[m].enabled || p.co.c.helpers.find(m).features.find((f) => f.name === "apps")?.probe)), { what: "the helpers", timeoutMs: 60_000 * SLOW }).catch((e) => {
    throw new Error(`${e.message}\n${p.logs()}`);
  });
  return p;
}
const GAME = { "Game": '#!/bin/sh\nexec node "$(dirname "$0")/game.mjs" "$@"\n', "Game.cmd": '@echo off\r\nnode "%~dp0game.mjs" %*\r\n', "game.mjs": APP };
const ON = { enabled: true, sent: true };

test("an app opens on each machine that can, takes steps, and closes; every picture is there at once", { timeout: 240_000 * SLOW }, async (t) => {
  const p = await pool(t, { a: ON, b: ON, off: { enabled: false }, folders: { enabled: true, folders: ["/nowhere"] }, used: ON, none: undefined });
  p.set("used", { idleSec: 20 });
  const manifest = await p.send(GAME);
  const r = await p.open({ program: "Game", args: ["--level", "2"], manifest });
  assert.equal(r.status, 201, JSON.stringify(r.body) + p.logs());
  const v = r.body;
  assert.match(v.groupId, /^g-[0-9a-f]+$/);
  assert.deepEqual(v.machines.filter((m) => m.state === "open").map((m) => m.machine), ["a", "b"], JSON.stringify(v) + p.logs());
  const out = Object.fromEntries([...v.leftOut, ...v.machines.filter((m) => m.state === "closed")].map((x) => [x.machine, x.why]));
  assert.match(out.off, OS === "linux" ? /on Linux yet/ : /apps is turned off/);
  assert.match(out.folders, /only programs inside its folders/);
  assert.match(out.used, /someone is using this machine/);
  assert.match(out.none, OS === "linux" ? /on Linux yet/ : /no helper is running/);
  assert.equal(Object.keys(out).length, 4);

  // The first picture, at the agent's size and in full, while the app is open.
  const first = v.steps[0];
  assert.deepEqual([first.n, first.pending], [0, false]);
  const pic = first.results.a.pictures[0];
  assert.deepEqual([pic.title, pic.w, pic.h, pic.others], ["Game", 120, 80, []]);
  for (const f of [pic.file, pic.full]) {
    const got = await p.call(`/api/apps/${v.groupId}/pictures/${f}`, undefined, p.owner, true);
    assert.deepEqual([got.status, got.headers["content-type"]], [200, "image/png"]);
    assert.equal(decodePng(got.body).width, 120);
  }
  assert.equal((await p.call(`/api/apps/${v.groupId}/pictures/..%2f..%2fmaison.db`, undefined, p.owner)).status, 404);

  // One app per machine.
  const second = await p.open({ program: "Game", manifest, machines: ["a"] });
  assert.equal(second.status, 409);
  assert.match(second.body.error, new RegExp(`a: an app is open there already \\(${v.groupId}\\)`));

  // Nor a screenshot-app piece beside it.
  assert.equal(p.co.c.notNow({ plugin: { name: "screenshot-app", params: {} }, requirements: {} }, p.co.c.workers.get("a")), "an app is open there for pictures");

  // Steps, on all and on one.
  const all = await p.do(v.groupId, { steps: ["look", "wait 10", "look \"game\""] });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  const s1 = all.body.steps.at(-1);
  assert.deepEqual([s1.n, s1.pending, s1.steps], [1, false, ["look", "wait 10", 'look "game"']]);
  assert.deepEqual([s1.results.a.pictures.length, s1.results.b.pictures.length], [2, 2]);
  assert.match(s1.results.a.printed, /the game is up --level 2/);
  const one = await p.do(v.groupId, { steps: ["look"], on: ["b"] });
  assert.deepEqual(Object.keys(one.body.steps.at(-1).results), ["b"]);
  p.set("a", { cover: true });
  const covered = (await p.do(v.groupId, { steps: ["look"], on: ["a"] })).body.steps.at(-1).results.a;
  assert.equal(covered.pictures.length, 0);
  assert.match(covered.why, /^no picture: /);
  assert.doesNotMatch(JSON.stringify(covered), /Private chat/);
  for (const [body, why] of [[{ steps: ["click 1,2"] }, /click isn't available/], [{ steps: [] }, /1 to 20 steps/], [{ steps: Array(21).fill("look") }, /1 to 20 steps/], [{ steps: ["look"], on: ["zz"] }, /zz: not in/]]) {
    const no = await p.do(v.groupId, body);
    assert.equal(no.status, 400, JSON.stringify(no.body));
    assert.match(no.body.error, why);
  }

  // Closed: both jobs pass, the apps are gone, the pictures stay.
  const jobs = Object.fromEntries(v.machines.map((m) => [m.machine, m.jobId]));
  const closed = await p.call(`/api/apps/${v.groupId}/close`, {});
  assert.equal(closed.status, 200);
  assert.ok(closed.body.machines.every((m) => m.state === "closed"));
  assert.deepEqual(["a", "b"].map((m) => p.co.c.getJob(jobs[m]).status), ["passed", "passed"], p.log(jobs.a));
  for (const m of ["a", "b"]) assert.ok(p.ended(m).length === 1 && !lives(p.ended(m)[0]));
  assert.match(p.log(jobs.a), /step 1: look, wait 10, look "game"\n/);
  assert.match(p.log(jobs.a), /picture 2: 120x80, Game/);
  assert.equal((await p.call(`/api/apps/${v.groupId}/pictures/${pic.file}`, undefined, p.owner, true)).status, 200);
  assert.equal((await p.do(v.groupId, { steps: ["look"] })).status, 409);
  const again = await p.open({ program: "Game", manifest, machines: ["b"] });
  assert.equal(again.status, 201, "the machine is free again");
  assert.equal(p.co.c.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='queued'").get().n, 0);

  // After the kept days the pictures go; the ones of an open app stay.
  p.co.c.apps.expire(Date.now() + 30 * 86_400_000);
  assert.equal((await p.call(`/api/apps/${v.groupId}/pictures/${pic.file}`)).status, 404);
  assert.equal((await p.call(`/api/apps/${again.body.groupId}/pictures/${again.body.steps[0].results.b.pictures[0].file}`, undefined, p.owner, true)).status, 200);
});

test("who may open an app, and whose pictures count", { timeout: 180_000 * SLOW }, async (t) => {
  const p = await pool(t, { a: ON, b: ON });
  const manifest = await p.send(GAME);
  const { key: reader } = p.co.c.auth.createKey("reader", ["read"]);
  assert.equal((await p.open({ program: "Game", manifest }, reader)).status, 403);
  const none = await p.open({ program: "Nope", manifest });
  assert.match(JSON.stringify(none.body), /none of .*Nope.* is among the files sent/);
  assert.deepEqual([(await p.open({ program: "Game" })).status, (await p.open({ program: "Game", manifest: "0".repeat(64) })).status], [400, 404], "no full path; no such files");
  const v = (await p.open({ program: "Game", manifest, machines: ["a"] })).body;
  const { jobId } = v.machines[0];
  const png = encodePng({ width: 2, height: 2, rgba: Buffer.alloc(16) });
  const put = (key, body = png, n = 40) => p.call(`/api/jobs/${jobId}/picture?n=${n}`, body, key);
  assert.equal((await put(p.keys.b)).status, 403, "another machine's helper");
  assert.equal((await put(p.co.c.auth.createKey("a program", ["submit", "read"]).key)).status, 403, "nor whoever may run jobs");
  assert.equal((await put(p.keys.a, Buffer.from("<html>"))).status, 400);
  assert.equal((await put(p.keys.a, png, "../x")).status, 400);
  assert.equal((await put(p.keys.a)).status, 200);
  await p.call(`/api/apps/${v.groupId}/close`, {});
  assert.equal((await put(p.keys.a)).status, 409, "it's closed");
});

test("without keys no app opens, whatever the machine's settings say", { timeout: 120_000 * SLOW }, async (t) => {
  const p = await pool(t, { a: ON }, { open: true });
  const r = await fetch(`${p.co.url}/api/apps`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ program: "Game", manifest: await p.send(GAME) }) });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /a: .*asks no one for a key/);
  assert.equal(p.co.c.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
});

test("the files that an earlier run kept are opened, each machine its own system's", { timeout: 180_000 * SLOW }, async (t) => {
  const p = await pool(t, { a: ON });
  const command = process.platform === "win32" ? 'mkdir out && node -e "for (const [n, t] of Object.entries(JSON.parse(process.env.FILES))) require(\'fs\').writeFileSync(\'out/\' + n, t)"' : `mkdir out && node -e 'for (const [n, t] of Object.entries(JSON.parse(process.env.FILES))) require("fs").writeFileSync("out/" + n, t)'`;
  const group = "g-0123456789";
  p.co.c.submitJob({ repoName: "game", source: { kind: "none" }, type: "shell", action: "run", command, env: { FILES: JSON.stringify(GAME) }, artifacts: ["out/**"], groupId: group, requirements: { os: OS } });
  const [built] = p.co.c.groupJobs(group);
  await waitFor(() => p.co.c.getJob(built.id).artifactRecord?.status === "stored", { what: "the kept files", timeoutMs: 60_000 * SLOW }).catch((e) => {
    throw new Error(`${e.message}\n${p.log(built.id)}`);
  });
  const r = await p.open({ program: "out/Game", from: group });
  assert.equal(r.body.machines?.[0].state, "open", JSON.stringify(r.body) + p.logs());
  assert.equal((await p.open({ program: "out/Game", from: "g-9999999999" })).status, 404);
});

test("whatever ends the job closes the app, and the job says why", { timeout: 300_000 * SLOW }, async (t) => {
  const p = await pool(t, { a: ON, b: ON });
  const manifest = await p.send(GAME);
  const open = async (m) => {
    const v = (await p.open({ program: "Game", manifest, machines: [m] })).body;
    assert.equal(v.machines?.[0].state, "open", JSON.stringify(v) + p.logs());
    return { id: v.groupId, jobId: v.machines[0].jobId, was: p.ended(m).length };
  };
  // left: its helper was killed, so nothing of it closes the app here (Windows itself does: desk-programs.ts).
  const over = async (x, m, status, why, left = false) => {
    await waitFor(() => p.co.c.getJob(x.jobId).finishedAt && (left || p.ended(m).length > x.was), { what: `the end of ${x.jobId}`, timeoutMs: 20_000 * SLOW }).catch((e) => {
      throw new Error(`${e.message}\n${p.log(x.jobId)}\n${p.logs()}`);
    });
    const j = p.co.c.getJob(x.jobId);
    assert.equal(j.status, status, JSON.stringify(j.summary));
    assert.match(j.summary.note ?? "", why);
    if (!left) assert.ok(!lives(p.ended(m).at(-1)), "the app is gone");
  };

  // Cancelled; someone comes back; a crash, with its last words.
  let x = await open("a");
  p.co.c.cancelGroup(x.id);
  await over(x, "a", "cancelled", /cancel/);
  x = await open("a");
  p.set("a", { idleSec: 1 });
  await over(x, "a", "cancelled", /someone is using this machine/);
  p.set("a", {});
  x = await open("a");
  fs.writeFileSync(path.join(p.desks.a, "crash"), "");
  await over(x, "a", "failed", /the app ended by itself, with exit code 3/);
  assert.match(p.log(x.jobId), /no such player/);
  fs.rmSync(path.join(p.desks.a, "crash"));

  // The helper goes, then the worker, then the coordinator: never started a second time.
  x = await open("b");
  await p.helpers.b.stop();
  await over(x, "b", "cancelled", /helper .* went away/, process.platform === "win32");
  delete p.helpers.b;
  x = await open("a");
  await p.workers.a.stop({ keep: true });
  await over(x, "a", "cancelled", /worker/);
  p.workers.a = startRealWorker(p.co.url, { workerId: "a", maxJobs: 2, home: p.workers.a.home });
  await waitFor(() => p.co.c.workers.get("a")?.ws, { what: "the worker again", timeoutMs: 60_000 * SLOW });
  x = await open("a");
  await p.restart(() => waitFor(() => p.ended("a").length > x.was, { what: "the app to close without its pool", timeoutMs: 30_000 * SLOW }));
  await over(x, "a", "cancelled", /the coordinator restarted/);
  assert.equal(p.co.c.db.prepare("SELECT MAX(attempts) AS n FROM jobs").get().n, 1);
});

test("an app that its machine doesn't start at once is given up, and doesn't open later", { timeout: 120_000 * SLOW, skip: process.platform === "win32" && "stopping a program for a while needs signals" }, async (t) => {
  const p = await pool(t, { a: ON });
  const manifest = await p.send(GAME);
  p.co.c.apps.startMs = 500;
  p.workers.a.p.kill("SIGSTOP");
  const asked = p.open({ program: "Game", manifest });
  await waitFor(() => p.co.c.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE error='cancel requested'").get().n, { what: "the cancel" });
  p.workers.a.p.kill("SIGCONT");
  const v = (await asked).body;
  assert.deepEqual([v.machines[0].state, v.machines[0].status], ["closed", "cancelled"], JSON.stringify(v));
  assert.match(v.machines[0].why, /a didn't start it within 1 s/);
  assert.doesNotMatch(p.helpers.a.log(), /is open/);
});
