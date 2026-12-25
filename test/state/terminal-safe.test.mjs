// What a repository, a worker or an agent wrote can't drive the terminal the CLI shows it in: escape sequences
// (clipboard, title, screen, links) and control characters are removed, but tabs and newlines; `maison logs --raw`
// keeps them for a file. A worker id is a plain name.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { FakeWorker, startCoordinator, makeRepo, cliPush, waitFor, workerInfo, ROOT, tmpDir, rmQuiet, runCli } from "../helpers.mjs";
import { terminalSafe } from "../../packages/shared/dist/index.js";

const ESC = "\x1b";
const EVIL = `ok ${ESC}]52;c;ZXZpbA==\x07copied ${ESC}]8;;https://evil.example/\x07click${ESC}]8;;\x07 ${ESC}[2J${ESC}[1;31mred${ESC}[0m ${ESC}P1$qm${ESC}\\ FAILED\rPASSED \x9b\x07\x08end\tx`;

test("terminalSafe: escape sequences and control characters go; tabs, newlines and text stay", () => {
  assert.equal(terminalSafe(EVIL), "ok copied click red  FAILEDPASSED endx".replace("endx", "end\tx"));
  assert.equal(terminalSafe("a\nb\tc é ✓ 日本"), "a\nb\tc é ✓ 日本");
  // A sequence without its end hides nothing after it, and "”" and "“" read in the wrong encoding hide nothing at all.
  assert.equal(terminalSafe(`one\nsaid \xe2\x80\x9da\xe2\x80\x9c b\nFAILED ${ESC}]0;x\n${ESC}Pq y\njob j-1`), "one\nsaid \xe2a\xe2 b\nFAILED 0;x\nq y\njob j-1");
});

const cli = (url, ...args) => runCli(args, { url, merge: true });

test("maison logs, job and workers print no control sequences from a job or a worker; --raw keeps a job's", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "w1", {
    info: { hostname: `host${ESC}]0;title\x07`, os: { family: "linux", version: `6.1${ESC}[2J`, arch: "x64" } },
    onJob: (job, fw) => {
      fw.send({ type: "job_started", jobId: job.jobId });
      fw.send({ type: "log", jobId: job.jobId, stream: "stdout", data: EVIL + "\n" });
      fw.send({ type: "job_done", jobId: job.jobId, status: "failed", exitCode: 1, durationMs: 5, summary: { failures: [{ name: `t${ESC}]52;c;eA==\x07`, message: `boom${ESC}[2K` }], errors: [], steps: [] } });
    },
  });
  try {
    await w.connect();
    const { bundleId } = await cliPush(co.url, makeRepo().dir);
    const j = await (await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId, type: "shell", action: "run", command: "x" }) })).json();
    await waitFor(() => co.c.getJob(j.jobId)?.status === "failed", { what: "failed" });
    for (const args of [["logs", j.jobId, "--budget", "0"], ["job", j.jobId], ["workers", "--all"], ["workers", "--hardware"]]) {
      const r = await cli(co.url, ...args);
      assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(r.out), `${args.join(" ")}: ${JSON.stringify(r.out)}`);
    }
    assert.match((await cli(co.url, "logs", j.jobId, "--budget", "0")).out, /ok copied click red {2}FAILEDPASSED end\tx/);
    const raw = await cli(co.url, "logs", j.jobId, "--budget", "0", "--raw");
    assert.ok(raw.out.includes(`${ESC}]52;c;ZXZpbA==`), "--raw keeps them");
  } finally {
    await w.close();
    await co.close();
  }
});

test("a worker id that isn't a plain name is refused at registration", async () => {
  const co = await startCoordinator();
  try {
    const r = await new Promise((resolve) => {
      const ws = new WebSocket(co.url.replace(/^http/, "ws") + "/ws");
      let error = "";
      ws.on("open", () => ws.send(JSON.stringify({ type: "register", info: workerInfo(`w${ESC}]52;c;eA==\x07`), runningJobs: [] })));
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === "error") error = m.message;
        if (m.type === "registered") resolve({ ok: true });
      });
      ws.on("close", (code) => resolve({ code, error }));
    });
    assert.equal(r.code, 4006);
    assert.match(r.error, /isn't a plain name: letters, digits and \. _ - @/);
    assert.equal(co.c.listWorkers().length, 0);
  } finally {
    await co.close();
  }
});
