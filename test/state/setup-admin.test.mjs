// Administrator rights on Windows (packages/cli/src/setup-admin.ts): the helper that setup starts once, what it is
// sent, and what happens when the person says no. The helper here is an ordinary program, started without a question.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, tmpDir, rmQuiet } from "../helpers.mjs";
import { askAdministrator, asAdministrator, isAdministrator } from "../../packages/cli/dist/setup-admin.js";
import { setupCommand } from "../../packages/cli/dist/setup.js";

const CLI = path.join(ROOT, "packages/cli/dist/index.js");
/** Starts the helper as Windows would, through the command line it gets. */
const started = (ran) => async (args) => {
  const p = spawn(process.execPath, [CLI, "setup", ...args], { stdio: "ignore" });
  ran.push({ args, over: new Promise((r) => p.on("close", r)) });
  return true;
};
const answer = (n) => ["-e", `process.stdout.write(process.argv[1]); process.exit(${n})`, "héllo \"there\""];

test("the helper runs setup's commands in turn, gives back what they said, and ends with setup", async () => {
  const ran = [];
  const admin = await askAdministrator(started(ran));
  assert.deepEqual(await admin.run(process.execPath, answer(0)), { status: 0, stdout: 'héllo "there"', stderr: "" });
  assert.equal((await admin.run(process.execPath, answer(3))).status, 3);
  assert.equal((await admin.run(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "a password" })).stdout, "a password", "over standard input");
  assert.match((await admin.run("/no/such/program", [])).error.message, /ENOENT/);
  admin.close();
  assert.equal(await ran[0].over, 0);
  assert.equal((await admin.run(process.execPath, answer(0))).status, null, "nothing runs after that");
  assert.equal(ran.length, 1, "asked once");
});

test("no permission, no helper; and a program that isn't the helper gets nothing", async () => {
  assert.equal(await askAdministrator(async () => false), undefined);
  // Another program finds the pipe and connects first, without the secret.
  let heard = "";
  const admin = await askAdministrator(async ([, pipe, secret]) => {
    const s = net.connect(pipe, () => s.write("let me in\n"));
    s.on("data", (d) => (heard += d));
    await new Promise((r) => s.on("close", r));
    void asAdministrator(pipe, secret, () => ({ status: 0, stdout: "ok", stderr: "" }));
    return true;
  });
  assert.equal((await admin.run("x", [])).stdout, "ok");
  admin.close();
  assert.equal(heard, "");
  // The helper runs nothing for a program that doesn't show it has the secret either.
  const d = tmpDir("adm-");
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\maison-test-${process.pid}` : path.join(d, "s");
  const fake = net.createServer((s) => s.write('nonsense\n["x"]\n')).listen(pipe);
  assert.equal(await asAdministrator(pipe, "secret", () => assert.fail("ran it")), 1);
  fake.close();
  rmQuiet(d);
});

test("administrator rights are known by their label, not by a word in one language", () => {
  const groups = (sid) => () => ({ status: 0, stdout: `Obligatorisches Label  Bezeichnung  ${sid}\r\n`, stderr: "" });
  assert.equal(isAdministrator(groups("S-1-16-12288")), true);
  assert.equal(isAdministrator(groups("S-1-16-8192")), false);
});

test("the Windows task is made with one question; without permission nothing changes", async () => {
  const d = tmpDir("adm-svc-");
  try {
    const data = path.join(d, "data");
    fs.mkdirSync(path.join(data, "config"), { recursive: true });
    fs.writeFileSync(path.join(data, "config", "worker.json"), JSON.stringify({ workerId: "w", coordinatorUrl: "http://127.0.0.1:9", enrollmentToken: "t" }));
    const own = [];
    const asked = [];
    const said = [];
    const elevated = [];
    let allow = false;
    const io = (env = {}) => ({
      say: (s) => said.push(s),
      out: () => {},
      env,
      home: d,
      probe: { platform: "win32", which: () => undefined, run: () => ({ status: 1, stdout: "", stderr: "" }) },
      run: (c, a) => (own.push([c, ...a]), { status: 1, stdout: "", stderr: "" }),
      program: async () => ({ status: 0, stdout: "", stderr: "" }),
      administrator: async () => {
        asked.push(1);
        return allow ? { run: async (c, a) => (elevated.push([c, ...a]), { status: 0, stdout: "", stderr: "" }), close: () => asked.push("closed") } : undefined;
      },
    });
    const args = ["service", "--role", "worker", "--run-as-system", "--data", data];
    assert.equal(await setupCommand(args, io()), 1);
    assert.match(said.join("\n"), /Windows needs your permission to change how Maison starts/);
    assert.deepEqual([asked, elevated], [[1], []]);
    allow = true;
    assert.equal(await setupCommand(args, io()), 0, said.join("\n"));
    assert.deepEqual(elevated.map((c) => c[0]), ["powershell.exe"]);
    assert.ok(!own.some((c) => /powershell|sc\.exe.*(stop|delete)/.test(c.join(" "))), "nothing is changed without the rights");
    assert.deepEqual(asked, [1, 1, "closed"]);
    // Over SSH there is no one to ask.
    assert.equal(await setupCommand(args, io({ SSH_CONNECTION: "1" })), 1);
    assert.match(said.at(-1), /can't ask for one over SSH/);
    assert.equal(asked.length, 3);
  } finally {
    rmQuiet(d);
  }
});
