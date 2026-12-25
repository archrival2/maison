// Opening an address in this machine's browser without showing it to the computer's other users. Linux and macOS show
// every user what other users' programs were started with, and these addresses hold a secret: whoever is first there
// runs setup, or signs in to the dashboard. (Windows shows a program's arguments only to its own user.)
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";

/** Linux: which user has the other end of a connection to this machine's own `port`; undefined when it isn't listed. */
export function userOf(clientPort: number, port: number, table = () => ["tcp", "tcp6"].map((f) => `/proc/net/${f}`).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, "utf8")).join("")): number | undefined {
  const at = (p: number) => `0100007F:${p.toString(16).toUpperCase().padStart(4, "0")}`;
  const m = new RegExp(`${at(clientPort)} \\w*${at(port)} \\S+ \\S+ \\S+ \\S+ +(\\d+) `).exec(table());
  return m ? Number(m[1]) : undefined;
}

/**
 * Whether that is this user, the one who started this with sudo, or root, as WSL's relay from a browser on Windows is.
 * (WSL's other network mode doesn't say who it is.)
 */
function mine(req: http.IncomingMessage): boolean {
  // Another address of this machine can have the same port, and isn't the connection that is looked up.
  if (req.socket.remoteAddress !== "127.0.0.1") return false;
  try {
    const user = userOf(req.socket.remotePort!, req.socket.localPort!);
    if (user !== undefined) return user === 0 || user === process.getuid!() || String(user) === process.env.SUDO_UID;
    return /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

const start = (argv: string[], input?: string) =>
  new Promise<number | null>((done) => {
    const c = spawn(argv[0]!, argv.slice(1), { stdio: [input === undefined ? "ignore" : "pipe", "ignore", "ignore"], detached: true, windowsHide: true });
    c.on("error", () => done(null)); // the address is in the terminal too
    c.on("exit", done);
    c.stdin?.on("error", () => {});
    c.stdin?.end(input);
    if (input === undefined) c.unref(); // some stay for as long as the browser does
  });

/**
 * Linux: the browser is given an address of a small server here, which sends it on to the real one, and only this
 * user's browser. Resolves once it did, or after `waitMs`.
 */
export async function openForMe(opener: string, url: string, waitMs = 60_000, isMine = mine): Promise<void> {
  const path = `/${crypto.randomBytes(12).toString("base64url")}`;
  let sent!: () => void;
  const done = new Promise<void>((r) => (sent = r));
  let at = "";
  const server = http.createServer((req, res) => {
    const ok = req.url === path && req.headers.host === at && isMine(req);
    res.writeHead(ok ? 302 : 403, { ...(ok ? { location: url } : { "content-type": "text/plain" }), "cache-control": "no-store", "referrer-policy": "no-referrer", connection: "close" });
    res.end(ok ? undefined : "This address works only in the browser of the user who started Maison. In a terminal, run maison dashboard link to sign in, or maison setup --terminal to set up.\n");
    if (ok) res.on("close", sent);
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  at = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const t = setTimeout(sent, waitMs);
  void start([opener, `http://${at}${path}`]).then((code) => code !== 0 && sent());
  await done;
  clearTimeout(t);
  server.close();
  server.closeAllConnections(); // a browser's spare ones
}

/** macOS: AppleScript reads the address from its input. `open` would have it as an argument. */
export async function openOnMac(url: string, run = start): Promise<void> {
  if ((await run(["/usr/bin/osascript", "-"], `open location ${JSON.stringify(url)}\n`)) !== 0) void run(["/usr/bin/open", url]);
}

export const openOnWindows = (url: string) => void start(["rundll32.exe", "url.dll,FileProtocolHandler", url]);
