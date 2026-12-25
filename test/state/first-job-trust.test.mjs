// The first job on a new pool whose machines have no sandbox (every Windows PC, a Linux one without bubblewrap): the
// owner is asked once whether to trust the repository, and the job then runs. The trusted repositories are a setting
// of their own, so changing them leaves the rest of the sandbox's settings alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { CLI, makeRepo, rmQuiet, runCli, SLOW, startCoordinator, startRealWorker, tmpDir, waitFor } from "../helpers.mjs";

const put = (co, key, value) => fetch(`${co.url}/api/settings/coordinator`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, value }) });

test("a new repository on a pool without a sandbox: refused in plain words, runs once it is trusted", async (t) => {
  const sandbox = { untrustedRepos: "sandbox", trustedRepos: [], allowHosts: ["npm.example.org"] };
  const co = await startCoordinator({ configFile: { sandbox }, core: { sandbox } });
  const w = startRealWorker(co.url, { workerId: "nosb-w", config: { sandbox: false } });
  const repo = makeRepo({ "a.txt": "a\n" });
  t.after(async () => {
    await w.stop();
    await co.close();
    rmQuiet(repo.dir);
  });
  await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" });
  const run = () => runCli(["run", "--type", "shell", "--command", "echo hi"], { url: co.url, cwd: repo.dir, merge: true });

  // Not at a terminal: nothing is asked and nothing is trusted.
  const first = await run();
  const said = first.out;
  assert.match(said, /is new to this pool\. Its jobs run in a sandbox until the pool's owner trusts it/);
  assert.match(said, /maison run in its folder in a terminal/);
  const file = path.join(co.home, "coordinator.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).sandbox.trustedRepos, []);

  const name = said.match(/(\S+) is new to this pool/)[1];
  const r = await put(co, "sandbox.trustedRepos", [name]);
  assert.equal(r.status, 200);
  const { id } = await r.json();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).sandbox, { ...sandbox, trustedRepos: [name] }, "the other sandbox settings are kept");
  assert.deepEqual(co.c.options.sandbox.trustedRepos, [name], "in effect at once");
  const second = await run();
  assert.match(second.out, /passed/i);

  // Trust can be taken back, and only its own fields can be changed.
  assert.equal((await put(co, "sandbox", { untrustedRepos: "off" })).status, 400);
  assert.equal((await put(co, "sandbox.trustedRepos", "all")).status, 400);
  assert.equal((await fetch(`${co.url}/api/settings/history/${id}/undo`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 200);
  assert.deepEqual(co.c.options.sandbox.trustedRepos, []);

  // The switch, off as in a new pool: the untrusted repository's job runs at once, and nobody is asked.
  assert.match((await run()).out, /is new to this pool/);
  assert.equal((await put(co, "sandbox.untrustedRepos", "off")).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).sandbox.untrustedRepos, "off");
  const free = await run();
  assert.match(free.out, /passed/i);
  assert.doesNotMatch(free.out, /new to this pool|trust/i);
  assert.equal((await put(co, "sandbox.untrustedRepos", "maybe")).status, 400);
});

test("at a terminal the owner is asked: yes trusts the repository and runs the job, no runs nothing", { skip: process.platform !== "linux" ? "script(1) as Linux has it" : false }, async (t) => {
  const sandbox = { untrustedRepos: "sandbox", trustedRepos: [] };
  const co = await startCoordinator({ configFile: { sandbox }, core: { sandbox } });
  const w = startRealWorker(co.url, { workerId: "nosb-t", config: { sandbox: false } });
  const repo = makeRepo({ "a.txt": "a\n" });
  const home = tmpDir("bm-trust-");
  t.after(async () => {
    await w.stop();
    await co.close();
    for (const d of [repo.dir, home]) rmQuiet(d);
  });
  await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" });
  // A real terminal, from script(1): the answer is typed once the question is there.
  const typed = (cwd, answer) =>
    new Promise((resolve) => {
      const cmd = `"${process.execPath}" "${CLI}" run --type shell --command "echo hi"`;
      const p = spawn("script", ["-qec", cmd, "/dev/null"], { cwd, env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home, NO_COLOR: "1" } });
      let out = "";
      let sent = false;
      p.stdout.on("data", (d) => {
        out += d;
        if (!sent && out.includes("[y/N]")) (sent = true), p.stdin.write(answer + "\n");
      });
      p.on("close", (code) => resolve({ code, out, asked: sent }));
    });
  const no = await typed(repo.dir, "");
  assert.ok(no.asked, no.out);
  assert.match(no.out, /nothing was run/);
  assert.deepEqual(co.c.options.sandbox.trustedRepos, []);
  const yes = await typed(repo.dir, "y");
  assert.equal(yes.code, 0, yes.out);
  assert.equal(co.c.options.sandbox.trustedRepos.length, 1);
  const again = await typed(repo.dir, "y");
  assert.equal(again.asked, false, "asked once");
  assert.equal(again.code, 0, again.out);
});
