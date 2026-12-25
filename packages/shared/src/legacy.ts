/**
 * Before it was called Maison the project was called buildmesh, and its git refs were named refs/buildmesh/*. Repos
 * written then (the coordinator's store, workers' warm clones) have their refs moved to refs/maison/* once. Like the
 * database migrations, this is kept until 1.0 (docs/file-format.md, "How the format works").
 */
const OLD_PREFIX = "refs/buildmesh/";
export const REF_PREFIX = "refs/maison/";

/** `git for-each-ref` arguments that list the old refs, as "<sha> <ref>" lines. */
export const LEGACY_REFS_LIST = ["for-each-ref", "--format=%(objectname) %(refname)", OLD_PREFIX];

/** `git update-ref --stdin` input that moves the listed refs (empty when there are none). */
export function legacyRefMoves(listing: string): string {
  return listing
    .split("\n")
    .map((l) => l.trim().split(" "))
    .filter(([sha, ref]) => /^[0-9a-f]{40,64}$/.test(sha ?? "") && ref?.startsWith(OLD_PREFIX))
    .map(([sha, ref]) => `create ${REF_PREFIX}${ref.slice(OLD_PREFIX.length)} ${sha}\ndelete ${ref} ${sha}\n`)
    .join("");
}
