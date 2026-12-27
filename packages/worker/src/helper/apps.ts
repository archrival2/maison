// An app that stays open, so that an agent can look at it as often as it needs to. It opens only on a machine that
// nobody is using, and closes as soon as someone is: the desktop is asked every second, between steps too. The desktop
// itself is behind `Desk` (desk-programs.ts), so the tests run without one.
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { NOT_CLOSED, plural, type AppPicture, type AppResult, type AppStep } from "@maison/shared";
import { decodePng, encodePng } from "../imgdiff.js";
import { spawnProgram } from "../tools.js";
import { aim, compose, type Part, type Win } from "./desk.js";

export interface Desk {
  /**
   * The desktop now. `root`: the app's first process; the app is that one and everything it started, also after it
   * ended. 0: no app yet. windows: the app's that can be seen, front to back. idleSec: since a person last used the mouse
   * or keyboard; undefined when that can't be told.
   */
  look(root: number): Promise<{ windows: Win[]; idleSec?: number; locked: boolean; alive: boolean }>;
  /** A picture of this window and nothing else, whatever is in front of it or behind it, as a PNG file. */
  shoot(part: Part, file: string): Promise<void>;
  /** Ends the app, with everything it started. */
  end(root: number): Promise<void>;
  close(): void;
}
type Seen = Awaited<ReturnType<Desk["look"]>>;

/** small: the picture that the agent is shown, w x h. */
export type Picture = AppPicture & { full: Buffer; small: Buffer };
/** It can't open because of the machine, not because of the app. */
export class NotNow extends Error {}

