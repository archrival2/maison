// Setup's folder step: choose the data folder (config, keys, database, logs) and, for a worker, the work folder
// (workspaces, clones, job folders, caches: bulky and re-creatable, so it may be on a bigger disk). It shows each
// candidate's free space, asks (on a terminal), checks the folders can be written, makes them owner-only, and records
// the work folder in <data>/config/folders.json as `maison move-data` does.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const GB = 1024 ** 3;
/** Below these the installer warns: the database and logs need little; builds, clones and caches need a lot. */
export const LOW = { data: 2 * GB, work: 20 * GB };

const win = process.platform === "win32";
const toStderr = (s) => process.stderr.write(s + "\n");

/** "~/x" and relative paths made absolute. */
export function absolute(p) {
  const t = p.trim().replace(/^["']|["']$/g, "");
  const home = t === "~" || t.startsWith("~/") || t.startsWith("~\\") ? path.join(os.homedir(), t.slice(1)) : t;
  return path.resolve(home);
}

/** Free bytes where `p` is or would be (its nearest existing parent), undefined if unknown. */
export function freeAt(p) {
  let d = p;
  while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
  try {
    const s = fs.statfsSync(d);
    return s.bavail * s.bsize;
  } catch {
    return undefined;
  }
}

export const gb = (b) => (b === undefined ? "free space unknown" : `${(b / GB).toFixed(b < 10 * GB ? 1 : 0)} GB free`);

const inside = (child, parent) => {
  const r = path.relative(parent, child);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};

/** What a maison command, or this step, may have put in config before the machine is set up. */
const EARLY_CONFIG = new Set(["folders.json", "cli.json", "found-coordinator.json", "resolved-hosts.json", "asset-hashes.json"]);

/**
 * Whether a folder already holds Maison's own data (so reusing it is a reinstall, a repair or a restore, not a
 * stranger's folder): a data folder has a config file or the job database; a work folder has the worker's folders.
 */
export function maisonOwn(dir, kind) {
  const has = (n) => fs.existsSync(path.join(dir, n));
  if (kind === "work") return ["worker/ws", "worker/repos", "worker/jobs"].some(has) || (onlyProbeCache(path.join(dir, "worker")) && fs.readdirSync(dir).length === 1) || maisonOwn(dir, "data");
  if (["config/coordinator.json", "config/worker.json", "config/worker.left.json", "db/maison.db"].some(has)) return true;
  // What Maison leaves before the install goes further: config with the small files below, logs, and the results
  // setup keeps.
  const list = (d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((n) => !/^\.DS_Store$/.test(n)) : []);
  const early = (n) => n === "config" || n === "logs" || (n === "worker" && onlyProbeCache(path.join(dir, n)));
  return has("config") && list(dir).every(early) && list(path.join(dir, "config")).every((n) => EARLY_CONFIG.has(n));
}

/** All that Maison makes at the top of a data or work folder, and what the systems put in any folder. */
const OWN_NAMES =
  /^(artifacts|assets|backups|before-update|bundles|cache|config|coordinator|db|logs|msessions|releases|service|t|worker|\.metadata_never_index|\.(backup|restore)-\w+|\.maison-write-test-\d+|\.DS_Store|\.localized|\._.*|desktop\.ini|Thumbs\.db)$/;

/** What at the top of Maison's folder isn't Maison's: a person's own files, which must not go with it. */
export const othersIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !OWN_NAMES.test(n)) : []);

/** How many rows a table of the job database has, if this Node can read it (node:sqlite, Node 22.5+). */
async function countRows(db, table) {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const d = new DatabaseSync(db, { readOnly: true });
    try {
      return d.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    } finally {
      d.close();
    }
  } catch {
    return undefined;
  }
}

