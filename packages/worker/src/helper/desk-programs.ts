// The real desktops behind `Desk`: one small program per open app, which answers a line for a line on its standard input
// and output ("1 look 4711" gets "1 {...}", or "1 !why not"). It ends when its input closes, so also with the helper.
//   Windows  PowerShell with C#: the windows with their real frames, a job object that holds the app's processes, and the
//            part of the screen where the app's window is
//   macOS    osascript (JavaScript): the windows from CoreGraphics; screencapture takes a single window, whatever is in
//            front of it, so other programs' windows aren't even looked at
// shortcut: no Linux yet, needs the X11 window tree (menus are windows without a process there); until then openDesk says so.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stopChild } from "@maison/shared";
import type { Desk } from "./apps.js";
import type { Screen } from "./desk.js";
import { windowsPowerShell } from "./screenshots.js";

const WINDOWS = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class MaisonDesk {
  [StructLayout(LayoutKind.Sequential)] struct R { public int l, t, r, b; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint size, time; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Proc { public uint size, usage, pid; public IntPtr heap; public uint module, threads, parent; public int pri; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string exe; }
  delegate bool Each(IntPtr w, IntPtr l);
  delegate bool EachScreen(IntPtr m, IntPtr dc, ref R r, IntPtr l);
  [DllImport("user32")] static extern bool EnumWindows(Each f, IntPtr l);
  [DllImport("user32")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, EachScreen f, IntPtr l);
  [DllImport("user32")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32")] static extern bool IsIconic(IntPtr w);
  [DllImport("user32")] static extern int GetWindowLong(IntPtr w, int i);
  [DllImport("user32")] static extern bool GetWindowRect(IntPtr w, out R r);
  [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr w, StringBuilder s, int n);
  [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32")] static extern bool GetLayeredWindowAttributes(IntPtr w, out uint key, out byte alpha, out uint flags);
  [DllImport("user32")] static extern bool SetWindowPos(IntPtr w, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr w);
  [DllImport("user32")] static extern bool GetLastInputInfo(ref Input i);
  [DllImport("user32")] static extern IntPtr OpenInputDesktop(uint f, bool i, uint a);
  [DllImport("user32")] static extern bool CloseDesktop(IntPtr d);
  [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr w, int a, out R r, int n);
  [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr w, int a, out int v, int n);
  [DllImport("kernel32")] static extern IntPtr CreateToolhelp32Snapshot(uint f, uint pid);
  [DllImport("kernel32", CharSet=CharSet.Unicode)] static extern bool Process32FirstW(IntPtr s, ref Proc p);
  [DllImport("kernel32", CharSet=CharSet.Unicode)] static extern bool Process32NextW(IntPtr s, ref Proc p);
  [DllImport("kernel32", CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);
  [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr j, int c, IntPtr b, int n, IntPtr r);
  [DllImport("kernel32")] static extern bool TerminateJobObject(IntPtr j, uint c);
  [DllImport("kernel32")] static extern IntPtr OpenProcess(uint a, bool i, uint pid);
  [DllImport("kernel32")] static extern bool TerminateProcess(IntPtr p, uint c);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  static IntPtr job;
  static HashSet<uint> seen = new HashSet<uint>();

  public static bool Sharp() { try { return SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero; } catch { return false; } }

  // The app: what is in its job object, and what was started by one of its processes before the object took hold.
  static HashSet<uint> App(uint root) {
    HashSet<uint> all = new HashSet<uint>();
    if (root == 0) return all;
    if (job == IntPtr.Zero) {
      job = CreateJobObjectW(IntPtr.Zero, null);
      IntPtr p = OpenProcess(0x0101, false, root);
      if (p != IntPtr.Zero) { AssignProcessToJobObject(job, p); CloseHandle(p); }
      seen.Add(root);
    }
    int n = 8 + 4096 * IntPtr.Size;
    IntPtr b = Marshal.AllocHGlobal(n);
    try { if (QueryInformationJobObject(job, 3, b, n, IntPtr.Zero)) for (int i = 0; i < Marshal.ReadInt32(b, 4); i++) seen.Add((uint)Marshal.ReadIntPtr(b, 8 + i * IntPtr.Size).ToInt64()); }
    finally { Marshal.FreeHGlobal(b); }
    Dictionary<uint, uint> parent = new Dictionary<uint, uint>();
    IntPtr s = CreateToolhelp32Snapshot(2, 0);
    Proc e = new Proc(); e.size = (uint)Marshal.SizeOf(typeof(Proc));
    for (bool ok = Process32FirstW(s, ref e); ok; ok = Process32NextW(s, ref e)) parent[e.pid] = e.parent;
    CloseHandle(s);
    for (bool more = true; more;) { more = false; foreach (KeyValuePair<uint, uint> x in parent) if (seen.Contains(x.Value) && seen.Add(x.Key)) more = true; }
    foreach (uint pid in seen) if (parent.ContainsKey(pid)) all.Add(pid);
    return all;
  }
  static string Text(string s) {
    StringBuilder o = new StringBuilder("\\"");
    foreach (char c in s) if (c < 32 || c == '"' || c == '\\\\' || c > 126) o.AppendFormat("\\\\u{0:x4}", (int)c); else o.Append(c);
    return o.Append('"').ToString();
  }
  static string Box(R r) { return "\\"x\\":" + r.l + ",\\"y\\":" + r.t + ",\\"w\\":" + (r.r - r.l) + ",\\"h\\":" + (r.b - r.t); }

  public static string Look(uint root) {
    HashSet<uint> app = App(root);
    List<string> windows = new List<string>(), screens = new List<string>();
    EnumWindows(delegate(IntPtr w, IntPtr l) {
      int cloaked; uint key, flags; byte alpha; R r; uint pid;
      if (!IsWindowVisible(w) || IsIconic(w)) return true;
      if (DwmGetWindowAttribute(w, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      if (GetLayeredWindowAttributes(w, out key, out alpha, out flags) && (flags & 2) != 0 && alpha == 0) return true;
      if (DwmGetWindowAttribute(w, 9, out r, 16) != 0 && !GetWindowRect(w, out r)) return true;
      if (r.r <= r.l || r.b <= r.t) return true;
      GetWindowThreadProcessId(w, out pid);
      bool own = app.Contains(pid);
      StringBuilder t = new StringBuilder(300);
      if (own) GetWindowText(w, t, 300);
      bool frame = (GetWindowLong(w, -16) & 0x00C00000) == 0x00C00000;
      windows.Add("{\\"id\\":\\"" + w.ToInt64() + "\\",\\"title\\":" + Text(t.ToString()) + "," + Box(r) + ",\\"own\\":" + (own ? "true" : "false") + ",\\"popup\\":" + (frame ? "false" : "true") + "}");
      return true;
    }, IntPtr.Zero);
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr m, IntPtr dc, ref R r, IntPtr l) { screens.Add("{" + Box(r) + "}"); return true; }, IntPtr.Zero);
    Input i = new Input(); i.size = 8;
    string idle = GetLastInputInfo(ref i) ? ",\\"idleSec\\":" + (unchecked((uint)Environment.TickCount - i.time) / 1000) : "";
    IntPtr d = OpenInputDesktop(0, false, 0x100);
    if (d != IntPtr.Zero) CloseDesktop(d);
    return "{\\"windows\\":[" + string.Join(",", windows.ToArray()) + "],\\"screens\\":[" + string.Join(",", screens.ToArray()) + "]" + idle + ",\\"locked\\":" + (d == IntPtr.Zero ? "true" : "false") + ",\\"alive\\":" + (app.Count > 0 ? "true" : "false") + "}";
  }
  // Above the others, without staying there.
  public static void Raise(long id) {
    IntPtr w = new IntPtr(id);
    SetWindowPos(w, new IntPtr(-1), 0, 0, 0, 0, 0x13); SetWindowPos(w, new IntPtr(-2), 0, 0, 0, 0, 0x13); SetForegroundWindow(w);
  }
  public static void End(uint root) {
    HashSet<uint> app = App(root);
    if (job != IntPtr.Zero) TerminateJobObject(job, 1);
    foreach (uint pid in app) { IntPtr p = OpenProcess(1, false, pid); if (p != IntPtr.Zero) { TerminateProcess(p, 1); CloseHandle(p); } }
  }
}
'@
[void][MaisonDesk]::Sharp()
$utf8 = New-Object System.Text.UTF8Encoding($false)
$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$out = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
while ($null -ne ($line = $in.ReadLine())) {
  $a = $line.Split(" ", 8)
  try {
    $r = "{}"
    switch ($a[1]) {
      "look" { $r = [MaisonDesk]::Look([uint32]$a[2]) }
      "raise" { [MaisonDesk]::Raise([long]$a[2]) }
      "end" { [MaisonDesk]::End([uint32]$a[2]) }
      "shoot" {
        $bmp = New-Object System.Drawing.Bitmap([int]$a[5], [int]$a[6])
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        try { $g.CopyFromScreen([int]$a[3], [int]$a[4], 0, 0, $bmp.Size); $bmp.Save($a[7], [System.Drawing.Imaging.ImageFormat]::Png) } finally { $g.Dispose(); $bmp.Dispose() }
      }
    }
  } catch { $r = "!" + ($_.Exception.GetBaseException().Message -replace "\\s+", " ") }
  $out.WriteLine($a[0] + " " + $r); $out.Flush()
}
`;

const MAC = `
ObjC.import("Foundation"); ObjC.import("CoreGraphics"); ObjC.import("AppKit");
const plain = (x) => ObjC.deepUnwrap(ObjC.castRefToObject(x));
const box = (b) => ({ x: b.X, y: b.Y, w: b.Width, h: b.Height });
function look(pids) {
  const own = new Set(pids);
  const all = plain($.CGWindowListCopyWindowInfo(1 | 16, 0)) || [];
  const windows = all.filter((w) => own.has(w.kCGWindowOwnerPID) && w.kCGWindowBounds && w.kCGWindowAlpha !== 0)
    .map((w) => ({ id: String(w.kCGWindowNumber), title: w.kCGWindowName || "", ...box(w.kCGWindowBounds), own: true, popup: w.kCGWindowLayer !== 0 }));
  let session;
  try { session = plain($.CGSessionCopyCurrentDictionary()); } catch (e) {}
  const idleSec = $.CGEventSourceSecondsSinceLastEventType(1, 4294967295);
  return { windows, ...(idleSec >= 0 && session ? { idleSec: Math.floor(idleSec) } : {}), locked: !!(session && session.CGSSessionScreenIsLocked) };
}
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput, output = $.NSFileHandle.fileHandleWithStandardOutput;
  let rest = "";
  for (;;) {
    const d = input.availableData;
    if (!Number(d.length)) return;
    rest += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(d, 4));
    const lines = rest.split("\\n");
    rest = lines.pop();
    for (const l of lines) {
      const [id, what, arg] = l.split(" ");
      let r;
      try { r = what === "look" ? JSON.stringify(look((arg || "").split(",").filter(Boolean).map(Number))) : "!unknown: " + what; } catch (e) { r = "!" + String(e).replace(/\\s+/g, " "); }
      output.writeData($(id + " " + r + "\\n").dataUsingEncoding(4));
    }
  }
}`;

const ANSWER_MS = 30_000;

/** The program, asked a line at a time. */
function lines(cmd: string, args: string[], done: () => void) {
  const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const waiting = new Map<number, { ok: (s: string) => void; no: (e: Error) => void }>();
  let n = 0;
  let rest = "";
  let said = "";
  let gone: Error | undefined;
  const over = (why: string) => {
    if (gone) return;
    gone = new Error(why);
    for (const w of waiting.values()) w.no(gone);
    waiting.clear();
    done();
  };
  p.stdout.setEncoding("utf8").on("data", (d: string) => {
    const all = (rest + d).split(/\r?\n/);
    rest = all.pop()!;
    for (const l of all) {
      const at = l.indexOf(" ");
      const w = waiting.get(Number(l.slice(0, at)));
      if (!w) continue;
      waiting.delete(Number(l.slice(0, at)));
      const a = l.slice(at + 1);
      if (a.startsWith("!")) w.no(new Error(a.slice(1, 500)));
      else w.ok(a);
    }
  });
  p.stderr.setEncoding("utf8").on("data", (d: string) => (said = (said + d).slice(-1000)));
  p.stdin.on("error", () => {});
  p.on("error", (e) => over(`this machine's desktop can't be read: ${e.message}`));
  p.on("close", (code) => over(`the program that reads the desktop ended (exit code ${code})${said.trim() ? `: ${said.trim().slice(0, 300)}` : ""}`));
  return {
    ask: (line: string) =>
      new Promise<string>((ok, no) => {
        if (gone) return no(gone);
        const id = ++n;
        const t = setTimeout(() => waiting.delete(id) && no(new Error(`the desktop didn't answer within ${ANSWER_MS / 1000} s`)), ANSWER_MS);
        waiting.set(id, { ok: (s) => (clearTimeout(t), ok(s)), no: (e) => (clearTimeout(t), no(e)) });
        p.stdin.write(`${id} ${line}\n`);
      }),
    close: () => {
      p.stdin.end();
      setTimeout(() => stopChild(p, "SIGKILL"), 3000).unref();
    },
  };
}

