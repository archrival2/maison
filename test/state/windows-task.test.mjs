// Maison on Windows runs from a scheduled task (packages/shared/src/windows-task.ts). What the task runs works the same
// on every OS, so it is tested for real here, with a small program in the worker's place. The task itself is made on
// Windows only: here its script is read.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ROOT, rmQuiet, tmpDir, waitFor } from "../helpers.mjs";
import { expandWin, held, hold, readWindowsPath, regValue, release, stopTask, taskEnv, taskRuns, windowsToolchainEnv } from "../../packages/shared/dist/index.js";
import { servicePlan, shown } from "../../packages/cli/dist/setup-service.js";
import { serviceState } from "../../packages/cli/dist/setup.js";

const TASK = pathToFileURL(path.join(ROOT, "packages/shared/dist/windows-task.js")).href;
let n = 0;

/** The task's program with a stand-in for the worker, as Windows would start it. */
function setUp(t, program) {
  const data = tmpDir("bm-task-");
  fs.mkdirSync(path.join(data, "config"));
  const name = `maison-test-${process.pid}-${++n}`;
  const entry = path.join(data, "entry.mjs");
  fs.writeFileSync(entry, `import fs from "node:fs"; import { runTask, onTaskStop } from ${JSON.stringify(TASK)};
const say = (s) => fs.appendFileSync(${JSON.stringify(path.join(data, "said"))}, s + "\\n");
if (process.argv[2] === "service") process.exit(await runTask({ role: "worker", data: ${JSON.stringify(data)}, entry: process.argv[1], name: ${JSON.stringify(name)}, restartMs: 100, stopMs: 1500 }));
setInterval(() => {}, 1000);
${program}`);
  const running = [];
  const start = () => {
    const p = spawn(process.execPath, [entry, "service"], { stdio: "ignore" });
    running.push(p);
    return { p, over: new Promise((r) => p.on("close", r)) };
  };
  t.after(() => {
    for (const p of running) p.kill("SIGKILL");
    release(data, "worker");
    rmQuiet(data);
  });
  const said = () => (fs.existsSync(path.join(data, "said")) ? fs.readFileSync(path.join(data, "said"), "utf8").trim().split("\n") : []);
  return { data, name, start, said, log: () => fs.readFileSync(path.join(data, "logs", "worker.service.log"), "utf8") };
}

test("the task's program gives the worker its environment, starts it again after a crash, and stops it in order", async (t) => {
  const s = setUp(t, `const first = !fs.existsSync(${JSON.stringify("./once")}); fs.writeFileSync("./once", "");
say(JSON.stringify([process.env.MAISON_HOME, process.env.MAISON_LOG_FILE, process.cwd()])); console.log("before its own log");
onTaskStop((why) => { say("stop: " + why); process.exit(0); });
if (first) process.exit(7);`);
  const task = s.start();
  await waitFor(() => s.said().length === 2, { what: "the second start" });
  assert.deepEqual(JSON.parse(s.said()[0]), [s.data, path.join(s.data, "logs", "worker.log"), fs.realpathSync(s.data)]);
  assert.match(s.log(), /before its own log[\s\S]*worker ended \(7\); starting it again/);
  assert.equal(taskRuns(s.name), true);
  // Every minute Windows tries again: a second one ends at once, and changes nothing.
  assert.equal(await s.start().over, 0);
  assert.equal(task.p.exitCode, null);
  await stopTask("worker", s.data, s.name);
  assert.equal(await task.over, 0);
  assert.equal(s.said().at(-1), "stop: stop");
  assert.equal(taskRuns(s.name), false);
  // Held stopped until whoever stopped it is done.
  assert.equal(await s.start().over, 0);
  assert.equal(s.said().filter((l) => l.startsWith("[")).length, 2, "not started while it's held");
  release(s.data, "worker");
  s.start();
  await waitFor(() => s.said().filter((l) => l.startsWith("[")).length === 3, { what: "a start after that" });
});

