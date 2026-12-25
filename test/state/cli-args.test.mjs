// The CLI never acts on arguments it doesn't understand: --help prints usage (no coordinator contacted), and an
// unknown flag is refused before anything is pushed or submitted.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, makeRepo, tmpDir, rmQuiet, runCliSync, CLI } from "../helpers.mjs";

// Port 9 (discard): nothing listens there, so any request fails and shows up as a non-zero exit.
const cli = (cwd, args) => runCliSync(args, { cwd });

test("--help / -h print usage for every subcommand, exit 0, and contact nobody", () => {
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "true" } }) });
  // An old name or a short form prints the help of the command it stands for.
  const names = { run: "run", push: "push", submit: "submit", job: "job", logs: "logs", cancel: "cancel", workers: "worker list", "forget-worker": "worker forget", rebench: "worker rebench", config: "config", token: "token" };
  for (const [cmd, name] of Object.entries(names)) {
    for (const h of ["--help", "-h"]) {
      const r = cli(repo.dir, [cmd, h]);
      assert.equal(r.status, 0, `${cmd} ${h}: ${r.stdout}${r.stderr}`);
      assert.ok(r.stdout.startsWith(`maison ${name}: `), `${cmd} ${h} prints its help:\n${r.stdout}`);
      assert.match(r.stdout, /\nUsage:\n  maison /);
    }
  }
  assert.equal(cli(repo.dir, ["run", "x", "--json", "--help"]).status, 0, "--help anywhere wins");
  assert.equal(repo.git("for-each-ref", "refs/maison/"), "", "nothing was snapshotted");
});

test("unknown flags and extra arguments are refused (exit 2, naming them) before anything runs", () => {
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "true" } }) });
  const r = cli(repo.dir, ["run", "--wiat", "50"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /unknown option --wiat/);
  assert.match(r.stderr, /maison run --help/);
  assert.doesNotMatch(r.stderr, /cannot reach coordinator/, "refused before contacting the coordinator");
  assert.match(cli(repo.dir, ["workers", "--detail"]).stderr, /unknown option --detail/);
  assert.match(cli(repo.dir, ["job", "j-1", "j-2"]).stderr, /unexpected argument j-2/);
  assert.match(cli(repo.dir, ["run", "--wait"]).stderr, /--wait needs a value/);
  assert.equal(cli(repo.dir, ["frobnicate"]).status, 2);
});

test("--arg and --command pass values that look like options through to the job, and those never act as the CLI's own", async () => {
  const { startCoordinator } = await import("../helpers.mjs");
  const { execFile } = await import("node:child_process");
  const co = await startCoordinator();
  try {
    const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "true" } }) });
    const home = tmpDir("bm-cli-");
    // Not spawnSync: the coordinator runs in this process.
    const r = await new Promise((res) =>
      execFile(
        process.execPath,
        [CLI, "run", ".", "--arg", "--project", "--arg", "tests/A.Tests", "--arg", "--clean", "--arg", "-h", "--wait", "0", "--json"],
        { cwd: repo.dir, encoding: "utf8", env: { ...process.env, MAISON_URL: co.url, MAISON_HOME: home } },
        (e, stdout, stderr) => res({ code: e?.code ?? 0, stdout, stderr }),
      ),
    );
    assert.doesNotMatch(r.stderr, /needs a value|unknown option/, r.stderr);
    assert.doesNotMatch(r.stdout, /^Usage:/, "-h given to --arg is not a request for help");
    const job = JSON.parse(r.stdout).job;
    const stored = co.c.getJob(job.jobId);
    assert.deepEqual(stored.args, ["--project", "tests/A.Tests", "--clean", "-h"]);
    assert.equal(stored.clean, undefined, "--clean given to --arg is not the CLI's --clean");
  } finally {
    await co.close();
  }
});
