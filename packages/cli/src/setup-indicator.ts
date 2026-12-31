// The desktop indicator, turned on and off for this user: the pool's state in the top bar (GNOME), the menu bar (macOS)
// or on the taskbar (Windows). The packages bring the programs; turning one on starts it now and at each sign-in, and
// needs no administrator. An update brings them as well, in the version it puts in this user's own folder, and then the
// indicator that is on becomes that one (indicatorFollow):
//  - GNOME: a shell extension, named in this user's list of enabled ones. GNOME finds a new extension only as the
//    session starts.
//  - macOS: Maison Indicator.app, started by a launchd agent of this user's.
//  - Windows: MaisonIndicator.exe, started by the user's Run key. It needs the .NET 10 Desktop Runtime.
// The last two start an updated version by themselves once its program is where theirs was, or in the Run key.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { indicatorHome, launchdLabel, launchdStart, layoutOf, releaseRoot } from "@maison/shared";
import { execQuietly, type TrustIo } from "./setup-trust.js";

export const EXTENSION = "maison-indicator@maison";
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE = "Maison";
const RUN_MS = 15_000;

export interface IndicatorIo {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  which: (name: string) => string | undefined;
  exec: TrustIo["exec"];
  /** Starts a program that outlives this one. */
  start: (file: string) => void;
  /** The folder of the version in use, by a path that stays when the version changes. */
  root: string;
  /** The folder a package installed, when that is another one. */
  installed?: string;
  /** Where the packages put GNOME extensions for every user. */
  extensions: string;
  /** Where Windows keeps .NET. */
  dotnet: string;
  /** The indicator's own folder: connection.json, its log and the choice of notifications. */
  settings: string;
  uid: number;
}
export interface Indicator {
  /** "the top bar": where it shows, for a sentence. */
  where: string;
  on: boolean;
  /** What it needs first, as a command. */
  install?: string[];
}

/** Asked again after an update changed the version in use. */
export function indicatorRoots(): Pick<IndicatorIo, "root" | "installed"> {
  const l = layoutOf(releaseRoot());
  if (l.kind === "checkout") return { root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."), installed: undefined };
  if (l.kind === "tree") return { root: l.current ?? l.tree, installed: undefined };
  return l.now === l.tree ? { root: l.tree, installed: undefined } : { root: path.join(l.base, "current"), installed: l.tree };
}

export const indicatorIo = (o: Pick<IndicatorIo, "platform" | "which"> & Partial<IndicatorIo>): IndicatorIo => ({
  home: os.homedir(),
  env: process.env,
  exec: execQuietly,
  start: (file) => spawn(file, [], { detached: true, stdio: "ignore" }).on("error", () => {}).unref(),
  ...indicatorRoots(),
  extensions: "/usr/share/gnome-shell/extensions",
  dotnet: path.join(process.env.ProgramW6432 ?? process.env.ProgramFiles ?? "C:\\Program Files", "dotnet"),
  settings: indicatorHome(),
  uid: process.getuid?.() ?? 0,
  ...o,
});

const isFile = (f: string) => fs.existsSync(f) && fs.statSync(f).isFile();
/** A program of the version in use, or the installed one: a release can be built without these. */
const programIn = (io: IndicatorIo, ...rel: string[]) => path.join(io.installed && !isFile(path.join(io.root, ...rel)) ? io.installed : io.root, ...rel);

// ---------------------------------------------------------------------------------------------------------- GNOME

/** The extension in the release: a package's place for it, or a checkout's. */
const extensionSource = (io: IndicatorIo) => [path.join(io.root, "share", "gnome-shell", EXTENSION), path.join(io.root, "indicators", "gnome", EXTENSION)].find((d) => isFile(path.join(d, "metadata.json")));
const ownCopy = (io: IndicatorIo) => path.join(io.env.XDG_DATA_HOME || path.join(io.home, ".local", "share"), "gnome-shell", "extensions", EXTENSION);
const forEveryone = (io: IndicatorIo) => isFile(path.join(io.extensions, EXTENSION, "metadata.json"));
const allOf = (dir: string) => JSON.stringify(fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map((f) => [f, isFile(path.join(dir, f)) && fs.readFileSync(path.join(dir, f), "base64")]));
/**
 * The package's extension is for every user. This user's own copy comes before it: they have one only when the version in
 * use isn't the package's. GNOME reads it as the session starts.
 */
function placeExtension(io: IndicatorIo): void {
  const own = ownCopy(io), from = forEveryone(io) && !io.installed ? undefined : extensionSource(io);
  if (from && fs.existsSync(own) && allOf(own) === allOf(from)) return;
  fs.rmSync(own, { recursive: true, force: true });
  if (from) fs.cpSync(from, own, { recursive: true });
}
/** The names in a list as gsettings prints it: ['a', 'b'], or @as [] for none. */
export const namesIn = (s: string): string[] => [...s.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g)].map((m) => (m[1] ?? m[2])!.replace(/\\(.)/g, "$1"));
const listOf = (names: string[]) => (names.length ? `[${names.map((n) => `'${n.replace(/[\\']/g, "\\$&")}'`).join(", ")}]` : "@as []");