/** What Maison data a data folder holds, in words: "coordinator, 1,234 jobs, keys present; worker w1". */
export async function describeExisting(dir) {
  const has = (n) => fs.existsSync(path.join(dir, n));
  const parts = [];
  let keys = has("config/tls/ca.key") || has("config/secrets.json");
  if (has("config/coordinator.json") || has("db/maison.db")) {
    const co = ["coordinator"];
    if (has("db/maison.db")) {
      const db = path.join(dir, "db", "maison.db");
      const jobs = await countRows(db, "jobs");
      co.push(jobs === undefined ? "a job database" : `${jobs.toLocaleString("en-US")} job${jobs === 1 ? "" : "s"}`);
      if (((await countRows(db, "keys")) ?? 0) > 0) keys = true;
    }
    parts.push(co);
  }
  if (has("config/worker.json")) {
    const text = fs.readFileSync(path.join(dir, "config", "worker.json"), "utf8");
    const id = /"workerId"\s*:\s*"([^"]+)"/.exec(text)?.[1];
    if (/"(enrollmentToken|token|workerKey)"\s*:\s*"[^"]/.test(text)) keys = true;
    parts.push([id ? `worker ${id}` : "worker"]);
  }
  if (keys) parts[0].push("keys present");
  return parts.map((p) => p.join(", ")).join("; ");
}

/**
 * Whether a folder holds only the results setup itself keeps: `maison setup prereqs`, the wizard's first step,
 * writes worker/probe-cache.json into the default data folder before that folder is chosen. Its temporary file
 * (probe-cache.json.<pid>.tmp) counts too.
 */
function onlyProbeCache(dir) {
  try {
    return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).every((n) => /^probe-cache\.json(\.\d+\.tmp)?$/.test(n));
  } catch {
    return false;
  }
}

/**
 * When another data folder was chosen: the results `maison setup prereqs` kept in the default one move to the
 * chosen work folder, where the worker reads them, or go if it has its own already. Then the default folder's
 * worker folder, and the default folder itself, are removed if that left them empty, so no Maison folder stays that
 * the user never chose. Only that one file and empty folders are ever removed.
 */
export function adoptProbeCache(fromHome, toWork) {
  const src = path.join(fromHome, "worker", "probe-cache.json");
  const dst = path.join(toWork, "worker", "probe-cache.json");
  if (path.resolve(src) === path.resolve(dst) || !fs.existsSync(src)) return;
  try {
    if (!fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      try {
        fs.renameSync(src, dst);
      } catch {
        fs.copyFileSync(src, dst); // another disk
      }
    }
    fs.rmSync(src, { force: true });
    for (const d of [path.join(fromHome, "worker"), fromHome]) if (fs.existsSync(d) && !fs.readdirSync(d).length) fs.rmdirSync(d);
  } catch {
    // Only a cache: a copy left behind costs nothing but a line in leftovers.
  }
}

/**
 * Why `dir` can't be used for `kind` ("data" or "work"), or undefined. A folder that exists must be empty or
 * already Maison's: the installer makes it owner-only, which must not happen to a folder holding other things.
 */
export function problem(dir, kind, repo) {
  const vol = process.platform === "darwin" && /^\/Volumes\/[^/]+/.exec(dir)?.[0];
  if (vol && !fs.existsSync(vol)) return `${vol} isn't mounted: connect the disk first (or choose another folder)`;
  if (repo && inside(dir, repo)) return `${dir} is inside Maison's own folder, which updates replace: choose a folder outside it`;
  if (fs.existsSync(dir)) {
    if (!fs.statSync(dir).isDirectory()) return `${dir} is a file, not a folder`;
    const entries = fs.readdirSync(dir).filter((n) => !/^\.(DS_Store|localized)$/.test(n) && !(n === "worker" && onlyProbeCache(path.join(dir, n))));
    if (entries.length && !maisonOwn(dir, kind))
      return `${dir} already holds other files; choose a new or empty folder, e.g. ${path.join(dir, kind === "data" ? "maison-data" : "maison-work")}`;
  }
  return undefined;
}

/**
 * This process's account for icacls, as its SID ("*S-1-5-..."): a name built from USERDOMAIN and USERNAME doesn't
 * resolve for every account (a service's, a machine account), a SID always does.
 */
export function windowsAccount() {
  const r = spawnSync("whoami", ["/user", "/fo", "csv", "/nh"], { windowsHide: true, encoding: "utf8" });
  const sid = /"(S-1-[\d-]+)"/.exec(r.stdout ?? "")?.[1];
  if (sid) return `*${sid}`;
  return process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
}

