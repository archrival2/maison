// Telling this user's browsers to trust the pool's certificate, so that they open the dashboard without a warning. It is
// this user's own list of trusted certificates each time, so nothing here needs an administrator:
//  - macOS: the login keychain, for websites only. The Mac asks for the user's password (or Touch ID) itself.
//  - Windows: the user's Trusted Root store. Windows asks with a window of its own.
//  - Linux: Chrome's and Firefox's own databases, with certutil from NSS. Nothing is asked.
// The certificate can only vouch for the pool's own names (vouchesOnlyForPool): any other is refused here.
// What was added is kept in <data>/config/browser-trust.json, so that uninstalling can take it out again.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { loadConfigFile, permittedNames, spkiPin, vouchesOnlyForPool } from "@maison/shared";

export interface TrustIo {
  platform: NodeJS.Platform;
  home: string;
  which: (name: string) => string | undefined;
  /** Runs a program without the terminal; `out` is both of its outputs. Tests pass a stand-in. */
  exec: (cmd: string, args: string[], timeoutMs: number) => Promise<{ status: number | null; out: string }>;
}
export type TrustResult = "trusted" | "cancelled" | "no-certutil" | "failed";

/** A person reads the system's question, finds the password and types it. */
const ASK_MS = 3 * 60_000;
const RUN_MS = 15_000;

export const execQuietly: TrustIo["exec"] = (cmd, args, timeoutMs) =>
  new Promise((resolve) => {
    let out = "";
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: timeoutMs });
    for (const s of [p.stdout, p.stderr]) s.on("data", (d: Buffer) => (out = (out + d.toString()).slice(-20_000)));
    p.on("error", (e) => resolve({ status: null, out: e.message }));
    p.on("close", (status) => resolve({ status, out }));
  });

export const trustIo = (o: { platform: NodeJS.Platform; which: TrustIo["which"]; home?: string }): TrustIo => ({ platform: o.platform, which: o.which, home: o.home ?? os.homedir(), exec: execQuietly });

const recordFile = (data: string) => path.join(data, "config", "browser-trust.json");
/** The certificates added for this data folder, oldest first. */
function added(data: string): string[] {
  try {
    const { certificates } = JSON.parse(fs.readFileSync(recordFile(data), "utf8")) as { certificates?: unknown };
    return Array.isArray(certificates) ? certificates.filter((c) => typeof c === "string") : [];
  } catch {
    return [];
  }
}
const record = (data: string, certificates: string[]) => (certificates.length ? fs.writeFileSync(recordFile(data), JSON.stringify({ certificates }, null, 2) + "\n") : fs.rmSync(recordFile(data), { force: true }));

/** The certificate of the pool this machine runs or belongs to, when it is one that browsers may be told to trust. */
export function poolCa(data: string): string | undefined {
  const cfg = (role: "coordinator" | "worker") => (loadConfigFile(path.join(data, "config", `${role}.json`), role).data ?? undefined) as Record<string, any> | undefined;
  const co = cfg("coordinator");
  const file = path.join(data, "config", "tls", "ca.crt");
  const [ca, url] = co ? [co.tls === "auto" && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined, co.publicUrl] : [cfg("worker")?.coordinatorCa, cfg("worker")?.coordinatorUrl];
  try {
    return typeof ca === "string" && vouchesOnlyForPool(ca, String(url)) ? ca : undefined;
  } catch {
    return undefined;
  }
}

const sha1 = (ca: string) => new crypto.X509Certificate(ca).fingerprint.replaceAll(":", "");
const nameOf = (ca: string) => /CN=(.*)/.exec(new crypto.X509Certificate(ca).subject)?.[1] ?? "Maison pool";
/** The name of a certificate that was added for this data folder, as the system's own list shows it. */
export const trustedFor = (data: string): string | undefined => added(data).map(nameOf).at(-1);
const windowsCertutil = () => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "certutil.exe");

const subfolders = (dir: string) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
};
/**
 * Linux: the certificate databases of this user's browsers. Chrome uses ~/.pki when it is there, else the one under
 * ~/.local/share. With neither, ~/.pki is named, to be made for Chrome's first start; beside the newer one it must not
 * be made, or Chrome would leave that one and what the user keeps in it.
 */
export function browserDatabases(home: string): string[] {
  const has = (d: string) => fs.existsSync(path.join(d, "cert9.db"));
  const chrome = [".pki/nssdb", ".local/share/pki/nssdb", "snap/chromium/current/.pki/nssdb", "snap/chromium/current/.local/share/pki/nssdb", ...["com.google.Chrome", "org.chromium.Chromium", "com.microsoft.Edge", "com.brave.Browser"].map((a) => `.var/app/${a}/.pki/nssdb`)].map((d) => path.join(home, d));
  const firefox = [".mozilla/firefox", ".config/mozilla/firefox", "snap/firefox/common/.mozilla/firefox", ".var/app/org.mozilla.firefox/.mozilla/firefox", ".var/app/org.mozilla.firefox/config/mozilla/firefox"].flatMap((d) => subfolders(path.join(home, d)));
  return [...(has(chrome[0]!) || !has(chrome[1]!) ? [chrome[0]!] : []), ...[...chrome.slice(1), ...firefox].filter(has)];
}

