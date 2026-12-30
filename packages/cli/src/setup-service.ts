// `maison setup service`: the coordinator and worker as services, written plan-then-apply (as the helper's
// install.ts does). A plan is files plus commands; it can be shown, applied, or undone. Every kind of install has the
// same names: launchd agents io.github.archrival2.maison.<role> (macOS; com.maison.<role> in older installs), systemd user units
// maison-<role>.service (Linux), scheduled tasks maison-<role> (Windows; services before 0.2). Each runs
// `<node> <entry> run` with the absolute Node path setup found.
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { launchdLabel, legacyLaunchdLabel, taskName } from "@maison/shared";

export type Role = "coordinator" | "worker";

export interface ServiceCommand {
  argv: string[];
  /** Failure doesn't stop the plan (stopping a service that isn't there). */
  mayFail?: boolean;
  /** What it does, shown in place of a command that is a script. */
  say?: string;
  /** Written to its standard input: a Windows password, which never goes on a command line or into a log. */
  input?: string;
}

export interface ServicePlan {
  os: "macos" | "linux" | "windows";
  role: Role;
  /** launchd label, systemd unit or Windows task name. */
  name: string;
  files: { path: string; content: string; encoding?: "utf8" | "utf16le" }[];
  commands: ServiceCommand[];
  /** Run after `commands` to start it now (launchd starts an agent when it is bootstrapped: none there). */
  start: ServiceCommand[];
  remove: ServiceCommand[];
  /** Files to delete when removing (the plan's own files). */
  removeFiles: string[];
  log: string;
  /** A note for the user after it's applied (lingering on Linux). */
  note?: string;
}

/** LocalSystem, or a user (DOMAIN\user). With their password, shared folders and saved sign-ins work too. */
export type WindowsAccount = { system: true } | { name: string; password?: string };

export interface ServiceOptions {
  role: Role;
  node: string;
  /** The program's entry (lib/<role>.mjs in a release, packages/<role>/dist/index.js in a checkout). */
  entry: string;
  data: string;
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
  user?: string;
  /** Windows: the account Maison runs as. */
  account?: WindowsAccount;
  /** Windows, when removing: what is there. Earlier versions made a service. */
  was?: "service" | "task";
  /** The PATH services see; the node's own folder always comes first. */
  extraPath?: string[];
  /** For tests: whether a folder exists, and the environment setup runs in (DOTNET_ROOT). */
  exists?: (p: string) => boolean;
  env?: NodeJS.ProcessEnv;
}

/**
 * The worker's toolchains on macOS and Linux: a service doesn't read the login shell, so the folders the
 * usual per-user installers use are put on its PATH: ~/.dotnet (dotnet-install.sh)
 * and its tools, ~/.cargo/bin (rustup) and /usr/local/go/bin (Go's own tarball and pkg). All of them, whether they
 * exist yet or not, so a toolchain installed later is found when the worker probes again. DOTNET_ROOT is the one
 * setup runs with, else ~/.dotnet when it exists, else Homebrew's dotnet on macOS when that exists.
 */
export function toolchainEnv(platform: NodeJS.Platform, home: string, exists: (p: string) => boolean = fs.existsSync, env: NodeJS.ProcessEnv = process.env): { path: string[]; dotnetRoot?: string } {
  const P = nodePath.posix;
  const path = [P.join(home, ".dotnet"), P.join(home, ".dotnet", "tools"), P.join(home, ".cargo", "bin"), "/usr/local/go/bin"];
  const brewDotnet = ["/opt/homebrew/opt/dotnet/libexec", "/usr/local/opt/dotnet/libexec"];
  const dotnetRoot = env.DOTNET_ROOT || [P.join(home, ".dotnet"), ...(platform === "darwin" ? brewDotnet : [])].find((d) => exists(d));
  return { path, ...(dotnetRoot ? { dotnetRoot } : {}) };
}

const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** A single-quoted sh word. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** A systemd word: quoted, with backslashes, quotes and % escaped. */
const sdWord = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
/** A Windows command-line word (CreateProcess rules). */
export const winWord = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"` : s);

/**
 * A node path that survives upgrades: Homebrew's versioned Cellar path becomes its stable opt/ link when that exists
 * (/opt/homebrew/Cellar/node@24/24.24.0/bin/node -> /opt/homebrew/opt/node@24/bin/node). As the helper's install.ts.
 */