/** Nobody may have used the machine for this long before an app opens there. */
const AWAY_SEC = 300;
const PRINTED = 4000;
const LIMITS = { windowMs: 60_000, settleMs: 1500, lookMs: 10_000, stepMs: 10 * 60_000, totalMs: 60 * 60_000, pollMs: 1000 };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const CANT_TELL = "this machine can't tell whether someone is using it";
const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} ${plural("minute", Math.max(1, Math.round(ms / 60_000)))}`;

export type OpenOptions = {
  /** Its full path; or gets it, once it's sure that nobody is using the machine. */
  program: string | (() => Promise<string>);
  args: string[];
  /** The app's working folder; the program's own by default. */
  cwd?: string;
  desk: Desk;
  /** Asked while it opens: why it isn't wanted any more. */
  cancelled?: () => string | undefined;
  /** Gets each picture as soon as it's taken. */
  picture: (p: Picture) => Promise<void>;
  /**
   * Once, when the app isn't open any more. Not when it never opened: `open` says that. crash: when it ended by itself,
   * whether that was badly (not with exit code 0). printed: what it wrote since the last answer.
   */
  ended: (why: string, o: { crash?: boolean; printed: string }) => void;
  limits?: Partial<typeof LIMITS>;
};

export class OpenApp {
  private over: string | undefined;
  /** What came of closing it. */
  private closing: Promise<string | undefined> | undefined;
  private isOver!: () => void;
  private readonly whenOver = new Promise<void>((r) => (this.isOver = r));
  private readonly limits: typeof LIMITS;
  private root = 0;
  /** The first process has ended, and all that it printed is here. */
  private spoken: Promise<void> = Promise.resolve();
  private exit: string | undefined;
  private crash: boolean | undefined;
  /** Why it ends is the machine: someone is there. */
  private away = false;
  private opened = false;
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
      const failed = await app.close((e as Error).message);
      throw failed ? new Error(`${(e as Error).message}; ${failed}`) : e;
    }
    void app.watch();
    return app;
  }

  /** An error says why nothing may open here now. */
  private async free() {
    const now = await this.o.desk.look(0);
    if (now.locked) throw new NotNow("the screen is locked");
    if (now.idleSec === undefined) throw new NotNow(CANT_TELL);
    if (now.idleSec < AWAY_SEC) throw new NotNow(`${now.idleSec < 60 ? "someone is using this machine" : `someone used this machine ${minutes(Math.floor(now.idleSec / 60) * 60_000)} ago`}; an app opens after ${AWAY_SEC / 60} minutes without mouse or keyboard`);
    const cancelled = this.o.cancelled?.();
    if (cancelled) throw new NotNow(cancelled);
  }

  private async start() {
    await this.free();
    let program = this.o.program;
    if (typeof program !== "string") {
      program = await program();
      await this.free(); // (that may have taken minutes)
    }
    let p: ChildProcess;
    try {
      // A process group of its own, so that everything it starts ends with it.
      p = spawnProgram(program, this.o.args, { cwd: this.o.cwd ?? path.dirname(program), detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: false });
      await new Promise<void>((ok, no) => p.once("spawn", ok).once("error", no));
    } catch (e) {
      throw new Error(`could not start ${program}: ${(e as Error).message}`);
    }
    p.on("error", () => {}); // (one that can't be stopped: `end` sees to it)
    p.on("exit", (code, signal) => (this.exit = signal ? `by ${signal}` : `with exit code ${code}`));
    for (const s of [p.stdout!, p.stderr!]) s.setEncoding("utf8").on("data", (d: string) => (this.printed = (this.printed + d).slice(-PRINTED)));
    this.root = p.pid!;
    this.spoken = new Promise((r) => p.once("close", () => r()));
    const until = Date.now() + this.limits.windowMs;
    for (;;) {
      const s = await this.see();
      const why = this.whyOver(s);
      if (why && this.away) throw new NotNow(why);
      const cancelled = this.o.cancelled?.();
      if (cancelled) throw new NotNow(cancelled);
      if (why) throw new Error(`${why}, before it showed a window${this.printed.trim() ? `. It printed:\n${this.printed.trim()}` : ""}`);
      const a = aim(s.windows);
      if (!("why" in a)) break;
      if (Date.now() > until) throw new Error(a.why);
      await sleep(Math.min(250, this.limits.pollMs));
    }
    await sleep(this.limits.settleMs);
    const r = await this.look();
    if (typeof r === "string") throw new (this.away ? NotNow : Error)(this.over ?? r);
    this.opened = true;
  }

  private async see(): Promise<Seen> {
    const s = await this.o.desk.look(this.root);
    if (!s.alive) await Promise.race([this.spoken, sleep(2000)]); // (its exit code and last words may come a moment later)
    return s;
  }

  /** Why the app can't stay open, from what the desktop says. */
  private whyOver(s: Seen): string | undefined {
    // The time was longer than this when the app opened, and only a person starts it again.
    const away = s.locked ? "the screen was locked" : s.idleSec === undefined ? CANT_TELL : s.idleSec < AWAY_SEC ? "someone is using this machine" : undefined;
    this.away = !!away;
    if (away) return away;
    if (!s.alive) {
      this.crash = !!this.exit && this.exit !== "with exit code 0";
      return `the app ended by itself${this.exit ? `, ${this.exit}` : ""}`;
    }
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
      else why = await this.see().then((s) => this.whyOver(s), (e: Error) => e.message);
      if (why) await this.close(why);
    }
  }

  /** One picture, or why there is none. */
  private async look(title?: string): Promise<AppPicture | string> {
    const until = Date.now() + this.limits.lookMs;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maison-app-"));
    try {
      for (;;) {
        const s = await this.see();
        const gone = this.over ?? this.whyOver(s);
        if (gone) return (await this.close(gone), gone);
        const a = aim(s.windows, title);
        let why = "why" in a ? a.why : undefined;
        if (!("why" in a)) {
          const parts = [];
          for (const [i, part] of a.parts.entries()) {
            const file = path.join(dir, `${i}.png`);
            await this.o.desk.shoot(part, file);
            parts.push({ box: part, image: decodePng(fs.readFileSync(file)) });
          }
          // Only a picture with the same windows at the same places before and after counts. (A title may change.)
          const after = await this.see();
          const went = this.over ?? this.whyOver(after);
          if (went) return (await this.close(went), went);
          const b = aim(after.windows, title);
          if (!("why" in b) && isDeepStrictEqual(a.parts, b.parts)) {
            const { full, small } = compose(a.box, parts);
            const shown: AppPicture = { n: ++this.n, title: a.title.slice(0, 300), others: a.others.slice(0, 30).map((o) => o.slice(0, 300)), w: small.width, h: small.height };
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
  steps(list: AppStep[]): Promise<AppResult> {
    this.doing++;
    const work = this.working.then(async () => {
      const pictures: AppPicture[] = [];
      let why: string | undefined;
      for (const s of list.at(-1)?.do === "look" ? list : [...list, { do: "look" } as AppStep]) {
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

  /** Closes the app with everything it started, or says why it couldn't. The first reason counts. */
  close(why: string): Promise<string | undefined> {
    return (this.closing ??= this.stop(why));
  }

  private async stop(why: string): Promise<string | undefined> {
    this.over = why;
    this.isOver();
    let failed: string | undefined;
    try {
      if (this.root) await this.o.desk.end(this.root);
    } catch (e) {
      failed = `${NOT_CLOSED}: ${(e as Error).message}`;
    } finally {
      this.o.desk.close();
    }
    if (this.opened) this.o.ended(failed ? `${why}; ${failed}` : why, { ...(this.crash === undefined ? {} : { crash: this.crash }), printed: this.printed });
    return failed;
  }
}
