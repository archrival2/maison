// scripts/leftovers.sh and leftovers.ps1 list what Maison and Buildmesh left on a machine, and change nothing.
// leftovers.sh runs for real against a scratch HOME, with launchctl, systemctl, loginctl, dscl and getent stand-ins
// that log how they were called; leftovers.ps1 is checked for commands that change anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, tmpDir, rmQuiet } from "../helpers.mjs";

const mac = process.platform === "darwin";

/** Every file under `dir`, with its size and kind: what the run must leave as it was. */
function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      const st = fs.lstatSync(p);
      out.push(`${path.relative(dir, p)} ${st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : st.size}`);
      if (st.isDirectory() && !st.isSymbolicLink()) walk(p);
    }
  };
  walk(dir);
  return out;
}

test("leftovers.sh lists services, commands, folders and accounts of Maison and Buildmesh, and changes nothing", { skip: process.platform === "win32" }, (t) => {
  const base = tmpDir("bm-left-");
  t.after(() => rmQuiet(base));
  const home = path.join(base, "home");
  const fake = path.join(base, "fakebin");
  const pool = path.join(base, "pool");
  const calls = path.join(base, "calls.log");
  // Program folders anywhere, with no maison in their names: only the services say where they are.
  const checkout = path.join(base, "src", "pool code");
  const release = path.join(base, "apps", "m");
  fs.mkdirSync(path.join(checkout, "packages", "coordinator", "dist"), { recursive: true });
  fs.mkdirSync(path.join(release, "v1", "lib"), { recursive: true });
  fs.symlinkSync("v1", path.join(release, "current"));
  for (const d of [home, fake, path.join(pool, "maison-5j-helper-clone"), path.join(pool, "buildmesh-data"), path.join(pool, "other-project")]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(pool, "maison-5j-helper-clone", "x"), "12345");
  for (const c of ["launchctl", "systemctl", "loginctl", "dscl", "getent"]) {
    const answer = c === "dscl" ? 'case "$*" in *Users*) echo maison-job1; echo someone ;; *Groups*) echo maison-jobs ;; esac' : c === "getent" ? 'case "$1" in passwd) echo "maison-job1:x:1:1::/:/bin/false"; echo "someone:x:2:2::/:/bin/sh" ;; group) echo "maison-jobs:x:3:" ;; esac' : c === "systemctl" ? "echo active" : c === "loginctl" ? "echo yes" : "exit 0";
    fs.writeFileSync(path.join(fake, c), `#!/bin/sh\necho "${c} $*" >> "${calls}"\n${answer}\n`);
    fs.chmodSync(path.join(fake, c), 0o755);
  }
  // A command on PATH, and the services under their old and new names.
  fs.writeFileSync(path.join(fake, "maison"), "#!/bin/sh\n");
  fs.chmodSync(path.join(fake, "maison"), 0o755);
  if (mac) {
    const agents = path.join(home, "Library", "LaunchAgents");
    fs.mkdirSync(agents, { recursive: true });
    for (const l of ["com.buildmesh.worker", "com.example.other"]) fs.writeFileSync(path.join(agents, `${l}.plist`), "<plist/>");
    // As older installs wrote it (the script in a sh -c line), and as setup service writes it (the script as its own string).
    fs.writeFileSync(path.join(agents, "com.maison.coordinator.plist"), `<plist><array><string>/bin/sh</string><string>-c</string><string>ENTRY='${checkout}/packages/coordinator/dist/index.js'; exec node "$ENTRY"</string></array></plist>`);
    fs.writeFileSync(path.join(agents, "io.github.archrival2.maison.worker.plist"), `<plist><array><string>/usr/bin/node</string><string>${release}/current/lib/worker.mjs</string></array></plist>`);
    fs.mkdirSync(path.join(home, "Library", "Application Support", "maison"), { recursive: true });
  } else {
    const units = path.join(home, ".config", "systemd", "user");
    fs.mkdirSync(units, { recursive: true });
    for (const u of ["buildmesh-worker.service", "other.service"]) fs.writeFileSync(path.join(units, u), "[Unit]\n");
    fs.writeFileSync(path.join(units, "maison-coordinator.service"), `[Service]\nExecStart=/usr/bin/node "${checkout}/packages/coordinator/dist/index.js" run\n`);
    fs.writeFileSync(path.join(units, "maison-worker.service"), `[Service]\nExecStart="/usr/bin/node" "${release}/current/lib/worker.mjs" run\n`);
    fs.mkdirSync(path.join(home, ".local", "share", "maison"), { recursive: true });
  }
  fs.mkdirSync(path.join(home, ".local", "opt", "maison", "maison-0.2.0-abc1234"), { recursive: true });
  fs.symlinkSync("maison-0.2.0-abc1234", path.join(home, ".local", "opt", "maison", "current"));
  const before = snapshot(base);

  const env = { PATH: `${fake}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home };
  const r = spawnSync("bash", [path.join(ROOT, "scripts", "leftovers.sh"), pool, path.join(base, "missing")], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  if (mac) {
    assert.match(out, /plist +\S+io\.github\.archrival2\.maison\.worker\.plist/);
    assert.match(out, /plist +\S+com\.maison\.coordinator\.plist/);
    assert.match(out, /plist +\S+com\.buildmesh\.worker\.plist/);
    assert.match(out, /folder +\S+Application Support\/maison/);
  } else {
    assert.match(out, /unit +\S+maison-worker\.service +\(active\)/);
    assert.match(out, /unit +\S+buildmesh-worker\.service/);
    assert.match(out, /linger +\S+ +\(services keep running after you sign out\)/);
    assert.match(out, /folder +\S+\.local\/share\/maison/);
  }
  assert.doesNotMatch(out, /other(\.service|-project)|com\.example/, "only Maison's and Buildmesh's");
  // Each service's program folder, from the service's own file: a checkout's root, a release's link (and where it points).
  assert.match(out, new RegExp(`program +${checkout.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} +\\(\\S+, run by (com\\.maison\\.coordinator|maison-coordinator\\.service)\\)`));
  const re = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(out, new RegExp(`program +${re(release)}/current +\\(-> v1, run by (${re("io.github.archrival2.maison.worker")}|maison-worker\\.service)\\)`));
  assert.match(out, /program +\? +\(com\.buildmesh\.worker names no \.js or \.mjs program|program +\? +\(buildmesh-worker\.service names no/);
  assert.match(out, new RegExp(`command +${fake}/maison`));
  assert.match(out, /folder +\S+\.local\/opt\/maison\b/);
  assert.match(out, /folder +\S+maison-5j-helper-clone +\(\S+\)/);
  assert.match(out, /folder +\S+buildmesh-data/);
  assert.match(out, /\(no folder \S+missing\)/);
  assert.match(out, /account +maison-job1/);
  assert.match(out, /group +maison-jobs/);
  assert.doesNotMatch(out, /someone/);

  assert.deepEqual(snapshot(base).filter((l) => !l.startsWith("calls.log")), before, "nothing was created, changed or removed");
  const used = fs.readFileSync(calls, "utf8").trim().split("\n");
  for (const c of used) assert.match(c, /^(launchctl print |systemctl (--user )?is-active |loginctl show-user |dscl \. -list |getent (passwd|group))/, `only reads: ${c}`);
});

test("leftovers.sh and leftovers.ps1 have no command that deletes, stops or changes anything", () => {
  // Output goes only to the terminal: the one redirect allowed is to /dev/null (and 2>&1); "->" is printed text.
  const quiet = (s) => s.replace(/"-> /g, "").replace(/\d?>\s*\/dev\/null|\d>&\d/g, "");
  // Quoted text (grep and sed patterns, printed words) can hold ">" without redirecting anything.
  const unquoted = (s) => s.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'[^']*'/g, "''");
  const sh = unquoted(quiet(fs.readFileSync(path.join(ROOT, "scripts", "leftovers.sh"), "utf8").replace(/^#.*$/gm, "")));
  for (const bad of [/\brm\b/, /\bmv\b/, /\bkill/, /\bunload\b|\bbootout\b/, /systemctl[^\n]*\b(stop|disable|restart|start)\b/, /\bsudo\b/, /\btee\b|>/]) assert.doesNotMatch(sh, bad);
  // PowerShell's own quoting: '' inside single quotes, a backtick before a character inside double quotes.
  const psUnquoted = (s) => s.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"`]|`.)*"/g, '""');
  const ps = psUnquoted(quiet(fs.readFileSync(path.join(ROOT, "scripts", "leftovers.ps1"), "utf8").replace(/<#[\s\S]*?#>/, "").replace(/^\s*#.*$/gm, "")));
  for (const bad of [/Remove-|Stop-|Set-|New-|Disable-|Unregister-|Rename-|Move-|Clear-/i, /\bsc(\.exe)?\s+(stop|delete|config|sdset)/i, /\bschtasks\b/i, /\breg(\.exe)?\s+(add|delete)/i, /Out-File|>/]) assert.doesNotMatch(ps, bad);
  const psRaw = fs.readFileSync(path.join(ROOT, "scripts", "leftovers.ps1"), "utf8");
  assert.match(psRaw, /Win32_Service/);
  assert.match(psRaw, /GetEnvironmentVariable\('Path'/);
});

test("leftovers.ps1 runs on Windows, only reading, and finds the program folder of the service running this test", { skip: process.platform !== "win32" }, () => {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "scripts", "leftovers.ps1")], { encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const h of ["# services", "# program folders (what each service runs)", "# commands", "# folders", "# accounts"]) assert.ok(r.stdout.includes(h), h);
  // A pool worker runs its jobs from a service; that service's program folder is listed, and isn't unknown.
  if (/^service +maison-worker /m.test(r.stdout)) assert.match(r.stdout, /^program +[A-Za-z]:\\\S.* run by .*maison-worker/m, r.stdout);
});
