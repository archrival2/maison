// maison move-data: put a worker's bulky data (warm workspaces, clones, job folders, caches) on another
// disk. In order: check the destination and its free space (refuse if it can't hold everything), let the worker
// finish its jobs and take no new ones (drain), stop it, move each folder (a rename on the same disk; otherwise a
// copy that is checked file by file before the original goes), make the folders owner-only, point the worker at
// the new place (<data>/config/folders.json), repair the workspaces' git links so they stay warm, and start it
// again. Any failure before the switch leaves everything where it was and the worker running.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { WORK_FOLDERS, foldersFile, homePaths, launchdLabel, launchdStart, legacyLaunchdLabel, release, startTask, stopTask, taskName, writeSecretJson } from "@maison/shared";
import { removeTree } from "./git.js";

export const drainFile = (home: string) => path.join(home, "worker", "drain");
export const drainedFile = (home: string) => path.join(home, "worker", "drained");
export const pidFile = (home: string) => path.join(home, "worker", "pid");

type Say = (s: string) => void;

/** Size and file count of a folder (symlinks counted, not followed). */
export function measure(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const walk = (d: string) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        files++;
        try {
          bytes += fs.lstatSync(p).size;
        } catch {}
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return { bytes, files };
}

function freeBytes(dir: string): number {
  // (Tests: pretend the destination has this much room.)
  if (process.env.MAISON_MOVE_FREE_MB) return Number(process.env.MAISON_MOVE_FREE_MB) * 1048576;
  let d = path.resolve(dir);
  while (!fs.existsSync(d)) d = path.dirname(d);
  const s = fs.statfsSync(d);
  return Number(s.bavail) * Number(s.bsize);
}
const sameDisk = (a: string, b: string) => {
  let d = path.resolve(b);
  while (!fs.existsSync(d)) d = path.dirname(d);
  return fs.statSync(a).dev === fs.statSync(d).dev;
};
const inside = (a: string, b: string) => {
  const r = path.relative(b, a);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};
const mb = (b: number) => `${Math.round(b / 1048576)} MB`;

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
}

/** The service manager's commands for this machine's worker, if it runs as a service. */
function service(home: string): { stop: () => boolean | Promise<boolean>; start: () => boolean | Promise<boolean>; name: string } | undefined {
  const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { windowsHide: true, stdio: "ignore", timeout: 120_000 }).status === 0;
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid!()}`;
    // The current label, else the one an older install used.
    const label = [launchdLabel("worker"), legacyLaunchdLabel("worker")].find((l) => fs.existsSync(path.join(os.homedir(), "Library", "LaunchAgents", `${l}.plist`)));
    if (!label) return undefined;
    const plist = path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
    return { name: `${label} (launchd)`, stop: () => run("launchctl", ["bootout", `${domain}/${label}`]) || true, start: async () => (await launchdStart((cmd, args) => spawnSync(cmd, args, { windowsHide: true, stdio: "ignore", timeout: 120_000 }), { domain, label, file: plist })).status === 0 };
  }
  if (process.platform === "linux") {
    if (spawnSync("systemctl", ["--user", "cat", "maison-worker.service"], { stdio: "ignore" }).status !== 0) return undefined;
    return { name: "maison-worker.service (systemd --user)", stop: () => run("systemctl", ["--user", "stop", "maison-worker.service"]), start: () => run("systemctl", ["--user", "start", "maison-worker.service"]) };
  }
  if (spawnSync("sc.exe", ["query", "maison-worker"], { windowsHide: true, stdio: "ignore" }).status !== 0) {
    const name = taskName("worker");
    if (spawnSync("schtasks.exe", ["/query", "/tn", name], { stdio: "ignore", windowsHide: true }).status !== 0) return undefined;
    return {
      name: `${name} (scheduled task)`,
      // Held, or its every-minute trigger would start it in the middle of the move.
      stop: async () => (await stopTask("worker", home), true),
      start: () => {
        release(home, "worker");
        try {
          startTask(name);
          return true;
        } catch {
          return false;
        }
      },
    };
  }
  const ps = (c: string) => run("powershell", ["-NoProfile", "-Command", c]);
  return { name: "maison-worker (Windows service)", stop: () => ps("Stop-Service maison-worker -Force"), start: () => ps("Start-Service maison-worker") };
}

/** Copy a folder (files, folders, symlinks as they are, modes kept), then check every file arrived whole. */
async function copyChecked(from: string, to: string, goOn: () => void) {
  await fs.promises.cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false, filter: () => (goOn(), true) });
  const a = measure(from);
  const b = measure(to);
  if (a.files !== b.files || a.bytes !== b.bytes) throw new Error(`copy of ${from} doesn't match: ${a.files} files, ${a.bytes} bytes there; ${b.files} files, ${b.bytes} bytes here`);
}

