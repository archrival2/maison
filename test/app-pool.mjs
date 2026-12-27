// A pool with real workers and helpers for the tests of apps that stay open (test/state/app-pool.test.mjs and
// app-command.test.mjs): over HTTPS with keys, as an open app requires, and with a stand-in for the desktop.
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, SLOW } from "./helpers.mjs";
import { startHelper } from "./fake-agents.mjs";
import { ensureTls } from "../packages/coordinator/dist/tls.js";

export const FAKE = path.join(ROOT, "test/fixtures/fake-desktop");
export const OS = { win32: "windows", darwin: "macos", linux: "linux" }[process.platform];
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
export const lives = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** A pool that asks for keys, and machines whose helpers have the app feature set as given (none: no helper). */
export async function pool(t, machines, o = {}) {
  const root = tmpDir("bm-apps-");
  const tls = o.open ? undefined : ensureTls(path.join(root, "tls"), "https://127.0.0.1");
  const cfg = { ...(tls ? { publicUrl: "https://127.0.0.1", requireAuth: true } : {}), enrollmentToken: "enroll", clientToken: "client" };
  const start = () => startCoordinator({ ...(tls ? { tls } : {}), cfg: { ...cfg, ...(p.co ? { port: p.co.port } : {}) }, home: path.join(root, "co"), core: o.core });
  const p = { root, pin: tls?.pin, workers: {}, helpers: {}, desks: {}, keys: {} };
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
export const GAME = { "Game": '#!/bin/sh\nexec node "$(dirname "$0")/game.mjs" "$@"\n', "Game.cmd": '@echo off\r\nnode "%~dp0game.mjs" %*\r\n', "game.mjs": APP };
export const ON = { enabled: true, sent: true };
