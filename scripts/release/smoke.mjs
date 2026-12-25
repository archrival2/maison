// Does a release run on this machine? A coordinator and a worker from the release form a pool of their own
// (keys and HTTPS on, as a new install has them; the worker joins with a join code) and run a job, while every
// process started is watched for a compiler or a package build (none may run). The machine's own Node runs it all:
// Node is a prerequisite, like git.
//
//   node scripts/release/smoke.mjs <release folder> [--keep] [--clean-path]
//
// --clean-path: everything it starts gets only the system's own folders, Node's and git's on PATH (no compilers or
// SDKs that happen to be on this one). Prints PASS, SKIP and FAIL lines; exits 0 when everything passed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import readline from "node:readline";
import { spawn, execFileSync } from "node:child_process";

const rel = path.resolve(process.argv[2] ?? "release");
const win = process.platform === "win32";
if (process.argv.includes("--clean-path")) {
  const gitDir = (() => {
    try {
      const out = execFileSync(win ? "where" : "sh", win ? ["git"] : ["-c", "command -v git"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      return path.dirname(out.trim().split(/\r?\n/)[0]);
    } catch {
      return undefined;
    }
  })();
  const sys = process.env.SystemRoot ?? "C:\\Windows";
  const base = win ? [path.join(sys, "System32"), sys, path.join(sys, "System32", "WindowsPowerShell", "v1.0")] : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const nodeDir = path.dirname(process.execPath);
  process.env.PATH = [...base, ...[nodeDir, gitDir].filter((d) => d && !base.includes(d))].join(path.delimiter);
  for (const k of Object.keys(process.env)) if (/^(NODE_|NPM_|npm_)/.test(k)) delete process.env[k];
}
const NODE = process.execPath;
const DISPATCH = path.join(rel, "lib", "maison.mjs");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "maison-smoke-"));
const results = [];
const check = (ok, what, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
/** Run a release program to completion, watched like the others (its pid is known while it runs). */
function runWatched(exe, args, o = {}) {
  return new Promise((resolve) => {
    const c = spawn(exe, args, { ...o, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    children.push(c);
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.stdin.end(o.input ?? "");
    const t = setTimeout(() => c.kill(), o.timeout ?? 600_000);
    c.on("error", (e) => (stderr += String(e)));
    c.on("close", (status) => {
      clearTimeout(t);
      resolve({ status, stdout, stderr });
    });
  });
}

// Compilers, linkers and package builds: none may start while the release installs, starts or runs a job.
// A compiler counts unless it only answers a version query; a tool that also does other things (npm, python, dotnet)
// counts when its command line builds or installs something.
const COMPILER = /^(cc|c\+\+|gcc|g\+\+|clang|clang\+\+|cl|link|csc|vbc|ld|ld\.lld|lld|swiftc|rustc|tsc|node-gyp|make|gmake|ninja|cmake)(\.exe)?$/i;
const MULTI = /^(npm|npx|pnpm|yarn|node|python[\d.]*|pip[\d.]*|go|cargo|dotnet|msbuild|xcodebuild|swift|gradle|mvn)(\.exe)?$/i;
const BUILDS = /\s(install|ci|i|add|build|rebuild|compile|publish|restore|pack|prebuild|setup\.py|bdist\w*|sdist|configure)(\s|$)/i;
const isBuild = (name, cmd) => (COMPILER.test(name) && !VERSION_QUERY.test(cmd)) || (MULTI.test(name) && BUILDS.test(cmd));
/** The one compiler allowed: Windows' own, started by PowerShell for the worker's job objects (WINDOWS_JOBS in procs.ts). */
const allowed = (name, parent) => /^csc\.exe$/i.test(name) && /^powershell\.exe$/i.test(parent);
const seen = new Set();
const probes = new Set();
let watched = 0;
// A tool's version query is how the worker learns what a machine has (python3 --version): a probe, not a build.
// The command ends in a version flag (python3 -m pytest --version included), or has no arguments at all.
const VERSION_QUERY = /^\s*\S+\s*$|\s(--version|-V|version|--help)\s*$/;
/** Every process on the machine: [pid, parent pid, program name, command line]. (Windows: windowsLooks.) */
function processes() {
  try {
    // Linux: /proc itself (a minimal system has no ps).
    if (process.platform === "linux") {
      const out = [];
      for (const d of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(d)) continue;
        try {
          const stat = fs.readFileSync(`/proc/${d}/stat`, "utf8");
          const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
          const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
          const argv = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").filter(Boolean);
          const exe = argv[0] ? path.basename(argv[0]) : name;
          out.push([Number(d), ppid, exe, [exe, ...argv.slice(1)].join(" ")]);
        } catch {}
      }
      return out;
    }
    // comm (the program) and args (its command line) separately: args' first word may be a full path with spaces.
    const comm = new Map(execFileSync("ps", ["-A", "-o", "pid=,comm="], { encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => [Number(m[1]), path.basename(m[2].trim())]));
    return execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8", maxBuffer: 64 << 20 })
      .split("\n")
      .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
      .filter(Boolean)
      .map((m) => {
        const name = comm.get(Number(m[1])) ?? path.basename(m[3].split(" ")[0]);
        const i = m[3].indexOf(name);
        return [Number(m[1]), Number(m[2]), name, name + (i >= 0 ? m[3].slice(i + name.length) : "")];
      });
  } catch {
    return [];
  }
}
// Only what the release's own processes start (this machine may be busy with other work): the descendants of the
// programs this run starts.
function look(all) {
  const mine = new Set(children.map((c) => c.pid));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of all) if (mine.has(ppid) && !mine.has(pid)) (mine.add(pid), (grew = true));
  }
  watched = Math.max(watched, mine.size);
  for (const [pid, ppid, name, cmd] of all)
    // Node running the release's own code is Maison itself, not a tool.
    if (mine.has(pid) && (COMPILER.test(name) || MULTI.test(name)) && !cmd.includes(rel)) {
      const known = allowed(name, all.find((p) => p[0] === ppid)?.[2]);
      (isBuild(name, cmd) && !known ? seen : probes).add(cmd.slice(0, 160) || name);
    }
}
/**
 * Windows: one PowerShell looks again and again, over ten times a second: a compiler can be gone in a moment.
 * shortcut: one gone within about 0.1 s is missed now and then; Windows' own reports of each start got lost on one machine.
 */
async function windowsLooks() {
  const p = spawn("powershell.exe", ["-NoProfile", "-Command", "$q = [wmisearcher]'SELECT ProcessId,ParentProcessId,Name,CommandLine FROM Win32_Process'; while ($true) { $o = foreach ($p in $q.Get()) { \"$($p['ProcessId'])`t$($p['ParentProcessId'])`t$($p['Name'])`t$($p['CommandLine'])\" }; [Console]::Out.WriteLine(($o -join \"`n\") + \"`n.\") }"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let all = [];
  for await (const l of readline.createInterface({ input: p.stdout })) {
    const [pid, ppid, name, ...cmd] = l.split("\t");
    if (name) all.push([Number(pid), Number(ppid), name.trim(), cmd.join("\t").trim().replace(/^"[^"]*"|^\S+/, name.trim())]);
    if (l !== ".") continue;
    look(all);
    all = [];
    if (!watching) break;
  }
  p.kill();
}
let watching = true;
const watcher = win
  ? windowsLooks()
  : (async () => {
      while (watching) {
        look(processes());
        await sleep(150);
      }
    })();

const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => r(port));
    });
  });

