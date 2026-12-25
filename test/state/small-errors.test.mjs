// One small error (an odd request, a note that can't be written, a file held open) never ends a whole program.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { WebSocket } from "ws";
import { Backups } from "../../packages/coordinator/dist/backups.js";
import { Coordinator } from "../../packages/coordinator/dist/core.js";
import { openDb } from "../../packages/coordinator/dist/db.js";
import { SummaryEvals } from "../../packages/coordinator/dist/evals.js";
import { loopbackAddress, startEgress } from "../../packages/worker/dist/egress.js";
import { runBench } from "../../packages/worker/dist/gpubench.js";
import { probeInstall, runProgram } from "../../packages/worker/dist/tools.js";
import { FakeWorker, rmQuiet, sleep, startCoordinator, tmpDir, waitFor } from "../helpers.mjs";

/** Another program holds the database: every write fails at once, as with a full disk. */
function lock(db) {
  db.exec("PRAGMA busy_timeout=20");
  const other = openDb(path.dirname(db.name));
  other.exec("BEGIN IMMEDIATE");
  return () => (other.exec("ROLLBACK"), other.close());
}

test("a sandboxed job's odd web requests fail or pass one by one; the proxy goes on", async () => {
  const seen = [];
  const site = net.createServer((s) => {
    s.on("error", () => {});
    s.on("data", (d) => {
      seen.push(d.toString());
      const head = d.toString().split("\r\n")[0];
      if (head.includes("/trailer")) s.end("HTTP/1.1 200 OK\r\ntrailer: x\r\ncontent-length: 2\r\n\r\nok");
      else if (head.includes("/status")) s.end("HTTP/1.1 42 Odd\r\ncontent-length: 0\r\n\r\n");
      else if (head.includes("/cut")) s.end("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nhalf");
      else if (d.toString().endsWith("0\r\n\r\n") || !/chunked/i.test(d.toString())) s.end("HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\nfine");
    });
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const at = `127.0.0.1:${site.address().port}`;
  const e = await startEgress({ allow: [at] });
  const ask = (raw) =>
    new Promise((resolve) => {
      let out = "";
      const s = net.connect(e.port, "127.0.0.1", () => s.write(raw));
      s.setTimeout(5000, () => (s.destroy(), resolve(`no answer: ${out}`)));
      s.on("data", (d) => (out += d));
      s.on("error", () => {});
      s.on("close", () => resolve(out));
    });
  const get = (p, more = "") => ask(`GET http://${at}${p} HTTP/1.1\r\nHost: ${at}\r\nConnection: close\r\n${more}\r\n`);
  try {
    assert.match(await get("/", "Trailer: x\r\n"), /^HTTP\/1\.1 200[^]*fine$/);
    assert.match(await get("/", "TE: trailers\r\nKeep-Alive: timeout=5\r\nX-Own: kept\r\n"), /^HTTP\/1\.1 200[^]*fine$/);
    assert.match(seen.at(-1), /x-own: kept/i, "the job's own headers go along");
    assert.match(await get("/trailer"), /^HTTP\/1\.1 200[^]*ok$/);
    assert.match(await get("/status"), /^HTTP\/1\.1 502/);
    assert.doesNotMatch(await get("/cut"), /^no answer/, "a cut answer ends the request");
    const sent = await ask(`POST http://${at}/post HTTP/1.1\r\nHost: ${at}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\nTrailer: x\r\n\r\n3\r\nabc\r\n0\r\n\r\n`);
    assert.match(sent, /^HTTP\/1\.1 200[^]*fine$/);
  } finally {
    await e.close();
    site.close();
  }
});

test("a hardware check that hangs, or leaves a program behind, comes back at its time limit", async () => {
  const dir = tmpDir("bm-hang-");
  const pidFile = path.join(dir, "pid");
  // A wrapper: the program it starts holds its output.
  const wrapper = (stays) =>
    `const p=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{stdio:"inherit",windowsHide:true});require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(p.pid));console.log("started");${stays ? "setTimeout(()=>{},60000)" : "p.unref()"}`;
  const alive = () => {
    try {
      return process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0);
    } catch {
      return false;
    }
  };
  try {
    let t = Date.now();
    const hung = await runProgram(process.execPath, ["-e", wrapper(true)], 1500);
    assert.ok(Date.now() - t < 20_000, `came back after ${Date.now() - t} ms`);
    assert.equal(hung.timedOut, true);
    await waitFor(() => !alive(), { what: "what the check started, ended with it" });
    t = Date.now();
    const left = await runProgram(process.execPath, ["-e", wrapper(false)], 30_000);
    assert.ok(Date.now() - t < 20_000, `came back after ${Date.now() - t} ms`);
    assert.deepEqual([left.code, left.timedOut, /started/.test(left.out)], [0, undefined, true]);
  } finally {
    if (alive()) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
    rmQuiet(dir);
  }
});

test("a log that can't be renamed goes on in the same file, and no other open file is closed", () => {
  const dir = tmpDir("bm-log-");
  const log = path.join(dir, "logs", "worker.log");
  const script = `
    import fs from "node:fs";
    import { setupProcessLogging } from ${JSON.stringify(new URL("../../packages/shared/dist/index.js", import.meta.url).href)};
    const rename = fs.renameSync;
    fs.renameSync = () => { throw Object.assign(new Error("held open"), { code: "EPERM" }); };
    setupProcessLogging();
    console.log("a".repeat(150));
    console.log("b".repeat(150));
    const own = fs.openSync(${JSON.stringify(path.join(dir, "own.txt"))}, "w");
    console.log("c");
    fs.writeSync(own, "whole");
    fs.renameSync = rename;
    console.log("d".repeat(150));
  `;
  try {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, MAISON_LOG_FILE: log, MAISON_LOG_MAX_BYTES: "200" }, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(dir, "own.txt"), "utf8"), "whole");
    assert.deepEqual([log + ".1", log].map((f) => fs.readFileSync(f, "utf8").replace(/(.)\1*\n/g, "$1")), ["abc", "d"], "nothing is lost, and it is renamed once it can be");
  } finally {
    rmQuiet(dir);
  }
});