/** Replace a file's contents in place: Git for Windows hides .git files, and a hidden file can't be recreated. */
function rewrite(file: string, text: string) {
  const fd = fs.openSync(file, "r+");
  try {
    const b = Buffer.from(text);
    fs.writeSync(fd, b, 0, b.length, 0);
    fs.ftruncateSync(fd, b.length);
  } finally {
    fs.closeSync(fd);
  }
}

/** Point each warm workspace's git links (both ways) at the moved clones. */
function repairWorktrees(work: string, say: Say) {
  const ws = path.join(work, "worker", "ws");
  const repos = path.join(work, "worker", "repos");
  if (!fs.existsSync(ws)) return;
  let n = 0;
  for (const repo of fs.readdirSync(ws)) {
    const dir = path.join(ws, repo);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const slot of fs.readdirSync(dir)) {
      const wt = path.join(dir, slot);
      const gitFile = path.join(wt, ".git");
      if (!fs.existsSync(gitFile) || !fs.lstatSync(gitFile).isFile()) continue;
      const m = fs.readFileSync(gitFile, "utf8").match(/^gitdir: (.+?)\s*$/m);
      if (!m) continue;
      // <old repos>/<bare>/worktrees/<name>: the bare repository by its name under the new repos folder.
      const parts = path.resolve(wt, m[1]).split(/[\\/]/);
      const at = parts.lastIndexOf("worktrees");
      if (at < 1) continue;
      const bare = path.join(repos, parts[at - 1]);
      const name = parts[at + 1];
      if (!fs.existsSync(path.join(bare, "worktrees", name))) continue;
      rewrite(gitFile, `gitdir: ${path.join(bare, "worktrees", name)}\n`);
      rewrite(path.join(bare, "worktrees", name, "gitdir"), `${gitFile}\n`);
      n++;
    }
  }
  if (n) say(`pointed ${n} warm workspace(s) at the moved clones`);
}

