// The disks setup offers for Maison's files: the one with the user's own folder first, then every other local disk
// this user can write to. Network shares, installer images, snaps and system partitions are left out.
import fs from "node:fs";
import path from "node:path";
import * as folders from "../../../scripts/folders.mjs";
import type { Io } from "./setup.js";

export interface Disk {
  /** The folder Maison would use there; also how the page names its choice. */
  folder: string;
  name: string;
  free?: number;
  /** Less free space than builds and caches usually need. */
  low: boolean;
}

/** What a person calls this machine. */
export const machineWord = (platform: NodeJS.Platform) => (platform === "darwin" ? "Mac" : platform === "win32" ? "PC" : "computer");

/** The mount points of local, writable disks, from `mount`'s output on macOS. */
export function macVolumes(mountOutput: string): string[] {
  return [...mountOutput.matchAll(/^\/dev\/\S+ on (\/Volumes\/.+) \(([^)]*)\)$/gm)].filter((m) => !/\bread-only\b|\bnobrowse\b/.test(m[2]!)).map((m) => m[1]!);
}

/** The mount points of local, writable disks, from /proc/mounts. */
export function linuxMounts(procMounts: string): string[] {
  const local = new Set(["ext4", "ext3", "xfs", "btrfs", "zfs", "f2fs", "bcachefs", "ntfs3", "fuseblk"]);
  const out: string[] = [];
  for (const line of procMounts.split("\n")) {
    const [, at, type, opts] = line.split(" ");
    if (!at || !type || !local.has(type) || !opts?.split(",").includes("rw")) continue;
    // The kernel writes a space in a path as \040.
    const dir = at.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
    if (dir === "/" || /^\/(boot|snap|proc|sys|dev|run\/(?!media\/)|var|usr|etc|tmp|nix|mnt\/wslg?)(\/|$)/.test(dir)) continue;
    out.push(dir);
  }
  return [...new Set(out)];
}

/** Drive letters of fixed local disks, from Win32_LogicalDisk. */
export function windowsDrives(io: Pick<Io, "run">): string[] {
  const r = io.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3').DeviceID"]);
  return r.status === 0 ? r.stdout.split(/\s+/).filter((d) => /^[A-Z]:$/i.test(d)) : [];
}

const device = (p: string): number | undefined => {
  let d = p;
  while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
  try {
    return fs.statSync(d).dev;
  } catch {
    return undefined;
  }
};

const writable = (dir: string) => {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/** The disks to offer. `home` is the folder Maison would use without being asked; it is always the first one. */
export function listDisks(io: Io, home: string): Disk[] {
  const platform = io.probe.platform;
  const disk = (folder: string, name: string): Disk => {
    const free = folders.freeAt(folder);
    return { folder, name, free, low: free !== undefined && free < folders.LOW.work };
  };
  const first = disk(home, platform === "win32" ? `${path.win32.parse(home).root.slice(0, 2)} drive` : `This ${machineWord(platform)}`);
  let mounts: string[] = [];
  try {
    if (platform === "darwin") mounts = macVolumes(io.run("mount", []).stdout);
    else if (platform === "win32") mounts = windowsDrives(io).map((d) => `${d}\\`);
    else mounts = linuxMounts(fs.readFileSync("/proc/mounts", "utf8"));
  } catch {
    // Without the list there is still this machine's own disk, and any folder can be typed.
  }
  const here = device(home);
  const seen = new Set([here]);
  const out = [first];
  for (const m of mounts) {
    const dev = device(m);
    if (seen.has(dev) || !writable(m)) continue;
    seen.add(dev);
    // A folder of Maison's own on that disk; another name when something else has it already.
    const folder = ["Maison", "maison-data", "maison-files"].map((n) => path.join(m, n)).find((f) => !folders.problem(f, "data"));
    if (folder) out.push(disk(folder, platform === "win32" ? `${m.slice(0, 2)} drive` : path.basename(m)));
  }
  return out;
}

/** The disk to have chosen already: this machine's own, unless it is short of space and another has more. */
export function suggestedDisk(disks: Disk[]): Disk {
  const first = disks[0]!;
  if (!first.low) return first;
  return disks.reduce((a, b) => ((b.free ?? 0) > (a.free ?? 0) ? b : a), first);
}