export function stableNode(execPath = process.execPath, exists: (p: string) => boolean = fs.existsSync): string {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (m) {
    const opt = `${m[1]}/opt/${m[2]}/bin/node`;
    if (exists(opt)) return opt;
  }
  return execPath;
}

/** A PowerShell single-quoted string. */
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * What an administrator runs to make the Windows task (packages/shared/src/windows-task.ts). It takes the place of a
 * service that an earlier Maison made, which is stopped and turned off first, or two would run. Without a password the
 * task signs in as the user by itself ("S4U"): everything on this PC works, shared folders on the network don't. The
 * user may start the task and read it, so updates and moves need no administrator. Changing it takes one.
 */
function registerTask(name: string, account: WindowsAccount, exec: { command: string; args: string; dir: string }): ServiceCommand {
  const system = "system" in account;
  const password = system ? undefined : account.password;
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Runs Maison in the background. Made by maison setup, and removed with Maison.</Description></RegistrationInfo>
  <Triggers>
    <BootTrigger />
    <TimeTrigger><Repetition><Interval>PT1M</Interval></Repetition><StartBoundary>2026-01-01T00:00:00</StartBoundary></TimeTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>@SID@</UserId>${system ? "" : `<LogonType>${password ? "Password" : "S4U"}</LogonType>`}<RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlEsc(exec.command)}</Command><Arguments>${xmlEsc(exec.args)}</Arguments><WorkingDirectory>${xmlEsc(exec.dir)}</WorkingDirectory></Exec></Actions>
</Task>`;
  const script = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$name = ${psq(name)}; $n = ${psq(system ? "" : account.name)}; $old = $null; $made = $false
try {
  $password = ${password ? "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))" : "$null"}
  if ($n.StartsWith('.\\')) { $n = $env:COMPUTERNAME + '\\' + $n.Substring(2) }
  $sid = if ($n) { (New-Object Security.Principal.NTAccount($n)).Translate([Security.Principal.SecurityIdentifier]).Value } else { 'S-1-5-18' }
  if ($n -and $sid -eq 'S-1-5-18') { throw 'Maison would run as the system account. Name a user with --user, or choose --run-as-system.' }
  if ($n) {
    # The right to run tasks. Administrators have it already; another user may not.
    try {
      $lsa = Add-Type -PassThru -Namespace Maison -Name Lsa -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct U { public ushort L, M; [MarshalAs(UnmanagedType.LPWStr)] public string B; }
[StructLayout(LayoutKind.Sequential)] public struct A { public int L; public IntPtr R, N; public int F; public IntPtr D, Q; }
[DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr s, ref A a, int access, out IntPtr h);
[DllImport("advapi32.dll")] static extern uint LsaAddAccountRights(IntPtr h, byte[] sid, U[] r, int n);
[DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr h);
public static uint Add(byte[] sid, string right) { A a = new A(); IntPtr h; uint e = LsaOpenPolicy(IntPtr.Zero, ref a, 0x810, out h); if (e != 0) return e; U u = new U(); u.L = (ushort)(right.Length * 2); u.M = (ushort)(right.Length * 2 + 2); u.B = right; e = LsaAddAccountRights(h, sid, new U[] { u }, 1); LsaClose(h); return e; }
'@
      $s = New-Object Security.Principal.SecurityIdentifier($sid); $b = New-Object byte[] $s.BinaryLength; $s.GetBinaryForm($b, 0)
      $e = @($lsa | Where-Object { $_.Name -eq 'Lsa' })[0]::Add($b, 'SeBatchLogonRight')
      if ($e) { "the right to run tasks wasn't given (error $e)" }
    } catch { "the right to run tasks wasn't given: $($_.Exception.Message)" }
  }
  $xml = ${psq(xml)}.Replace('@SID@', $sid)
  $t = New-Object -ComObject Schedule.Service; $t.Connect(); $root = $t.GetFolder('\\')
  $sddl = 'D:P(A;;FA;;;SY)(A;;FA;;;BA)' + $(if ($n) { "(A;;FRFX;;;$sid)" })
  $old = Get-Service $name -ErrorAction SilentlyContinue
  if ($old) {
    & sc.exe config $name start= disabled | Out-Null
    if ($LASTEXITCODE) { throw "the service of an earlier Maison couldn't be turned off (error $LASTEXITCODE)" }
    if ($old.Status -ne 'Stopped') {
      & sc.exe stop $name | Out-Null
      try { $old.WaitForStatus('Stopped', '00:00:40') } catch {
        $id = (Get-CimInstance Win32_Service -Filter "Name='$name'").ProcessId
        if ($id) { & taskkill.exe /PID $id /T /F | Out-Null }
      }
    }
  }
  # One for another data folder: a restart, which looks for it in this one, wouldn't find it.
  try { $was = $root.GetTask($name) } catch { $was = $null }
  if ($was -and $was.Definition.Actions.Item(1).Arguments -ne ${psq(exec.args)}) { $was.Stop(0) }
  $null = $root.RegisterTask($name, $xml, 6, $sid, $password, ${system ? 5 : password ? 1 : 2}, $sddl)
  $made = $true
  if ($old) { & sc.exe delete $name | Out-Null; 'removed the service of an earlier Maison' }
} catch {
  $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }
  if ($old -and -not $made) { & sc.exe config $name start= delayed-auto | Out-Null; & sc.exe start $name | Out-Null }
  [Console]::Error.WriteLine($e.Message.Trim()); exit 1
}
exit 0`;
  return {
    argv: ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    say: `make the scheduled task ${name}, which runs as ${system ? "the system account" : account.name}${password ? ", with their password" : ""}`,
    ...(password ? { input: Buffer.from(password, "utf8").toString("base64") } : {}),
  };
}

