// Someone at the machine: seconds since the last keyboard or mouse input, for schedules that wait until a
// machine is idle. Read without the user's help and from a service account: macOS's HID idle time (ioreg), the
// idle time Windows keeps per signed-in session (quser: a service running as SYSTEM can read it), logind's idle
// hint on Linux. Undefined where the machine can't tell (WSL, a container, no logind).
import { execFile } from "node:child_process";

export type Presence = { idleSec: number; source: string };
/** Nobody signed in at all: as idle as it gets. */
const NOBODY = 7 * 24 * 3600;

function run(cmd: string, args: string[]): Promise<string | undefined> {
  return new Promise((res) => {
    execFile(cmd, args, { timeout: 10_000, windowsHide: true, encoding: "utf8" }, (err, out) => res(err && !out ? undefined : out));
  });
}

/** quser's table; "" when it ran and says that nobody is signed in (it then exits 1). Undefined when it can't tell. */
function quser(): Promise<string | undefined> {
  return new Promise((res) => {
    execFile("quser", [], { timeout: 10_000, windowsHide: true, encoding: "utf8" }, (err, out, stderr) =>
      // "Error 0x00000005 enumerating sessionnames", "Error [5]:Access is denied.": a refusal, in any language.
      res(out || (err && (typeof err.code !== "number" || /0x[0-9a-f]{4}|\[\d+\]/i.test(stderr)) ? undefined : "")),
    );
  });
}

/** quser's IDLE TIME: "." or "none" (active now), "5" (minutes), "1:05" (h:mm), "2+03:04" (days+h:mm). */
export function quserIdleMin(s: string): number | undefined {
  s = s.trim();
  if (s === "." || /^none$/i.test(s)) return 0;
  const m = s.match(/^(?:(\d+)\+)?(?:(\d+):)?(\d+)$/);
  if (!m) return undefined;
  return Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3]);
}

/** The least idle Active session in quser's table (columns are aligned under the header). */
export function parseQuser(out: string): Presence | undefined {
  const lines = out.split(/\r?\n/).filter((l) => l.trim());
  const head = lines.shift();
  if (!head || !/IDLE TIME/i.test(head)) return undefined;
  const at = head.search(/IDLE TIME/i);
  let best: number | undefined;
  for (const l of lines) {
    if (!/\bActive\b/i.test(l)) continue;
    const min = quserIdleMin(l.slice(at).trim().split(/\s+/)[0] ?? "");
    if (min !== undefined) best = best === undefined ? min : Math.min(best, min);
  }
  return best === undefined ? { idleSec: NOBODY, source: "quser: nobody signed in" } : { idleSec: best * 60, source: "quser" };
}

export async function readPresence(platform = process.platform): Promise<Presence | undefined> {
  if (platform === "darwin") {
    const out = await run("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
    const ns = out?.match(/"HIDIdleTime"\s*=\s*(\d+)/)?.[1];
    return ns ? { idleSec: Math.floor(Number(ns) / 1e9), source: "macOS HID" } : undefined;
  }
  if (platform === "win32") {
    const out = await quser();
    if (out === undefined) return undefined;
    return out ? parseQuser(out) : { idleSec: NOBODY, source: "quser: nobody signed in" };
  }
  // Linux: logind's sessions with a seat (a person at the machine); none means nobody is there.
  const list = await run("loginctl", ["list-sessions", "--no-legend"]);
  if (list === undefined) return undefined;
  let best: number | undefined;
  let seats = 0;
  for (const id of list.split("\n").map((l) => l.trim().split(/\s+/)[0]).filter(Boolean)) {
    const p = await run("loginctl", ["show-session", id, "-p", "Seat", "-p", "Active", "-p", "IdleHint", "-p", "IdleSinceHint"]);
    const v = Object.fromEntries((p ?? "").split("\n").filter(Boolean).map((l) => l.split("=", 2) as [string, string]));
    if (!v.Seat || v.Active !== "yes") continue;
    seats++;
    const since = Number(v.IdleSinceHint ?? 0) / 1e6; // microseconds since the epoch
    const idle = v.IdleHint === "yes" && since > 0 ? Math.max(0, Date.now() / 1000 - since) : 0;
    best = best === undefined ? idle : Math.min(best, idle);
  }
  if (!seats) return list.trim() ? { idleSec: NOBODY, source: "logind: nobody at a seat" } : undefined;
  return { idleSec: Math.floor(best!), source: "logind" };
}

/** Read every `everySec` seconds; `current()` is the latest reading. */
export function watchPresence(everySec = 60): { current: () => Presence | undefined; stop: () => void } {
  let last: Presence | undefined;
  let at = 0;
  const tick = async () => {
    last = await readPresence().catch(() => undefined);
    at = Date.now();
  };
  void tick();
  const t = setInterval(tick, everySec * 1000);
  t.unref();
  // The reading ages between ticks: add the time since it was taken.
  return { current: () => (last ? { ...last, idleSec: last.idleSec + Math.floor((Date.now() - at) / 1000) } : undefined), stop: () => clearInterval(t) };
}