test("a worker that won't stop is ended, and one whose task has gone stops by itself", async (t) => {
  const stuck = setUp(t, `say("up");`);
  const a = stuck.start();
  await waitFor(() => stuck.said()[0] === "up", { what: "the start" });
  await stopTask("worker", stuck.data, stuck.name);
  assert.equal(await a.over, 0);
  assert.match(stuck.log(), /didn't stop within 1\.5 s, so it was ended/);

  const left = setUp(t, `say("up " + process.pid); onTaskStop((why) => { say(why); process.exit(0); });`);
  const b = left.start();
  const pid = Number((await waitFor(() => /^up (\d+)$/.exec(left.said()[0]), { what: "the start" }))[1]);
  b.p.kill("SIGKILL");
  // Windows ends the worker with its task (Node starts it in a job object), before it can say so.
  const runs = () => { try { return process.kill(pid, 0); } catch { return false; } };
  await waitFor(() => (process.platform === "win32" ? !runs() : left.said().at(-1) === "the task ended"), { what: "the worker's own end" });
});

test("a hold ends with the program that made it, and with a restart of the PC", (t) => {
  const d = tmpDir("bm-hold-");
  t.after(() => rmQuiet(d));
  assert.equal(held(d, "worker"), false);
  hold(d, "worker");
  assert.equal(held(d, "worker"), true);
  assert.equal(held(d, "coordinator"), false);
  const file = path.join(d, "service", "worker.hold");
  fs.utimesSync(file, 1, 1);
  assert.equal(held(d, "worker"), false, "from before the PC started, when the number was another program's");
  const gone = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim();
  fs.writeFileSync(file, gone);
  assert.equal(held(d, "worker"), false);
});

const base = { role: "worker", node: "C:\\Program Files\\nodejs\\node.exe", entry: "C:\\Program Files\\Maison\\lib\\worker.mjs", data: "C:\\Users\\Jo & co\\maison", platform: "win32" };
const scriptOf = (c) => Buffer.from(c.argv.at(-1), "base64").toString("utf16le");

test("the task runs as the user without a password, starts with the PC, and only an administrator changes it", () => {
  const plan = servicePlan({ ...base, account: { name: "PC\\o'brien" } });
  assert.equal(plan.commands.length, 1);
  const [make] = plan.commands;
  assert.ok(make.argv.join(" ").length < 32_000, "Windows' limit for a command line");
  assert.equal(make.input, undefined);
  const s = scriptOf(make);
  for (const part of ["<LogonType>S4U</LogonType>", "<RunLevel>LeastPrivilege</RunLevel>", "<BootTrigger />", "<Interval>PT1M</Interval>", "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>", "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>", "<DisallowStartIfOnBatteries>false<", "<StopIfGoingOnBatteries>false<", "$n = 'PC\\o''brien'"]) assert.ok(s.includes(part), part);
  assert.ok(s.includes("<Arguments>&quot;C:\\Program Files\\Maison\\lib\\worker.mjs&quot; service run --data &quot;C:\\Users\\Jo &amp; co\\maison&quot;</Arguments>"));
  assert.match(s, /D:P\(A;;FA;;;SY\)\(A;;FA;;;BA\)'[^\n]*\(A;;FRFX;;;\$sid\)/, "the user may start and read it");
  // An earlier Maison's service is turned off and stopped before there is a task, and deleted after.
  const at = (x) => (assert.ok(s.includes(x), x), s.indexOf(x));
  assert.ok(at("start= disabled") < at("sc.exe stop") && at("sc.exe stop") < at(".RegisterTask(") && at(".RegisterTask(") < at("sc.exe delete"));
  assert.match(s, /if \(\$old -and -not \$made\) \{ & sc\.exe config \$name start= delayed-auto/, "back as it was when the task can't be made");
  assert.match(shown(make), /^make the scheduled task maison-worker, which runs as PC\\o'brien$/);
});

test("with a password, it goes to Windows over standard input only; LocalSystem has neither", () => {
  const [make] = servicePlan({ ...base, account: { name: "PC\\u", password: "hunter2-s\u00e9cret" } }).commands;
  assert.equal(Buffer.from(make.input, "base64").toString("utf8"), "hunter2-s\u00e9cret");
  assert.doesNotMatch(scriptOf(make) + shown(make) + make.argv.join(" "), /hunter2/);
  assert.match(scriptOf(make), /<LogonType>Password<\/LogonType>/);
  const [system] = servicePlan({ ...base, account: { system: true } }).commands;
  assert.doesNotMatch(scriptOf(system), /<LogonType>/);
  assert.match(scriptOf(system), /'S-1-5-18'/);
});

test("removing turns the task off before it stops it; an earlier service goes with Windows' own tool", () => {
  const words = (o) => servicePlan({ ...base, ...o }).remove.map((c) => c.argv.join(" "));
  assert.deepEqual(words({ was: "task" }), [
    "schtasks.exe /change /tn maison-worker /disable",
    `${base.node} ${base.entry} service stop --data ${base.data}`,
    "schtasks.exe /end /tn maison-worker",
    "schtasks.exe /delete /tn maison-worker /f",
  ]);
  assert.deepEqual(words({ was: "service" }), ["sc.exe stop maison-worker", "sc.exe delete maison-worker"]);
});

test("setup sees the task, or the service of an earlier version", () => {
  const io = (there, runs = false) => ({ probe: { platform: "win32" }, taskRuns: () => runs, run: (cmd) => (cmd === there ? { status: 0, stdout: "        STATE              : 4  RUNNING \r\n", stderr: "" } : { status: 1, stdout: "", stderr: "" }) });
  assert.deepEqual(serviceState("worker", io("schtasks.exe", true)), { installed: true, active: true, unit: "maison-worker", detail: "running", was: "task" });
  assert.equal(serviceState("worker", io("schtasks.exe")).active, false);
  assert.deepEqual(serviceState("worker", io("sc.exe")), { installed: true, active: true, unit: "maison-worker", detail: "running", was: "service" });
  assert.equal(serviceState("worker", io("none")).installed, false);
});

test("a Windows worker runs with the system Path, this user's own and the per-user toolchains", () => {
  // As reg.exe prints them.
  const sysOut = "\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\r\n    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;%SystemRoot%;C:\\Program Files\\Git\\cmd;C:\\Program Files\\dotnet\\\r\n\r\n";
  const userOut = "\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\.cargo\\bin;%LOCALAPPDATA%\\Microsoft\\WinGet\\Links;C:\\Program Files\\Git\\cmd\r\n\r\n";
  const asked = [];
  const raw = readWindowsPath((cmd, args) => (asked.push([cmd, ...args].join(" ")), { status: 0, stdout: args[1].startsWith("HKLM") ? sysOut : userOut }));
  assert.deepEqual(asked, ["reg.exe query HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment /v Path", "reg.exe query HKCU\\Environment /v Path"]);
  assert.equal(raw.user, "%USERPROFILE%\\.cargo\\bin;%LOCALAPPDATA%\\Microsoft\\WinGet\\Links;C:\\Program Files\\Git\\cmd");
  assert.equal(regValue("    PATH    REG_SZ    C:\\x\r\n", "Path"), "C:\\x", "either type, any letter case");
  assert.equal(expandWin("%systemroot%\\x;%NOPE%", { SystemRoot: "C:\\Windows" }), "C:\\Windows\\x;%NOPE%");

  const home = "C:\\Users\\u";
  const o = { env: { SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", Path: "C:\\old" }, node: "C:\\Program Files\\nodejs\\node.exe", home, raw };
  const want = [
    "C:\\Program Files\\nodejs", "C:\\Windows\\system32", "C:\\Windows", "C:\\Program Files\\Git\\cmd", "C:\\Program Files\\dotnet\\",
    "C:\\Users\\u\\.cargo\\bin", "C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links", "C:\\Users\\u\\.dotnet", "C:\\Users\\u\\.dotnet\\tools",
  ].join(";");
  const env = taskEnv("worker", "D:\\maison", { ...o, exists: (p) => p === "C:\\Users\\u\\.dotnet" });
  assert.deepEqual([env.PATH, env.Path, env.DOTNET_ROOT, env.MAISON_HOME], [want, undefined, "C:\\Users\\u\\.dotnet", "D:\\maison"], "Git once, though both Paths have it");
  assert.equal(taskEnv("worker", "D:\\maison", { ...o, exists: () => false }).DOTNET_ROOT, undefined);
  // The coordinator, or a registry that couldn't be read: the PATH as Windows made it.
  assert.equal(taskEnv("coordinator", "D:\\maison", o).Path, "C:\\old");
  assert.equal(taskEnv("worker", "D:\\maison", { ...o, raw: { user: raw.user } }).Path, "C:\\old");
  assert.equal(windowsToolchainEnv(undefined, home), undefined);
});
