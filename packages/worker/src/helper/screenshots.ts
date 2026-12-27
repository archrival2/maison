// Screenshots of desktop programs, in the helper: it runs as the signed-in user, so a program it starts shows
// its window on that user's desktop. It starts the program, waits for its first window, lets it settle, takes a
// picture of that window, and stops the program. Only programs inside the feature's folders, or (with `sent`) ones
// sent with a job, fetched from the coordinator into a folder of its own.
//
// How a picture is taken, per OS (no program is compiled or installed for it):
//   macOS    the window is found with CoreGraphics (osascript, JavaScript), taken with screencapture -l
//            (the helper needs the Screen Recording permission, which only the user can give)
//   Windows  the window is found with UI Automation and copied from the screen (PowerShell, .NET's own assemblies)
//   Linux    X11: xdotool finds the window, ImageMagick's import takes it (Wayland desktops don't allow it)
// MAISON_HELPER_CAPTURE (tests): a program run with the process id and the PNG to write.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stopChild } from "@maison/shared";
import { spawnProgram } from "../tools.js";

export type Shot = { ok: true; png: Buffer; how: string } | { ok: false; error: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = "";
    let p: ChildProcess;
    try {
      p = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e: any) {
      return resolve({ code: 127, out: e.message });
    }
    p.stdout!.on("data", (d) => (out += d));
    p.stderr!.on("data", (d) => (out += d));
    const t = setTimeout(() => stopChild(p), timeoutMs);
    p.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: 127, out: out + e.message });
    });
    p.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, out });
    });
  });
}

/** Stop a program and everything it started; resolves once it has ended (its files are free again). */
export async function stopTree(p: ChildProcess) {
  if (!p.pid) return;
  const ended = p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise<void>((r) => p.once("exit", () => r()));
  try {
    // Windows: taskkill /T also ends what it started (a .cmd's program); waited for, so the folder can go.
    if (process.platform === "win32") await run("taskkill", ["/T", "/F", "/PID", String(p.pid)], 15_000);
    else process.kill(-p.pid, "SIGKILL");
  } catch {
    stopChild(p, "SIGKILL");
  }
  await Promise.race([ended, sleep(5000)]);
}

const MAC_FIND = `
ObjC.import("CoreGraphics");
function run(argv) {
  const pid = Number(argv[0]);
  const l = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0))) || [];
  const w = l.find((x) => x.kCGWindowOwnerPID === pid && x.kCGWindowLayer === 0 && x.kCGWindowBounds && x.kCGWindowBounds.Width > 1);
  return w ? String(w.kCGWindowNumber) : "";
}`;

const WIN_CAPTURE = `
param([int]$ProcessId, [string]$Out, [int]$TimeoutMs, [int]$SettleMs)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
# Per-monitor DPI awareness, for true bounds on scaled displays: PowerShell 7 has it from its manifest (else .NET's
# own call sets it; no compiling); Windows PowerShell 5.1 can't have it.
$dpi = "unaware"
try {
  [void][System.Windows.Forms.Application]::SetHighDpiMode([System.Windows.Forms.HighDpiMode]::PerMonitorV2)
  if ("$([System.Windows.Forms.Application]::HighDpiMode)" -like "PerMonitor*") { $dpi = "aware" }
} catch {}
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $ProcessId)
$deadline = (Get-Date).AddMilliseconds($TimeoutMs)
$w = $null
while (-not $w -and (Get-Date) -lt $deadline) {
  $w = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
  if (-not $w) { Start-Sleep -Milliseconds 200 }
}
if (-not $w) { Write-Output "MAISON_NOWINDOW"; exit 3 }
try { $w.SetFocus() } catch {}
Start-Sleep -Milliseconds $SettleMs
$r = $w.Current.BoundingRectangle
if ($r.Width -lt 2 -or $r.Height -lt 2) { Write-Output "MAISON_NOWINDOW (empty window)"; exit 3 }
$bmp = New-Object System.Drawing.Bitmap([int]$r.Width, [int]$r.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $bmp.Size)
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output "MAISON_SHOT $([int]$r.Width)x$([int]$r.Height) dpi-$dpi"
`;

/** PowerShell 7 where it is installed (it can be made DPI-aware), else Windows PowerShell. */
export function windowsPowerShell(): string {
  for (const d of [process.env.ProgramFiles, process.env.ProgramW6432].filter(Boolean) as string[]) {
    const p = path.join(d, "PowerShell", "7", "pwsh.exe");
    if (fs.existsSync(p)) return p;
  }
  return "powershell.exe";
}

const MAC_ALLOWED = `
ObjC.import("CoreGraphics");
ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
ObjC.bindFunction("CGRequestScreenCaptureAccess", ["bool", []]);
function run(argv) { return String($.CGPreflightScreenCaptureAccess() || (argv[0] === "ask" && $.CGRequestScreenCaptureAccess())); }`;