const out = (cmd: string, args: string[]) => new Promise<string>((ok, no) => execFile(cmd, args, { timeout: ANSWER_MS, maxBuffer: 16 << 20, windowsHide: true }, (e, stdout, stderr) => (e ? no(new Error(`${path.basename(cmd)}: ${(stderr || e.message).trim().slice(0, 300)}`)) : ok(stdout))));

/** macOS: the processes in the group that the app was started as, without ended ones that nobody has collected yet. */
async function group(root: number): Promise<number[]> {
  if (!root) return [];
  const all = await out("/bin/ps", ["-axo", "pid=,pgid=,stat="]);
  return all.split("\n").flatMap((l) => {
    const [pid, pgid, stat] = l.trim().split(/\s+/);
    return Number(pgid) === root && !stat?.startsWith("Z") ? [Number(pid)] : [];
  });
}

export function openDesk(platform = process.platform): Desk {
  if (platform !== "win32" && platform !== "darwin") throw new Error("Maison can't keep an app open on Linux yet");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maison-desk-"));
  const file = path.join(dir, platform === "win32" ? "desk.ps1" : "desk.js");
  fs.writeFileSync(file, platform === "win32" ? WINDOWS : MAC);
  const gone = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  if (platform === "win32") {
    const p = lines(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], gone);
    return {
      look: async (root) => JSON.parse(await p.ask(`look ${root}`)),
      shoot: async (b, to) => void (await p.ask(`shoot ${b.id} ${b.x} ${b.y} ${b.w} ${b.h} ${to}`)),
      raise: async (id) => void (await p.ask(`raise ${id}`)),
      end: async (root) => void (await p.ask(`end ${root}`)),
      close: p.close,
    };
  }
  const p = lines("/usr/bin/osascript", ["-l", "JavaScript", file], gone);
  return {
    look: async (root) => {
      const pids = await group(root);
      const s = JSON.parse(await p.ask(`look ${pids.join(",")}`)) as Omit<Screen, "screens"> & { idleSec?: number; locked: boolean };
      // screencapture takes a whole window, also what is past the screen's edge: so nothing is cut off.
      return { ...s, screens: s.windows, alive: pids.length > 0 };
    },
    shoot: async (b, to) => void (await out("/usr/sbin/screencapture", ["-x", "-o", `-l${b.id}`, to])),
    raise: async () => {},
    end: async (root) => {
      try {
        process.kill(-root, "SIGKILL");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
      }
    },
    close: p.close,
  };
}
