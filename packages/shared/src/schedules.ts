// Scheduled and triggered jobs. A schedule names what to run (any job: a command, an all-OS run, a split, a
// plugin), on what (the latest snapshot pushed for a repository, or a branch fetched from a trusted remote), and
// when: a cron expression, a remote branch that changed (polled), or a call to its webhook. The coordinator runs it
// as its own job, defers it while the machines it needs are busy with other programs or in use (quiet hours, "only
// when idle"), and keeps a history of every run.
import { z } from "zod";
import { SubmitInput } from "./mcp-tools.js";

export const SCHEDULE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** "22:00-07:00": no scheduled run starts in that window (it may pass midnight). */
export const QuietHours = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/, "HH:MM-HH:MM, e.g. 08:00-18:00");

export const ScheduleWhen = z
  .object({
    cron: z
      .string()
      .max(100)
      .optional()
      .describe('Minute hour day-of-month month day-of-week, the coordinator\'s local time ("0 2 * * *"; @hourly, @daily, @nightly = 0 2 * * *, @weekly)'),
    pollMin: z.number().int().min(1).max(24 * 60).optional().describe("Check the source branch this often; a new commit is a run (url sources only)"),
    webhook: z.boolean().optional().describe("POST /api/schedules/NAME/hook (with a key that may submit jobs) runs it, or checks the branch first with a url source"),
  })
  .strict()
  .refine((w) => w.cron || w.pollMin || w.webhook, "say when: cron, pollMin or webhook");

export const ScheduleSource = z
  .object({
    repo: z.string().min(1).max(200).optional().describe("A repository name as pushed: with no url, its latest pushed snapshot; with a url, the name it is stored under (default: the url's last part)"),
    url: z.string().min(1).max(500).optional().describe("A git remote to fetch (https or ssh, or a path on the coordinator); its repository must be among the owner's trusted ones"),
    branch: z.string().regex(/^[\w./-]{1,200}$/).optional().describe("The branch to fetch (default main)"),
    secret: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).optional().describe("A secret bound to the repository: the https token used to fetch"),
  })
  .strict()
  .refine((s) => s.repo || s.url, "say what to run on: repo or url");

export const ScheduleRules = z
  .object({
    quietHours: QuietHours.optional().describe("No run starts in this window (besides the coordinator's own scheduling.quietHours)"),
    onlyWhenIdle: z.number().int().min(1).max(24 * 60).optional().describe("Wait until nobody has used the machines it needs for this many minutes (machines that can't tell count as idle)"),
    deferMaxMin: z.number().int().min(0).max(7 * 24 * 60).default(360).describe("Give up on a deferred run after this long (it is recorded as skipped, with why)"),
  })
  .strict();

/** What to run: a submission without its snapshot (the source gives it). */
export const ScheduleJob = SubmitInput.omit({ bundleId: true, ref: true, gitUrl: true, repoName: true });

export const ScheduleDef = z
  .object({
    name: z.string().regex(SCHEDULE_NAME, "lower-case letters, digits, '.', '_' and '-'"),
    description: z.string().max(300).optional(),
    when: ScheduleWhen,
    source: ScheduleSource,
    job: ScheduleJob,
    rules: ScheduleRules.default({ deferMaxMin: 360 }),
    enabled: z.boolean().default(true),
  })
  .strict();
export type ScheduleDef = z.infer<typeof ScheduleDef>;

// ---- cron ------------------------------------------------------------------------------------------------------

const ALIASES: Record<string, string> = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@nightly": "0 2 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *" };
const FIELDS: [string, number, number][] = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day of month", 1, 31],
  ["month", 1, 12],
  ["day of week", 0, 7],
];

export type Cron = { sets: Set<number>[]; anyDom: boolean; anyDow: boolean };

/** A cron expression's allowed values per field; throws with what is wrong. */
export function parseCron(expr: string): Cron {
  const parts = (ALIASES[expr.trim()] ?? expr).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron: 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}`);
  const sets = parts.map((p, i) => {
    const [name, lo, hi] = FIELDS[i];
    const s = new Set<number>();
    for (const item of p.split(",")) {
      const m = item.match(/^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/);
      if (!m) throw new Error(`cron: ${name} "${item}" is not a number, a range, * or a step`);
      const a = m[1] === "*" ? lo : Number(m[1]);
      const b = m[2] !== undefined ? Number(m[2]) : m[1] === "*" || m[3] ? hi : a;
      const step = m[3] ? Number(m[3]) : 1;
      if (a < lo || b > hi || a > b || step < 1) throw new Error(`cron: ${name} "${item}" is outside ${lo}-${hi}`);
      for (let v = a; v <= b; v += step) s.add(i === 4 && v === 7 ? 0 : v);
    }
    return s;
  });
  return { sets, anyDom: parts[2] === "*", anyDow: parts[4] === "*" };
}

/** The first minute after `from` the expression matches (local time), or undefined within a year and a day. */
export function nextCron(expr: string | Cron, from: number): number | undefined {
  const c = typeof expr === "string" ? parseCron(expr) : expr;
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    const [mi, h, dom, mo, dow] = c.sets;
    // Day of month and day of week: either matches when both are restricted (as cron does).
    const dayOk = c.anyDom && c.anyDow ? true : c.anyDom ? dow.has(d.getDay()) : c.anyDow ? dom.has(d.getDate()) : dom.has(d.getDate()) || dow.has(d.getDay());
    if (!mo.has(d.getMonth() + 1) || !dayOk) {
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() + 1);
      continue;
    }
    if (!h.has(d.getHours())) {
      d.setMinutes(0, 0, 0);
      d.setHours(d.getHours() + 1);
      continue;
    }
    if (mi.has(d.getMinutes())) return d.getTime();
    d.setMinutes(d.getMinutes() + 1);
  }
  return undefined;
}

/** Whether `at` (local time) falls in "HH:MM-HH:MM"; and when that window ends. */
export function inQuietHours(window: string | undefined, at: number): { quiet: boolean; until?: number } {
  if (!window) return { quiet: false };
  const [a, b] = window.split("-");
  if (!HHMM.test(a) || !HHMM.test(b)) return { quiet: false };
  const mins = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const d = new Date(at);
  const now = d.getHours() * 60 + d.getMinutes();
  const [s, e] = [mins(a), mins(b)];
  const quiet = s <= e ? now >= s && now < e : now >= s || now < e;
  if (!quiet) return { quiet };
  const end = new Date(at);
  end.setSeconds(0, 0);
  end.setHours(Math.floor(e / 60), e % 60);
  if (end.getTime() <= at) end.setDate(end.getDate() + 1);
  return { quiet, until: end.getTime() };
}
