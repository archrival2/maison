// maison app and the MCP tool use_app: an app that stays open on several machines, and what it looks like there. The
// coordinator answers every request with the same view of the app (packages/coordinator/src/apps.ts); here it becomes
// text, picture files and the pictures of a tool's answer.
import fs from "node:fs";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { DEFAULT_WAIT_SEC, NOT_CLOSED, plural, type AppPicture, type AppResult } from "@maison/shared";
import { MaisonError, api, download, resolveUrl, stillThere, waitDeadline, waitLeft } from "./core.js";
import { sendAssets } from "./plugin.js";

type Shot = AppPicture & { file: string; full: string };
type Machine = { machine: string; os: string; jobId: string; state: "opening" | "open" | "closed"; why?: string };
type Step = { n: number; steps: string[]; pending: boolean; results: Record<string, Omit<AppResult, "pictures"> & { pictures: Shot[] }> };
export type AppView = { groupId: string; program: string; machines: Machine[]; leftOut: { machine: string; why: string }[]; steps: Step[]; done: boolean };

/** Of one answer to an AI tool, as many pictures; the rest are addresses. */
export const APP_TOOL_PICTURES = 6;

const last = (v: AppView) => v.steps.at(-1)!;
const appPath = (id: string) => {
  if (!/^g-[0-9a-f]+$/.test(id)) throw new MaisonError(`${id} isn't the id of an open app (g-...), which maison app open prints`);
  return `/api/apps/${id}`;
};

/** Asks, and goes on asking for `sec` seconds while a machine is at work. */
async function ask(p: string, body: unknown, sec: number): Promise<AppView> {
  const until = waitDeadline(sec);
  let v = await api<AppView>(body ? "POST" : "GET", `${p}?wait=${sec ? waitLeft(until) : 0}`, body);
  while (sec && last(v).pending && waitLeft(until)) v = await stillThere(v.groupId, `/api/apps/${v.groupId}?wait=${waitLeft(until)}`);
  return v;
}

export type OpenParams = { program: string; args?: string[]; inputs?: string; from?: string; os?: string[]; on?: string[]; waitSec: number; progress?: (line: string) => void };
export async function openApp(o: OpenParams): Promise<AppView> {
  if (o.inputs && o.from) throw new MaisonError("the app comes from a folder (inputs) or from a run (from), not from both");
  const until = waitDeadline(o.waitSec);
  const sent = o.inputs ? await sendAssets(path.resolve(o.inputs), [], o.progress) : undefined;
  return ask("/api/apps", { program: o.program, args: o.args ?? [], os: o.os, machines: o.on, manifest: sent?.manifestId, from: o.from }, o.waitSec && Math.max(1, (until - Date.now()) / 1000));
}

/** Steps for an open app; without any, the last answer again. */
export const doInApp = (o: { id: string; steps: string[]; on?: string[]; waitSec: number }): Promise<AppView> =>
  o.steps.length ? ask(`${appPath(o.id)}/do`, { steps: o.steps, on: o.on }, o.waitSec) : ask(appPath(o.id), undefined, o.waitSec);

export const closeApp = (id: string): Promise<AppView> => ask(`${appPath(id)}/close`, {}, 20);

const pageOf = async (v: AppView) => `${(await resolveUrl()).url}/groups/${v.groupId}`;
const address = async (v: AppView, file: string) => `${(await resolveUrl()).url}/api/apps/${v.groupId}/pictures/${file}`;

