// Installing the helper so it starts when its user signs in: a LaunchAgent on macOS (a login item in the user's
// own launchd domain), a scheduled task at logon on Windows, a systemd user unit on Linux. Nothing here needs
// administrator rights, and nothing is compiled: it runs the checkout's (or the release's) node and helper.js.
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
const path = nodePath;
import { spawnSync } from "node:child_process";
import { launchdStart } from "@maison/shared";

export interface InstallPlan {
  os: "macos" | "windows" | "linux";
  /** The file written (plist, task XML, unit). */
  file: string;
  content: string;
  /** Commands run after writing it, to register and start it. */
  commands: string[][];
  /** To undo it. */
  remove: string[][];
}

const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** A systemd ExecStart word: quoted, with backslashes, quotes and % escaped. */
const sdWord = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
/** A Windows command-line word (CreateProcess rules). */
const winWord = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"` : s);

/**
 * What installing means on this OS for a helper started as `program args` (node and helper.js), named `name` (the
 * launchd label / task name / unit name; tests use their own). `env` is set for it (e.g. MAISON_HELPER_HOME).
 */
// No StandardOutPath on macOS: launchd opens it before the program runs, and a log on an external volume needs a
// privacy permission launchd doesn't have (the job then fails with EX_CONFIG). The supervisor writes its own log.
export function installPlan(o: { name: string; program: string; args: string[]; env?: Record<string, string>; home?: string; platform?: NodeJS.Platform; uid?: number; user?: string }): InstallPlan {
  const platform = o.platform ?? process.platform;
  // Paths in the target OS's style (plans for another OS are made in tests).
  const path = platform === "win32" ? nodePath.win32 : nodePath.posix;
  const home = o.home ?? os.homedir();
  const env = o.env ?? {};
  if (platform === "darwin") {
    const file = path.join(home, "Library", "LaunchAgents", `${o.name}.plist`);
    const uid = o.uid ?? process.getuid?.() ?? 501;
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEsc(o.name)}</string>
  <key>ProgramArguments</key>
  <array>
${[o.program, ...o.args].map((a) => `    <string>${xmlEsc(a)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Background</string>
  <key>WorkingDirectory</key><string>${xmlEsc(home)}</string>
${Object.keys(env).length ? `  <key>EnvironmentVariables</key>\n  <dict>\n${Object.entries(env).map(([k, v]) => `    <key>${xmlEsc(k)}</key><string>${xmlEsc(v)}</string>`).join("\n")}\n  </dict>\n` : ""}</dict>
</plist>
`;
    return {
      os: "macos",
      file,
      content,
      commands: [["launchctl", "bootstrap", `gui/${uid}`, file]],
      remove: [["launchctl", "bootout", `gui/${uid}/${o.name}`]],
    };
  }
  if (platform === "win32") {
    const user = o.user ?? windowsAccount();
    // conhost --headless keeps node's console window from showing at every sign-in (Windows 10 1809 and later).
    const conhost = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe");
    if (Object.keys(env).length) throw new Error("a Windows logon task takes its settings as arguments, not environment variables");
    const [command, args] = [conhost, `--headless ${[o.program, ...o.args].map(winWord).join(" ")}`];
    const file = path.join(home, "AppData", "Local", "maison-helper", `${o.name}.task.xml`);
    const content = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Maison per-user helper</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xmlEsc(user)}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${xmlEsc(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlEsc(command)}</Command><Arguments>${xmlEsc(args)}</Arguments></Exec></Actions>
</Task>
`;
    return {
      os: "windows",
      file,
      content,
      commands: [
        ["schtasks", "/Create", "/TN", o.name, "/XML", file, "/F"],
        ["schtasks", "/Run", "/TN", o.name],
      ],
      remove: [
        ["schtasks", "/End", "/TN", o.name],
        ["schtasks", "/Delete", "/TN", o.name, "/F"],
      ],
    };
  }
  const configHome = process.env.XDG_CONFIG_HOME && !o.home ? process.env.XDG_CONFIG_HOME : path.join(home, ".config");
  const file = path.join(configHome, "systemd", "user", `${o.name}.service`);
  const content = `[Unit]
Description=Maison per-user helper
After=network-online.target

[Service]
ExecStart=${[o.program, ...o.args].map(sdWord).join(" ")}
${Object.entries(env).map(([k, v]) => `Environment=${sdWord(`${k}=${v}`)}\n`).join("")}Restart=on-failure
RestartSec=10
# The services it starts belong to it: they keep running when only the helper restarts (an update).
KillMode=process

[Install]
WantedBy=default.target
`;
  return {
    os: "linux",
    file,
    content,
    commands: [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", `${o.name}.service`],
    ],
    remove: [["systemctl", "--user", "disable", "--now", `${o.name}.service`]],
  };
}

/**
 * A node path that survives upgrades: Homebrew's versioned Cellar path becomes its stable opt/ link
 * (/opt/homebrew/Cellar/node@24/24.24.0/bin/node -> /opt/homebrew/opt/node@24/bin/node) when that exists.
 */
export function stableNode(execPath = process.execPath): string {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (m) {
    const opt = `${m[1]}/opt/${m[2]}/bin/node`;
    if (fs.existsSync(opt)) return opt;
  }
  return execPath;
}

/**
 * This user's account as Windows names it (DOMAIN\\user or MACHINE\\user). Not USERDOMAIN: an SSH session reports
 * WORKGROUP there, which the task scheduler can't map to an account.
 */
function windowsAccount(): string {
  const r = spawnSync("whoami", [], { encoding: "utf8", windowsHide: true });
  const w = (r.stdout ?? "").trim();
  if (r.status === 0 && /^[^\\\s]+\\[^\\\s]+$/.test(w)) return w;
  return `${os.hostname()}\\${process.env.USERNAME ?? os.userInfo().username}`;
}

export async function applyPlan(p: InstallPlan, name: string, say: (m: string) => void): Promise<boolean> {
  fs.mkdirSync(path.dirname(p.file), { recursive: true });
  // Windows task XML is declared UTF-16; schtasks reads it with a BOM.
  if (p.os === "windows") fs.writeFileSync(p.file, "\ufeff" + p.content, "utf16le");
  else fs.writeFileSync(p.file, p.content);
  say(`wrote ${p.file}`);
  for (const c of p.commands) {
    const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
    const r = p.os === "macos" ? await launchdStart(run, { domain: c[2], label: name, file: p.file }) : run(c[0], c.slice(1));
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
    if (r.status !== 0) {
      say(`${c.join(" ")} failed (${r.error?.message ?? `exit ${r.status}`})${out ? `: ${out}` : ""}`);
      return false;
    }
    say(`${c.join(" ")}${out ? `: ${out}` : ""}`);
  }
  return true;
}

export function removePlan(p: InstallPlan, say: (m: string) => void): void {
  for (const c of p.remove) {
    const r = spawnSync(c[0], c.slice(1), { encoding: "utf8", windowsHide: true });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
    say(`${c.join(" ")}: ${r.status === 0 ? "ok" : `exit ${r.status}`}${out ? ` (${out.split("\n")[0]})` : ""}`);
  }
  if (p.os === "linux") spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
  try {
    fs.rmSync(p.file);
    say(`removed ${p.file}`);
  } catch {}
  if (p.os === "linux") spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
}

/** Whether it is installed, and running, as far as the OS says. */
export function installedState(p: InstallPlan, name: string): { installed: boolean; running?: boolean; detail: string } {
  if (p.os === "windows") {
    const r = spawnSync("schtasks", ["/Query", "/TN", name, "/FO", "LIST"], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) return { installed: false, detail: "no scheduled task" };
    const st = /Status:\s*(.+)/.exec(r.stdout)?.[1]?.trim() ?? "?";
    return { installed: true, running: /running/i.test(st), detail: `scheduled task ${name}: ${st}` };
  }
  if (!fs.existsSync(p.file)) return { installed: false, detail: `no ${p.file}` };
  if (p.os === "macos") {
    const r = spawnSync("launchctl", ["print", p.remove[0][2]], { encoding: "utf8" });
    const pid = /\bpid = (\d+)/.exec(r.stdout ?? "")?.[1];
    return { installed: true, running: !!pid, detail: r.status === 0 ? `launchd ${name}${pid ? `, pid ${pid}` : ", not running"}` : `${p.file} (not loaded)` };
  }
  const r = spawnSync("systemctl", ["--user", "is-active", `${name}.service`], { encoding: "utf8" });
  const st = (r.stdout ?? "").trim() || "unknown";
  return { installed: true, running: st === "active", detail: `systemd user unit ${name}.service: ${st}` };
}
