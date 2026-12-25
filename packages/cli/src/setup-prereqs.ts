// `maison setup prereqs`: Maison's third-party prerequisites, which are never bundled:
// Node (the rule in node-check.ts) and git. Each is found or missing, with the exact command that installs it on this
// machine; `--install` runs that command only after a yes (or --yes), never silently. Everything that looks at the machine goes through `Probe`, so tests can stand in.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileStamp, KEPT_HOURS, keyOf, type KeptResults } from "@maison/shared/kept";
import { emptyStandIn, NODE_RULE, nodeSupported } from "@maison/shared";

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}
export type Run = (cmd: string, args: string[], o?: { inherit?: boolean; input?: string }) => RunResult;

export const run: Run = (cmd, args, o = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, input: o.input, stdio: o.inherit ? "inherit" : [o.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], shell: false });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
};

export interface Probe {
  platform: NodeJS.Platform;
  run: Run;
  /** The full path of `name` on PATH, or undefined. */
  which: (name: string) => string | undefined;
  /** The Node running this (setup's own); the one services will use unless MAISON_NODE says otherwise. */
  execPath: string;
  nodeVersion: string;
  /** /etc/os-release, on Linux. */
  osRelease?: () => string;
}

export function which(name: string, platform: NodeJS.Platform = process.platform, envPath = process.env.PATH ?? ""): string | undefined {
  const exts = platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  for (const dir of envPath.split(platform === "win32" ? ";" : ":").filter(Boolean))
    for (const ext of exts) {
      const f = path.join(dir, name + (ext && !name.toLowerCase().endsWith(ext.toLowerCase()) ? ext : ""));
      try {
        if (fs.statSync(f).isFile() && !emptyStandIn(f)) return f;
      } catch {}
    }
  return undefined;
}

export const machine = (): Probe => ({
  platform: process.platform,
  run,
  which: (n) => which(n),
  execPath: process.execPath,
  nodeVersion: process.versions.node,
  osRelease: () => {
    try {
      return fs.readFileSync("/etc/os-release", "utf8");
    } catch {
      return "";
    }
  },
});

export interface Prereq {
  name: "node" | "git";
  /** Found and usable. */
  ok: boolean;
  /** What was found: a path and version, or why it isn't usable. */
  found?: string;
  version?: string;
  path?: string;
  /** The command that installs it here (argv), when one is known; `how` says it in words either way. */
  install?: string[];
  how: string;
  /** Needs an administrator / root to install (the command has sudo, or winget for machine-wide). */
  admin?: boolean;
}

/**
 * Found versions kept for a day while the program's file looks the same. Only a version that was found is
 * kept: a missing program is looked for again each time, so installing it shows at once.
 */
export type PrereqCache = { cache: KeptResults; fresh?: boolean; oldest?: number };

/** The first line of `cmd --version`'s output, and a version number in it. */
function versionOf(p: Probe, cmd: string, args = ["--version"], kept?: PrereqCache): { line: string; version?: string } | undefined {
  const stamp = kept ? fileStamp(cmd) : "";
  const key = `prereq:${keyOf(cmd, args)}`;
  if (kept && stamp && !kept.fresh) {
    const k = kept.cache.kept<{ line: string; version?: string }>(key, KEPT_HOURS, stamp);
    if (k) {
      kept.oldest = Math.min(kept.oldest ?? k.at, k.at);
      return k.v;
    }
  }
  const v = versionNow(p, cmd, args);
  if (kept && stamp && v) kept.cache.keep(key, v, stamp);
  return v;
}

function versionNow(p: Probe, cmd: string, args: string[]): { line: string; version?: string } | undefined {
  const r = p.run(cmd, args);
  if (r.error || r.status !== 0) return undefined;
  const line = (r.stdout || r.stderr).trim().split(/\r?\n/)[0] ?? "";
  return { line, version: /(\d+\.\d+(?:\.\d+)?)/.exec(line)?.[1] };
}

type LinuxPm = "apt" | "dnf" | "zypper" | "pacman" | "apk" | undefined;
/** How to install certutil, which adds a certificate to the browsers of a Linux user; undefined when unknown. */
export function certutilInstall(p: Probe): string[] | undefined {
  const pm = linuxPm(p);
  const argv: Record<string, string[]> = { apt: ["apt-get", "install", "-y", "libnss3-tools"], dnf: ["dnf", "install", "-y", "nss-tools"], zypper: ["zypper", "install", "-y", "mozilla-nss-tools"], pacman: ["pacman", "-S", "--noconfirm", "nss"], apk: ["apk", "add", "nss-tools"] };
  return pm && sudo(p, argv[pm]!);
}

function linuxPm(p: Probe): LinuxPm {
  for (const pm of ["apt-get", "dnf", "zypper", "pacman", "apk"] as const) if (p.which(pm)) return pm === "apt-get" ? "apt" : pm;
  return undefined;
}

