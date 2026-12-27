// The real desktops behind `Desk`: one small program per open app, which answers a line for a line on its standard input
// and output ("1 look 4711" gets "1 {...}", or "1 !why not"). It ends when its input closes, so also with the helper.
//   Windows  PowerShell with C#: a job object holds the app's processes and ends them when this program ends, whatever
//            ends it; PrintWindow has Windows draw a single window
//   macOS    osascript (JavaScript): the windows from CoreGraphics; screencapture takes a single window. When its input
//            closes, it ends the app's process group
// A picture is of one window by itself, never of the screen: what is in front of it, or behind a transparent one, isn't
// in it.
// shortcut: no Linux yet, needs the X11 window tree (menus are windows without a process there); until then openDesk says so.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stopChild } from "@maison/shared";
import type { Desk } from "./apps.js";
import type { Win } from "./desk.js";
import { windowsPowerShell } from "./screenshots.js";

const WINDOWS = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class MaisonDesk {
  [StructLayout(LayoutKind.Sequential)] struct R { public int l, t, r, b; public int W { get { return r - l; } } public int H { get { return b - t; } } }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint size, time; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Proc { public uint size, usage, pid; public IntPtr heap; public uint module, threads, parent; public int pri; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string exe; }
  delegate bool Each(IntPtr w, IntPtr l);
  [DllImport("user32")] static extern bool EnumWindows(Each f, IntPtr l);
  [DllImport("user32")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32")] static extern bool IsIconic(IntPtr w);
  [DllImport("user32")] static extern int GetWindowLong(IntPtr w, int i);
  [DllImport("user32")] static extern bool GetWindowRect(IntPtr w, out R r);
  [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr w, StringBuilder s, int n);
  [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32")] static extern bool GetLayeredWindowAttributes(IntPtr w, out uint key, out byte alpha, out uint flags);
  [DllImport("user32")] static extern bool IsHungAppWindow(IntPtr w);
  [DllImport("user32")] static extern bool PrintWindow(IntPtr w, IntPtr dc, uint f);
  [DllImport("user32")] static extern IntPtr GetWindowDpiAwarenessContext(IntPtr w);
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
  [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j, int c, IntPtr b, int n);
  [DllImport("kernel32")] static extern bool GetProcessTimes(IntPtr p, out long began, out long ended, out long k, out long u);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32")] static extern bool TerminateJobObject(IntPtr j, uint c);
  [DllImport("kernel32")] static extern IntPtr OpenProcess(uint a, bool i, uint pid);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  static IntPtr job;

  public static bool Sharp() { try { return SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero; } catch { return false; } }

  static Exception Why(string what) { return new Exception(what + ": " + new System.ComponentModel.Win32Exception().Message); }
  static long Began(IntPtr p) { long began, x; return GetProcessTimes(p, out began, out x, out x, out x) ? began : 0; }

  // Puts the app in a job object: Windows counts whatever it starts from then on, and ends all of it with the object.
  static void Hold(uint root) {
    IntPtr j = CreateJobObjectW(IntPtr.Zero, null);
    int n = IntPtr.Size == 8 ? 144 : 112;
    IntPtr b = Marshal.AllocHGlobal(n);
    try {
      for (int i = 0; i < n; i++) Marshal.WriteByte(b, i, 0);
      Marshal.WriteInt32(b, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      if (!SetInformationJobObject(j, 9, b, n)) throw Why("the app can't be held");
    } finally { Marshal.FreeHGlobal(b); }
    // (A launcher may be gone already; it began a moment ago.)
    long began = DateTime.UtcNow.AddMinutes(-1).ToFileTimeUtc();
    IntPtr p = OpenProcess(0x101101, false, root);
    if (p != IntPtr.Zero) try {
      began = Began(p);
      if (!AssignProcessToJobObject(j, p) && WaitForSingleObject(p, 0) != 0) throw Why("the app can't be held");
    } finally { CloseHandle(p); }
    job = j;
    // What it started before that. A number is used again, so a child counts only if it began after its parent.
    Dictionary<uint, long> mine = new Dictionary<uint, long>(); mine[root] = began;
    for (bool more = true; more;) {
      more = false;
      IntPtr s = CreateToolhelp32Snapshot(2, 0);
      Proc e = new Proc(); e.size = (uint)Marshal.SizeOf(typeof(Proc));
      for (bool ok = Process32FirstW(s, ref e); ok; ok = Process32NextW(s, ref e)) {
        if (mine.ContainsKey(e.pid) || !mine.TryGetValue(e.parent, out began)) continue;
        IntPtr c = OpenProcess(0x101101, false, e.pid);
        if (c == IntPtr.Zero) continue;
        long at = Began(c);
        if (at >= began) { AssignProcessToJobObject(job, c); mine[e.pid] = at; more = true; }
        CloseHandle(c);
      }
      CloseHandle(s);
    }
  }
  static HashSet<uint> App(uint root) {
    HashSet<uint> all = new HashSet<uint>();
    if (root == 0) return all;
    if (job == IntPtr.Zero) Hold(root);
    int n = 8 + 4096 * IntPtr.Size;
    IntPtr b = Marshal.AllocHGlobal(n);
    try { if (QueryInformationJobObject(job, 3, b, n, IntPtr.Zero)) for (int i = 0; i < Marshal.ReadInt32(b, 4); i++) all.Add((uint)Marshal.ReadIntPtr(b, 8 + i * IntPtr.Size).ToInt64()); }
    finally { Marshal.FreeHGlobal(b); }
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
    List<string> windows = new List<string>();
    EnumWindows(delegate(IntPtr w, IntPtr l) {
      int cloaked; uint key, flags; byte alpha; R r; uint pid;
      GetWindowThreadProcessId(w, out pid);
      if (!app.Contains(pid)) return true;
      if (!IsWindowVisible(w) || IsIconic(w)) return true;
      if (DwmGetWindowAttribute(w, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      if (GetLayeredWindowAttributes(w, out key, out alpha, out flags) && (flags & 2) != 0 && alpha == 0) return true;
      if (DwmGetWindowAttribute(w, 9, out r, 16) != 0 && !GetWindowRect(w, out r)) return true;
      if (r.r <= r.l || r.b <= r.t) return true;
      StringBuilder t = new StringBuilder(300);
      GetWindowText(w, t, 300);
      bool frame = (GetWindowLong(w, -16) & 0x00C00000) == 0x00C00000;
      windows.Add("{\\"id\\":\\"" + w.ToInt64() + "\\",\\"title\\":" + Text(t.ToString()) + "," + Box(r) + ",\\"popup\\":" + (frame ? "false" : "true") + "}");
      return true;
    }, IntPtr.Zero);
    Input i = new Input(); i.size = 8;
    string idle = GetLastInputInfo(ref i) ? ",\\"idleSec\\":" + (unchecked((uint)Environment.TickCount - i.time) / 1000) : "";
    IntPtr d = OpenInputDesktop(0, false, 0x100);
    if (d != IntPtr.Zero) CloseDesktop(d);
    return "{\\"windows\\":[" + string.Join(",", windows.ToArray()) + "]" + idle + ",\\"locked\\":" + (d == IntPtr.Zero ? "true" : "false") + ",\\"alive\\":" + (app.Count > 0 ? "true" : "false") + "}";
  }
  // The window's whole size, and in it the part that can be seen (its frame has an invisible border): w h x y w h. In the
  // window's own pixels, which are larger ones when it doesn't know the display's scale.
  public static int[] Size(long id) {
    IntPtr w = new IntPtr(id); R all, seen, own;
    if (!GetWindowRect(w, out all) || all.W < 1 || all.H < 1) throw new Exception("the window is gone");
    if (IsHungAppWindow(w)) throw new Exception("the app doesn't respond");
    if (DwmGetWindowAttribute(w, 9, out seen, 16) != 0) seen = all;
    IntPtr was = SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(w));
    try { GetWindowRect(w, out own); } finally { SetThreadDpiAwarenessContext(was); }
    double x = (double)own.W / all.W, y = (double)own.H / all.H;
    int l = Math.Max(0, (int)Math.Round((seen.l - all.l) * x)), t = Math.Max(0, (int)Math.Round((seen.t - all.t) * y));
    return new int[] { own.W, own.H, l, t, Math.Max(1, Math.Min(own.W - l, (int)Math.Round(seen.W * x))), Math.Max(1, Math.Min(own.H - t, (int)Math.Round(seen.H * y))) };
  }
  public static void Draw(long id, IntPtr dc) {
    IntPtr w = new IntPtr(id);
    IntPtr was = SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(w));
    try { if (!PrintWindow(w, dc, 2)) throw new Exception("Windows gave no picture of the window"); } finally { SetThreadDpiAwarenessContext(was); }
  }
  public static void End(uint root) {
    App(root);
    TerminateJobObject(job, 1);
  }
}
'@
[void][MaisonDesk]::Sharp()
$utf8 = New-Object System.Text.UTF8Encoding($false)
$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$out = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
while ($null -ne ($line = $in.ReadLine())) {
  $a = $line.Split(" ", 4)
  try {
    $r = "{}"
    switch ($a[1]) {
      "look" { $r = [MaisonDesk]::Look([uint32]$a[2]) }
      "end" { [MaisonDesk]::End([uint32]$a[2]) }
      "shoot" {
        $n = [MaisonDesk]::Size([long]$a[2])
        # (Without an alpha channel: what Windows draws leaves it empty.)
        $bmp = New-Object System.Drawing.Bitmap($n[0], $n[1], [System.Drawing.Imaging.PixelFormat]::Format32bppRgb)
        try {
          $g = [System.Drawing.Graphics]::FromImage($bmp)
          try { $dc = $g.GetHdc(); try { [MaisonDesk]::Draw([long]$a[2], $dc) } finally { $g.ReleaseHdc($dc) } } finally { $g.Dispose() }
          $part = $bmp.Clone((New-Object System.Drawing.Rectangle($n[2], $n[3], $n[4], $n[5])), [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
          try { $part.Save($a[3], [System.Drawing.Imaging.ImageFormat]::Png) } finally { $part.Dispose() }
        } finally { $bmp.Dispose() }
      }
    }
  } catch { $r = "!" + ($_.Exception.GetBaseException().Message -replace "\\s+", " ") }
  $out.WriteLine($a[0] + " " + $r); $out.Flush()
}
`;

const MAC = `
ObjC.import("Foundation"); ObjC.import("CoreGraphics"); ObjC.import("AppKit");
ObjC.bindFunction("kill", ["int", ["int", "int"]]);
const plain = (x) => ObjC.deepUnwrap(ObjC.castRefToObject(x));
const box = (b) => ({ x: b.X, y: b.Y, w: b.Width, h: b.Height });
function look(pids) {
  const own = new Set(pids);
  const all = plain($.CGWindowListCopyWindowInfo(1 | 16, 0)) || [];
  const windows = all.filter((w) => own.has(w.kCGWindowOwnerPID) && w.kCGWindowBounds && w.kCGWindowAlpha !== 0)
    .map((w) => ({ id: String(w.kCGWindowNumber), title: w.kCGWindowName || "", ...box(w.kCGWindowBounds), popup: w.kCGWindowLayer !== 0 }));
  let session;
  try { session = plain($.CGSessionCopyCurrentDictionary()); } catch (e) {}
  const idleSec = $.CGEventSourceSecondsSinceLastEventType(1, 4294967295);
  return { windows, ...(idleSec >= 0 && session ? { idleSec: Math.floor(idleSec) } : {}), locked: !!(session && session.CGSSessionScreenIsLocked) };
}
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput, output = $.NSFileHandle.fileHandleWithStandardOutput;
  let rest = "", root = 0;
  for (;;) {
    const d = input.availableData;
    // The helper is gone, or closed this: the app goes with it.
    if (!Number(d.length)) { if (root > 1) $.kill(-root, 9); return; }
    rest += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(d, 4));
    const lines = rest.split("\\n");
    rest = lines.pop();
    for (const l of lines) {
      const [id, what, first, arg] = l.split(" ");
      root = Number(first) || root;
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
    ask: (line: string, ms = ANSWER_MS) =>
      new Promise<string>((ok, no) => {
        if (gone) return no(gone);
        const id = ++n;
        const t = setTimeout(() => waiting.delete(id) && no(new Error(`the desktop didn't answer within ${ms / 1000} s`)), ms);
        waiting.set(id, { ok: (s) => (clearTimeout(t), ok(s)), no: (e) => (clearTimeout(t), no(e)) });
        p.stdin.write(`${id} ${line}\n`);
      }),
    close: () => {
      p.stdin.end();
      setTimeout(() => stopChild(p, "SIGKILL"), 3000).unref();
    },
    /** At once, whatever it's doing. */
    stop: () => new Promise<void>((r) => (p.exitCode !== null || p.signalCode !== null ? r() : (p.once("exit", () => r()), void stopChild(p, "SIGKILL")))),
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

export function openDesk(platform = process.platform, { endMs = 10_000 } = {}): Desk {
  if (platform !== "win32" && platform !== "darwin") throw new Error("Maison can't keep an app open on Linux yet");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maison-desk-"));
  const file = path.join(dir, platform === "win32" ? "desk.ps1" : "desk.js");
  fs.writeFileSync(file, platform === "win32" ? WINDOWS : MAC);
  const gone = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  if (platform === "win32") {
    const p = lines(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], gone);
    let held = false;
    return {
      look: async (root) => {
        const s = JSON.parse(await p.ask(`look ${root}`));
        held ||= !!root;
        return s;
      },
      shoot: async (b, to) => void (await p.ask(`shoot ${b.id} ${to}`)),
      end: async (root) => {
        try {
          await p.ask(`end ${root}`, endMs);
        } catch (e) {
          // It hangs or is gone. The app is in its job object, so it ends with it.
          await p.stop();
          if (!held) throw e;
        }
      },
      close: p.close,
    };
  }
  const p = lines("/usr/bin/osascript", ["-l", "JavaScript", file], gone);
  return {
    look: async (root) => {
      const pids = await group(root);
      const s = JSON.parse(await p.ask(`look ${root} ${pids.join(",")}`)) as { windows: Win[]; idleSec?: number; locked: boolean };
      return { ...s, alive: pids.length > 0 };
    },
    shoot: async (b, to) => void (await out("/usr/sbin/screencapture", ["-x", "-o", `-l${b.id}`, to])),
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
