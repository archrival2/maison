// The repositories inside the folders a user lets agent sessions work in, so the dashboard can offer them by name.
import fs from "node:fs";
import path from "node:path";

const MAX_PROJECTS = 200;
/** Folders looked into at most: someone may allow a whole home folder. */
const MAX_LOOKED = 3000;
const DEPTH = 3;
const SKIP = new Set(["node_modules", "Library", "AppData", "vendor", "target", "dist", "build"]);

/** Repositories at `folders` or up to three levels below, not inside one another; hidden folders and links aren't followed. */
export async function listProjects(folders: string[]): Promise<string[]> {
  const found = new Set<string>();
  let looked = 0;
  let level = folders.map((f) => path.resolve(f));
  for (let depth = 0; depth <= DEPTH && level.length; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      if (found.size >= MAX_PROJECTS || looked++ >= MAX_LOOKED) return [...found].sort();
      const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
      if (entries.some((e) => e.name === ".git")) found.add(dir);
      else for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name)) next.push(path.join(dir, e.name));
    }
    level = next;
  }
  return [...found].sort();
}