/** `f` with the certificate in a file, for a program that wants one. */
async function withFile<T>(ca: string, f: (file: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maison-ca-"));
  try {
    const file = path.join(dir, "maison-pool.crt");
    fs.writeFileSync(file, ca);
    return await f(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether this system's list still has the certificate (a person may have taken it out). */
async function present(io: TrustIo, ca: string): Promise<boolean> {
  if (io.platform === "darwin") return (await io.exec("/usr/bin/security", ["dump-trust-settings"], RUN_MS)).out.includes(nameOf(ca));
  if (io.platform === "win32") return (await io.exec(windowsCertutil(), ["-user", "-store", "Root", sha1(ca)], RUN_MS)).status === 0;
  const certutil = io.which("certutil");
  // Without certutil nothing can be asked; what was added is still there.
  if (!certutil) return true;
  for (const db of browserDatabases(io.home)) if ((await io.exec(certutil, ["-L", "-d", `sql:${db}`, "-n", nameOf(ca)], RUN_MS)).status === 0) return true;
  return false;
}

/** Whether this user's browsers trust the pool's certificate `ca`, as far as Maison added it. */
export async function browsersTrust(io: TrustIo, data: string, ca: string): Promise<boolean> {
  const names = permittedNames(ca)?.dns ?? [];
  // One from before the pool got another address will do: same key, same names.
  const good = added(data).findLast((c) => spkiPin(c) === spkiPin(ca) && names.every((n) => permittedNames(c)?.dns.includes(n)));
  return !!good && (await present(io, good));
}

/** Adds the certificate to this user's browsers. The system may ask the person first; `note` gets what went wrong. */
export async function trustInBrowsers(io: TrustIo, data: string, ca: string, note: (s: string) => void): Promise<TrustResult> {
  const done = (r: { status: number | null; out: string }, cancelled: RegExp): TrustResult => {
    if (r.status === 0) return record(data, [...added(data).filter((c) => c !== ca), ca]), "trusted";
    note(`adding the pool's certificate to this user's trusted ones: ${r.out.trim() || `exit code ${r.status}`}`);
    // Ended by the time limit: nobody answered.
    return r.status === null || cancelled.test(r.out) ? "cancelled" : "failed";
  };
  if (io.platform === "darwin") {
    const keychain = path.join(io.home, "Library", "Keychains", "login.keychain-db");
    return withFile(ca, async (file) => done(await io.exec("/usr/bin/security", ["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-k", keychain, file], ASK_MS), /cancell?ed/i));
  }
  // 0x800704c7: "the operation was canceled by the user", in whatever language Windows says it.
  if (io.platform === "win32") return withFile(ca, async (file) => done(await io.exec(windowsCertutil(), ["-user", "-addstore", "Root", file], ASK_MS), /800704c7/i));
  const certutil = io.which("certutil");
  if (!certutil) return "no-certutil";
  return withFile(ca, async (file) => {
    let last = { status: 1 as number | null, out: "no browser database found" };
    let one = false;
    for (const db of browserDatabases(io.home)) {
      if (!fs.existsSync(path.join(db, "cert9.db"))) {
        fs.mkdirSync(db, { recursive: true, mode: 0o700 });
        await io.exec(certutil, ["-N", "-d", `sql:${db}`, "--empty-password"], RUN_MS);
      }
      last = await io.exec(certutil, ["-A", "-d", `sql:${db}`, "-n", nameOf(ca), "-t", "C,,", "-i", file], RUN_MS);
      if (last.status === 0) one = true;
      else note(`${db}: ${last.out.trim()}`);
    }
    const r = done(one ? { status: 0, out: "" } : last, /(?!)/);
    return r === "trusted" ? r : "failed";
  });
}

/** Takes out what was added for this data folder. False when some of it is still there. */
export async function untrustInBrowsers(io: TrustIo, data: string, note: (s: string) => void): Promise<boolean> {
  const left: string[] = [];
  for (const ca of added(data)) {
    const certutil = io.which("certutil");
    if (io.platform === "darwin") await io.exec("/usr/bin/security", ["delete-certificate", "-Z", sha1(ca), "-t"], ASK_MS).then((r) => r.status !== 0 && note(r.out.trim()));
    else if (io.platform === "win32") await io.exec(windowsCertutil(), ["-user", "-delstore", "Root", sha1(ca)], ASK_MS).then((r) => r.status !== 0 && note(r.out.trim()));
    else if (certutil) for (const db of browserDatabases(io.home)) await io.exec(certutil, ["-D", "-d", `sql:${db}`, "-n", nameOf(ca)], RUN_MS);
    if ((!certutil && io.platform === "linux") || (await present(io, ca))) left.push(ca);
  }
  record(data, left);
  return !left.length;
}
