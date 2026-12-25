// Maison's own folders are allow-only to a sandboxed job, like the home folder, wherever they are (a data or work
// folder on another disk, outside home): the job reads its own folder, its checkout and its repository's mirror, never
// the database, logs, other jobs' folders (another agent's sign-in copy) or other repositories' mirrors.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { startCoordinator, startRealWorker, waitFor, waitJobs, makeRepo, cliPush, rmQuiet, tmpDir, SLOW } from "../helpers.mjs";
import { sandboxKind, wrapCommand } from "../../packages/worker/dist/sandbox.js";

const KIND = await sandboxKind();
const skip = !KIND && `no sandbox here (${process.platform})`;

test("a sandboxed job can't read Maison's data outside the home folder: database, logs, other jobs, other repositories", { skip }, async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "sb-data" });
  const repo = makeRepo({
    "probe.cjs": `
const fs = require("fs"), path = require("path"), cp = require("child_process");
const r = {};
const tryIt = (k, f) => { try { f(); r[k] = "ok"; } catch (e) { r[k] = e.code || e.message.split("\\n")[0]; } };
for (const [k, f] of Object.entries(JSON.parse(process.env.PLANTED))) tryIt(k, () => fs.readFileSync(f));
tryIt("ownCheckout", () => fs.readFileSync("probe.cjs"));
tryIt("git", () => cp.execFileSync("git", ["rev-parse", "HEAD"], { stdio: "pipe" }));
tryIt("listData", () => { const l = fs.readdirSync(process.env.DATA); if (l.some((n) => n === "db" || n === "logs")) throw new Error("sees " + l.join(",")); });
console.log("RESULT " + JSON.stringify(r));
`,
  });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" });
    // The worker's data folder is a temporary folder: outside the home folder, as on another disk.
    assert.ok(!w.home.startsWith(os.homedir() + path.sep), `${w.home} is outside ${os.homedir()}`);
    const plant = (rel) => {
      const f = path.join(w.home, ...rel.split("/"));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "SECRET\n");
      return f;
    };
    const planted = {
      db: plant("db/maison.db"),
      log: plant("logs/coordinator.log"),
      otherJob: plant("worker/jobs/j-0000000000/agent-home/auth.json"),
      otherRepo: plant("worker/repos/someone-elses.git/config"),
      cache: plant("cache/npm/_cacache/index"),
    };
    const { bundleId } = await cliPush(co.url, repo.dir);
    const res = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId, type: "shell", action: "run", command: "node probe.cjs", sandbox: true, env: { PLANTED: JSON.stringify(planted), DATA: w.home } }) });
    const j = await res.json();
    assert.equal(res.status, 201, JSON.stringify(j));
    const [done] = await waitJobs(co.c, [j.jobId], 60_000 * SLOW);
    const log = co.c.getLogs(j.jobId, 0, 10_000).lines.join("\n");
    assert.equal(done.status, "passed", log);
    const r = JSON.parse(log.match(/RESULT (.*)/)[1]);
    for (const k of Object.keys(planted)) assert.notEqual(r[k], "ok", `${k} (${planted[k]}) is unreadable: ${JSON.stringify(r)}`);
    // macOS refuses the listing; Linux lists the emptied folder (only what the job was given): never the database or logs.
    assert.doesNotMatch(String(r.listData), /^sees /, "the data folder's listing shows neither the database nor the logs");
    assert.equal(r.ownCheckout, "ok");
    assert.equal(r.git, "ok", "its own repository's mirror still reads");
  } finally {
    await w.stop();
    await co.close();
  }
});

// git stops at a ~/.gitconfig that macOS refuses to it, and most developers have one.
test("git works in the macOS sandbox when the user has a git config, which the job can't read", { skip: process.platform !== "darwin" && "macOS only" }, () => {
  const dir = fs.realpathSync(tmpDir("bm-sbx-git-"));
  try {
    for (const file of [".gitconfig", ".config/git/config"]) {
      const home = path.join(dir, file.replaceAll("/", "-")), work = path.join(dir, `work${file.replaceAll("/", "-")}`), config = path.join(home, file);
      fs.mkdirSync(path.dirname(config), { recursive: true });
      fs.writeFileSync(config, "[user]\n\tname = private\n");
      const git = (readable) => {
        const w = wrapCommand("seatbelt", `cd ${work} && git init -q . && git config --global test.x 1; git config user.name || echo none`, { scratch: path.join(work, "scratch"), writable: [work], readable, home });
        const r = spawnSync("/bin/sh", ["-c", w.cmd], { env: { ...process.env, ...w.env, HOME: home }, encoding: "utf8" });
        return r.stdout.trim() || r.stderr;
      };
      assert.equal(git([]), "none", `${file}: git runs, and doesn't see it`);
      assert.equal(git([config]), "private", `${file}: the job sees it when the worker's sandboxReadable names it`);
    }
  } finally {
    rmQuiet(dir);
  }
});