export async function moveData(o: { home: string; to: string; waitMin?: number; noService?: boolean; dryRun?: boolean; noMeasure?: boolean; say?: Say }): Promise<void> {
  const say = o.say ?? ((s: string) => console.log(s));
  const home = o.home;
  const from = homePaths(home).work;
  const to = path.resolve(o.to);
  if (!path.isAbsolute(o.to)) say(`(using ${to})`);
  if (to === from) throw new Error(`the work folder is already ${to}`);
  if (inside(to, home) && to !== home) throw new Error(`${to} is inside the data folder ${home}: pick a folder elsewhere (or the data folder itself, to move back)`);
  for (const rel of WORK_FOLDERS) if (inside(to, path.join(from, rel))) throw new Error(`${to} is inside ${path.join(from, rel)}, which is being moved`);
  // (A try that ended while it measured the disk left its file.)
  if (fs.existsSync(to)) for (const n of fs.readdirSync(to)) if (/^\.maison-diskspeed-\d+$/.test(n)) fs.rmSync(path.join(to, n), { force: true });
  // Empty, as setup asks for: the folder becomes Maison's own, made owner-only here and deleted by an uninstall. (An
  // earlier move away, or a failed one, leaves an empty "worker".)
  const others = to !== home && fs.existsSync(to) ? fs.readdirSync(to).filter((n) => !/^\.(DS_Store|localized)$/.test(n) && !(n === "worker" && !fs.readdirSync(path.join(to, n)).length)) : [];
  if (others.length) throw new Error(`${to} already holds other files; choose a new or empty folder, e.g. ${path.join(to, "maison-work")}`);

  const parts = WORK_FOLDERS.map((rel) => ({ rel, src: path.join(from, rel), dst: path.join(to, rel), ...measure(path.join(from, rel)) })).filter((p) => fs.existsSync(p.src));
  const total = parts.reduce((a, p) => a + p.bytes, 0);
  // (Tests: copy and check even on one disk, as across two.)
  const rename = fs.existsSync(from) && sameDisk(from, to) && !process.env.MAISON_MOVE_COPY;
  say(`moving ${mb(total)} in ${parts.reduce((a, p) => a + p.files, 0)} files from ${from} to ${to}${rename ? " (same disk: renamed)" : ""}`);
  if (!rename && !o.noMeasure) await describeTarget(from, to, say);
  if (!rename) {
    const free = freeBytes(to);
    const need = total + 1024 * 1048576;
    if (free < need) throw new Error(`not enough space on ${to}: ${mb(free)} free, ${mb(need)} needed (${mb(total)} plus 1 GB to spare); nothing moved`);
  }
  if (o.dryRun) return say("dry run: nothing moved");
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  fs.accessSync(to, fs.constants.W_OK);

  // Drain: the running worker finishes its jobs and takes no new ones.
  const svc = o.noService ? undefined : service(home);
  const pid = Number(fs.existsSync(pidFile(home)) ? fs.readFileSync(pidFile(home), "utf8") : NaN);
  const running = Number.isFinite(pid) && alive(pid);
  fs.rmSync(drainedFile(home), { force: true });
  let stopped = false;
  // Ctrl+C, or its terminal closed: put back as after any other failure, up to the switch. (A closed terminal takes no
  // more output, which must not end this half way.)
  let interrupted: string | undefined;
  let switched = false;
  const goOn = () => {
    if (interrupted) throw new Error(`stopped by ${interrupted}`);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const onSignal = (s: string) => {
    if (!interrupted) say(switched ? "the new place is in use already: finishing first" : "stopping: everything is put back first");
    interrupted ??= s;
  };
  for (const s of signals) process.on(s, onSignal);
  const deaf = () => {};
  for (const s of [process.stdout, process.stderr]) s.on("error", deaf);
  try {
    if (running) {
      fs.writeFileSync(drainFile(home), new Date().toISOString());
      say(`waiting for the worker (pid ${pid}) to finish its jobs (it takes no new ones)…`);
      const until = Date.now() + (o.waitMin ?? 60) * 60_000;
      while (!fs.existsSync(drainedFile(home))) {
        goOn();
        if (Date.now() > until) throw new Error(`the worker still had jobs after ${o.waitMin ?? 60} minutes; nothing moved (run again later, or --wait-min more)`);
        if (!alive(pid)) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      say(svc ? `stopping ${svc.name}` : `stopping the worker (pid ${pid})`);
      if (svc) await svc.stop();
      else process.kill(pid, "SIGTERM");
      const by = Date.now() + 120_000;
      while (alive(pid)) {
        if (Date.now() > by) throw new Error(`the worker (pid ${pid}) didn't stop within 2 minutes; nothing moved`);
        await new Promise((r) => setTimeout(r, 200));
      }
      stopped = true;
    }

    // Move each folder: all or nothing.
    const done: typeof parts = [];
    try {
      for (const p of parts) {
        goOn();
        fs.mkdirSync(path.dirname(p.dst), { recursive: true, mode: 0o700 });
        if (rename) fs.renameSync(p.src, p.dst);
        else {
          const had = fs.existsSync(p.dst);
          try {
            await copyChecked(p.src, p.dst, goOn);
          } catch (e) {
            // Half a copy would be in the way of the next try.
            if (!had && fs.existsSync(p.dst)) await removeTree(p.dst);
            throw e;
          }
        }
        done.push(p);
        say(`  ${p.rel}: ${mb(p.bytes)}`);
      }
      // The workspaces' links to their clones, in the new place (the originals are untouched when copying).
      repairWorktrees(to, say);
      if (process.platform !== "win32") for (const d of [to, path.join(to, "worker")]) if (fs.existsSync(d)) fs.chmodSync(d, 0o700);
      await new Promise((r) => setTimeout(r, 20)); // (a signal that came during the last step)
      goOn();
      // The switch: from here on the worker uses the new place.
      if (to === home) fs.rmSync(foldersFile(home), { force: true });
      else writeSecretJson(foldersFile(home), { work: to });
      switched = true;
    } catch (e) {
      for (const p of done.reverse()) {
        if (rename) fs.renameSync(p.dst, p.src);
        else await removeTree(p.dst);
      }
      if (rename) repairWorktrees(from, () => {});
      throw new Error(`moving failed, everything put back: ${(e as Error).message}`);
    }
    if (!rename)
      for (const p of parts)
        await removeTree(p.src).catch((e) => say(`couldn't delete the old ${p.src} (${String(e.message).split("\n")[0]}); it isn't used any more: delete it by hand`));
    say(`work folder is now ${to}${to === home ? " (the data folder)" : ` (recorded in ${foldersFile(home)})`}`);
  } finally {
    fs.rmSync(drainFile(home), { force: true });
    fs.rmSync(drainedFile(home), { force: true });
    if (stopped) {
      if (svc) say((await svc.start()) ? `started ${svc.name}` : `couldn't start ${svc.name}: start it by hand`);
      else say("start the worker again (it wasn't run by a service manager)");
    }
    for (const s of signals) process.off(s, onSignal);
  }
}

/**
 * Before moving, what the target disk is and how fast it measures, next to the current one, so a move to a slow
 * USB stick or a network share shows before it happens. A few seconds of I/O on each; a failure only says so.
 */
async function describeTarget(from: string, to: string, say: Say) {
  const { readHardware, measureDisk } = await import("./hardware.js");
  const { diskLine } = await import("@maison/shared");
  try {
    fs.mkdirSync(to, { recursive: true, mode: 0o700 });
    const scratch = path.join(os.tmpdir(), "maison-hw");
    const hw = await readHardware({ data: from, work: to, scratch });
    for (const d of hw.disks) {
      try {
        d.speed = await measureDisk(d.roles.includes("work") ? to : from, { scratch, sizeMB: 128 });
      } catch (e: any) {
        d.unmeasured = e.message;
      }
      say(`${d.roles.includes("work") ? "to:  " : "from:"} ${d.volume ?? d.path}: ${diskLine(d)}${d.model ? ` (${d.model})` : ""}`);
    }
  } catch (e: any) {
    say(`(couldn't tell the disks apart: ${e.message})`);
  }
}
