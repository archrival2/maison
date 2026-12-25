// Job isolation. A sandboxed job's commands run with:
//   - the whole file system read-only, except its workspace, its own cache and temp folders (and, for an agent, its
//     session's config folder); the home folder empty but for what the job needs (its toolchains, the worker's
//     folders: homeReadable), so nothing else there (browsers, keyrings, any app's data) can be read;
//   - secrets hidden: ~/.ssh, ~/.gnupg, cloud and agent credentials, the worker's own config and keys;
//   - no network but the job's egress proxy (egress.ts), which lets through only the hosts it may reach;
//   - Linux: nothing of the desktop session: a private /run (no session bus, system bus, systemd --user, ssh-agent,
//     XDG_RUNTIME_DIR), its own network namespace (no abstract sockets: X11, ...), PIDs and IPC, a new session.
// macOS: Seatbelt (sandbox-exec) with a generated profile. Linux: bubblewrap. Windows: none (untrusted jobs aren't
// placed there; agents use a dedicated account there, set up in the owner session).
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { socketPathMax } from "./job-tmp.js";

export type SandboxKind = "seatbelt" | "bwrap";

export type SandboxPolicy = {
  /** Folders the job may write (created if missing). */
  writable: string[];
  /** Folders and files it may not even read, on top of the defaults (secretPaths): the worker's config and keys. */
  hidden?: string[];
  /**
   * Folders it reads that are under the home folder or /tmp: its git data, the worker's own, its toolchains (see
   * homeReadable). The home folder is otherwise empty to the job (allow-only), /tmp private (Linux).
   */
  readable?: string[];
  /** The home folder made allow-only (default: this user's). */
  home?: string;
  /**
   * More folders made allow-only like the home folder: Maison's data and work folders, wherever they are, so a
   * job reads only its own folder, its repository's mirror and what `readable` names in them, never the
   * coordinator's database, logs, other jobs' folders or other repositories.
   */
  private?: string[];
  /** Its egress proxy: "127.0.0.1:PORT" (macOS) or a unix socket path (Linux); none: no network at all. */
  proxy?: string;
  /** Where the wrapper keeps its profile / forwarder. */
  scratch: string;
};

const run = (file: string, args: string[]) =>
  new Promise<number>((resolve) => execFile(file, args, { windowsHide: true, timeout: 15_000 }, (err) => resolve(err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0)));

/**
 * bwrap by its full path, found once in the worker's own PATH: the job's environment (its PATH) never picks which
 * program builds the sandbox.
 */
let bwrapAt: string | undefined;
export function bwrapPath(): string {
  if (bwrapAt) return bwrapAt;
  for (const d of (process.env.PATH ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d)).concat("/usr/bin", "/usr/local/bin")) {
    const p = path.join(d, "bwrap");
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return (bwrapAt = p);
    } catch {}
  }
  return (bwrapAt = "/usr/bin/bwrap");
}