// The screen's first pixels, copied and dropped: what a picture needs, with nothing shown.
const WIN_ALLOWED = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
$dpi = "unaware"
try {
  [void][System.Windows.Forms.Application]::SetHighDpiMode([System.Windows.Forms.HighDpiMode]::PerMonitorV2)
  if ("$([System.Windows.Forms.Application]::HighDpiMode)" -like "PerMonitor*") { $dpi = "aware" }
} catch {}
try {
  [void][System.Windows.Automation.AutomationElement]::RootElement.Current.ControlType
  $b = New-Object System.Drawing.Bitmap(8, 8)
  [System.Drawing.Graphics]::FromImage($b).CopyFromScreen(0, 0, 0, 0, $b.Size)
  Write-Output "MAISON_CAN dpi-$dpi"
} catch { Write-Output "MAISON_CANNOT $($_.Exception.GetBaseException().Message)" }
`;
const WIN_HOW = (out: string) => (/dpi-aware/.test(out) ? "UI Automation, per-monitor DPI" : "UI Automation, not DPI-aware (install PowerShell 7)");
const MAC_NOT_ALLOWED = "the helper needs the Screen Recording permission: System Settings > Privacy & Security > Screen Recording";

/** A script in a file of its own for as long as `fn` runs. */
async function withScript<T>(name: string, text: string, fn: (file: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maison-pictures-"));
  try {
    fs.writeFileSync(path.join(dir, name), text);
    return await fn(path.join(dir, name));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/**
 * Whether pictures of windows can be taken on this desktop. Nothing is shown: Maison opens no window of its own. With
 * `ask` (the user has just turned this on), a Mac that hasn't allowed it yet asks its user, in macOS's own way.
 */
export async function canCapture(ask = false): Promise<{ ok: true; how: string } | { ok: false; error: string }> {
  const custom = process.env.MAISON_HELPER_CAPTURE;
  if (custom) {
    const r = await run(process.execPath, [custom, "check"], 20_000);
    return r.code === 0 ? { ok: true, how: "test capture" } : { ok: false, error: r.out.trim().slice(0, 300) || `exit ${r.code}` };
  }
  if (process.platform === "darwin") {
    const r = await withScript("allowed.js", MAC_ALLOWED, (f) => run("osascript", ["-l", "JavaScript", f, ...(ask ? ["ask"] : [])], 20_000));
    return r.out.trim() === "true" ? { ok: true, how: "screencapture" } : { ok: false, error: r.out.trim() === "false" ? MAC_NOT_ALLOWED : `macOS didn't say whether pictures are allowed: ${r.out.trim().slice(0, 200)}` };
  }
  if (process.platform === "win32") {
    const r = await withScript("allowed.ps1", WIN_ALLOWED, (f) => run(windowsPowerShell(), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", f], 30_000));
    return /MAISON_CAN /.test(r.out) ? { ok: true, how: WIN_HOW(r.out) } : { ok: false, error: `Windows doesn't let Maison read the screen now, as when nobody is signed in or the screen is locked (${/MAISON_CANNOT (.*)/.exec(r.out)?.[1]?.trim().slice(0, 200) || `exit ${r.code}`})` };
  }
  // A Wayland desktop has a DISPLAY too, for older programs.
  if (process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland") return { ok: false, error: "a Wayland desktop doesn't let programs take pictures of other windows; an X11 session is needed" };
  if (!process.env.DISPLAY) return { ok: false, error: "no desktop session (DISPLAY is not set)" };
  if ((await run("xdotool", ["version"], 10_000)).code === 127) return { ok: false, error: "xdotool is not installed (it finds the program's window)" };
  const r = await run("import", ["-silent", "-window", "root", "-crop", "8x8+0+0", "info:-"], 20_000);
  if (r.code === 127) return { ok: false, error: "ImageMagick's import is not installed (it takes the picture)" };
  return r.code === 0 ? { ok: true, how: "X11 import" } : { ok: false, error: `import failed: ${r.out.trim().slice(0, 200) || `exit ${r.code}`}` };
}

/** Take a picture of the first window of process `pid` once it shows, after `settleMs`. */
export async function captureWindow(pid: number, out: string, o: { timeoutMs: number; settleMs: number; alive: () => boolean }): Promise<{ ok: true; how: string } | { ok: false; error: string }> {
  const custom = process.env.MAISON_HELPER_CAPTURE;
  if (custom) {
    const r = await run(process.execPath, [custom, String(pid), out, String(o.settleMs)], o.timeoutMs + o.settleMs + 10_000);
    return r.code === 0 && fs.existsSync(out) ? { ok: true, how: "test capture" } : { ok: false, error: r.out.trim().slice(0, 300) || `exit ${r.code}` };
  }
  const deadline = Date.now() + o.timeoutMs;
  if (process.platform === "darwin") {
    const js = path.join(os.tmpdir(), `maison-find-window-${process.pid}.js`);
    fs.writeFileSync(js, MAC_FIND);
    let id = "";
    while (!id && Date.now() < deadline && o.alive()) {
      id = (await run("osascript", ["-l", "JavaScript", js, String(pid)], 10_000)).out.trim();
      if (!/^\d+$/.test(id)) id = "";
      if (!id) await sleep(250);
    }
    if (!id) return { ok: false, error: o.alive() ? `no window within ${Math.round(o.timeoutMs / 1000)} s` : "the program ended before it showed a window" };
    await sleep(o.settleMs);
    const r = await run("screencapture", ["-x", "-o", `-l${id}`, out], 30_000);
    if (r.code !== 0 || !fs.existsSync(out)) return { ok: false, error: `screencapture failed: ${r.out.trim().slice(0, 200) || `exit ${r.code}`} (the helper needs the Screen Recording permission: System Settings > Privacy & Security > Screen Recording)` };
    return { ok: true, how: "screencapture" };
  }
  if (process.platform === "win32") {
    const ps1 = path.join(os.tmpdir(), `maison-capture-${process.pid}.ps1`);
    fs.writeFileSync(ps1, WIN_CAPTURE);
    const r = await run(windowsPowerShell(), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "-ProcessId", String(pid), "-Out", out, "-TimeoutMs", String(o.timeoutMs), "-SettleMs", String(o.settleMs)], o.timeoutMs + o.settleMs + 30_000);
    if (/MAISON_NOWINDOW/.test(r.out)) return { ok: false, error: o.alive() ? `no window within ${Math.round(o.timeoutMs / 1000)} s` : "the program ended before it showed a window" };
    if (r.code !== 0 || !fs.existsSync(out)) return { ok: false, error: `the picture failed: ${r.out.trim().slice(0, 300) || `exit ${r.code}`}` };
    // Windows PowerShell 5.1 can't be made DPI-aware: on a scaled display its bounds may be off.
    return { ok: true, how: WIN_HOW(r.out) };
  }
  let id = "";
  while (!id && Date.now() < deadline && o.alive()) {
    const r = await run("xdotool", ["search", "--onlyvisible", "--pid", String(pid)], 10_000);
    if (r.code === 127) return { ok: false, error: "xdotool is not installed (it finds the program's window)" };
    id = r.out.trim().split(/\s+/)[0] ?? "";
    if (!/^\d+$/.test(id)) id = "";
    if (!id) await sleep(250);
  }
  if (!id) return { ok: false, error: o.alive() ? `no window within ${Math.round(o.timeoutMs / 1000)} s` : "the program ended before it showed a window" };
  await sleep(o.settleMs);
  const r = await run("import", ["-silent", "-window", id, out], 30_000);
  if (r.code === 127) return { ok: false, error: "ImageMagick's import is not installed (it takes the picture)" };
  if (r.code !== 0 || !fs.existsSync(out)) return { ok: false, error: `import failed: ${r.out.trim().slice(0, 200) || `exit ${r.code}`}` };
  return { ok: true, how: "X11 import" };
}

/** Start `program` (its folder as the working folder), take a picture of its window, stop it. */
export async function shoot(program: string, args: string[], o: { timeoutMs: number; settleMs: number; log: (l: string) => void }): Promise<Shot> {
  // Nothing is opened where no picture of it can be taken.
  const can = await canCapture();
  if (!can.ok) return can;
  const out = path.join(os.tmpdir(), `maison-shot-${process.pid}-${Date.now()}.png`);
  let p: ChildProcess;
  try {
    p = spawnProgram(program, args, { cwd: path.dirname(program), detached: process.platform !== "win32", stdio: "ignore", windowsHide: false });
  } catch (e: any) {
    return { ok: false, error: `could not start ${program}: ${e.message}` };
  }
  let ended = false;
  let startError: string | undefined;
  p.on("exit", () => (ended = true));
  p.on("error", (e) => {
    ended = true;
    startError = e.message;
  });
  await sleep(50);
  if (startError || !p.pid) return { ok: false, error: `could not start ${program}: ${startError ?? "no process"}` };
  o.log(`screenshot: started ${program} (pid ${p.pid})`);
  try {
    const r = await captureWindow(p.pid, out, { timeoutMs: o.timeoutMs, settleMs: o.settleMs, alive: () => !ended });
    if (!r.ok) return r;
    return { ok: true, png: fs.readFileSync(out), how: r.how };
  } finally {
    await stopTree(p);
    fs.rmSync(out, { force: true, maxRetries: 5 });
  }
}