test("while the database can't be written: machines and pages still connect, tasks run again later, and the coordinator starts", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  let unlock;
  try {
    const made = (await (await fetch(`${co.url}/api/keys`, { method: "POST", headers: { authorization: "Bearer client-secret", "content-type": "application/json" }, body: JSON.stringify({ name: "k", scopes: ["owner"] }) })).json()).key;
    assert.ok(made, "a key");
    unlock = lock(co.db);
    // The first use of the key would note when.
    const ws = new WebSocket(`${co.url.replace("http", "ws")}/events`, { headers: { authorization: `Bearer ${made}` } });
    await new Promise((resolve, reject) => ws.on("open", resolve).on("error", reject));
    ws.terminate();
    assert.equal((await fetch(`${co.url}/api/workers`, { headers: { authorization: `Bearer ${made}` } })).status, 200);
    unlock();
    unlock = undefined;
    // A start with the database held.
    const dir = tmpDir("bm-locked-");
    const db = openDb(dir);
    db.prepare("INSERT INTO workers (id, info_json, status, first_seen, last_seen) VALUES ('w', '{}', 'online', 1, 1)").run();
    const free = lock(db);
    let c;
    try {
      c = new Coordinator(db, { defaultTimeoutSec: 600, retentionDays: 14, storeDir: path.join(dir, "repos"), bundlesDir: path.join(dir, "bundles") });
    } finally {
      free();
      c?.close();
      db.close();
      rmQuiet(dir);
    }
  } finally {
    unlock?.();
    await co.close();
  }
});

test("an error while jobs are placed doesn't end the coordinator or the connection that led to it", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "w1");
  try {
    await w.connect();
    const real = co.c.schedule;
    let tries = 0;
    co.c.schedule = () => {
      tries++;
      throw new Error("database or disk is full");
    };
    w.heartbeat({ busy: { user: "someone works there" } });
    await waitFor(() => tries > 0, { what: "a try to place jobs" });
    co.c.schedule = real;
    assert.equal((await fetch(`${co.url}/healthz`)).status, 200);
    assert.equal(co.c.workers.get("w1").status, "online");
  } finally {
    await w.close();
    await co.close();
  }
});

