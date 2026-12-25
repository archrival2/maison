import fs from "node:fs";
import path from "node:path";
import { REF_PREFIX } from "./legacy.js";

/** For Maison's own git: a commit and the ref that names it are on the disk when git says they are written. */
export const GIT_FSYNC = "reference,loose-object";

/**
 * After a power cut, a repository's small files can be there and be empty: then git refuses every fetch into it. Removes
 * those, the refs whose history isn't whole any more (it is fetched or pushed again), and the locks that a git which was
 * cut off left. Call it before any git of this process runs there. `git` runs one in this repository.
 */
export async function mendGitStore(gitDir: string, git: (args: string[]) => Promise<{ code: number; out: string }>): Promise<void> {
  const at = (rel: string) => path.join(gitDir, rel);
  const whole = (rel: string) => /^([0-9a-f]{40,64}|ref: \S+)\s*$/.test(fs.readFileSync(at(rel), "utf8"));
  // Not one that a git still running holds: it takes less than a moment.
  const unlock = (rel: string) => {
    const s = fs.statSync(at(rel), { throwIfNoEntry: false });
    if (s && Date.now() - s.mtimeMs > 10_000) fs.rmSync(at(rel), { force: true });
  };
  const files = (rel: string): string[] => (fs.existsSync(at(rel)) ? fs.readdirSync(at(rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(`${rel}/${e.name}`) : e.isFile() ? [`${rel}/${e.name}`] : [])) : []);
  for (const f of ["packed-refs.lock", "packed-refs.new", "HEAD.lock"]) unlock(f);
  if (fs.existsSync(at("HEAD")) && !whole("HEAD")) fs.writeFileSync(at("HEAD"), "ref: refs/heads/main\n", { flush: true });
  const doubt: string[] = [];
  for (const ref of files("refs")) {
    if (ref.endsWith(".lock")) unlock(ref);
    else if (!whole(ref)) {
      fs.rmSync(at(ref), { force: true });
      // A pushed head's ref has its commit's name.
      const sha = ref.startsWith(`${REF_PREFIX}h/`) && ref.slice(`${REF_PREFIX}h/`.length);
      if (sha && (await git(["update-ref", ref, sha])).code === 0) doubt.push(ref);
    }
  }
  const empty = files("objects").filter((f) => /^objects\/[0-9a-f]{2}\/[0-9a-f]+$/.test(f) && !fs.statSync(at(f)).size);
  for (const f of empty) fs.rmSync(at(f), { force: true });
  const all = empty.length ? (await git(["for-each-ref", "--format=%(refname)"])).out.split("\n").filter((r) => r.startsWith("refs/")) : doubt;
  for (const ref of all) if ((await git(["rev-list", "--objects", "--quiet", ref, "--"])).code !== 0) await git(["update-ref", "--no-deref", "-d", ref]);
}
