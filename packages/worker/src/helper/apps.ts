// An app that stays open, so that an agent can look at it as often as it needs to. It opens only on a machine that
// nobody is using, and closes as soon as someone is: the desktop is asked every second, between steps too. The desktop
// itself is behind `Desk` (desk-programs.ts), so the tests run without one.
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { plural } from "@maison/shared";
import { decodePng, encodePng } from "../imgdiff.js";
import { spawnProgram } from "../tools.js";
import { aim, compose, type Part, type Screen } from "./desk.js";

export interface Desk {
  /**
   * The desktop now. `root`: the app's first process; the app is that one and everything it started, also after it
   * ended. 0: no app yet. idleSec: since a person last used the mouse or keyboard; undefined when that can't be told.
   */
  look(root: number): Promise<Screen & { idleSec?: number; locked: boolean; alive: boolean }>;
  /** A picture of this window, or of the part of it that is on the screen, as a PNG file. */
  shoot(part: Part, file: string): Promise<void>;
  /** Brings a window of the app to the front, as far as the system lets it. */
  raise(id: string): Promise<void>;
  /** Ends the app, with everything it started. */
  end(root: number): Promise<void>;
  close(): void;
}
type Seen = Awaited<ReturnType<Desk["look"]>>;

export type Step = { do: "look"; title?: string } | { do: "wait"; ms: number };
export type Shown = { n: number; title: string; others: string[]; w: number; h: number };
/** small: the picture that the agent is shown, w x h. */
export type Picture = Shown & { full: Buffer; small: Buffer };
/** why: a step couldn't be done; the app is still open. ended: it isn't any more. */
export type StepsResult = { pictures: Shown[]; printed: string; why?: string; ended?: string };

