// Asking for a Windows password in Windows' own window, for setup --with-password: Maison runs without one, but then
// shared folders and saved sign-ins don't work for its jobs. A page is no place to type it. PowerShell shows the same prompt that Windows' own tools use; the password comes back
// over a pipe, in base64 so no code page changes it, and never touches a command line or a file. It is tried at once: a
// wrong one would only fail later, long after the person typed it.
import { spawn } from "node:child_process";

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$c = $Host.UI.PromptForCredential('Maison', $env:MAISON_ASK, $env:MAISON_ACCOUNT, '')",
  "if (-not $c) { exit 3 }",
  "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($c.GetNetworkCredential().Password)))",
].join("; ");

export type Spawner = typeof spawn;

/** The password; null when the person cancelled; undefined when the window couldn't be shown. */
export function windowsPassword(account: string, ask: string, start: Spawner = spawn): Promise<string | null | undefined> {
  return new Promise((resolve) => {
    let out = "";
    const p = start("powershell.exe", ["-NoLogo", "-NoProfile", "-Sta", "-Command", SCRIPT], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env: { ...process.env, MAISON_ASK: ask, MAISON_ACCOUNT: account } });
    p.on("error", () => resolve(undefined));
    p.stdout!.on("data", (d: Buffer) => (out += d.toString("latin1")));
    p.on("close", (code) => {
      if (code === 3) return resolve(null);
      const password = code === 0 ? Buffer.from(out.trim(), "base64").toString("utf8") : "";
      resolve(password || undefined);
    });
  });
}

// LogonUser with the batch logon type is how Windows itself signs a task in, so its answer is the one that counts.
const TRY = [
  "$ErrorActionPreference = 'Stop'",
  "$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))",
  "$d, $u = $env:MAISON_ACCOUNT -split '\\\\', 2",
  "if (-not $u) { $u = $d; $d = $null }",
  `$w = Add-Type -PassThru -Namespace Maison -Name Logon -MemberDefinition '[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool LogonUser(string user, string domain, string password, int type, int provider, out IntPtr token); [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);'`,
  "$t = [IntPtr]::Zero",
  "if ($w::LogonUser($u, $d, $p, 4, 0, [ref]$t)) { $null = $w::CloseHandle($t); 'ok' } else { [Runtime.InteropServices.Marshal]::GetLastWin32Error() }",
].join("; ");

/**
 * What Windows says of the password. "unknown" when it couldn't be tried, or Windows said something else; so also for
 * an account that may not run tasks yet (1385), which it says only of a right password, and installing grants that.
 */
export type PasswordVerdict = "right" | "wrong" | "locked" | "unknown";
export function tryWindowsPassword(account: string, password: string, start: Spawner = spawn): Promise<PasswordVerdict> {
  return new Promise((resolve) => {
    let out = "";
    const p = start("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", TRY], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: { ...process.env, MAISON_ACCOUNT: account } });
    p.on("error", () => resolve("unknown"));
    p.stdin!.on("error", () => {}); // it ended early: its answer says so
    p.stdout!.on("data", (d: Buffer) => (out += d.toString("latin1")));
    p.on("close", () => resolve(({ ok: "right", 1326: "wrong", 1909: "locked" } as Record<string, PasswordVerdict>)[out.trim()] ?? "unknown"));
    p.stdin!.end(Buffer.from(password, "utf8").toString("base64"));
  });
}