test("a model test whose result can't be kept is tried again later", async () => {
  const dir = tmpDir("bm-evals-");
  const db = openDb(dir);
  try {
    const ev = new SummaryEvals(db, { summarize: async () => "nothing" });
    assert.ok(ev.cases.length);
    const t = { key: "w/s", model: "m", loaded: true };
    const unlock = lock(db);
    ev.ensure(t);
    await ev.idle();
    unlock();
    assert.match(ev.status(t).problem, /couldn't be kept/);
  } finally {
    db.close();
    rmQuiet(dir);
  }
});

test("a setting that is undone or taken out of the file goes back to its real default", async () => {
  const co = await startCoordinator({ core: { defaultTimeoutSec: 600 } });
  const set = (key, value) => fetch(`${co.url}/api/settings/coordinator`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, value }) });
  try {
    for (const [key, value, was] of [["defaultTimeoutSec", 60, 1800], ["retentionDays", 3, 14], ["pinnedOfflineGraceSec", 5, 600], ["artifactRetentionDays", 1, 7]]) {
      const { id } = await (await set(key, value)).json();
      const now = () => (key === "pinnedOfflineGraceSec" ? co.c.options.pinnedOfflineGraceMs / 1000 : co.c.options[key]);
      assert.equal(now(), value);
      assert.equal((await fetch(`${co.url}/api/settings/history/${id}/undo`, { method: "POST" })).status, 200);
      assert.equal(now(), was, key);
    }
    const j = co.c.submitJob({ repoName: "t", source: { kind: "none" }, type: "shell", action: "run", command: "x" });
    assert.equal(j.timeoutSec, 1800);
  } finally {
    await co.close();
  }
});

test("a job's web request that is given up, or answered with 101, leaves no connection behind", async () => {
  const ups = new Set();
  const site = net.createServer((s) => {
    ups.add(s);
    s.on("close", () => ups.delete(s)).on("error", () => {});
    s.on("data", (d) => String(d).includes("/101") && s.write("HTTP/1.1 101 Switching\r\nupgrade: x\r\nconnection: Upgrade\r\n\r\n"));
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const at = `127.0.0.1:${site.address().port}`;
  const e = await startEgress({ allow: [at] });
  const ask = (p) => {
    const s = net.connect(e.port, "127.0.0.1", () => s.write(`GET http://${at}${p} HTTP/1.1\r\nHost: ${at}\r\n\r\n`));
    return s.on("error", () => {});
  };
  try {
    let got = "";
    const odd = ask("/101").on("data", (d) => (got += d));
    await waitFor(() => /^HTTP\/1.1 502 /.test(got), { timeoutMs: 5000, what: "an answer to the 101" });
    odd.destroy();
    const left = Array.from({ length: 5 }, () => ask("/silent"));
    await waitFor(() => ups.size === 5, { timeoutMs: 5000, what: "the requests to arrive" });
    for (const s of left) s.destroy();
    await waitFor(() => ups.size === 0, { timeoutMs: 5000, what: "their connections closed" });
    for (const a of ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "0.0.0.0", "::", "::1%lo"]) assert.equal(loopbackAddress(a), true, a);
    for (const a of ["128.0.0.1", "::ffff:808:808", "fe80::1%eth0", "10.0.0.1", "example.org"]) assert.equal(loopbackAddress(a), false, a);
  } finally {
    await e.close();
    site.close();
    for (const s of ups) s.destroy();
  }
});

test("no room for a check's files: the check is refused, and the worker goes on", async () => {
  const dir = tmpDir("bm-full-");
  try {
    fs.mkdirSync(path.join(dir, "def", "proj"), { recursive: true });
    fs.writeFileSync(path.join(dir, "file"), ""); // (a folder can't be made in a file: stands for the full disk)
    const cap = { description: "x", args: ["-v"], expect: ".", timeoutSec: 20, copy: "proj", bench: { kind: "gpu", unit: "x", score: "(\\d+)", args: ["-v"], timeoutSec: 20 } };
    const def = { name: "t", dir: path.join(dir, "def"), find: {}, version: { args: ["-v"], match: "v(?<version>.+)", timeoutSec: 20, fingerprint: [] }, inventory: undefined, capabilities: { c: cap } };
    const inst = await probeInstall(def, process.execPath, { name: "t", probeCapabilities: true, tmp: path.join(dir, "file", "tmp"), log: () => {}, env: process.env });
    assert.equal(inst.caps.c.ok, false);
    assert.match(inst.caps.c.detail, /couldn't be checked: (ENOTDIR|ENOENT|EEXIST)/);
    const b = await runBench({ tools: new Map([["t", def]]) }, { tool: "t", cap: "c", inst }, path.join(dir, "file", "tmp"));
    assert.match(b.why, /ENOTDIR|ENOENT|EEXIST/);
  } finally {
    rmQuiet(dir);
  }
});

test("a check still running when the worker ends is ended with it", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir("bm-check-");
  const pidFile = path.join(dir, "pid");
  const worker = path.join(dir, "w.mjs");
  fs.writeFileSync(worker, `import { runProgram } from ${JSON.stringify(new URL("../../packages/worker/dist/tools.js", import.meta.url).href)};
    runProgram("sh", ["-c", "sleep 60 & echo $! > ${pidFile}; wait"], 60000); setTimeout(() => process.exit(0), 1500);`);
  try {
    const p = spawn(process.execPath, [worker], { stdio: "ignore" });
    await new Promise((r) => p.once("exit", r));
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(pid > 0);
    const alive = () => {
      try {
        // (killed, and not yet collected by the system: a zombie)
        return process.kill(pid, 0) && !/^Z/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
      } catch {
        return false;
      }
    };
    await waitFor(() => !alive(), { timeoutMs: 3000, what: "the check ended" });
  } finally {
    rmQuiet(dir);
  }
});

test("a log that was deleted is made again when it is time for a new one", () => {
  const dir = tmpDir("bm-log2-");
  const file = path.join(dir, "logs", "w.log");
  const code = `const { setupProcessLogging } = await import(${JSON.stringify(new URL("../../packages/shared/dist/index.js", import.meta.url).href)}); const fs = await import("node:fs");
    setupProcessLogging(); console.log("a".repeat(900)); fs.rmSync(${JSON.stringify(file)}); for (let i = 0; i < 5; i++) console.log("b".repeat(300));`;
  try {
    spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, MAISON_LOG_FILE: file, MAISON_LOG_MAX_BYTES: "1000" } });
    assert.match(fs.readFileSync(file, "utf8"), /^b/);
  } finally {
    rmQuiet(dir);
  }
});

