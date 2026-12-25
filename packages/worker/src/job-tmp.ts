// A job's temp folder: TMPDIR, and TEMP and TMP on Windows, point inside the worker's work folder (the one `maison setup
// folders` records), so a job's temporary files land on the disk the user chose, not the system disk. The path is
// kept short: programs put Unix sockets under TMPDIR, and a socket's path has a hard limit.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTree } from "./git.js";

/** The longest Unix socket path: sun_path is 104 bytes on macOS and the BSDs, 108 on Linux and Windows (with the NUL). */
export const socketPathMax = (platform: NodeJS.Platform = process.platform) => (platform === "darwin" || platform.endsWith("bsd") ? 104 : 108) - 1;
/** What a program adds below TMPDIR for its socket, e.g. "tsx-501/12345.pipe" or "ssh-XXXXXXXXXX/agent.12345". */
export const SOCKET_ROOM = 40;

export interface JobTmp {
  dir: string;
  /** Set when the work folder is too deep and the job's temp folder is elsewhere: why, in a line for the job's log. */
  note?: string;
}

/** The temp folder for a job: <root>/<job id without "j-">, or a short folder in the system temp when that's too long. */
export function jobTmpDir(root: string, jobId: string, o: { platform?: NodeJS.Platform; fallback?: string } = {}): JobTmp {
  const short = jobId.replace(/^j-/, "");
  const max = socketPathMax(o.platform);
  const dir = path.join(root, short);
  if (dir.length + 1 + SOCKET_ROOM <= max) return { dir };
  // os.tmpdir() on a Mac is already about 50 characters (/var/folders/../T), too long itself; /tmp is short on every Unix.
  const fallback = path.join(o.fallback ?? ((o.platform ?? process.platform) === "win32" ? os.tmpdir() : "/tmp"), `maison-${short}`);
  return {
    dir: fallback,
    note: `the work folder is too deep for this job's temp folder: ${dir} is ${dir.length} characters, and with room for a Unix socket below it (${SOCKET_ROOM}) it must be at most ${max - 1 - SOCKET_ROOM}. Temp files go in ${fallback} instead. Move the work folder to a shorter path with maison setup folders to keep them on that disk.`,
  };
}

/** Creates the job's temp folder, empty. */
export async function makeJobTmp(t: JobTmp) {
  await removeTree(t.dir);
  fs.mkdirSync(t.dir, { recursive: true });
}

/** Removes a job's temp folder; with the job folder, after the job. */
export async function removeJobTmp(t: JobTmp) {
  await removeTree(t.dir);
}

/**
 * At start, no job is running: what's left under <root> is from jobs the worker didn't finish (a crash, a restart).
 * A job whose folder is kept (keepOnFailure, keepFailedJobDirs) keeps its temp folder too: kept(<job id>) says so.
 * The worker doesn't wait for it: they get another name at once, so that a job that comes again isn't in its way.
 */
export async function sweepJobTmp(root: string, log: (l: string) => void, kept: (jobId: string) => boolean = () => false) {
  let names: string[];
  try {
    names = fs.readdirSync(root).filter((n) => !kept(`j-${n}`));
  } catch {
    return;
  }
  const left = names.map((n) => {
    const p = path.join(root, n);
    if (n.endsWith(".old")) return p;
    try {
      fs.renameSync(p, `${p}.old`);
      return `${p}.old`;
    } catch {
      return p; // (Windows: a program is still in it, so a job couldn't use it either)
    }
  });
  await Promise.all(left.map((p) => removeTree(p).catch((e) => log(`could not remove the leftover temp folder ${p}: ${e.message}`))));
}

/** The variables that name it. */
export const tmpEnv = (dir: string) => ({ TMPDIR: dir, TEMP: dir, TMP: dir });