/** The last answer: for people and agents as text, for programs as data, and the exit code. */
export async function appAnswer(v: AppView) {
  const s = last(v);
  const open = v.machines.filter((m) => m.state === "open");
  const lines = [s.n ? `step ${s.n} of ${v.groupId}: ${s.steps.join(", ")}` : open.length ? `opened ${v.program} on ${open.map((m) => `${m.machine} (${m.os})`).join(", ")}: ${v.groupId}` : `${v.program} (${v.groupId}): ${s.pending ? "opening" : "open nowhere"}`];
  const machines = [];
  const pictures = [];
  let bad = false;
  for (const m of v.machines) {
    const r = s.results[m.machine];
    const why = r?.ended ?? r?.why ?? (m.state === "closed" ? m.why : undefined);
    bad ||= !!(r?.ended || r?.why || (!s.n && m.state === "closed"));
    if (!r && s.n && m.state === "open" && !s.pending) continue; // (not asked: --on named others)
    if (!r?.pictures.length || why) lines.push(`  ${m.machine}: ${m.state === "closed" ? `closed${why ? `: ${why}` : ""} (maison logs ${m.jobId})` : why ?? "still at work"}`);
    for (const p of r?.pictures ?? []) {
      const full = await address(v, p.full);
      lines.push(`  ${m.machine}: "${p.title}", ${p.w}x${p.h}${p.others.length ? `; other windows: ${p.others.map((t) => `"${t}"`).join(", ")}` : ""}`, `    ${full}`);
      pictures.push({ machine: m.machine, title: p.title, width: p.w, height: p.h, otherWindows: p.others, address: full });
    }
    const printed = r?.printed.trim();
    if (printed) lines.push("    it printed:", ...printed.split("\n").map((l) => `      ${l}`));
    machines.push({ machine: m.machine, os: m.os, state: m.state, ...(why ? { why } : {}), ...(printed ? { printed } : {}) });
  }
  if (!s.n) lines.push(...v.leftOut.map((l) => `  not on ${l.machine}: ${l.why}`));
  const page = await pageOf(v);
  lines.push(s.pending ? `still at work: maison app do ${v.groupId} --wait ${DEFAULT_WAIT_SEC}` : `all pictures: ${page}`);
  const code: 0 | 1 | 2 | 3 = s.pending ? 3 : !s.n && !open.length ? 2 : bad ? 1 : 0;
  return { code, text: lines.join("\n"), data: { app: v.groupId, open: !v.done, working: s.pending, step: s.n, machines, leftOut: v.leftOut, pictures, page } };
}

const shots = (v: AppView, all: boolean) => (all ? v.steps : [last(v)]).flatMap((s) => Object.values(s.results).flatMap((r) => r.pictures));

export async function appClosed(v: AppView) {
  const n = v.steps.length - 1, p = shots(v, true).length;
  const left = v.machines.filter((m) => m.why?.includes(NOT_CLOSED));
  return {
    code: left.length ? (1 as const) : (0 as const),
    text: [`${left.length ? "not closed everywhere" : "closed"}. ${n} ${plural("step", n)}, ${p} ${plural("picture", p)}: ${await pageOf(v)}`, ...left.map((m) => `  ${m.machine}: ${m.why} (maison logs ${m.jobId})`)].join("\n"),
  };
}

const picture = async (v: AppView, file: string) => buffer((await download(`/api/apps/${v.groupId}/pictures/${file}`)).body);

/** The newest pictures of the last answer, each machine's last one first, at most `max`; in the answer's order. */
export async function appPictures(v: AppView, max: number): Promise<Buffer[]> {
  const byAge = Object.values(last(v).results).flatMap((r) => r.pictures.map((p, i) => ({ p, age: r.pictures.length - i })));
  const take = new Set([...byAge].sort((a, b) => a.age - b.age).slice(0, max));
  return Promise.all(byAge.filter((x) => take.has(x)).map((x) => picture(v, x.p.file)));
}

/** Pictures as files, the full ones beside them. The app's id is in each name, so no other app's are overwritten. */
export async function saveAppPictures(v: AppView, dir: string, all: boolean): Promise<number> {
  fs.mkdirSync(dir, { recursive: true });
  const list = shots(v, all);
  for (const f of list.flatMap((p) => [p.file, p.full])) fs.writeFileSync(path.join(dir, `${v.groupId}-${path.basename(f)}`), await picture(v, f));
  return list.length;
}