/** Nobody may have used the machine for this long before an app opens there. */
const AWAY_SEC = 300;
const PRINTED = 4000;
const LIMITS = { windowMs: 60_000, settleMs: 1500, coverMs: 10_000, stepMs: 10 * 60_000, totalMs: 60 * 60_000, pollMs: 1000 };
const MAX_WAIT_MS = 60_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const CANT_TELL = "this machine can't tell whether someone is using it";
const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} ${plural("minute", Math.max(1, Math.round(ms / 60_000)))}`;

export function parseStep(text: string): Step | { why: string } {
  const t = text.trim();
  const look = /^look(?:\s+"([^"]+)")?$/.exec(t);
  if (look) return { do: "look", ...(look[1] ? { title: look[1] } : {}) };
  const wait = /^wait\s+(\d{1,5})$/.exec(t);
  if (wait && Number(wait[1]) <= MAX_WAIT_MS) return { do: "wait", ms: Number(wait[1]) };
  const word = /^(click|double-click|right-click|drag|scroll|type|key|hold)\b/.exec(t)?.[1];
  return { why: `${word ? `${word} isn't available: an open app can only be looked at` : `"${t.slice(0, 100)}" isn't a step`}. The steps are look, look "TITLE" and wait MS (at most ${MAX_WAIT_MS})` };
}

export type OpenOptions = {
  program: string;
  args: string[];
  /** The app's working folder; the program's own by default. */
  cwd?: string;
  desk: Desk;
  /** Gets each picture as soon as it's taken. */
  picture: (p: Picture) => Promise<void>;
  /** Once, when the app isn't open any more. Not when it never opened: `open` says that. */
  ended: (why: string) => void;
  limits?: Partial<typeof LIMITS>;
};

export class OpenApp {
  private over: string | undefined;
  private isOver!: () => void;
  private readonly whenOver = new Promise<void>((r) => (this.isOver = r));
  private readonly limits: typeof LIMITS;
  private root = 0;
  private exit: string | undefined;
  private printed = "";
  private n = 0;
  private working: Promise<unknown> = Promise.resolve();
  private doing = 0;
  private lastStep = Date.now();
  private readonly since = Date.now();

  private constructor(private readonly o: OpenOptions) {
    this.limits = { ...LIMITS, ...o.limits };
  }

  /** Opens the app and takes its first picture; an error says why it isn't open. */
  static async open(o: OpenOptions): Promise<OpenApp> {
    const app = new OpenApp(o);
    try {
      await app.start();
    } catch (e) {
      const failed = await app.stop((e as Error).message).catch((x: Error) => x.message);
      throw failed ? new Error(`${(e as Error).message}; it couldn't be closed: ${failed}`) : e;
    }
    void app.watch();
    return app;
  }

  private async start() {
    const now = await this.o.desk.look(0);
    if (now.locked) throw new Error("the screen is locked");
    if (now.idleSec === undefined) throw new Error(CANT_TELL);
    if (now.idleSec < AWAY_SEC) throw new Error(`${now.idleSec < 60 ? "someone is using this machine" : `someone used this machine ${minutes(Math.floor(now.idleSec / 60) * 60_000)} ago`}; an app opens after ${AWAY_SEC / 60} minutes without mouse or keyboard`);
    let p: ChildProcess;
    try {
      // A process group of its own, so that everything it starts ends with it.
      p = spawnProgram(this.o.program, this.o.args, { cwd: this.o.cwd ?? path.dirname(this.o.program), detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: false });
      await new Promise<void>((ok, no) => p.once("spawn", ok).once("error", no));
    } catch (e) {
      throw new Error(`could not start ${this.o.program}: ${(e as Error).message}`);
    }
    p.on("error", () => {}); // (one that can't be stopped: `end` sees to it)
    p.on("exit", (code, signal) => (this.exit = signal ? `by ${signal}` : `with exit code ${code}`));
    for (const s of [p.stdout!, p.stderr!]) s.setEncoding("utf8").on("data", (d: string) => (this.printed = (this.printed + d).slice(-PRINTED)));
    this.root = p.pid!;
    const until = Date.now() + this.limits.windowMs;
    for (;;) {
      const s = await this.o.desk.look(this.root);
      if (!s.alive) await sleep(100); // (its last words are still on their way)
      const why = this.whyOver(s);
      if (why) throw new Error(s.alive ? why : `${why}, before it showed a window${this.printed.trim() ? `. It printed:\n${this.printed.trim()}` : ""}`);
      const a = aim(s);
      if (!("why" in a)) break;
      if (Date.now() > until) throw new Error(a.why);
      await sleep(Math.min(250, this.limits.pollMs));
    }
    await sleep(this.limits.settleMs);
    const r = await this.look();
    if (typeof r === "string") throw new Error(this.over ?? r);
  }

  /** Why the app can't stay open, from what the desktop says. */
  private whyOver(s: Seen): string | undefined {
    if (s.locked) return "the screen was locked";
    if (s.idleSec === undefined) return CANT_TELL;
    // It was longer than this when the app opened, and only a person starts it again.
    if (s.idleSec < AWAY_SEC) return "someone is using this machine";
    if (!s.alive) return `the app ended by itself${this.exit ? `, ${this.exit}` : ""}`;
    return undefined;
  }

  private async watch() {
    while (!this.over) {
      await Promise.race([sleep(this.limits.pollMs), this.whenOver]);
      if (this.over) return;
      const now = Date.now();
      let why: string | undefined;
      if (now - this.since > this.limits.totalMs) why = `it was open for ${minutes(this.limits.totalMs)}, the longest an app stays open`;
      else if (!this.doing && now - this.lastStep > this.limits.stepMs) why = `no step came for ${minutes(this.limits.stepMs)}`;
      else why = await this.o.desk.look(this.root).then((s) => this.whyOver(s), (e: Error) => e.message);
      if (why) await this.close(why);
    }
  }

  /** One picture, or why there is none. */
  private async look(title?: string): Promise<Shown | string> {
    const until = Date.now() + this.limits.coverMs;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maison-app-"));
    let raised = false;
    try {
      for (;;) {
        const s = await this.o.desk.look(this.root);
        const gone = this.over ?? this.whyOver(s);
        if (gone) return (await this.close(gone), gone);
        const a = aim(s, title);
        if (a.raise && !raised) {
          raised = true;
          await this.o.desk.raise(a.raise);
          await sleep(100); // (until it's drawn there)
          continue;
        }
        let why = "why" in a ? a.why : undefined;
        if (!("why" in a)) {
          const parts = [];
          for (const [i, part] of a.parts.entries()) {
            const file = path.join(dir, `${i}.png`);
            await this.o.desk.shoot(part, file);
            parts.push({ box: part, image: decodePng(fs.readFileSync(file)) });
          }
          // Something may have come in front meanwhile. Only a picture with the same windows before and after counts.
          const after = await this.o.desk.look(this.root);
          const went = this.over ?? this.whyOver(after);
          if (went) return (await this.close(went), went);
          const b = aim(after, title);
          if (isDeepStrictEqual(a, b)) {
            const { full, small } = compose(a.box, parts);
            const shown: Shown = { n: ++this.n, title: a.title, others: a.others, w: small.width, h: small.height };
            await this.o.picture({ ...shown, full: encodePng(full), small: encodePng(small) });
            return shown;
          }
          why = "why" in b ? b.why : "the app's windows keep moving";
        }
        if (Date.now() > until) return `no picture: ${why}`;
        await sleep(100);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  /** Does the steps in order; there is always a picture after the last one. */
  steps(list: Step[]): Promise<StepsResult> {
    this.doing++;
    const work = this.working.then(async () => {
      const pictures: Shown[] = [];
      let why: string | undefined;
      for (const s of list.at(-1)?.do === "look" ? list : [...list, { do: "look" } as Step]) {
        if (this.over || why) break;
        if (s.do === "wait") {
          await Promise.race([sleep(s.ms), this.whenOver]);
          continue;
        }
        const r = await this.look(s.title).catch((e: Error) => e.message);
        if (typeof r === "string") why = r;
        else pictures.push(r);
      }
      const printed = this.printed;
      this.printed = "";
      return { pictures, printed, ...(this.over ? { ended: this.over } : why ? { why } : {}) };
    });
    this.working = work.catch(() => {});
    return work.finally(() => {
      this.doing--;
      this.lastStep = Date.now();
    });
  }

  private async stop(why: string) {
    this.over = why;
    this.isOver();
    try {
      if (this.root) await this.o.desk.end(this.root);
    } finally {
      this.o.desk.close();
    }
  }

  /** Closes the app with everything it started. The first reason counts. */
  async close(why: string): Promise<void> {
    if (this.over) return;
    const failed = await this.stop(why).catch((e: Error) => e.message);
    this.o.ended(failed ? `${why}; it couldn't be closed: ${failed}` : why);
  }
}