try {
  // 1. The release's own Node check, then each program and the launcher.
  const manifest = JSON.parse(fs.readFileSync(path.join(rel, "manifest.json"), "utf8"));
  console.log(`      node ${process.versions.node} at ${process.execPath}; the release needs ${manifest.nodeMin}`);
  check(manifest.targets?.includes("any") || manifest.targets?.includes(`${win ? "win" : process.platform}-${process.arch}`), "the release is for this machine", JSON.stringify(manifest.targets));
  for (const p of ["coordinator", "worker", "helper"]) {
    const r = await runWatched(NODE, [DISPATCH, p, "--version"], { timeout: 60_000 });
    check(r.status === 0 && r.stdout.startsWith(`maison-${p} ${manifest.version} (`), `maison ${p} --version`, (r.stdout || r.stderr).trim().split("\n")[0]);
  }
  // The launcher finds node itself (bin/maison, or bin/maison.cmd through cmd.exe).
  const launch = win
    ? await runWatched(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${path.join(rel, "bin", "maison.cmd")}" worker --version`], { timeout: 60_000, windowsVerbatimArguments: true })
    : await runWatched(path.join(rel, "bin", "maison"), ["worker", "--version"], { timeout: 60_000 });
  check(launch.status === 0 && launch.stdout.startsWith("maison-worker "), `the launcher (bin/maison${win ? ".cmd" : ""}) finds node`, (launch.stdout || launch.stderr).trim().split("\n")[0]);
  const help = await runWatched(NODE, [DISPATCH, "--help"], { timeout: 60_000 });
  check(help.status === 0 && /maison/.test(help.stdout), "maison --help (the CLI)");

  // 2. A coordinator as a new install sets one up: keys and HTTPS on.
  const port = await freePort();
  const coHome = path.join(work, "coordinator");
  const coEnv = { ...process.env, MAISON_HOME: coHome, MAISON_PORT: String(port) };
  const ci = await runWatched(NODE, [DISPATCH, "coordinator", "init", "--port", String(port)], { env: coEnv });
  check(ci.status === 0, "the coordinator sets itself up (init)", (ci.stdout + ci.stderr).trim().split("\n").pop());
  const cfgFile = path.join(coHome, "config", "coordinator.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, host: "127.0.0.1", mdns: false, publicUrl: `https://127.0.0.1:${port}`, allowedHosts: ["127.0.0.1"], sandbox: { ...cfg.sandbox, trustedRepos: ["maison-smoke"] } }, null, 2));
  const key = (await runWatched(NODE, [DISPATCH, "coordinator", "key", "create", "smoke", "--scopes", "owner"], { env: coEnv })).stdout.trim().split(/\s+/).pop();
  const co = spawn(NODE, [DISPATCH, "coordinator", "run"], { env: { ...coEnv, MAISON_LOG_FILE: path.join(work, "coordinator.log") }, stdio: "ignore", windowsHide: true });
  children.push(co);
  const url = `https://127.0.0.1:${port}`;
  const cliHome = path.join(work, "cli");
  const env = { ...process.env, MAISON_HOME: cliHome, MAISON_URL: url };
  const cli = (...a) => runWatched(NODE, [DISPATCH, ...a], { env, timeout: 300_000 });
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    await sleep(500);
    up = await new Promise((r) => net.connect(port, "127.0.0.1").on("connect", function () { this.destroy(); r(true); }).on("error", () => r(false)));
  }
  check(up, "the coordinator listens");
  // The CLI pins the coordinator's certificate and keeps the key (stdin).
  const cfgd = await runWatched(NODE, [DISPATCH, "config", "--url", url, "--token-stdin"], { env, input: key });
  check(cfgd.status === 0, "the CLI trusts the coordinator (HTTPS, its pin) and keeps the owner key", (cfgd.stdout + cfgd.stderr).trim().split("\n").pop());

  // 3. A worker joins with a join code, as an unattended install does.
  const code = (await cli("join-code", "--uses", "2", "--expires", "30")).stdout.trim();
  check(/\S/.test(code), "a join code");
  const wHome = path.join(work, "worker");
  const wEnv = { ...process.env, MAISON_HOME: wHome, MAISON_LOG_FILE: path.join(work, "worker.log") };
  fs.mkdirSync(wHome, { recursive: true }); // an installer makes it (its folder step)
  // Maison itself is under test, not this machine's toolchains: no capability self-tests (apple's builds a tiny
  // app with the Mac's swift). Version queries of tools still run, and are listed.
  const init = await runWatched(NODE, [DISPATCH, "worker", "init", "--url", url, "--join", code, "--id", "smoke-1", "--max-jobs", "1"], { env: wEnv, encoding: "utf8", windowsHide: true, timeout: 600_000 });
  const joined = (() => {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(wHome, "config", "worker.json"), "utf8"));
      return !!c.enrollmentToken && !!c.coordinatorPin;
    } catch {
      return false;
    }
  })();
  check(init.status === 0 && joined, "the worker joins with the code (its own key and the coordinator's pin saved)", (init.stdout + init.stderr).trim().split("\n").pop());
  const wCfg = path.join(wHome, "config", "worker.json");
  if (fs.existsSync(wCfg)) fs.writeFileSync(wCfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(wCfg, "utf8")), probeCapabilities: false }, null, 2));
  const w = spawn(NODE, [DISPATCH, "worker", "run"], { env: wEnv, stdio: "ignore", windowsHide: true });
  children.push(w);
  let online = false;
  for (let i = 0; i < 240 && !online; i++) {
    await sleep(500);
    try {
      online = JSON.parse((await cli("workers", "--json")).stdout).some((x) => x.workerId === "smoke-1" && x.online);
    } catch {}
  }
  check(online, "the worker is online, with its own key");
  // maison setup from the release: what is set up here, and the prerequisites it checks.
  const st = await runWatched(NODE, [DISPATCH, "setup", "status", "--json", "--data", wHome], { env: wEnv, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  let stj = {};
  try {
    stj = JSON.parse(st.stdout);
  } catch {}
  check(st.status === 0 && stj.role === "worker" && stj.joined === true && !!stj.fingerprint, "maison setup status sees the joined worker", (st.stdout || st.stderr).trim().slice(0, 160));
  const pre = await runWatched(NODE, [DISPATCH, "setup", "prereqs", "--json"], { env: wEnv, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  let prej = {};
  try {
    prej = JSON.parse(pre.stdout);
  } catch {}
  const node = prej.prereqs?.find((x) => x.name === "node");
  check(node?.ok === true && node.version === process.versions.node, "maison setup prereqs finds this Node", (prej.prereqs ?? []).map((x) => `${x.name} ${x.ok ? "ok" : "missing"}`).join(", ") || pre.stderr.trim().slice(0, 160));

  // 4. A job runs on it (git is Maison's one prerequisite; a bare system without it stops at the join).
  const hasGit = (() => {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
      return true;
    } catch {
      return false;
    }
  })();
  if (!hasGit) console.log("SKIP  a job runs and passes  (no git on this machine: Maison needs it to send work)");
  else {
  // Trusted in the coordinator's config (above), as an owner's own repo is: jobs from others need a sandbox, which a
  // container or a Windows machine doesn't have.
  const repo = path.join(work, "maison-smoke");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "hello.txt"), "hello from a release\n");
  // git is Maison's one prerequisite (the installers offer it).
  const g = (...a) => execFileSync("git", a, { cwd: repo, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "smoke", GIT_AUTHOR_EMAIL: "smoke@localhost", GIT_COMMITTER_NAME: "smoke", GIT_COMMITTER_EMAIL: "smoke@localhost" } });
  g("init", "-q");
  g("add", "-A");
  g("commit", "-q", "-m", "smoke");
  const job = await runWatched(NODE, [DISPATCH, "run", ".", "--worker", "smoke-1", "--type", "shell", "--command", win ? "type hello.txt" : "cat hello.txt"], { cwd: repo, env, encoding: "utf8", windowsHide: true, timeout: 600_000 });
  const passed = job.status === 0 && /passed/.test(job.stdout + job.stderr);
  check(passed, "a job runs and passes", (job.stdout + job.stderr).trim().split("\n").filter(Boolean).slice(-1)[0]);
  const id = (job.stdout + job.stderr).match(/j-[0-9a-f]{10}/)?.[0];
  if (!passed && id) {
    const log = await runWatched(NODE, [DISPATCH, "logs", id, "--budget", "0"], { cwd: repo, env, encoding: "utf8", windowsHide: true, timeout: 60_000 });
    console.log(`--- the job's log (${id})\n${(log.stdout + log.stderr).trim().split("\n").slice(-30).join("\n")}`);
  }
  }
} catch (e) {
  check(false, "the smoke run", e.message.split("\n")[0]);
} finally {
  watching = false;
  await watcher;
  if (probes.size) console.log(`      tools queried (probes, allowed): ${[...probes].join("; ")}`);
  check(seen.size === 0 && watched > 0, "no compiler or package build ran", seen.size ? [...seen].join("; ") : `up to ${watched} of the release's processes watched throughout`);
  for (const c of children) c.kill();
  await sleep(1500);
  const ok = results.every(Boolean);
  if (!ok)
    for (const l of ["coordinator.log", "worker.log"]) {
      try {
        const t = fs.readFileSync(path.join(work, l), "utf8").trim().split("\n").slice(-15);
        console.log(`--- ${l} (last lines)\n${t.join("\n")}`);
      } catch {}
    }
  console.log(ok ? `SMOKE PASSED (${results.length} checks)` : `SMOKE FAILED (${results.filter((x) => !x).length} of ${results.length})`);
  if (!process.argv.includes("--keep")) fs.rmSync(work, { recursive: true, force: true });
  else console.log(`kept ${work}`);
  process.exit(ok ? 0 : 1);
}