test("a refused connection that is reset, live updates without a database, and a backup that vanishes don't end the coordinator", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true } });
  const wrong = [];
  const seen = (e) => wrong.push(e);
  process.on("uncaughtException", seen).on("unhandledRejection", seen);
  const real = co.db.prepare.bind(co.db);
  let fail = /FROM keys/;
  co.db.prepare = (sql) => {
    if (fail?.test(sql)) throw Object.assign(new Error("disk I/O error"), { errcode: 10 });
    return real(sql);
  };
  const connect = (p, o = {}) => {
    const s = net.connect({ port: co.port, host: "127.0.0.1", ...o }, () => s.write(`GET ${p} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer mk_x\r\n\r\n`));
    return s.on("error", () => {});
  };
  const dir = tmpDir("bm-backup-");
  try {
    const text = await new Promise((r) => {
      const s = connect("/ws").once("data", (d) => (r(String(d)), s.resetAndDestroy()));
    });
    assert.match(text, /^HTTP\/1.1 503 /);
    // One that never closes its half is let go too.
    await new Promise((r) => connect("/ws", { allowHalfOpen: true }).on("data", () => {}).once("end", r));
    fs.mkdirSync(path.join(dir, "coordinator"));
    const b = new Backups(dir);
    b.make = async () => {}; // written, and its disk gone before it was looked at
    b.settings = { on: true, folder: path.join(dir, "gone"), at: "03:30", keep: 7 };
    await b.run();
    assert.equal(b.running, undefined);
    assert.equal(b.view().last?.ok ?? b.state.last.ok, false);
    await b.close();
    await sleep(300);
    assert.deepEqual(wrong, []);
  } finally {
    fail = undefined;
    process.off("uncaughtException", seen).off("unhandledRejection", seen);
    await co.close();
    rmQuiet(dir);
  }
});
