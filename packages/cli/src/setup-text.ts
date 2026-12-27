// `maison setup` in the terminal: the same flow as the browser's pages (setup-flow.ts), as short questions. A number
// or Enter answers each one. What the programs behind it say goes to <data>/logs/setup.log, not to the screen.
import fs from "node:fs";
import path from "node:path";
import { changesText, localTimes } from "./changes.js";
import type { Io } from "./setup.js";
import { wrap } from "./setup-help.js";
import { Refusal, setupFlow, type FlowOptions, type SetupResult, type SetupSteps, type SetupView } from "./setup-flow.js";

/** A terminal that can show colour and rewrite its last line; without one, plain lines go to `io.say`. */
export interface Screen {
  write: (s: string) => void;
  width: () => number;
  color: boolean;
  /** Whether the last line can be written again, for the step that is going on. */
  live: boolean;
  tick: string;
}

export function screenOf(stream: NodeJS.WriteStream, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Screen {
  const dumb = env.TERM === "dumb";
  return {
    write: (s) => void stream.write(s),
    width: () => Math.max(40, Math.min(stream.columns || 80, 80)),
    color: !dumb && !env.NO_COLOR,
    live: !dumb,
    // The fonts of Windows' older console have no check mark.
    tick: platform === "win32" && !env.WT_SESSION ? "\u221a" : "\u2713",
  };
}

const STYLES = { title: "1", strong: "1", hint: "2", good: "32", bad: "31" };

export interface TextOptions extends FlowOptions {
  pollMs?: number;
  /** --yes: missing programs are installed without asking. */
  yes?: boolean;
}

/** Setup in the terminal. Undefined when the person stopped before it was finished. */
export async function textSetup(io: Io, steps: SetupSteps, o: TextOptions): Promise<SetupResult | undefined> {
  const screen = io.screen;
  const style = (t: string, s?: keyof typeof STYLES) => (s && screen?.color ? t.split("\n").map((l) => l && `\x1b[${STYLES[s]}m${l}\x1b[0m`).join("\n") : t);
  const say = (t = "", s?: keyof typeof STYLES, indent = "") => {
    // Some of it comes from the pool: nothing in it may move the cursor or change the terminal.
    const text = style(wrap(t.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ""), (screen?.width() ?? 80) - indent.length).replace(/^(?=.)/gm, indent), s);
    if (screen) screen.write(`${text}\n`);
    else io.say(text);
  };
  const title = (t: string) => (say(), say(t, "title"));
  const ask = async (q: string): Promise<string> => {
    const a = (await io.ask!(style(q, "hint") + " ")).trim();
    io.release?.(); // so that Ctrl+C stops setup between questions too
    return a;
  };
  /** One of `options`, by its number; Enter takes the first, or `usual`. */
  const choose = async (options: { name: string; sub?: string }[], usual = 0): Promise<number> => {
    const col = Math.max(...options.map((x) => x.name.length)) + 3;
    say();
    options.forEach((x, i) => say(`${String(i + 1).padStart(3)}  ${x.sub ? x.name.padEnd(col) + x.sub : x.name}`));
    for (;;) {
      const a = (await ask(`Choose [${usual + 1}]:`)) || String(usual + 1);
      if (/^\d+$/.test(a) && options[Number(a) - 1]) return Number(a) - 1;
      say(`Type a number from 1 to ${options.length}.`, "bad");
    }
  };
  /** `usual` answers for Enter; without it the person has to type one. */
  const yes = async (q: string, usual?: boolean): Promise<boolean> => {
    for (;;) {
      const a = await ask(`${q} [${usual === undefined ? "y/n" : usual ? "Y/n" : "y/N"}]`);
      if (!a && usual !== undefined) return usual;
      if (/^(y|yes|n|no)$/i.test(a)) return /^y/i.test(a);
      say("Type y or n.", "bad");
    }
  };

  // ------------------------------------------------------------------------------------------ the flow

  const flow = setupFlow(
    io,
    {
      ...steps,
      password: steps.password && (async () => {
        const why = "You chose to run Maison with your password, so that its jobs can use shared folders and saved sign-ins.";
        let here = false;
        const typed = steps.password!(
          () => (here || say(`Enter your Windows password here. ${why}`), (here = true)),
          () => say("Incorrect password. Enter your Windows password, not your PIN. If you sign in with a Microsoft account, use that account's password.", "bad"),
        );
        // Over SSH there is no window: it has asked here already.
        if (!here) say(`Enter your password in the window that Windows opened. It may be behind this one. ${why}`);
        return typed;
      }),
    },
    o,
  );
  const pause = () => new Promise((r) => setTimeout(r, o.pollMs ?? 150));
  /** Sends a choice. What was wrong with it is said here, and the answer is undefined. */
  const act = async (action: string, body: Record<string, unknown> = {}): Promise<Record<string, any> | undefined> => {
    try {
      return ((await flow.actions[action]!(body)) as Record<string, any> | undefined) ?? {};
    } catch (e) {
      if (!(e instanceof Refusal)) flow.note((e as Error).stack ?? String(e));
      say(e instanceof Refusal ? e.message : `Something went wrong in setup: ${(e as Error).message}`, "bad");
      return undefined;
    }
  };
  const settled = async (busy: (v: SetupView) => unknown): Promise<SetupView> => {
    while (busy(flow.view())) await pause();
    return flow.view();
  };

  // ------------------------------------------------------------------------------------------ steps as they go

  /** The steps already shown as finished; setup that tries again shows them again. */
  let shown = new Set<string>();
  let heading = "";
  let line = "";
  const clear = () => {
    if (line) screen!.write("\r\x1b[2K");
    line = "";
  };
  const going = (label: string, detail?: string) => {
    if (!screen?.live) return;
    const whole = `    ${label}${detail ? `. ${detail}` : ""}`;
    const text = whole.length < screen.width() ? whole : `    ${label}`.slice(0, screen.width() - 1);
    if (text === line) return;
    clear();
    screen.write(style((line = text), "hint"));
  };
  const showSteps = (v: SetupView) => {
    const t = v.role === "worker" || v.role === "client" ? "Joining the pool" : "Starting the pool";
    if (heading !== t) title((heading = t));
    for (const s of v.steps) {
      if (s.state === "next") return;
      if (s.state === "now") {
        // These ask something of the person, so what they say stays on the screen.
        if (s.id === "password") return;
        if (s.id !== "trust" || !s.detail) return going(s.label, s.detail);
        if (!shown.has(s.label)) say(s.label, "strong", "    "), say(s.detail, undefined, "    ");
        return void shown.add(s.label);
      }
      if (shown.has(s.id)) continue;
      shown.add(s.id);
      clear();
      if (screen) screen.write(s.state === "done" ? `  ${style(screen.tick, "good")} ${s.done}\n` : `  - ${s.label}\n`);
      else say(s.state === "done" ? s.done : s.label);
    }
  };
  const working = async () => {
    for (let v = flow.view(); v.phase === "working"; v = flow.view()) {
      showSteps(v);
      await pause();
    }
    const v = flow.view();
    if (["ready", "waiting"].includes(v.phase)) showSteps(v);
    clear();
  };
  const startOver = () => ((shown = new Set()), (heading = ""));

  // ------------------------------------------------------------------------------------------ the questions

  /** The folder for Maison's files, or undefined for a disk's own suggestion. */
  let folder: string | undefined;
  const place = async (v: SetupView): Promise<void> => {
    const at = v.disks.findIndex((d) => d.folder === (folder ?? v.suggested));
    const i = await choose([...v.disks.map((d) => ({ name: d.name, sub: d.space })), { name: "Another folder" }], Math.max(0, at));
    folder = v.disks[i]?.folder ?? ((await ask(`Folder [${v.folder}]:`)) || v.folder);
  };
  const start = async (v: SetupView): Promise<void> => {
    title(`Start a pool on this ${v.word}`);
    say("Choose where to store Maison's files. Builds can use a lot of space.");
    for (;;) {
      await place(v);
      say();
      const jobs = await yes(`Run jobs on this ${v.word}?`, true);
      startOver();
      if (await act("/api/start", { folder, jobs })) return;
    }
  };
  /** Asks where the pool is, until one answers; Enter goes back. */
  const find = async (v: SetupView): Promise<void> => {
    title("Connect to a pool");
    say(`${v.found ? "" : "No pool was found on this network. "}Enter the name or address of the machine that runs the pool.`);
    for (;;) {
      const address = await ask("Machine name or address, or Enter to go back:");
      if (!address || (await act("/api/find", { address }))) return;
    }
  };
  const welcome = async (v: SetupView): Promise<void> => {
    if (!v.found) {
      title(`Set up Maison on this ${v.word}`);
      say("A pool is a group of machines that share your builds and tests. No pool was found on your network.");
      return (await choose([{ name: "Start a pool here" }, { name: "Join an existing pool" }])) ? find(v) : start(v);
    }
    title("Join this pool");
    say(`Found a Maison pool on your network: ${v.found}. This ${v.word} will run jobs for it and can send jobs to it.`);
    const disk = v.disks.find((d) => d.folder === (folder ?? v.suggested));
    say();
    say(`  Name    ${v.name}`);
    say(`  Files   ${disk ? [disk.name, disk.space].filter(Boolean).join(", ") : folder}`);
    say();
    const a = await ask("Enter to join, c to change something:");
    if (!a) return startOver(), void (await act("/api/join", { folder: folder ?? v.suggested }));
    if (!/^c$/i.test(a)) return say("Press Enter to join, or type c.", "bad");
    const options: { name: string; do: () => Promise<unknown> }[] = [
      { name: "Where files are stored", do: () => place(v) },
      ...(v.client ? [] : [{ name: `Only send jobs from this ${v.word}`, do: () => (startOver(), act("/api/join", { jobs: false })) }]),
      { name: "Use a different pool", do: () => find(v) },
      { name: "Start a separate pool", do: () => start(v) },
      ...(v.client ? [{ name: "Go back", do: () => act("/api/back") }] : []),
    ];
    await options[await choose(options)]!.do();
  };

  /** False: the person stopped. */
  const needs = async (v: SetupView): Promise<boolean> => {
    title("Install required software");
    say(`Maison needs ${v.missing.length > 1 ? "these programs" : "this program"} to get and build your code.`);
    for (const m of v.missing) {
      say();
      say(m.label, "strong");
      if (!m.canInstall) say(m.how);
      else {
        say(`Installs with ${m.how}`);
        if (o.yes || (await yes("Install it now?", true))) {
          await act("/api/install", { name: m.name });
          const now = await settled((x) => x.missing.some((y) => y.installing));
          if (now.missing.some((y) => y.name === m.name)) say(`${m.label} couldn't be installed. See the output above.`, "bad");
        }
      }
    }
    if (flow.view().phase !== "needs") return true;
    say();
    if (o.yes || /^q/i.test(await ask("Press Enter to check again, or q to stop:"))) return false;
    await act("/api/check");
    return true;
  };

  let code = "";
  const waiting = async (v: SetupView): Promise<void> => {
    const j = v.joining!;
    if (code) say(), say(`${j.pool} needs a new request. The new code is:`);
    else {
      title(`Approve this ${v.word}`);
      say(`Open the dashboard and approve ${v.name} if it shows this code:`);
    }
    code = j.code;
    say();
    say(code, "strong", "      ");
    say();
    say(`Dashboard: ${j.at}. Use a browser that's signed in as the pool's owner, such as the one on ${j.pool}.`);
    say("Waiting for approval. Press Ctrl+C to stop setup.", "hint");
    let silent = false;
    const now = await settled((x) => {
      if (x.joining?.silent && !silent) say(`${j.pool} stopped responding. Check that it's on and connected to this network.`, "bad");
      silent = !!x.joining?.silent;
      return x.phase === "waiting";
    });
    // Another request is on its way: only its code is news.
    if (now.phase !== "working") code = "";
  };
  const approved = async (v: SetupView): Promise<void> => {
    title("Did the codes match?");
    say(`${v.joining!.pool} approved this ${v.word}. Continue only if you approved it yourself and the dashboard showed this code:`);
    say();
    say(v.joining!.code, "strong", "      ");
    say();
    await act("/api/confirm", { same: await yes("Did the codes match?") });
  };

  const STOP = { name: "Stop here" };
  const refused = async (v: SetupView): Promise<boolean> => {
    title(v.failure!.title);
    say(v.failure!.text);
    const i = await choose([{ name: "Try again" }, { name: "Start over" }, STOP]);
    if (i < 2) startOver(), await act(i ? "/api/back" : "/api/retry");
    return i < 2;
  };
  const failed = async (v: SetupView): Promise<boolean> => {
    title(v.failure!.title);
    say(v.failure!.text, "bad");
    const log = path.join(v.folder, "logs", "setup.log");
    if (v.failure!.details) say(fs.existsSync(log) ? `Details: ${log}` : v.failure!.details, "hint");
    const options = [{ name: "Try again" }, ...(v.role === "worker" || v.role === "client" ? [] : [{ name: "Choose another folder" }]), STOP];
    const i = await choose(options);
    startOver();
    if (options[i] === STOP) return false;
    if (i) await start(v);
    else await act("/api/retry");
    return true;
  };

  // ------------------------------------------------------------------------------------------ the end

  const trustNow = async (): Promise<void> => {
    await act("/api/trust");
    const t = (await settled((v) => v.trust?.asking)).trust;
    if (t?.trusted) say(`Browsers on this ${flow.view().word} now trust the pool.`, "good");
    else say(t?.problem ?? "Cancelled. Browsers will keep showing the warning.", "bad");
  };
  const indicatorOffNow = async (): Promise<void> => {
    await act("/api/indicator", { on: false });
    const i = (await settled((v) => v.indicator?.asking)).indicator;
    if (i) say(i.problem ?? `Removed from ${i.where}.`, i.problem ? "bad" : "good");
  };
  const indicatorNow = async (): Promise<void> => {
    await act("/api/indicator");
    const i = (await settled((v) => v.indicator?.asking)).indicator;
    if (i?.on) say(i.next ? `Turned on. ${i.next}` : `Showing in ${i.where}.`, "good");
    else say(i?.problem ?? "The icon couldn't be turned on.", "bad");
  };
  /** On a line of its own and never wrapped, so it can be copied. */
  const whole = (s: string) => (screen ? screen.write(`\n${s}\n`) : io.say(s));
  const dashboard = async (chosen = false): Promise<void> => {
    say();
    // Without a browser here, the link is for one on another machine, which may not know the certificate.
    if (!io.browser && flow.view().trust?.trusted) say("Browsers on other computers may show a security warning, because the pool uses its own certificate. Choose Advanced, then continue.");
    else if (!flow.view().trust?.trusted) say("Your browser may show a security warning, because the pool uses its own certificate. Choose Advanced, then continue.");
    if (io.browser && !chosen && !(await yes("Open the dashboard now?", true))) return say("To open it later, run maison setup again.");
    const r = await act("/api/dashboard");
    if (!r?.url) return;
    if (io.browser) return say("The dashboard opens in your browser."), io.browser(r.url);
    say(r.minutes ? `Open this link to sign in to the dashboard. It works once, within ${r.minutes} minutes:` : "Dashboard:");
    whole(r.url);
  };
  const ready = async (v: SetupView): Promise<void> => {
    say();
    if (v.ready!.role !== "client") say(v.ready!.role === "worker" ? `This ${v.word} is in your pool.` : "Your pool is running.", "good");
    say(v.ready!.can);
    for (const a of v.agents.filter((x) => !x.connected)) {
      say();
      if (await yes(`Connect ${a.name}, to run your builds and tests on the pool?`, true)) await connect(a);
    }
    if (v.indicator && !v.indicator.on) {
      say();
      if (v.indicator.install) say(`The Maison icon requires the .NET 10 Desktop Runtime, which installs with ${v.indicator.install}`);
      if (await yes(`Show Maison in ${v.indicator.where}, with the pool's status?`, true)) await indicatorNow();
    }
    // A cancelled question isn't asked again; a missing certutil hasn't been asked about yet.
    if (v.trust && !v.trust.trusted) {
      say();
      if (v.trust.install && io.browser) {
        say(`Browsers on this ${v.word} don't trust the pool's certificate yet. Adding it requires certutil, which installs with ${v.trust.install}`);
        if (await yes("Install certutil and trust the certificate?", true)) await trustNow();
      } else if (!v.trust.install) say("To remove the browser warning later, run maison setup trust --browsers.");
    }
    const next: [name: string, text: string, command?: string][] = [];
    if (v.ready!.role !== "coordinator") next.push(["Run your first job", "In a project folder, run maison run."]);
    if (v.ready!.role !== "worker" && v.ready!.role !== "client") next.push(["Add another machine", "Install Maison on it, then approve it on the dashboard."]);
    if (v.ready!.keepRunning) next.push(["Keep Maison running after you sign out", "Linux stops Maison when you sign out. To change that, run:", v.ready!.keepRunning]);
    for (const [name, text, command] of next) {
      say(), say(name, "strong"), say(text);
      if (command) whole(command);
    }
    await dashboard();
  };
  const connect = async (a: SetupView["agents"][number]): Promise<void> => {
    const next = a.desktop ? "Restart the app to finish connecting." : "Start a new session to finish connecting.";
    if (await act("/api/connect", { agent: a.id })) say(`Connected. ${next}`, "good");
  };
  /** The AI apps found here, to connect or disconnect one at a time. */
  const apps = async (): Promise<void> => {
    title("Connect your AI apps");
    say("Connected apps can run your builds and tests on the pool.");
    for (;;) {
      const list = flow.view().agents;
      const i = await choose([...list.map((a) => ({ name: `${a.connected ? "Disconnect" : "Connect"} ${a.name}`, sub: a.form })), { name: "Done" }], list.some((a) => !a.connected) ? list.findIndex((a) => !a.connected) : list.length);
      const a = list[i];
      if (!a) return;
      if (!a.connected) await connect(a);
      else if (await act("/api/disconnect", { agent: a.id })) say("Disconnected.", "good");
    }
  };
  /** What Maison may do as the signed-in user: one switch or folder at a time. */
  const extras = async (): Promise<void> => {
    const word = flow.view().word;
    title(`Extras for this ${word}`);
    say("Extras run under your user account, so they stay off until you turn them on.");
    /** Sends a change. The first one may need the pool owner's yes, which this waits for. */
    const change = async (action: string, body: Record<string, unknown>, done: string): Promise<boolean> => {
      if (!(await act(action, body))) return false;
      const x = flow.view().extras;
      if (x?.broken === null && x.asking) {
        say();
        say("Open the dashboard and approve the extras if it shows this code:");
        say(), say(x.asking.code, "strong", "      "), say();
        say(`Dashboard: ${x.asking.at}. Use a browser that's signed in as the pool's owner. This ${word} needs approval only once.`);
        say("Waiting for approval. Press Ctrl+C to stop setup.", "hint");
        await settled((v) => v.extras?.broken === null && v.extras.asking);
        await act("/api/extras/settled");
      }
      const now = flow.view().extras;
      if (now?.broken === null && now.problem) return say(now.problem, "bad"), false;
      say(done, "good");
      return true;
    };
    for (;;) {
      const x = flow.view().extras;
      if (!x || x.broken !== null) return say(`Maison couldn't read the settings for extras. ${x?.broken ?? ""}`, "bad");
      const state = (on: boolean, folders?: string[]) => (!on ? "Off" : folders ? (folders.length ? `On, for ${folders.join(", ")}` : "On, needs a folder") : "On");
      const addFolder = async (feature: "see" | "start" | "shots" | "apps") => {
        for (;;) {
          const usual = x[feature]!.folders.length ? "" : x.suggest;
          const folder = (await ask(usual ? `Folder [${usual}]:` : "Folder, or Enter for none:")) || usual;
          if (!folder || (await change("/api/extras/folder", { feature, folder }, "Added."))) return;
        }
      };
      const withFolders = (feature: "see" | "start" | "shots" | "apps", name: string, now = x[feature]!) => ({
        name,
        sub: "sent" in now && now.sent && now.on ? `${now.folders.length ? `${state(true, now.folders)}, and` : "On,"} for programs that jobs send` : state(now.on, now.folders),
        do: async () => {
          if (!now.on) return void ((await change("/api/extras", { feature, on: true }, "On.")) && !now.folders.length && (await addFolder(feature)));
          if (now.problem) say(now.problem);
          const all = now.folders;
          const sent = "sent" in now ? [{ name: now.sent ? "Don't open programs that jobs send" : "Also open programs that jobs send", sub: "They run as you. Anyone who may submit jobs can send one." }] : [];
          const i = await choose([{ name: "Turn it off" }, { name: "Add a folder" }, ...all.map((f) => ({ name: `Remove ${f}` })), ...sent, { name: "Back" }], all.length + sent.length + 2);
          if (sent.length && i === all.length + 2) return void (await change("/api/extras/sent", { on: !(now as { sent: boolean }).sent }, "sent" in now && now.sent ? "Off." : "On."));
          if (i === 0) await change("/api/extras", { feature, on: false }, "Off.");
          else if (i === 1) await addFolder(feature);
          else if (all[i - 2]) await change("/api/extras/folder", { feature, folder: all[i - 2], remove: true }, "Removed.");
        },
      });
      const place = flow.view().indicator?.where.replace(/^the /, "");
      const options: { name: string; sub?: string; do?: () => Promise<unknown> }[] = [
        ...(place || x.pause ? [{ name: `Pause from the ${place ?? "Maison"} icon`, sub: state(x.pause), do: () => change("/api/extras", { feature: "pause", on: !x.pause }, x.pause ? "Off." : "On.") }] : []),
        withFolders("see", "See your AI sessions on the dashboard"),
        withFolders("start", "Start AI sessions from the dashboard"),
        withFolders("shots", "Take screenshots of your apps"),
        ...(x.apps ? [withFolders("apps", "Let agents open and look at your apps")] : []),
        {
          name: "Start ComfyUI for jobs",
          sub: x.comfy.on || x.comfy.folder ? state(x.comfy.on) : "Not found",
          do: async () => {
            if (x.comfy.on || x.comfy.folder) return change("/api/extras", { feature: "comfy", on: !x.comfy.on }, x.comfy.on ? "Off." : "On.");
            const folder = await ask("ComfyUI's folder, or Enter to go back:");
            if (folder) await change("/api/extras", { feature: "comfy", on: true, folder }, "On.");
          },
        },
        ...x.programs.map((g) => ({ name: `Stop starting ${g.label}`, sub: "Added by you", do: () => change("/api/extras/program", { name: g.name, remove: true }, "Removed.") })),
        {
          name: "Add another program",
          sub: "A local server that your plugins use",
          do: async () => {
            const name = await ask("Name used in the plugin, or Enter to go back:");
            if (!name) return;
            const command = await ask("Start command:");
            const folder = await ask("Working folder, or Enter to skip:");
            const address = await ask("Address, such as http://127.0.0.1:9000, or Enter to skip:");
            await change("/api/extras/program", { name, command, folder, address }, "Added.");
          },
        },
        { name: "Done" },
      ];
      const chosen = options[await choose(options, options.length - 1)]!;
      if (!chosen.do) return;
      await chosen.do();
    }
  };
  const modes = async (): Promise<void> => {
    const all = [
      { mode: "any", name: "Any time", sub: "Jobs run whenever there's capacity." },
      { mode: "asked", name: "When asked", sub: "Only jobs sent to this machine by name run here." },
      { mode: "paused", name: "Paused", sub: "No new jobs start. Running jobs finish." },
    ];
    title(`Run jobs on this ${flow.view().word}`);
    const i = await choose(all, all.findIndex((m) => m.mode === flow.view().machine?.mode));
    if (await act("/api/machine", { mode: all[i]!.mode })) say(all[i]!.sub, "good");
  };
  const jobs = async (): Promise<void> => {
    const m = flow.view().machine!;
    title("Jobs at the same time");
    say("Running more at once can slow down your own work.");
    for (;;) {
      const n = await ask(`How many, from 1 to ${m.most} [${m.jobs}]:`);
      if (!n || (await act("/api/machine", { jobs: n }))) return;
    }
  };
  const wait = async (): Promise<void> => {
    const on = !flow.view().machine?.wait;
    if (await act("/api/machine", { wait: on })) say(on ? "Renders and encodes wait while you use the keyboard or mouse." : "Renders and encodes also run while you use the keyboard or mouse.", "good");
  };
  const move = async (): Promise<void> => {
    const v = flow.view();
    title("Move Maison's files");
    say("This moves builds, copies of your code and caches. Running jobs finish first, and no new ones start until the move is done.");
    say(`Current folder: ${v.machine!.files}`);
    const disks = v.disks.filter((d) => d.folder !== v.machine!.files);
    const i = await choose([...disks.map((d) => ({ name: d.name, sub: d.space })), { name: "Another folder" }, { name: "Cancel" }]);
    if (i > disks.length) return;
    const to = disks[i]?.folder ?? (await ask("Folder, or Enter to cancel:"));
    if (!to || !(await act("/api/move", { folder: to }))) return;
    await quiet((x) => x.machine?.moving, "Moving the files. This can take a while.");
    const problem = flow.view().machine?.moving?.problem;
    say(problem ?? `Files moved to ${flow.view().machine!.files}`, problem ? "bad" : "good");
  };
  /** Waits for something that says little: what it is, and then what the system asks, if anything. */
  const quiet = async (at: (v: SetupView) => { going: boolean; detail: string | null } | null | undefined, what: string): Promise<void> => {
    say(what);
    let said: string | null = null;
    await settled((v) => {
      const now = at(v);
      if (now?.detail && now.detail !== said) say((said = now.detail));
      return now?.going;
    });
  };
  /** Setup begins again once it left. */
  const leave = async (): Promise<void> => {
    const v = flow.view();
    title("Leave this pool");
    say(v.role === "client" ? `This ${v.word} will stop sending jobs to the pool.` : `This ${v.word} will stop running and sending jobs. Its files are kept, and the dashboard shows it as offline.`);
    if (!(await yes("Leave the pool?", false)) || !(await act("/api/leave"))) return;
    await quiet((x) => x.leaving, "Leaving the pool.");
    const problem = flow.view().leaving?.problem;
    say(problem ?? `This ${v.word} left the pool.`, problem ? "bad" : "good");
    if (!problem) startOver();
  };
  /** True: setup is over. */
  let greeted = false;
  const already = async (v: SetupView): Promise<boolean> => {
    const fresh = !!v.version?.fresh;
    title(fresh ? "Maison was updated" : `This ${v.word} ${v.role === "client" ? "sends jobs to your pool" : v.role === "worker" ? "is in your pool" : "runs your pool"}`);
    if (fresh && !greeted) for (const l of changesText(v.version!, 8).split("\n")) say(l);
    if (greeted) return pick(v);
    greeted = true;
    if (v.role === "worker" || v.role === "client") say(`${v.name} is connected to the pool on ${v.found ?? "another machine"}.`);
    if (v.role !== "client") say(`Files: ${v.folder}`);
    if (v.version && !fresh) say(localTimes(`Version ${v.version.now}`));
    if (v.role !== "client") say("Repair reinstalls Maison's background services. It keeps your jobs, keys and settings.");
    return pick(v);
  };
  const pick = async (v: SetupView): Promise<boolean> => {
    const t = v.trust && !v.trust.trusted && (io.browser || !v.trust.install) ? v.trust : null;
    const options: { name: string; do?: () => Promise<unknown>; stay?: boolean }[] = [
      { name: "Open the dashboard", do: () => dashboard(true) },
      v.role === "client" ? { name: `Run jobs on this ${v.word}`, do: () => (startOver(), act("/api/run-jobs")), stay: true } : { name: "Repair", do: () => (startOver(), act("/api/repair")), stay: true },
      ...(v.machine ? [{ name: `Run jobs on this ${v.word}: ${{ any: "any time", asked: "when asked", paused: "paused" }[v.machine.mode]}`, do: modes, stay: true }, { name: `Jobs at the same time: ${v.machine.jobs}`, do: jobs, stay: true }, { name: `Wait while you're using this ${v.word}: ${v.machine.wait ? "on" : "off"}`, do: wait, stay: true }] : []),
      ...(v.agents.length ? [{ name: "Connect your AI apps", do: apps, stay: true }] : []),
      ...(t ? [{ name: `${t.install ? "Install certutil and remove" : "Remove"} the browser warning`, do: trustNow, stay: true }] : []),
      ...(v.indicator && !v.indicator.on ? [{ name: `Show Maison in ${v.indicator.where}${v.indicator.install ? " (installs the .NET 10 Desktop Runtime)" : ""}`, do: indicatorNow, stay: true }] : []),
      ...(v.indicator?.on && v.indicator.canOff ? [{ name: `Remove Maison from ${v.indicator.where}`, do: indicatorOffNow, stay: true }] : []),
      ...(v.extras ? [{ name: `Extras for this ${v.word}`, do: extras, stay: true }] : []),
      ...(v.machine?.canMove ? [{ name: "Move the files", do: move, stay: true }] : []),
      ...(v.canLeave ? [{ name: "Leave this pool", do: leave, stay: true }] : []),
      { name: "Exit" },
    ];
    const chosen = options[await choose(options)]!;
    await chosen.do?.();
    return !chosen.stay;
  };

  say("Searching your network for a Maison pool.", "hint");
  await flow.look();
  for (;;) {
    const v = flow.view();
    let on = true;
    if (v.phase === "needs") on = await needs(v);
    else if (v.phase === "welcome") await welcome(v);
    else if (v.phase === "working") await working();
    else if (v.phase === "waiting") await waiting(v);
    else if (v.phase === "approved") await approved(v);
    else if (v.phase === "refused") on = await refused(v);
    else if (v.phase === "failed") on = await failed(v);
    else if (v.phase === "ready") return await ready(v), flow.result();
    else if (v.phase === "already") {
      // The browsers, the indicator and the AI apps are looked up beside this. A slow one doesn't hold the list up.
      await Promise.race([flow.known().catch(() => {}), new Promise((r) => setTimeout(r, 5000).unref())]);
      await pause();
      if (await already(flow.view())) return flow.result();
    } else await pause();
    if (!on) return void say("\nTo continue, run maison setup again. It continues where you left off.");
  }
}
