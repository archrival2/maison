// Administrator rights on Windows. Adding a task that starts with the PC needs them, and Windows gives them only to a program as it starts,
// after asking the person. So setup itself runs as the person, and starts one helper with those rights: this program
// again, as `maison setup as-administrator`. The helper runs the commands setup sends it over a named pipe, and ends
// with setup. The person is asked once, however many tasks there are.
//
// One of the commands may come with a password. So each side first shows the other a secret that only they have: the helper gets
// it as it starts, and the pipe's name is new each time.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { Run, RunResult } from "./setup-prereqs.js";

export interface Administrator {
  run: (cmd: string, args: string[], o?: { input?: string }) => Promise<RunResult>;
  close: () => void;
}
/** The person said no to a question of the system's, so setup stopped. */
export class Declined extends Error {}
/** An answer for the person, in a sentence, shown beside what they chose or typed. */
export class Refusal extends Error {}
/** The files were moved, and the service that uses them is still stopped. */
export class NotStarted extends Error {}
/** Starts the helper with `args`. Resolves once it has started, or to false when the person said no. */
export type StartAsAdministrator = (args: string[]) => Promise<boolean>;

const proof = (secret: string, side: "setup" | "helper") => crypto.createHmac("sha256", secret).update(side).digest("base64url");
const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Whether this program has administrator rights already, as over SSH: Windows' labels for them, in every language. */
export const isAdministrator = (run: Run): boolean => /S-1-16-(12288|16384)\b/.test(run("whoami.exe", ["/groups"]).stdout);

/** This program again, through Windows' own question. The words for the arguments come in the environment, not the script. */
export const startAsAdministrator: StartAsAdministrator = (args) =>
  new Promise((resolve) => {
    const script = "$ErrorActionPreference = 'Stop'; try { Start-Process -Verb RunAs -WindowStyle Hidden -FilePath $env:MAISON_NODE -ArgumentList $env:MAISON_ARGS } catch { exit 5 }";
    const words = [process.argv[1]!, "setup", ...args].map((w) => `"${w.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`).join(" ");
    const p = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true, env: { ...process.env, MAISON_NODE: process.execPath, MAISON_ARGS: words } });
    p.on("error", () => resolve(false));
    p.on("close", (code) => resolve(code === 0));
  });

/** A helper with administrator rights, or undefined when the person said no. */
export async function askAdministrator(start: StartAsAdministrator = startAsAdministrator, waitMs = 30_000): Promise<Administrator | undefined> {
  const name = `maison-setup-${crypto.randomBytes(12).toString("hex")}`;
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
  const secret = crypto.randomBytes(32).toString("base64url");
  const server = net.createServer();
  let found!: (s: { socket: net.Socket; lines: AsyncIterator<string> }) => void;
  const helper = new Promise<{ socket: net.Socket; lines: AsyncIterator<string> }>((r) => (found = r));
  server.on("connection", async (socket) => {
    socket.on("error", () => {});
    const lines = readline.createInterface({ input: socket })[Symbol.asyncIterator]();
    const hello = await lines.next();
    if (hello.done || !same(hello.value, proof(secret, "helper"))) return void socket.destroy();
    socket.write(`${proof(secret, "setup")}\n`);
    found({ socket, lines });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipe, resolve);
  });
  let timer: NodeJS.Timeout | undefined;
  const late = async () => {
    if (!(await start(["as-administrator", pipe, secret]))) return undefined;
    return new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), waitMs)));
  };
  const h = await Promise.race([helper, late()]);
  clearTimeout(timer);
  server.close();
  if (!h) return undefined;
  return {
    run: async (cmd, args, o) => {
      const gone: RunResult = { status: null, stdout: "", stderr: "", error: new Error("the part of setup with administrator rights stopped") };
      if (!h.socket.writable) return gone;
      h.socket.write(`${JSON.stringify({ argv: [cmd, ...args], input: o?.input })}\n`);
      const a = await h.lines.next();
      if (a.done) return gone;
      const r = JSON.parse(a.value) as { status: number | null; stdout: string; stderr: string; error?: string };
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, ...(r.error ? { error: new Error(r.error) } : {}) };
    },
    close: () => h.socket.end(),
  };
}

/** The helper's side: runs what setup sends, one command after another, until setup hangs up. */
export async function asAdministrator(pipe: string, secret: string, run: Run): Promise<number> {
  const socket = net.connect(pipe);
  socket.on("error", () => {});
  const lines = readline.createInterface({ input: socket })[Symbol.asyncIterator]();
  socket.write(`${proof(secret, "helper")}\n`);
  const hello = await lines.next();
  if (hello.done || !same(hello.value, proof(secret, "setup"))) return socket.destroy(), 1;
  for (let l = await lines.next(); !l.done; l = await lines.next()) {
    const { argv: [cmd, ...args], input } = JSON.parse(l.value) as { argv: string[]; input?: string };
    const r = run(cmd!, args, input === undefined ? undefined : { input });
    socket.write(`${JSON.stringify({ status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error?.message })}\n`);
  }
  socket.destroy();
  return 0;
}
