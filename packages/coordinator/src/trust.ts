// Which repository a trusted name really is. `sandbox.trustedRepos` names repositories as pushed, and the name
// is the client's choice: on its own it would let any submit key run unsandboxed by picking a trusted name. So a
// trusted repository is also pinned to its first commit (the root its first-parent history starts from), which the
// coordinator reads from its own repository store, never from the client:
//   - "name@<sha>" in trustedRepos pins it to that commit;
//   - a plain "name" pins it to the root of the first push the coordinator checks for it (recorded, logged);
//   - a push whose root differs, or whose history the store can't walk (shallow, missing), runs sandboxed.
// A client that can read a trusted repository's history can still build on it: trust is for the repository's
// contributors, and a key that shouldn't run unsandboxed gets a profile with `sandbox: true`.
import type { Coordinator } from "./core.js";
import type { SandboxConfig } from "./sandbox.js";
import { globRe } from "@maison/shared";
import { log } from "./log.js";

/** The trustedRepos entries that name this repository: the name pattern, and the root it is pinned to, if any. */
export function trustEntries(cfg: SandboxConfig | undefined, repo: string): { pattern: string; root?: string }[] {
  return (cfg?.trustedRepos ?? [])
    .map((e) => {
      const m = e.match(/^(.*)@([0-9a-f]{40}([0-9a-f]{24})?)$/i);
      return m ? { pattern: m[1], root: m[2].toLowerCase() } : { pattern: e };
    })
    .filter((e) => globRe(e.pattern, true).test(repo));
}

/** The first-parent root of `head` in the coordinator's store, or why it can't be known. */
export async function firstRoot(c: Coordinator, repo: string, head: string): Promise<{ root?: string; why?: string }> {
  const sh = await c.store.git(repo, ["rev-parse", "--is-shallow-repository"]);
  if (sh.code !== 0) return { why: "the repository isn't in the store" };
  if (sh.out === "true") return { why: "the store's copy is shallow" };
  const r = await c.store.git(repo, ["rev-list", "--first-parent", "--max-parents=0", head]);
  const roots = r.out.split("\n").filter(Boolean);
  if (r.code !== 0 || roots.length !== 1) return { why: `its history from ${head.slice(0, 12)} isn't all in the store` };
  return { root: roots[0].toLowerCase() };
}

/** Before a job from a trusted name is resolved: its push's root, read from the store once and kept. */
export async function ensureRoot(c: Coordinator, repo: string, head: string) {
  if (!trustEntries(c.options.sandbox, repo).length) return;
  if (c.db.prepare("SELECT 1 FROM commit_roots WHERE repo_name=? AND head_sha=?").get(repo, head)) return;
  const r = await firstRoot(c, repo, head);
  c.db.prepare("INSERT OR REPLACE INTO commit_roots (repo_name, head_sha, root, why, at) VALUES (?, ?, ?, ?, ?)").run(repo, head, r.root ?? null, r.why ?? null, Date.now());
}

/** Whether a job from `repo` at `head` runs unsandboxed under trustedRepos, and why not. */
export function repoTrust(c: Coordinator, repo: string, head: string | undefined): { trusted: boolean; why?: string } {
  const entries = trustEntries(c.options.sandbox, repo);
  if (!entries.length) return { trusted: false, why: `repository ${repo} isn't among the trusted ones` };
  if (!head) return { trusted: false, why: `repository ${repo} comes from a URL, so its history can't be checked here` };
  const row = c.db.prepare("SELECT root, why FROM commit_roots WHERE repo_name=? AND head_sha=?").get(repo, head) as { root: string | null; why: string | null } | undefined;
  if (!row?.root) return { trusted: false, why: `can't verify repository ${repo}'s history (${row?.why ?? "not checked"}); push once with full history to trust it` };
  const root = row.root;
  const pinned = entries.filter((e) => e.root);
  if (pinned.some((e) => e.root === root)) return { trusted: true };
  if (entries.every((e) => e.root))
    return { trusted: false, why: `repository ${repo}'s history starts at ${root.slice(0, 12)}, not where the trusted one's does (${pinned.map((e) => e.root!.slice(0, 12)).join(", ")})` };
  // The first pin whatever the name's case: the entries match in any case, so "Mine" isn't another repository to pin.
  const kept = c.db.prepare("SELECT root FROM trusted_roots WHERE repo_name=? COLLATE NOCASE ORDER BY at, rowid").get(repo) as { root: string } | undefined;
  if (!kept) {
    c.db.prepare("INSERT INTO trusted_roots (repo_name, root, at) VALUES (?, ?, ?)").run(repo, root, Date.now());
    log.info(`trusted repository ${repo}: pinned to its first commit ${root.slice(0, 12)} (sandbox.trustedRepos)`);
    return { trusted: true };
  }
  if (kept.root === root) return { trusted: true };
  return {
    trusted: false,
    why: `repository ${repo}'s history starts at ${root.slice(0, 12)}, not where the trusted ${repo}'s does (${kept.root.slice(0, 12)}); to trust this one instead, list it as "${repo}@${root}" in sandbox.trustedRepos`,
  };
}