/** The version a Linux package manager would install for `pkg`, if it says. */
function candidate(p: Probe, pm: LinuxPm, pkg: string): string | undefined {
  if (pm === "apt") return /Candidate:\s*(?:\d+:)?(\d+\.\d+\.\d+)/.exec(p.run("apt-cache", ["policy", pkg]).stdout)?.[1];
  if (pm === "dnf") return /^Version\s*:\s*(\d+\.\d+\.\d+)/m.exec(p.run("dnf", ["info", "-q", pkg]).stdout)?.[1];
  return undefined;
}

const sudo = (p: Probe, argv: string[]) => (p.platform !== "win32" && typeof process.getuid === "function" && process.getuid() === 0 ? argv : ["sudo", ...argv]);

/** How to get a supported Node on this machine. */
function nodeInstall(p: Probe): Pick<Prereq, "install" | "how" | "admin"> {
  if (p.platform === "win32")
    return { install: ["winget", "install", "--id", "OpenJS.NodeJS.LTS", "-e", "--accept-source-agreements", "--accept-package-agreements"], how: "winget install OpenJS.NodeJS.LTS (or the installer from nodejs.org)", admin: true };
  if (p.platform === "darwin")
    return p.which("brew")
      ? { install: ["brew", "install", "node@24"], how: "brew install node@24 (or the installer from nodejs.org)" }
      : { how: "the macOS installer from https://nodejs.org (Node 24 LTS), or Homebrew's `brew install node@24`" };
  const pm = linuxPm(p);
  const own = candidate(p, pm, "nodejs");
  if ((pm === "apt" || pm === "dnf") && own && nodeSupported(own))
    return { install: sudo(p, pm === "apt" ? ["apt-get", "install", "-y", "nodejs"] : ["dnf", "install", "-y", "nodejs"]), how: `${pm === "apt" ? "apt-get" : "dnf"} install nodejs (this distribution's Node ${own})`, admin: true };
  if (pm === "apt" || pm === "dnf") {
    // This distribution's own Node is older (or unknown): NodeSource's repository has a current one, also as `nodejs`.
    const why = own ? `this distribution's Node is ${own}; ` : "";
    const setup = pm === "apt" ? "https://deb.nodesource.com/setup_24.x" : "https://rpm.nodesource.com/setup_24.x";
    return {
      how: `${why}add NodeSource's Node 24 repository, then install nodejs: curl -fsSL ${setup} | sudo bash - && sudo ${pm === "apt" ? "apt-get" : "dnf"} install -y nodejs (or the tarball from https://nodejs.org)`,
      admin: true,
    };
  }
  return { how: "Node 24 from your distribution's packages, or the tarball from https://nodejs.org" };
}

function gitInstall(p: Probe): Pick<Prereq, "install" | "how" | "admin"> {
  if (p.platform === "win32") return { install: ["winget", "install", "--id", "Git.Git", "-e", "--accept-source-agreements", "--accept-package-agreements"], how: "winget install Git.Git", admin: true };
  if (p.platform === "darwin") return p.which("brew") ? { install: ["brew", "install", "git"], how: "brew install git (or xcode-select --install)" } : { install: ["xcode-select", "--install"], how: "xcode-select --install (Apple's Command Line Tools)" };
  const pm = linuxPm(p);
  const argv: Record<string, string[]> = { apt: ["apt-get", "install", "-y", "git"], dnf: ["dnf", "install", "-y", "git"], zypper: ["zypper", "install", "-y", "git"], pacman: ["pacman", "-S", "--noconfirm", "git"], apk: ["apk", "add", "git"] };
  return pm ? { install: sudo(p, argv[pm]), how: `${argv[pm].slice(0, 2).join(" ")} git`, admin: true } : { how: "git from your distribution's packages" };
}

/** Every prerequisite for this machine, found or not. */
export function checkPrereqs(p: Probe = machine(), env: NodeJS.ProcessEnv = process.env, kept?: PrereqCache): Prereq[] {
  const out: Prereq[] = [];
  // Node: the one the services will run (MAISON_NODE, else this one), which is the one running setup.
  const nodePath = env.MAISON_NODE || p.execPath;
  const nv = env.MAISON_NODE && env.MAISON_NODE !== p.execPath ? versionOf(p, env.MAISON_NODE, undefined, kept)?.version : p.nodeVersion;
  const nodeOk = !!nv && nodeSupported(nv);
  out.push({
    name: "node",
    ok: nodeOk,
    path: nodePath,
    version: nv,
    found: nv ? `Node ${nv} at ${nodePath}` : `no Node at ${nodePath}`,
    ...(nodeOk ? { how: "" } : { ...nodeInstall(p), how: `Maison needs ${NODE_RULE}. ${nodeInstall(p).how}` }),
  });
  const gitPath = p.which("git");
  const gv = gitPath ? versionOf(p, gitPath, undefined, kept) : undefined;
  out.push({ name: "git", ok: !!gv, path: gitPath, version: gv?.version, found: gv ? `git ${gv.version ?? "?"} at ${gitPath}` : "no git on PATH", ...(gv ? { how: "" } : gitInstall(p)) });
  return out;
}
