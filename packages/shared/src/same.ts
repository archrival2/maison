// An all-OS run with --same: whether the systems wrote the same files. Each worker sends the hashes of the files that
// match; the coordinator compares them here when all jobs have ended.
import { z } from "zod";

/** At most this many files per system. */
export const SAME_MAX = 1000;

/** JobSummary.same: the files that match, with "/" in their paths. */
export const SameFiles = z.object({
  files: z
    .array(
      z.object({
        path: z.string().max(5000),
        size: z.number(),
        sha256: z.string().max(1000), // (longer than a hash when a secret that looks like a piece of it was taken out)
        /** The hash with \r\n as \n, when it is another one: only to say what a difference is. */
        lf: z.string().max(1000).optional(),
        /** Not written by this run. */
        old: z.literal(true).optional(),
      }),
    )
    .max(SAME_MAX),
  /** More than SAME_MAX matched: how many. `files` is empty then. */
  over: z.number().optional(),
});
export type SameFiles = z.infer<typeof SameFiles>;
export type SameSystem = { os: string; worker?: string; status: string; same?: SameFiles };
export type SameResult = { state: "passed" | "failed" | "error"; head: string; lines: string[] };

/** "linux", "linux and macos", "linux, macos and windows" */
const joined = (xs: string[]) => (xs.length < 2 ? xs.join() : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const match = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "file matches" : "files match"}`;

const ENDED: Record<string, string> = { failed: "failed", error: "had an error", cancelled: "was cancelled", timeout: "timed out" };

/** What the comparison says; undefined while a system still runs. Anything incomplete is never "passed". */
export function compareSame(globs: string[], systems: SameSystem[], notRun: string[]): SameResult | undefined {
  const names = globs.join(", ");
  const what = names.length > 200 ? `${names.slice(0, 200)}...` : names;
  const error = (head: string): SameResult => ({ state: "error", head, lines: [] });
  const ended = systems.filter((s) => s.status !== "passed");
  if (ended.some((s) => !ENDED[s.status])) return undefined;
  if (ended.length) return { state: "failed", head: `files not compared: ${ended.map((s) => `${s.os} ${ENDED[s.status]}`).join(", ")}`, lines: [] };
  if (systems.length < 2) return error(`only ${systems[0]?.os ?? "one system"} could run it: nothing to compare with`);

  const told = systems.filter((s) => s.same && !s.same.over).sort((a, b) => a.os.localeCompare(b.os));
  // macOS may write an accented name in another Unicode form than Linux and Windows: one file.
  const by = told.map((s) => ({ os: s.os, files: new Map(s.same!.files.map((f) => [f.path.normalize("NFC"), f])) }));
  const all = [...new Set(by.flatMap((s) => [...s.files.keys()]))].sort();
  const written = all.filter((p) => by.some((s) => s.files.has(p) && !s.files.get(p)!.old));
  const left = all.length - written.length;
  const note = left ? `; ${left} that this run didn't write left out` : "";

  const lines = told.length < 2 ? [] : written.flatMap((p) => difference(p, by.map((s) => ({ os: s.os, file: s.files.get(p) }))) ?? []);
  if (lines.length) return { state: "failed", head: `files that differ (${what}), ${lines.length} of ${written.length}${note}:`, lines };

  const over = systems.filter((s) => s.same?.over);
  if (over.length) return error(over.map((s) => `${match(s.same!.over!)} on ${s.os}: at most ${SAME_MAX.toLocaleString("en-US")} can be compared`).join("; "));
  const older = systems.filter((s) => !s.same);
  if (older.length) return error(older.map((s) => `${s.worker ?? s.os} runs an older Maison that can't compare files: update it`).join("; "));
  if (!all.length) return error(`no file matches ${what} on any system`);
  if (!written.length) return error(`${match(all.length)} ${what}, but this run wrote none of them: they are the files you sent`);
  const oses = by.map((s) => s.os);
  if (notRun.length) return error(`same on ${joined(oses)}; not compared on ${joined(notRun)}, where no machine could run it`);
  return { state: "passed", head: `same files on ${oses.join(", ")}: ${match(written.length)} ${what}${note}`, lines: [] };
}

type On = { os: string; file?: SameFiles["files"][number] };

/** How one file differs between the systems, or undefined. */
function difference(path: string, on: On[]): string | undefined {
  const have = on.filter((x) => x.file);
  const missing = on.filter((x) => !x.file).map((x) => x.os);
  const groups = [...new Set(have.map((x) => x.file!.sha256))].map((h) => have.filter((x) => x.file!.sha256 === h)).sort((a, b) => b.length - a.length);
  const most = groups[0].length > (groups[1]?.length ?? 0) ? groups[0].map((x) => x.os) : [];
  const others = have.map((x) => x.os).filter((os) => !most.includes(os));
  const said: string[] = [];
  if (groups.length > 1) {
    const one = others.length === 1;
    if (new Set(have.map((x) => x.file!.lf ?? x.file!.sha256)).size === 1) said.push(`${joined(others)} ${one ? "differs only in its" : "differ only in their"} line endings`);
    else said.push(most.length ? `${joined(most)} agree; ${joined(others)} ${one ? "differs" : "differ"}` : `different on ${have.map((x) => x.os).join(", ")}`);
  }
  if (missing.length) said.push(`not on ${joined(missing)}`);
  return said.length ? `${path}: ${said.join("; ")}` : undefined;
}
