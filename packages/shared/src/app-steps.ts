// An app that stays open on some machines for an agent to look at (`maison app`, the tool use_app): what is asked for, the
// steps, and what comes back. The command, the coordinator and the helper that opens the app all read this.
import { z } from "zod";

export type AppStep = { do: "look"; title?: string } | { do: "wait"; ms: number };
export const MAX_APP_STEPS = 20;
const MAX_WAIT_MS = 60_000;

export function parseStep(text: string): AppStep | { why: string } {
  const t = text.trim();
  const look = /^look(?:\s+"([^"]+)")?$/.exec(t);
  if (look) return { do: "look", ...(look[1] ? { title: look[1] } : {}) };
  const wait = /^wait\s+(\d{1,5})$/.exec(t);
  if (wait && Number(wait[1]) <= MAX_WAIT_MS) return { do: "wait", ms: Number(wait[1]) };
  const word = /^(click|double-click|right-click|drag|scroll|type|key|hold)\b/.exec(t)?.[1];
  return { why: `${word ? `${word} isn't available: an open app can only be looked at` : `"${t.slice(0, 100)}" isn't a step`}. The steps are look, look "TITLE" and wait MS (at most ${MAX_WAIT_MS})` };
}

/** How a machine says that the app is still there after it was closed. */
export const NOT_CLOSED = "it couldn't be closed";

/** One picture. w, h: its size as the agent sees it. others: the titles of the app's other windows. */
export const AppPicture = z.object({ n: z.number().int().min(1), title: z.string().max(300), others: z.array(z.string().max(300)).max(30), w: z.number().int(), h: z.number().int() });
export type AppPicture = z.infer<typeof AppPicture>;
/** What steps gave on one machine. why: one couldn't be done, and the app is still open. ended: it isn't any more. */
export const AppResult = z.object({ pictures: z.array(AppPicture).max(MAX_APP_STEPS + 1), printed: z.string().max(4000), why: z.string().max(5000).optional(), ended: z.string().max(5000).optional() });
export type AppResult = z.infer<typeof AppResult>;

/** POST /api/apps. The program is among the files of `manifest`, or kept by the run `from`, or a full path on the machine. */
export const AppInput = z
  .object({
    program: z.string().min(1).max(1000),
    args: z.array(z.string().max(4000)).max(64).default([]),
    os: z.array(z.enum(["macos", "windows", "linux"])).max(3).optional(),
    machines: z.array(z.string().max(64)).min(1).max(50).optional(),
    manifest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    from: z.string().regex(/^[gj]-[0-9a-f]+$/).optional(),
  })
  .strict()
  .refine((i) => !(i.manifest && i.from), "manifest and from: choose one");
export type AppInput = z.infer<typeof AppInput>;