export function servicePlan(o: ServiceOptions): ServicePlan {
  const platform = o.platform ?? process.platform;
  const P = platform === "win32" ? nodePath.win32 : nodePath.posix;
  const home = o.home ?? os.homedir();
  const log = P.join(o.data, "logs", `${o.role}.log`);
  const nodeDir = P.dirname(o.node);
  const tc = o.role === "worker" && platform !== "win32" ? toolchainEnv(platform, home, o.exists, o.env) : { path: [] as string[] };
  if (platform === "darwin") {
    const name = launchdLabel(o.role);
    const file = P.join(home, "Library", "LaunchAgents", `${name}.plist`);
    // An older install has the agent as com.maison.<role>: installing moves it to the new label.
    const legacy = legacyLaunchdLabel(o.role);
    const legacyFile = P.join(home, "Library", "LaunchAgents", `${legacy}.plist`);
    const uid = o.uid ?? process.getuid?.() ?? 501;
    const domain = `gui/${uid}`;
    // A small wait loop, so an agent whose data folder is on an unmounted volume waits instead
    // of crash-looping; only existence checks before node runs (launchd's /bin/sh may not read the volume).
    const script = [
      `DATA=${shq(o.data)}; ENTRY=${shq(o.entry)}; LOG=${shq(log)}; i=0`,
      `while [ ! -d "$DATA/config" ] || [ ! -f "$ENTRY" ]; do`,
      `  if [ $i -ge 300 ]; then logger -t maison "${o.role}: $DATA not available after 300s (volume not mounted?)"; exit 0; fi`,
      `  [ $i -eq 0 ] && logger -t maison "${o.role}: waiting for $DATA (volume not mounted?)"`,
      `  sleep 5; i=$((i+5))`,
      `done`,
      `cd /`,
      `MAISON_LOG_FILE="$LOG" exec ${shq(o.node)} "$ENTRY" run`,
    ].join("\n");
    const pathVar = [nodeDir, ...(o.extraPath ?? []), ...tc.path, "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter((d, i, a) => a.indexOf(d) === i).join(":");
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${name}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xmlEsc(script)}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>PathState</key>
    <dict><key>${xmlEsc(o.data)}</key><true/></dict>
  </dict>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xmlEsc(pathVar)}</string>
    <key>MAISON_HOME</key><string>${xmlEsc(o.data)}</string>
${tc.dotnetRoot ? `    <key>DOTNET_ROOT</key><string>${xmlEsc(tc.dotnetRoot)}</string>\n` : ""}  </dict>
  <key>ExitTimeOut</key><integer>20</integer>
</dict>
</plist>
`;
    return {
      os: "macos",
      role: o.role,
      name,
      files: [{ path: file, content }],
      commands: [
        { argv: ["plutil", "-lint", file] },
        { argv: ["launchctl", "bootout", `${domain}/${legacy}`], mayFail: true },
        { argv: ["rm", "-f", legacyFile], mayFail: true },
        { argv: ["launchctl", "bootout", `${domain}/${name}`], mayFail: true },
        { argv: ["launchctl", "enable", `${domain}/${name}`] },
        { argv: ["launchctl", "bootstrap", domain, file] },
      ],
      start: [],
      remove: [
        { argv: ["launchctl", "bootout", `${domain}/${name}`], mayFail: true },
        { argv: ["launchctl", "bootout", `${domain}/${legacy}`], mayFail: true },
      ],
      removeFiles: [file, legacyFile],
      log,
    };
  }
  if (platform === "win32") {
    const name = taskName(o.role);
    const service = (verb: string) => [o.entry, "service", verb, "--data", o.data];
    return {
      os: "windows",
      role: o.role,
      name,
      files: [],
      commands: [registerTask(name, o.account ?? { system: true }, { command: o.node, args: service("run").map(winWord).join(" "), dir: o.data })],
      start: [{ argv: [o.node, ...service("restart")] }],
      // An earlier Maison's service goes with Windows' own tool. A task is turned off first: it starts every minute.
      remove:
        o.was === "service"
          ? [{ argv: ["sc.exe", "stop", name], mayFail: true }, { argv: ["sc.exe", "delete", name] }]
          : [
              { argv: ["schtasks.exe", "/change", "/tn", name, "/disable"], mayFail: true },
              { argv: [o.node, ...service("stop")], mayFail: true },
              { argv: ["schtasks.exe", "/end", "/tn", name], mayFail: true },
              { argv: ["schtasks.exe", "/delete", "/tn", name, "/f"] },
            ],
      removeFiles: [`${o.role}.hold`, `${name}.xml`, `${name}.exe`].map((f) => P.join(o.data, "service", f)),
      log,
    };
  }
  // Linux: a systemd user unit.
  const name = `maison-${o.role}`;
  const configHome = process.env.XDG_CONFIG_HOME && !o.home ? process.env.XDG_CONFIG_HOME : P.join(home, ".config");
  const file = P.join(configHome, "systemd", "user", `${name}.service`);
  const pathVar = [nodeDir, ...(o.extraPath ?? []), ...tc.path, "/usr/local/bin", "/usr/bin", "/bin"].filter((d, i, a) => a.indexOf(d) === i).join(":");
  const content = `[Unit]
Description=maison ${o.role === "worker" ? "build worker" : "coordinator"}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
${o.role === "worker" ? "OOMPolicy=continue\n" : ""}Environment=${sdWord(`MAISON_HOME=${o.data}`)}
Environment=${sdWord(`MAISON_LOG_FILE=${log}`)}
Environment=${sdWord(`PATH=${pathVar}`)}
${tc.dotnetRoot ? `Environment=${sdWord(`DOTNET_ROOT=${tc.dotnetRoot}`)}\n` : ""}# Wait for the data dir (e.g. a late mount) instead of crash-looping; never create it here.
ExecStartPre=/bin/sh -c ${sdWord(`i=0; while [ ! -d ${shq(P.join(o.data, "config"))} ]; do [ $i -ge 300 ] && { echo "maison: ${o.data} not available" >&2; exit 1; }; sleep 5; i=$((i+5)); done`).replace(/\$/g, "$$$$")}
ExecStart=${sdWord(o.node)} ${sdWord(o.entry)} run
TimeoutStartSec=330
${o.role === "worker" ? "KillMode=mixed\n" : ""}TimeoutStopSec=20
Restart=always
RestartSec=${o.role === "worker" ? 10 : 5}

[Install]
WantedBy=default.target
`;
  return {
    os: "linux",
    role: o.role,
    name,
    files: [{ path: file, content }],
    commands: [
      { argv: ["systemctl", "--user", "daemon-reload"] },
      { argv: ["systemctl", "--user", "enable", `${name}.service`] },
    ],
    start: [{ argv: ["systemctl", "--user", "restart", `${name}.service`] }],
    remove: [{ argv: ["systemctl", "--user", "disable", "--now", `${name}.service`], mayFail: true }],
    removeFiles: [file],
    log,
    note: `to keep it running when ${o.user ?? "you"} ${o.user ? "is" : "are"} logged out and after a reboot, run once: sudo loginctl enable-linger ${o.user ?? os.userInfo().username}`,
  };
}

/** A command as it may be shown: what it does, or its words. */
export const shown = (c: ServiceCommand) => c.say ?? c.argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