const gsettings = (io: IndicatorIo, ...args: string[]) => io.exec("gsettings", args, RUN_MS);
async function extensionList(io: IndicatorIo, key: string): Promise<string[]> {
  const r = await gsettings(io, "get", "org.gnome.shell", key);
  if (r.status !== 0) throw new Error(`gsettings get org.gnome.shell ${key}: ${r.out.trim() || `exit code ${r.status}`}`);
  return namesIn(r.out);
}
async function setInList(io: IndicatorIo, key: string, wanted: boolean): Promise<void> {
  const now = await extensionList(io, key);
  if (now.includes(EXTENSION) === wanted) return;
  const r = await gsettings(io, "set", "org.gnome.shell", key, listOf(wanted ? [...now, EXTENSION] : now.filter((n) => n !== EXTENSION)));
  if (r.status !== 0) throw new Error(`gsettings set org.gnome.shell ${key}: ${r.out.trim() || `exit code ${r.status}`}`);
}

// ---------------------------------------------------------------------------------------------------------- macOS

const macProgram = (io: IndicatorIo) => programIn(io, "Maison Indicator.app", "Contents", "MacOS", "MaisonIndicator");
const macAgent = (io: IndicatorIo) => path.join(io.home, "Library", "LaunchAgents", `${launchdLabel("indicator")}.plist`);
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** Started at each sign-in, and again if it crashes; after Quit in its menu it stays closed until the next one. */
const macPlist = (io: IndicatorIo) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${launchdLabel("indicator")}</string>
  <key>ProgramArguments</key><array><string>${xml(macProgram(io))}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
  <key>AssociatedBundleIdentifiers</key><string>${launchdLabel("indicator")}</string>
