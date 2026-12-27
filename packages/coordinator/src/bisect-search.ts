// The search behind `maison bisect`, without any I/O. Commit 0 is the good end, the last one the bad end; between them
// the first commit that fails is looked for, several at a time.
import { bareName, type JobStatus, type JobSummary } from "@maison/shared";

export type Known = "passed" | "failed" | "unknown";
/** `suite`: a test run that failed without a failed test. `timedOut`: the job that is being looked into reached its time limit, so here that is failing too. */
export type Want = ({ test: string } | { command: true } | { build: true } | { suite: true }) & { timedOut?: boolean };
/** The commit, or the last one that passed and the first that failed, with only untestable ones between. */
export type Answer = { found: number } | { between: [number, number] };

/** Commits in a row that can't be tested, before it stops looking for one that can. */
const GIVE_UP = 20;

/** The last commit that passed before the first that failed. */
export function range(count: number, known: Map<number, Known>): [number, number] {
  let bad = 0;
  while (bad < count - 1 && known.get(bad) !== "failed") bad++;
  let good = bad - 1;
  while (good > 0 && known.get(good) !== "passed") good--;
  return [good, bad];
}

/** Up to `atOnce` commits to test next, evenly spread over those in question that have no result yet. */
export function nextCommits(count: number, known: Map<number, Known>, atOnce: number): number[] {
  const [good, bad] = range(count, known);
  const open: number[] = [];
  for (let i = good + 1; i < bad; i++) if (!known.has(i)) open.push(i);
  const n = Math.min(atOnce, open.length);
  return Array.from({ length: n }, (_, k) => open[Math.floor((open.length * (k + 1)) / (n + 1))]!).filter((x, i, a) => a.indexOf(x) === i);
}

/** `unknownInRow`: commits that couldn't be tested since the range last got smaller. Nothing yet: undefined. */
export function answer(count: number, known: Map<number, Known>, unknownInRow: number): Answer | undefined {
  const [good, bad] = range(count, known);
  if (bad - good === 1) return { found: bad };
  if (unknownInRow >= GIVE_UP || !nextCommits(count, known, 1).length) return { between: [good, bad] };
  return undefined;
}

/**
 * Whether a test's id (testparse.ts) is the one asked for: its id, its name, the end of its name from a class on, and
 * all cases of a test with arguments or subtests.
 */
export function testMatcher(want: string): (id: string) => boolean {
  return (id) => {
    const name = id.slice(id.indexOf("\t") + 1);
    const it = want.includes("\t") ? id : name;
    if (it === want || (it.startsWith(want) && /^([/[]|\(.*\)(\[\d+\])?$)/s.test(it.slice(want.length)))) return true;
    return bareName(name).endsWith(`.${want}`) || name.endsWith(`.${want}`);
  };
}
export { bareName };

/**
 * The matcher for one run's tests. A full id that isn't there is looked for by name alone: the project may have been
 * built for another .NET at that commit, or been called something else.
 */
export function matcherIn(want: string, s: JobSummary): (id: string) => boolean {
  const is = testMatcher(want);
  const ids = [...(s.outcomes?.passed ?? []), ...(s.outcomes?.failed ?? []), ...s.failures.flatMap((f) => f.id ?? [])];
  return ids.some(is) ? is : testMatcher(want.slice(want.indexOf("\t") + 1));
}

/** What one run says about its commit. A result that isn't clear never counts as failed, and never as passed. */
export function judge(want: Want, r: { status: JobStatus; exitCode: number | null; summary: JobSummary }): { is: Known; why?: string } {
  if (r.status === "timeout") return want.timedOut ? { is: "failed" } : { is: "unknown", why: "it reached the time limit" };
  if ((r.status !== "passed" && r.status !== "failed") || r.exitCode === null) return { is: "unknown", why: r.summary.errors[0] ?? r.summary.note ?? "no machine could run it" };
  const s = r.summary;
  if ("command" in want) {
    // The step before it (installing packages) failed, or it says itself that it can't tell, as for git bisect.
    if (r.status === "failed" && s.steps.at(-1)?.name !== "command") return { is: "unknown", why: "it couldn't be set up" };
    return r.exitCode === 125 ? { is: "unknown", why: "the command ended with 125" } : { is: r.status };
  }
  if ("build" in want) return { is: r.status === "passed" || s.tests?.total ? "passed" : "failed" };
  if ("suite" in want) return s.tests?.total ? { is: r.status } : { is: "unknown", why: r.status === "failed" ? "it doesn't build" : "it ran no tests" };
  const is = matcherIn(want.test, s);
  if (s.outcomes?.failed.some((id) => is(id) && !s.outcomes!.passed.includes(id)) || s.failures.some((f) => f.id && is(f.id))) return { is: "failed" };
  if (s.outcomes?.passed.some(is)) return { is: "passed" };
  // Jest, and pytest's own output, name only the tests that failed. When all of those have a name, this one didn't fail.
  const { passed = 0, failed = 0 } = s.tests ?? {};
  if (passed && s.outcomes?.from !== "report" && !s.outcomes?.passed.length && failed <= (s.outcomes?.failed.length ?? 0)) return { is: "passed" };
  return { is: "unknown", why: s.tests?.total ? "the test isn't among those that ran" : r.status === "failed" ? "it doesn't build" : "it ran no tests" };
}