/** Which sandbox this machine can run, proven by running one; undefined when none works (Windows, no bwrap...). */
export async function sandboxKind(): Promise<SandboxKind | undefined> {
  if (process.platform === "darwin") return (await run("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)(deny network*)", "/usr/bin/true"])) === 0 ? "seatbelt" : undefined;
  if (process.platform === "linux")
    return (await run(bwrapPath(), ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run", "--unshare-net", "--unshare-pid", "--unshare-ipc", "--die-with-parent", "--new-session", "/bin/true"])) === 0 ? "bwrap" : undefined;
  return undefined;
}

/** What a job never reads: the user's keys and credentials, agents' real config, the worker's own config and keys. */
export function secretPaths(home = os.homedir()): string[] {
  const h = (p: string) => path.join(home, p);
  return [
    h(".ssh"), h(".gnupg"), h(".aws"), h(".azure"), h(".kube"), h(".docker"), h(".netrc"), h(".git-credentials"), h(".npmrc"), h(".pypirc"),
    h(".config/gh"), h(".config/gcloud"), h(".config/git/credentials"), h(".config/op"),
    h(".claude"), h(".claude.json"), h(".codex"), h(".copilot"), h(".config/github-copilot"),
    h("Library/Keychains"), h("Library/Application Support/Google/Chrome"), h("Library/Application Support/Firefox"), h(".mozilla"), h(".config/google-chrome"), h(".config/chromium"),
  ];
}

/**
 * The machine's services that listen on a socket file outside /run, which the sandbox empties: LXD, for one, gives full
 * control of the machine to whoever may connect, and a read-only file system doesn't keep a job from connecting.
 * shortcut: those listening when the job starts; hide their folders if one that starts later ever matters.
 */
function serviceSockets(): string[] {
  try {
    const at = fs.readFileSync("/proc/net/unix", "utf8").split("\n").map((l) => l.trim().split(/\s+/).slice(7).join(" "));
    return [...new Set(at)].filter((p) => p.startsWith("/") && !/^\/(run|var\/run|tmp|var\/tmp)\//.test(p));
  } catch {
    return [];
  }
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
// Seatbelt matches real paths (/tmp is /private/tmp) and its strings are quoted like Scheme's.
const sbStr = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

const under = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");

/**
 * What a job may read in the home folder (allow-only): the PATH entries under it (~/.dotnet, ~/.cargo/bin;
 * never their parents, so not ~/.cargo with its credentials), the toolchain roots the environment names
 * (DOTNET_ROOT, RUSTUP_HOME, GOROOT, JAVA_HOME; ~/.rustup when rustup's shims are on PATH), node's own install
 * when it is in home (nvm, fnm, volta), and the worker's `sandboxReadable` entries. Only those that exist.
 */
export function homeReadable(home = os.homedir(), env: NodeJS.ProcessEnv = process.env, extra: string[] = []): string[] {
  const out = new Set<string>();
  const add = (p: string | undefined) => p && path.isAbsolute(p) && under(path.resolve(p), home) && path.resolve(p) !== home && out.add(path.resolve(p));
  for (const d of (env.PATH ?? "").split(path.delimiter)) add(d);
  for (const k of ["DOTNET_ROOT", "RUSTUP_HOME", "GOROOT", "JAVA_HOME"]) add(env[k]);
  if ([...out].some((d) => d.endsWith(`${path.sep}.cargo${path.sep}bin`)) && !env.RUSTUP_HOME) add(path.join(home, ".rustup"));
  if (under(process.execPath, home)) add(path.dirname(path.dirname(process.execPath)));
  for (const e of extra) add(e.replace(/^~(?=[/\\]|$)/, home));
  return [...out].filter((p) => fs.existsSync(p));
}

/** The Seatbelt profile for a policy. */
export function seatbeltProfile(p: SandboxPolicy, hidden: string[]): string {
  const w = p.writable.map(real);
  const port = p.proxy?.match(/:(\d+)$/)?.[1];
  const home = real(p.home ?? os.homedir());
  const roots = allowOnlyRoots(home, p.private, real);
  const within = (r: string) => roots.find((root) => under(r, root) && r !== root);
  const inHome = [...new Set([...(p.readable ?? []), ...p.writable].flatMap((r) => [path.resolve(r), real(r)]))].filter((r) => within(r));
  // The folders on the way to an allowed one: their own metadata only (a lookup), never their contents.
  const ancestors = new Set<string>(roots);
  for (const r of inHome) {
    const root = within(r)!;
    for (let d = path.dirname(r); under(d, root) && d !== root; d = path.dirname(d)) ancestors.add(d);
  }
  return [
    "(version 1)",
    "(allow default)",
    // Writes: nowhere but its folders (and the usual devices).
    "(deny file-write*)",
    `(allow file-write* ${w.map((d) => `(subpath ${sbStr(d)})`).join(" ")} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))`,
    // The home folder, and Maison's own folders: allow-only (later rules win).
    `(deny file-read* ${roots.map((r) => `(subpath ${sbStr(r)})`).join(" ")})`,
    `(allow file-read-metadata ${[...ancestors].map((d) => `(literal ${sbStr(d)})`).join(" ")})`,
    ...(inHome.length ? [`(allow file-read* ${inHome.map((d) => `(subpath ${sbStr(d)})`).join(" ")})`] : []),
    // Secrets: not even read.
    ...(hidden.length ? [`(deny file-read* ${hidden.map(real).map((d) => `(subpath ${sbStr(d)})`).join(" ")})`] : []),
    // Network: none, but its proxy.
    "(deny network*)",
    ...(port ? [`(allow network-outbound (remote ip "localhost:${port}"))`] : []),
    // Other programs' services: none of the user's session (launchd services stay reachable: the OS needs them).
    "(deny process-info* (target others))",
    // Nor the user's other programs: no signals to them, no Apple events (scripting other apps), no clipboard.
    "(deny signal)",
    "(allow signal (target same-sandbox))",
    "(deny appleevent-send)",
    // Nor have macOS open an app (the open command): it runs outside the sandbox. launchd itself refuses a sandboxed
    // program that adds a job to it.
    "(deny lsopen)",
    `(deny mach-lookup (global-name "com.apple.pasteboard.1") (global-name "com.apple.coreservices.appleevents"))`,
    "",
  ].join("\n");
}

// Linux: inside the job's own network namespace, a tiny forwarder from 127.0.0.1:PORT to the proxy's unix socket.
const FORWARDER = `const net=require("net");const [,sock,port]=process.argv;net.createServer(c=>{const u=net.connect(sock);c.pipe(u);u.pipe(c);u.on("error",()=>c.destroy());c.on("error",()=>u.destroy())}).listen(+port,"127.0.0.1");`;
export const FORWARD_PORT = 3128;

/**
 * The allow-only folders: the home folder first, then each of `extra` that exists and is neither inside another nor
 * around the home folder (hiding a parent of home would hide the system), nor the root.
 */
function allowOnlyRoots(home: string, extra: string[] | undefined, norm: (p: string) => string): string[] {
  const roots = [home];
  for (const e of (extra ?? []).map(norm)) {
    if (e === "/" || !fs.existsSync(e) || roots.some((r) => under(e, r) || under(r, e))) continue;
    roots.push(e);
  }
  return roots;
}

/** bubblewrap's arguments for a policy (before "--" and the command). */
export function bwrapArgs(p: SandboxPolicy, hidden: string[]): string[] {
  const home = path.resolve(p.home ?? os.homedir());
  const a = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run", "--tmpfs", "/tmp", "--tmpfs", "/var/tmp"];
  // The home folder: empty (allow-only); what the job may read is bound back in, read-only. Maison's own
  // folders outside it the same way.
  const homeOk = home !== "/" && fs.existsSync(home);
  const roots = homeOk ? allowOnlyRoots(home, p.private, (x) => path.resolve(x)) : [];
  for (const r of roots) a.push("--tmpfs", r);
  // What it reads from under the private /tmp and the emptied folders (/run: nothing; that is the desktop session's).
  // Not one inside a writable folder: it is bound with that folder, and a job can swap a folder on the way to it for
  // a link, which the next step's bind would follow.
  for (const r of p.readable ?? []) if (!p.writable.some((w) => under(r, w)) && (/^\/(tmp|var\/tmp)\//.test(r) || roots.some((root) => under(r, root))) && fs.existsSync(r)) a.push("--ro-bind", r, r);
  const bound = [...(p.readable ?? []), ...p.writable];
  // Secrets: an empty folder (or /dev/null for a file) over each one that exists and the job could still see.
  for (const h of hidden) {
    if (roots.some((root) => under(h, root)) && !bound.some((b) => under(h, b))) continue; // gone with its folder

    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(h);
    } catch {
      continue;
    }
    // An empty, read-only folder (writes fail, rather than vanish) or /dev/null for a file.
    a.push(...(st.isDirectory() ? ["--tmpfs", h, "--remount-ro", h] : ["--ro-bind", "/dev/null", h]));
  }
  for (const w of p.writable) a.push("--bind", w, w);
  if (p.proxy) a.push("--ro-bind", p.proxy, p.proxy);
  // The emptied folders read-only too (writes fail rather than vanish); the job's own folders in them stay writable.
  for (const r of roots) a.push("--remount-ro", r);
  a.push("--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--die-with-parent", "--new-session");
  return a;
}

/**
 * The shell command that runs `cmd` inside the sandbox, and the environment it needs (merge it into the step's).
 * Writable folders are created first.
 */
export function wrapCommand(kind: SandboxKind, cmd: string, p: SandboxPolicy): { cmd: string; env: Record<string, string> } {
  for (const w of p.writable) fs.mkdirSync(w, { recursive: true });
  fs.mkdirSync(p.scratch, { recursive: true });
  const sockets = kind === "bwrap" ? serviceSockets() : [];
  const hidden = [...secretPaths(os.homedir()), ...(p.hidden ?? []), ...sockets];
  // Nothing in the job's environment points at the session either.
  const env: Record<string, string> = { DBUS_SESSION_BUS_ADDRESS: "disabled:", DBUS_SYSTEM_BUS_ADDRESS: "unix:path=/nonexistent", XDG_RUNTIME_DIR: path.join(p.scratch, "run"), SSH_AUTH_SOCK: "", DISPLAY: "", WAYLAND_DISPLAY: "" };
  fs.mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const proxyUrl = p.proxy ? (kind === "bwrap" ? `http://127.0.0.1:${FORWARD_PORT}` : `http://${p.proxy}`) : "http://127.0.0.1:9";
  Object.assign(env, { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, http_proxy: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: "", no_proxy: "" });
  p = { ...p, writable: [...p.writable, env.XDG_RUNTIME_DIR] };
  if (kind === "seatbelt") {
    // git stops at a ~/.gitconfig it may not read, though it does without one. So it gets an empty one, which it may write.
    const home = p.home ?? os.homedir();
    const readable = (p.readable ?? []).map(real);
    if ([".gitconfig", ".config/git/config"].map((f) => path.join(home, f)).some((f) => fs.existsSync(f) && !readable.some((r) => under(real(f), r)))) {
      env.GIT_CONFIG_GLOBAL = path.join(env.XDG_RUNTIME_DIR, "gitconfig");
      fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "");
    }
    const prof = path.join(p.scratch, "sandbox.sb");
    fs.writeFileSync(prof, seatbeltProfile(p, hidden));
    return { cmd: `exec /usr/bin/sandbox-exec -f ${sq(prof)} /bin/sh -c ${sq(cmd)}`, env };
  }
  // A service can stop before a later step runs, and its socket file go: hidden only while it is there.
  const args = bwrapArgs(p, hidden);
  let list = "set --";
  for (let i = 0; i < args.length; i++) {
    const sock = args[i] === "--ro-bind" && args[i + 1] === "/dev/null" && sockets.includes(args[i + 2]!) ? sq(args[i + 2]!) : undefined;
    if (sock) (list += `; [ ! -S ${sock} ] || set -- "$@" --ro-bind /dev/null ${sock}; set -- "$@"`), (i += 2);
    else list += ` ${sq(args[i]!)}`;
  }
  let inner = `exec /bin/sh -c ${sq(cmd)}`;
  if (p.proxy) {
    // Wait for the forwarder to listen before the job starts.
    inner = `${sq(process.execPath)} -e ${sq(FORWARDER)} ${sq(p.proxy)} ${FORWARD_PORT} & i=0; while [ $i -lt 50 ] && ! (exec 3<>/dev/tcp/127.0.0.1/${FORWARD_PORT}) 2>/dev/null; do sleep 0.1; i=$((i+1)); done; ${inner}`;
    // /dev/tcp is a bash feature: use bash for the wrapper when there is one.
    return { cmd: `${list}; exec ${sq(bwrapPath())} "$@" -- ${fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh"} -c ${sq(inner)}`, env };
  }
  return { cmd: `${list}; exec ${sq(bwrapPath())} "$@" -- /bin/sh -c ${sq(inner)}`, env };
}

/**
 * A line that says the job can't get further in this sandbox (and would only wait out its timeout): why, with what
 * helps. macOS (seatbelt) denies local sockets outside the job's folders; .NET's build nodes (MSBuild puts their
 * sockets in /tmp) and its test host (localhost TCP) need them.
 */
export function deadEnd(kind: SandboxKind | undefined, line: string): string | undefined {
  if (kind !== "seatbelt" || !/SocketException \(13\): Permission denied/.test(line)) return undefined;
  return "macOS's sandbox blocked a local socket this job needs (.NET's build nodes or test host use one); it can't finish here. Trust the repository (sandbox.trustedRepos in the coordinator's settings) or run it on a Linux machine, whose sandbox allows it";
}

/** Lines of a job's output that show the sandbox stopping something (a write outside its folders, a hidden file). */
export function blockedLines(out: string): string[] {
  const found: string[] = [];
  for (const l of out.split(/\r?\n/)) {
    if (/Read-only file system|EROFS|Operation not permitted|EPERM|deny\(\d\) file-write|sandbox: refused network/i.test(l) && found.length < 20) found.push(l.trim().slice(0, 300));
  }
  return found;
}

/**
 * A job's steps made to run sandboxed: its egress proxy started, each step's command wrapped, the environment it
 * needs. `see` takes the job's output (to report what the sandbox stopped); `finish` closes the proxy and returns the
 * report for the job's summary.
 */
export async function sandboxSteps<S extends { cmd: string }>(o: {
  kind: SandboxKind;
  steps: S[];
  writable: string[];
  allowHosts: string[];
  scratch: string;
  /** The job's short temp folder, one of `writable`. */
  tmp?: string;
  hidden: string[];
  readable: string[];
  home?: string;
  private?: string[];
  log: (l: string) => void;
}): Promise<{ steps: S[]; env: Record<string, string>; see: (d: string) => void; deadEnd: () => string | undefined; finish: () => Promise<{ kind: string; refused: string[]; blocked: string[] }> }> {
  fs.mkdirSync(o.scratch, { recursive: true });
  const { startEgress } = await import("./egress.js");
  // A work folder with a long path leaves no room for a socket's.
  const own = path.join(o.scratch, "egress.sock");
  const socket = o.tmp && Buffer.byteLength(own) > socketPathMax() ? path.join(o.tmp, "egress.sock") : own;
  const eg = await startEgress({ allow: o.allowHosts, ...(o.kind === "bwrap" ? { socketPath: socket } : {}), log: o.log });
  let env: Record<string, string> = {};
  const steps = o.steps.map((s) => {
    const w = wrapCommand(o.kind, s.cmd, { writable: o.writable, hidden: o.hidden, readable: o.readable, home: o.home, private: o.private, proxy: eg.address, scratch: o.scratch });
    env = w.env;
    return { ...s, cmd: w.cmd };
  });
  if (!o.steps.length) env = wrapCommand(o.kind, "true", { writable: o.writable, hidden: o.hidden, readable: o.readable, home: o.home, private: o.private, proxy: eg.address, scratch: o.scratch }).env;
  let tail = "";
  let stuck: string | undefined;
  const blocked: string[] = [];
  return {
    steps,
    env,
    see: (d) => {
      tail = (tail + d).slice(-4096);
      const lines = tail.split(/\r?\n/);
      tail = lines.pop() ?? "";
      for (const l of blockedLines(lines.join("\n"))) if (blocked.length < 20 && !blocked.includes(l)) blocked.push(l);
      stuck ??= lines.map((l) => deadEnd(o.kind, l)).find(Boolean);
    },
    deadEnd: () => stuck,
    finish: async () => {
      for (const l of blockedLines(tail)) if (blocked.length < 20 && !blocked.includes(l)) blocked.push(l);
      await eg.close();
      return { kind: o.kind, refused: [...eg.denied], blocked };
    },
  };
}
