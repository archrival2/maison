// Files already on a worker (worker:PATH). A job may read one in place, read-only, instead of uploading it, but
// only inside the folders the worker's owner lists (worker.json sharedFolders). The coordinator checks a path written
// for another OS (a Windows path on a Mac coordinator), so this compares text, never the local file system.

/** "worker:D:/Videos/film.mkv" -> "D:/Videos/film.mkv"; undefined for anything else. */
export function workerPathOf(arg: string): string | undefined {
  const m = arg.match(/^worker:(.+)$/);
  return m ? m[1] : undefined;
}

/** A path in one form: forward slashes, no doubled or trailing slash; undefined when it isn't absolute or has a ".." part. */
export function normWorkerPath(p: string): string | undefined {
  const s = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (!/^(\/|[A-Za-z]:\/)/.test(s)) return undefined;
  const parts = s.split("/");
  if (parts.some((x) => x === ".." || x === ".")) return undefined;
  return s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s) ? s.slice(0, -1) : s;
}

/** Whether `p` is inside one of `folders` (case-insensitive on Windows and macOS workers). */
export function workerPathInside(p: string, folders: string[], osFamily: string): string | undefined {
  const fold = osFamily === "windows" || osFamily === "macos" ? (x: string) => x.toLowerCase() : (x: string) => x;
  const n = normWorkerPath(p);
  if (!n) return undefined;
  for (const f of folders) {
    const d = normWorkerPath(f);
    if (!d) continue;
    const a = fold(n);
    const b = fold(d);
    if (a === b || a.startsWith(b.endsWith("/") ? b : b + "/")) return f;
  }
  return undefined;
}

/**
 * Why a plugin's plain argument (not maison-in:, maison-out: or worker:) can't be passed to its tool, or undefined
 * A plain argument goes to the tool unchanged, so one naming a path or a URL would reach any file the job's
 * user can, past sharedFolders: files are named with worker:PATH (checked against the shared folders) or sent. The
 * parts after "=" count too (an ffmpeg filter's movie=/path reads a file).
 */
export function argPathProblem(arg: string): string | undefined {
  if (/^(maison-in|maison-out|worker):/.test(arg)) return undefined;
  if (arg === "-" || arg === "/dev/null" || arg.toUpperCase() === "NUL") return undefined;
  for (const piece of arg.split(/[=,;'"|]/)) {
    const p = piece.trim();
    if (!p) continue;
    const why =
      /^[/\\~]/.test(p) ? "an absolute path"
      : /^[A-Za-z]:([\\/]|$)/.test(p) ? "a drive path"
      : /(^|[\\/])\.\.([\\/]|$)/.test(p) ? 'a path with ".."'
      : /^(file:|[a-z][a-z0-9+.-]*:\/\/)/i.test(p) ? "a URL"
      : undefined;
    if (why) return `argument ${JSON.stringify(arg.slice(0, 80))} names ${why}: name a file on the worker with worker:PATH (inside its shared folders) or send it`;
  }
  return undefined;
}