// Who, other than those meant to, owns a folder that was there already or may use it: not this account, SYSTEM, the
// Administrators group and its members, Maison's own accounts (a service's, the one its task runs as), or an
// account that is gone. First the folder itself; then, with MAISON_WALK, everything in it, links not followed.
const WIN_STRANGERS = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$sid = [Security.Principal.SecurityIdentifier]
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$ok = @($me, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4')
$group = [ADSI]('WinNT://./' + $sid::new('S-1-5-32-544').Translate([Security.Principal.NTAccount]).Value.Split('\')[-1] + ',group')
$ok += @($group.Invoke('Members') | ForEach-Object { $sid::new([byte[]]$_.GetType().InvokeMember('objectSid', 'GetProperty', $null, $_, $null), 0).Value })
function AsSid($n) { try { if ($n -match '^S-1-') { $n } else { (New-Object Security.Principal.NTAccount ($n -replace '^\.\\', "$env:COMPUTERNAME\")).Translate($sid).Value } } catch { } }
# Only an administrator makes a service; a task counts when an administrator made it.
foreach ($s in Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\maison-*' -ErrorAction SilentlyContinue) { if ($s.ObjectName) { $ok += AsSid $s.ObjectName } }
try { $root = New-Object -ComObject Schedule.Service; $root.Connect(); $root = $root.GetFolder('\') } catch { $root = $null }
foreach ($n in 'maison-worker', 'maison-coordinator') {
  try { $t = $root.GetTask($n); $o = (New-Object Security.AccessControl.RawSecurityDescriptor $t.GetSecurityDescriptor(1)).Owner.Value; if ($ok -contains $o) { $ok += AsSid $t.Definition.Principal.UserId } } catch { }
}
$known = @{}
function Stranger($s) {
  if ($ok -contains $s -or $s -like 'S-1-5-80-*') { return $false } # a service's own account: only an administrator makes one
  if (-not $known.ContainsKey($s)) {
    try { $n = $sid::new($s).Translate([Security.Principal.NTAccount]).Value } catch { $n = '' }
    $known[$s] = [bool]$n
  }
  $known[$s]
}
function Look($item) {
  $acl = $item.GetAccessControl('Access, Owner')
  $owner = $acl.GetOwner($sid).Value
  $own = @($acl.GetAccessRules($true, $false, $sid) | ForEach-Object { $_.IdentityReference.Value } | Select-Object -Unique | Where-Object { Stranger $_ })
  @{ acl = $acl; owner = $owner; strange = (Stranger $owner); entries = ($own -join ',') }
}
$top = Get-Item -LiteralPath $env:MAISON_DIR -Force
if (-not $env:MAISON_WALK) {
  $l = Look $top
  # WriteData, AppendData, DeleteSubdirectoriesAndFiles, Delete, ChangePermissions, TakeOwnership, GENERIC_ALL, GENERIC_WRITE
  $write = 0x500D0046
  $writers = @($l.acl.GetAccessRules($true, $true, $sid) | Where-Object { $_.AccessControlType -eq 'Allow' -and ([int64]$_.FileSystemRights -band $write) } | ForEach-Object { $_.IdentityReference.Value } | Select-Object -Unique | Where-Object { Stranger $_ })
  "me=$me"; "owner=$($l.owner)"; "strange=$($l.strange)"; "entries=$($l.entries)"; "writers=$($writers -join ',')"
  exit 0
}
$todo = New-Object Collections.Generic.Stack[object]; $todo.Push($top)
while ($todo.Count) {
  foreach ($i in $todo.Pop().EnumerateFileSystemInfos()) {
    if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    try { $l = Look $i; if ($l.strange -or $l.entries) { "item=$($l.strange)|$($l.entries)|$($i.FullName)" } } catch { "unread=$($i.FullName)" }
    if ($i -is [IO.DirectoryInfo]) { $todo.Push($i) }
  }
}`;

function windowsLook(dir, walk) {
  // Without PSModulePath: PowerShell 7's own would keep Windows PowerShell from its modules.
  const env = { ...process.env, MAISON_DIR: dir, MAISON_WALK: walk ? "1" : "" };
  for (const k of Object.keys(env)) if (/^psmodulepath$/i.test(k)) delete env[k];
  const r = spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", WIN_STRANGERS], { windowsHide: true, encoding: "utf8", env, maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(((r.stdout ?? "") + (r.stderr ?? "")).trim().slice(-300) || `exit ${r.status}`);
  const lines = r.stdout.split(/\r?\n/);
  const all = (k) => lines.filter((l) => l.startsWith(`${k}=`)).map((l) => l.slice(k.length + 1));
  if (walk) return { items: all("item").map((l) => { const [owner, entries, ...p] = l.split("|"); return { owner: owner === "True", entries: entries.split(",").filter(Boolean), path: p.join("|") }; }), unread: all("unread") };
  const list = (k) => (all(k)[0] ?? "").split(",").filter(Boolean);
  return { me: all("me")[0], owner: all("owner")[0], strange: all("strange")[0] === "True", entries: list("entries"), writers: list("writers") };
}

function icacls(file, ...args) {
  const r = spawnSync("icacls", [file, ...args, "/Q"], { windowsHide: true, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`icacls ${file}: ${((r.stdout ?? "") + (r.stderr ?? "")).trim().slice(-300)}`);
}

const ADMINS = "*S-1-5-32-544";
/** Item by item, never with icacls /T: that goes through a link another account may have put there. */
const MANY = 300;

/** One file or folder: the Administrators group's when a stranger owned it, and without the strangers' entries. */
function takeBack(file, was) {
  if (was.owner) icacls(file, "/setowner", ADMINS);
  if (was.entries.length) icacls(file, "/remove", ...was.entries.map((s) => `*${s}`));
}

/** What is in a folder that others could use until now: theirs no more, or named when that is too much to change. */
function takeBackInside(dir, say) {
  const { items, unread } = windowsLook(dir, true);
  const left = [...unread];
  for (const [i, x] of items.entries()) {
    try {
      if (i >= MANY || fs.lstatSync(x.path).isSymbolicLink()) throw new Error("left");
      takeBack(x.path, x);
    } catch {
      left.push(x.path);
    }
  }
  say(
    `warning: another account of this PC could use ${dir} until now. Check that you know the files in it.` +
      (left.length ? ` It may still change ${left.length} of them, for example ${left[0]}. Use a new folder if you don't trust that account.` : ""),
  );
}

/**
 * Windows: the code that Maison's services run (a git checkout, and a maison.git mirror beside it) is for you and
 * administrators to change. A folder made at the top of a drive lets every signed-in user change
 * it; they keep reading. A folder no other account can change is left alone.
 */
export function restrictCheckout(repo, say = toStderr) {
  if (!win) return;
  for (const dir of [repo, path.join(path.dirname(repo), "maison.git")]) {
    if (!fs.existsSync(dir)) continue;
    const was = windowsLook(dir);
    if (!was.strange && !was.writers.length) continue;
    const full = [...new Set([`*${was.me}`, "*S-1-5-18", ADMINS, ...(was.strange ? [] : [`*${was.owner}`])])];
    icacls(dir, "/inheritance:r", "/grant:r", ...full.map((a) => `${a}:(OI)(CI)F`), "*S-1-5-32-545:(OI)(CI)RX");
    takeBack(dir, { owner: was.strange, entries: was.entries.filter((s) => s !== "S-1-5-32-545") });
    say(`other accounts of this PC can read ${dir} now, not change it`);
    takeBackInside(dir, say);
  }
}

/** Create `dir`, prove it can be written, and make it owner-only (on Windows: you, SYSTEM and Administrators). */
export function prepare(dir, say = toStderr) {
  const there = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const probe = path.join(dir, `.maison-write-test-${process.pid}`);
  try {
    fs.writeFileSync(probe, "ok");
  } catch (e) {
    throw new Error(`can't write in ${dir}: ${e.code ?? e.message}`);
  } finally {
    fs.rmSync(probe, { force: true });
  }
  if (!win) {
    const st = fs.statSync(dir);
    if (typeof process.getuid === "function" && st.uid !== process.getuid())
      throw new Error(`${dir} belongs to another user; choose a folder of your own`);
    fs.chmodSync(dir, 0o700);
  } else {
    let was;
    try {
      was = there ? windowsLook(dir) : undefined;
    } catch (e) {
      say(`warning: couldn't check which other accounts may use ${dir}: ${e.message}`);
    }
    icacls(dir, "/inheritance:r", "/grant:r", ...[windowsAccount(), "*S-1-5-18", ADMINS].map((a) => `${a}:(OI)(CI)F`));
    if (was?.strange || was?.entries.length) takeBack(dir, { owner: was.strange, entries: was.entries });
    if (was?.strange || was?.entries.length || was?.writers.length) takeBackInside(dir, say);
  }
}

const foldersFile = (data) => path.join(data, "config", "folders.json");

/** The work folder an earlier install recorded, if any. */
export function recordedWork(data) {
  try {
    const w = JSON.parse(fs.readFileSync(foldersFile(data), "utf8")).work;
    return typeof w === "string" && path.isAbsolute(w) ? w : undefined;
  } catch {
    return undefined;
  }
}

/** Record the work folder (or clear it when it is the data folder), owner-only, as move-data writes it. */
export function recordWork(data, work) {
  const f = foldersFile(data);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  if (path.resolve(work) === path.resolve(data)) {
    fs.rmSync(f, { force: true });
    return;
  }
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ work }, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, f);
}

/** The work folder already has a worker's folders (so changing it is a move, which `maison move-data` does safely). */
const hasWork = (dir) => ["worker/ws", "worker/repos", "worker/jobs"].some((n) => fs.existsSync(path.join(dir, n)));

/** Choose, check and make the folders. o.say takes the messages (stderr without it). */
export async function choose(o, ask) {
  const say = o.say ?? toStderr;
  const repo = o.repo ? absolute(o.repo) : undefined;
  // Warnings come after what was found, so "existing Maison data found" is the first thing said.
  const warnings = [];
  const pick = async (kind, given, fallback, what) => {
    let dir = absolute(given ?? fallback);
    let typed = false;
    for (;;) {
      const why = problem(dir, kind, repo);
      const free = freeAt(dir);
      // Maison's own earlier data (a reinstall, a repair, a restore): say what it is and keep it, nothing to ask.
      if (!why && maisonOwn(dir, kind) && fs.readdirSync(dir).length) {
        if (kind === "data") say(`existing Maison data found in ${dir} (${(await describeExisting(dir)) || "Maison's folders"}): keeping it`);
        else if (dir !== data) say(`existing work found in ${dir}: keeping it`);
        return dir;
      }
      if (!ask || given) {
        if (why) throw new Error(why);
        if (free !== undefined && free < LOW[kind]) warnings.push(`warning: ${dir} has only ${gb(free)}; the ${kind} folder wants ${LOW[kind] / GB} GB or more`);
        return dir;
      }
      if (why) say(why);
      const a = why || !typed ? await ask(`${what}\n  [${dir}] (${gb(free)}): `) : "";
      if (a.trim()) {
        dir = absolute(a);
        typed = true;
        continue;
      }
      if (why) continue;
      if (free !== undefined && free < LOW[kind]) {
        const ok = await ask(`  only ${gb(free)} there (${LOW[kind] / GB} GB or more is better); use it anyway? [y/N] `);
        if (!/^y/i.test(ok.trim())) {
          const other = (await ask("  another folder: ")).trim();
          if (!other) throw new Error(`no folder chosen for the ${kind === "data" ? "data" : "work"} folder`);
          dir = absolute(other);
          typed = true;
          continue;
        }
      }
      return dir;
    }
  };
  let data;
  data = await pick("data", o.data, o.defaultData, "Data folder: settings, keys, the job database and logs (small)");
  let work = data;
  if (o.role !== "coordinator") {
    const before = recordedWork(data);
    work = await pick("work", o.work, before ?? data, "Work folder: workspaces, clones, job folders and caches (large; another disk is fine)");
    const prev = before ?? data;
    if (path.resolve(work) !== path.resolve(prev) && hasWork(prev))
      throw new Error(`this worker's work is in ${prev}; to put it in ${work}, use \`maison worker move-data --to ${work}\`, which moves it safely`);
    if (path.resolve(work) !== path.resolve(prev) && path.resolve(prev) !== path.resolve(data) && fs.existsSync(prev))
      warnings.push(`work folder changed from ${prev} to ${work} (${prev} had no work; you can delete it)`);
  }
  for (const w of warnings) say(w);
  prepare(data, say);
  fs.mkdirSync(path.join(data, "config"), { recursive: true, mode: 0o700 });
  if (!win) fs.chmodSync(path.join(data, "config"), 0o700);
  fs.mkdirSync(path.join(data, "logs"), { recursive: true });
  if (work !== data) prepare(work, say);
  if (o.role !== "coordinator") recordWork(data, work);
  // The cache is in the default folder (o.cacheFrom when the offered default is another one, setup's earlier choice).
  const from = o.cacheFrom ?? o.defaultData;
  if (from) adoptProbeCache(absolute(from), work ?? data);
  say(`data folder: ${data} (${gb(freeAt(data))})${o.role === "coordinator" ? "" : `\nwork folder: ${work} (${gb(freeAt(work))})`}`);
  return { data, work };
}
