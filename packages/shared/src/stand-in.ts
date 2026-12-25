// macOS has stand-ins in /usr/bin for Apple's developer tools (git, python3, swift, clang: one file under many names).
// Without the Command Line Tools, starting one opens a window that offers to install them; java's does the same for a
// JDK. Maison looks for programs in the background, so it never starts one that has nothing behind it.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const RECHECK_MS = 10_000;
export interface StandInIo {
  platform: NodeJS.Platform;
  /** The file's number on its disk: the same for every name of the developer tools' stand-in. */
  ino: (file: string) => number | undefined;
  /** Whether a command that opens nothing exits 0. */
  ok: (file: string, args: string[]) => boolean;
  now: () => number;
}
const here: StandInIo = {
  platform: process.platform,
  ino: (f) => fs.statSync(f, { throwIfNoEntry: false })?.ino,
  ok: (f, a) => spawnSync(f, a, { windowsHide: true, stdio: "ignore", timeout: 10_000 }).status === 0,
  now: Date.now,
};

/** `emptyStandIn(file)`: a stand-in with no program behind it. A yes is asked again after 10 s, as one may be installed. */
export function standIns(io: StandInIo = here): (file: string) => boolean {
  const known = new Map<string, { there: boolean; at: number }>();
  const there = (key: string, file: string, args: string[]) => {
    const k = known.get(key);
    if (k && (k.there || io.now() - k.at < RECHECK_MS)) return k.there;
    const v = { there: io.ok(file, args), at: io.now() };
    known.set(key, v);
    return v.there;
  };
  return (file) => {
    if (io.platform !== "darwin" || path.posix.dirname(file) !== "/usr/bin") return false;
    const name = path.posix.basename(file);
    if (/^java[a-z]*$/.test(name)) return !there("java", "/usr/libexec/java_home", []);
    const tools = name === "xcrun" || (io.ino("/usr/bin/clang") !== undefined && io.ino(file) === io.ino("/usr/bin/clang"));
    return tools && !there("tools", "/usr/bin/xcode-select", ["-p"]);
  };
}
export const emptyStandIn = standIns();
