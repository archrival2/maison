// Reading files that someone else can write: a job, also while it is read, or a repository. They can be links to this
// user's private files, named pipes that never answer, or devices that never end.
import fs from "node:fs";
import path from "node:path";

/** The real path of `p` when it is `root` or in it, links followed; undefined when it leads out. */
export function realInside(root: string, p: string): string | undefined {
  const real = fs.realpathSync.native(p);
  const rel = path.relative(fs.realpathSync.native(root), real);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? undefined : real;
}

const BIG = { bigint: true } as const;
const NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0); // Windows has none of these flags

/** macOS: a file or folder by its number, whatever its name leads to meanwhile. */
const numbered = (s: fs.BigIntStats) => `/.vol/${s.dev}/${s.ino}`;

/**
 * macOS: `real` by its folder's number instead of its name, each folder on the way looked up in the one before. So a
 * folder that is swapped for a link meanwhile isn't followed. Undefined on a disk without such numbers.
 */
function byFolder(root: string, real: string): string | undefined {
  let at = numbered(fs.lstatSync(root, BIG));
  if (!fs.existsSync(at)) return undefined;
  const names = path.relative(root, real).split(path.sep);
  const last = names.pop()!;
  for (const name of names) {
    const s = fs.lstatSync(`${at}/${name}`, BIG);
    if (!s.isDirectory()) throw new Error(`${real} was changed while it was read`);
    at = numbered(s);
  }
  return last ? `${at}/${last}` : at;
}

/**
 * Open a file (or a `folder`) for reading: a regular one that is inside `root`, links followed. Throws otherwise.
 * What is checked is what was opened: a job can keep swapping a folder for a link while the worker reads.
 */
export function openInside(root: string, file: string, folder = false): number {
  const real = realInside(root, file);
  if (!real) throw new Error(`${file} leads out of ${root}`);
  const byNumber = process.platform === "darwin" ? byFolder(fs.realpathSync.native(root), real) : undefined;
  // O_NONBLOCK: not waiting for a pipe's other end.
  const fd = fs.openSync(byNumber ?? real, NOFOLLOW | (folder ? (fs.constants.O_DIRECTORY ?? 0) : (fs.constants.O_NONBLOCK ?? 0)));
  try {
    const got = fs.fstatSync(fd, BIG);
    if (!(folder ? got.isDirectory() : got.isFile())) throw new Error(`${file} isn't a ${folder ? "folder" : "regular file"}`);
    const there = () => {
      const s = fs.lstatSync(real, BIG);
      return s.ino === got.ino && s.dev === got.dev && fs.realpathSync.native(real) === real;
    };
    if (!(process.platform === "linux" ? fs.readlinkSync(`/proc/self/fd/${fd}`) === real : there())) throw new Error(`${file} was changed while it was read`);
    return fd;
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

/** The whole of such a file, up to `maxMB`. */
export function readInside(root: string, file: string, maxMB = 64): Buffer {
  const fd = openInside(root, file);
  try {
    if (fs.fstatSync(fd).size > maxMB * 1024 * 1024) throw new Error(`${file} is over ${maxMB} MB`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
