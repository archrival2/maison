// Small CLI cases: Maison's own options typed after a pass-through program's arguments, and Windows'
// unsigned exit codes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, startCoordinator, tmpDir, rmQuiet, runCli } from "../helpers.mjs";
import { exitCodeText } from "../../packages/shared/dist/index.js";

const cli = (url, home, ...args) => runCli(args, { url, home, cwd: home });

test("exit codes: Windows' unsigned negatives shown signed with hex", () => {
  assert.equal(exitCodeText(2880417800), "-1414549496 (0xABAFB008)");
  assert.equal(exitCodeText(3221225477), "-1073741819 (0xC0000005)");
  assert.equal(exitCodeText(-22), "-22 (0xFFFFFFEA)");
  assert.equal(exitCodeText(1), "1");
  assert.equal(exitCodeText(null), "?");
});

test("maison ffmpeg ... --wait 120: refused with where to put it; after -- the program gets it", async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-cli-");
  try {
    const r = await cli(co.url, home, "ffmpeg", "-i", "a.wav", "-c:a", "libopus", "o.opus", "--wait", "120");
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /--wait is maison's own option: put it before the ffmpeg arguments \(maison ffmpeg --wait VALUE ARGS\.\.\.\)/);
    const b = await cli(co.url, home, "ffmpeg", "-i", "a.wav", "o.opus", "--json");
    assert.match(b.err, /--json is maison's own option/);
    // After --, it is the program's: not refused for that (it fails later for other reasons: no worker here).
    const d = await cli(co.url, home, "ffmpeg", "--", "-i", "a.wav", "o.opus", "--wait", "120");
    assert.doesNotMatch(d.err, /maison's own option/);
  } finally {
    rmQuiet(home);
    await co.close();
  }
});

test("exit code 2 is Maison's own trouble: a settings file that can't be read isn't a failed job", async () => {
  const home = tmpDir("bm-cli-");
  try {
    fs.mkdirSync(path.join(home, "config"), { recursive: true });
    fs.writeFileSync(path.join(home, "config", "cli.json"), '{ "url": ');
    const r = await cli(undefined, home, "workers");
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /^maison[^\n]*Cannot read .*cli\.json: /);
    assert.doesNotMatch(r.err, /\n\s+at /, "no stack trace");
  } finally {
    rmQuiet(home);
  }
});

test("a wait goes on through a restart of the coordinator; when it stays away, the error names the job", async () => {
  const { waitJob, stillThere } = await import("../../packages/cli/dist/core.js");
  let status = "running", port = 0;
  const serve = () => new Promise((r) => {
    const srv = http.createServer((q, res) => (q.url.includes("/api/jobs/") ? setTimeout(() => res.end(JSON.stringify({ jobId: "j-0000000001", status })), 200) : res.writeHead(404).end("{}")));
    srv.listen(port, "127.0.0.1", () => ((port = srv.address().port), r(srv)));
  });
  const stop = (srv) => new Promise((r) => (srv.close(r), srv.closeAllConnections()));
  const before = { url: process.env.MAISON_URL, home: process.env.MAISON_HOME };
  const home = (process.env.MAISON_HOME = tmpDir("bm-cli-"));
  let srv = await serve();
  process.env.MAISON_URL = `http://127.0.0.1:${port}`;
  try {
    const waiting = waitJob("j-0000000001", Infinity);
    await new Promise((r) => setTimeout(r, 500));
    await stop(srv);
    await new Promise((r) => setTimeout(r, 1500));
    status = "passed";
    srv = await serve();
    assert.equal((await waiting).status, "passed");
    await stop(srv);
    await assert.rejects(stillThere("j-0000000001", "/api/jobs/j-0000000001", 100), (e) => e.code === 2 && /cannot reach .*maison job j-0000000001/.test(e.message));
  } finally {
    for (const [k, v] of [["MAISON_URL", before.url], ["MAISON_HOME", before.home]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await stop(srv).catch(() => {});
    rmQuiet(home);
  }
});

test("a pass whose files didn't all come isn't exit code 0; a piece that made none is fine beside one that did", async () => {
  const { withOutputs } = await import("../../packages/cli/dist/core.js");
  const code = (o, c, ...jobs) => withOutputs({ code: o, verdict: "passed", job: {}, text: "" }, { code: c, text: "t", jobs }).code;
  const here = { status: "downloaded" };
  assert.equal(code(0, 0, here, here), 0);
  assert.equal(code(0, 2, here, { status: "none" }), 0);
  assert.equal(code(0, 2, { status: "none" }), 2);
  assert.equal(code(0, 2, here, { status: "over cap" }), 2);
  assert.equal(code(0, 2, { ...here, kept: ["a"] }), 2);
  assert.equal(code(0, 3, here, { status: "uploading" }), 3);
  assert.equal(withOutputs({ code: 0 }, { code: 2, text: "t", jobs: [{ status: "none" }] }, true).code, 0, "maison ffmpeg -version makes no file");
  assert.equal(code(1, 2, { status: "over cap" }), 1, "a failed run stays failed");
});