</dict></plist>
`;

/** Writes the agent and starts it, in place of one that runs. */
async function startAgent(io: IndicatorIo): Promise<void> {
  const file = macAgent(io), domain = `gui/${io.uid}`, label = launchdLabel("indicator");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, macPlist(io));
  await io.exec("launchctl", ["bootout", `${domain}/${label}`], RUN_MS);
  const r = await launchdStart((cmd, args) => io.exec(cmd, args, RUN_MS), { domain, label, file });
  if (r.status !== 0) throw new Error(`launchctl bootstrap: ${r.out.trim() || `exit code ${r.status}`}`);
}

// -------------------------------------------------------------------------------------------------------- Windows

const winProgram = (io: IndicatorIo) => programIn(io, "indicator", "MaisonIndicator.exe");
/** What the user's Run key starts; undefined when that isn't the indicator. */
async function runKey(io: IndicatorIo): Promise<string | undefined> {
  const r = await io.exec("reg.exe", ["query", RUN_KEY, "/v", RUN_VALUE], RUN_MS);
  return r.status === 0 && r.out.toLowerCase().includes("maisonindicator.exe") ? r.out : undefined;
}
async function setRunKey(io: IndicatorIo): Promise<void> {
  const r = await io.exec("reg.exe", ["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", `"${winProgram(io)}"`, "/f"], RUN_MS);
  if (r.status !== 0) throw new Error(`reg add: ${r.out.trim() || `exit code ${r.status}`}`);
}
const hasDesktopRuntime = (io: IndicatorIo) => {
  const d = path.join(io.dotnet, "shared", "Microsoft.WindowsDesktop.App");
  return fs.existsSync(d) && fs.readdirSync(d).some((v) => /^10\./.test(v));
};
const desktopRuntime = ["winget", "install", "--id", "Microsoft.DotNet.DesktopRuntime.10", "-e", "--accept-source-agreements", "--accept-package-agreements"];

// ------------------------------------------------------------------------------------------------------- all three

/** The indicator this machine can show, and whether it is on; undefined where there is none. */
export async function indicatorHere(io: IndicatorIo): Promise<Indicator | undefined> {
  if (io.platform === "darwin") return isFile(macProgram(io)) ? { where: "the menu bar", on: fs.existsSync(macAgent(io)) } : undefined;
  if (io.platform === "win32") {
    if (!isFile(winProgram(io))) return undefined;
    return { where: "the taskbar", on: !!(await runKey(io)), ...(hasDesktopRuntime(io) ? {} : { install: desktopRuntime }) };
  }
  if (!/\bGNOME\b/i.test(io.env.XDG_CURRENT_DESKTOP ?? "") || !io.which("gsettings") || !io.which("gnome-shell")) return undefined;
  if (!forEveryone(io) && !extensionSource(io)) return undefined;
  const version = Number(/(\d+)/.exec((await io.exec("gnome-shell", ["--version"], RUN_MS)).out)?.[1]);
  if (!(version >= 45)) return undefined;
  return { where: "the top bar", on: await extensionList(io, "enabled-extensions").then((l) => l.includes(EXTENSION), () => false) };
}

/** Turns it on for this user. `connect` writes its connection first. The answer is what the person still has to do. */
export async function indicatorOn(io: IndicatorIo, connect: () => Promise<unknown>): Promise<string | undefined> {
  const here = await indicatorHere(io);
  if (!here) throw new Error("this machine has no indicator that Maison can turn on: it takes GNOME 45 or newer, or the Mac or Windows installer");
  if (here.install) throw new Error(`it needs the .NET 10 Desktop Runtime. Install it with: ${here.install.slice(0, 4).join(" ")}`);
  await connect();
  if (io.platform === "darwin") {
    try {
      await startAgent(io);
    } catch (e) {
      fs.rmSync(macAgent(io), { force: true });
      throw e;
    }
    return undefined;
  }
  if (io.platform === "win32") {
    await setRunKey(io);
    io.start(winProgram(io));
    return undefined;
  }
  placeExtension(io);
  await setInList(io, "disabled-extensions", false);
  await setInList(io, "enabled-extensions", true);
  if ((await gsettings(io, "get", "org.gnome.shell", "disable-user-extensions")).out.trim() === "true") return "GNOME's extensions are all turned off. Turn them on in the Extensions app to see it.";
  // GNOME knows only the extensions that were there when the session started.
  const known = await io.exec("gnome-extensions", ["info", EXTENSION], RUN_MS);
  return known.status === 0 ? undefined : "It shows after you sign out and in again.";
}

/**
 * After an update, or going back: an indicator that is on becomes the one of the version in use. True when that changed
 * something. It does nothing for a user who has it off.
 */
export async function indicatorFollow(io: IndicatorIo): Promise<boolean> {
  if (!isFile(path.join(io.settings, "connection.json"))) return false;
  if (io.platform === "darwin") {
    if (!isFile(macAgent(io)) || !isFile(macProgram(io)) || fs.readFileSync(macAgent(io), "utf8") === macPlist(io)) return false;
    await startAgent(io);
    return true;
  }
  if (io.platform === "win32") {
    const now = await runKey(io);
    if (!now || !isFile(winProgram(io)) || now.includes(`"${winProgram(io)}"`)) return false;
    // The tray app that runs starts this one by itself: a service has no desktop to start it on.
    await setRunKey(io);
    return true;
  }
  if (!forEveryone(io) && !fs.existsSync(ownCopy(io))) return false;
  const was = fs.existsSync(ownCopy(io)) && allOf(ownCopy(io));
  placeExtension(io);
  return was !== (fs.existsSync(ownCopy(io)) && allOf(ownCopy(io)));
}

/** Turns it off for this user and deletes its settings, which hold the user's key. False when it wasn't on. */
export async function indicatorOff(io: IndicatorIo): Promise<boolean> {
  let was = false;
  if (io.platform === "darwin") {
    was = fs.existsSync(macAgent(io));
    if (was) await io.exec("launchctl", ["bootout", `gui/${io.uid}/${launchdLabel("indicator")}`], RUN_MS);
    fs.rmSync(macAgent(io), { force: true });
  } else if (io.platform === "win32") {
    was = (await io.exec("reg.exe", ["query", RUN_KEY, "/v", RUN_VALUE], RUN_MS)).status === 0;
    if (was) {
      await io.exec("reg.exe", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"], RUN_MS);
      await io.exec("taskkill.exe", ["/IM", "MaisonIndicator.exe", "/F"], RUN_MS);
    }
  } else {
    if (io.which("gsettings")) {
      was = await extensionList(io, "enabled-extensions").then((l) => l.includes(EXTENSION), () => false);
      if (was) await setInList(io, "enabled-extensions", false);
    }
    fs.rmSync(ownCopy(io), { recursive: true, force: true });
  }
  for (const f of ["connection.json", "indicator.log", "notifications"]) fs.rmSync(path.join(io.settings, f), { force: true });
  if (fs.existsSync(io.settings) && !fs.readdirSync(io.settings).length) fs.rmdirSync(io.settings);
  return was;
}
