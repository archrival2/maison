import type { ChildProcess } from "node:child_process";

/**
 * Stop a child process, only if it really started and is still running. A child whose spawn failed (its program
 * is missing) has no pid until Node reports the error, and kill() in that moment signals pid 0: this process's whole
 * process group. That once took down a Maison job (the test suite) from a CPU meter whose typeperf was missing.
 */
export function stopChild(p: ChildProcess | undefined, signal?: NodeJS.Signals): boolean {
  if (!p || p.pid === undefined || p.exitCode !== null || p.signalCode !== null) return false;
  return p.kill(signal);
}
