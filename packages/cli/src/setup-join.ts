// What joining a pool saves on this machine: the worker's own key, and a key that lets this user send jobs. The
// asking itself, and the code both sides show, are in packages/shared/src/pairing.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_SCHEMA_VERSION, loadConfigFile, poolRequest, readJsonFile, writeSecretJson, type PairingAnswer, type PoolAddress } from "@maison/shared";
import { cliDir } from "./core.js";
import type { Io } from "./setup.js";

/** A pool that answered: `url` is the address to keep, `base` the one that works right now. */
export interface FoundPool extends PoolAddress {
  url: string;
}

const configFile = (data: string) => path.join(data, "config", "worker.json");
/** This machine's own settings after it left a pool, for the next one it joins. */
const leftFile = (data: string) => path.join(data, "config", "worker.left.json");
export const workerFile = (data: string) => (loadConfigFile(configFile(data), "worker").data ?? loadConfigFile(leftFile(data), "worker").data ?? {}) as Record<string, any>;

/** The name this machine gets in the pool, unless it has one already. */
export const machineName = (data: string): string => workerFile(data).workerId ?? os.hostname().replace(/\.local$/, "").toLowerCase();

export const askerOf = (name: string) => ({ workerId: name, hostname: os.hostname(), os: `${process.platform} ${os.release()} ${process.arch}` });

/** worker.json for a machine that joins `pool`, with what it already says about its jobs kept. */
export function workerSettings(was: Record<string, any>, name: string, url: string): Record<string, any> {
  return {
    ...was,
    schemaVersion: CONFIG_SCHEMA_VERSION.worker,
    coordinatorUrl: url,
    workerId: name,
    labels: was.labels ?? [],
    maxConcurrentJobs: was.maxConcurrentJobs ?? Math.max(1, Math.floor(os.cpus().length / 4)),
    minDiskFreeMB: was.minDiskFreeMB ?? 2048,
    keepFailedJobDirs: was.keepFailedJobDirs ?? false,
  };
}
export function saveWorker(data: string, settings: Record<string, any>): void {
  writeSecretJson(configFile(data), settings);
  fs.rmSync(leftFile(data), { force: true });
}

/** This machine left its pool: its key and the pool's certificate go, and what it says about its jobs is kept. */
export function forgetPool(data: string): void {
  const { coordinatorUrl: _u, enrollmentToken: _t, pairingSecret: _s, pairingNonce: _n, coordinatorPin: _p, coordinatorCa: _c, ...own } = workerFile(data);
  writeSecretJson(leftFile(data), own);
  for (const f of [configFile(data), path.join(data, "config", "coordinator-ca.pem")]) fs.rmSync(f, { force: true });
}

/** The owner said yes: keep the worker's key with the pool's certificate. */
export function saveJoined(data: string, pool: FoundPool, name: string, answer: PairingAnswer): void {
  const settings = workerSettings(workerFile(data), name, pool.url);
  delete settings.pairingSecret;
  delete settings.pairingNonce;
  delete settings.coordinatorPin;
  delete settings.coordinatorCa;
  if (answer.trust) {
    Object.assign(settings, answer.trust);
    fs.writeFileSync(path.join(data, "config", "coordinator-ca.pem"), answer.trust.coordinatorCa);
  }
  saveWorker(data, { ...settings, enrollmentToken: answer.key });
}

/** This user's own settings; undefined where setup must leave them alone. */
export const cliFileOf = (io: Io) => (io.cliHome ? path.join(cliDir(io.env, io.cliHome, io.probe.platform), "cli.json") : undefined);

/** This user's own key for a pool, from an earlier `maison login` or an earlier setup. */
export function userKey(io: Io): { url: string; token: string; coordinatorPin?: string; coordinatorCa?: string } | undefined {
  const file = cliFileOf(io);
  const c = file ? readJsonFile<Record<string, any>>(file) : undefined;
  return typeof c?.token === "string" && typeof c.url === "string" ? (c as ReturnType<typeof userKey>) : undefined;
}

/** Keep the key that lets this user send jobs, where `maison login` keeps it. Another pool's stays beside it. */
export function saveUserKey(io: Io, pool: FoundPool, key: string): void {
  const file = cliFileOf(io);
  if (!file) return;
  const was = readJsonFile<Record<string, unknown>>(file) ?? {};
  if (was.token) writeSecretJson(`${file}.bak`, was);
  const { coordinatorPin: _p, coordinatorCa: _c, ...rest } = was;
  writeSecretJson(file, { ...rest, url: pool.url, token: key, ...(pool.pin ? { coordinatorPin: pool.pin, coordinatorCa: pool.ca } : {}) });
}

/** Take back what saveUserKey and setup kept for the pool at `url`, or with the certificate `pin` (maison login may have found it under another address), and the data folder `data`; another pool's key stays. */
export function forgetUser(io: Io, data: string, url?: string, pin?: string): boolean {
  const file = cliFileOf(io);
  const was = file ? readJsonFile<Record<string, unknown>>(file) : undefined;
  if (!file || !was) return false;
  const { data: kept, ...rest } = was;
  const mine = (!!url && was.url === url) || (!!pin && was.coordinatorPin === pin);
  if (!mine && kept !== data) return false;
  const { url: _u, token: _t, coordinatorPin: _p, coordinatorCa: _c, ...others } = rest;
  const left = mine ? others : rest;
  if (Object.keys(left).length) writeSecretJson(file, left);
  else fs.rmSync(file, { force: true });
  return mine;
}

/** One request to the pool as this user. */
export async function asUser(pool: PoolAddress, key: string, method: "GET" | "POST", p: string): Promise<any> {
  const r = await poolRequest(pool, method, p, { key, body: method === "POST" ? {} : undefined, timeoutMs: 5000 });
  if (r.status !== 200 && r.status !== 201) throw new Error(`the pool answered ${r.status}`);
  return r.body;
}

/** The addresses that something a person typed may mean: a name, a name.local, an address, with or without a port. */
export function addressesFor(typed: string): string[] {
  const t = typed.trim().replace(/^["']|["']$/g, "");
  if (!t || /\s/.test(t)) return [];
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(t) ? t : `https://${/^[0-9a-f:]+:[0-9a-f:]*$/i.test(t) && t.split(":").length > 2 ? `[${t}]` : t}`);
  } catch {
    return [];
  }
  // A URL leaves out its scheme's usual port, so ask the text: Maison's own port when it names none.
  const port = u.port || (/:(80|443)(\/|$)/.exec(t.replace(/^https?:\/\//i, ""))?.[1] ?? "7878");
  const at = (host: string) => `${u.protocol}//${host}:${port}`;
  return /^[a-z0-9-]+$/i.test(u.hostname) && u.hostname !== "localhost" ? [at(`${u.hostname}.local`), at(u.hostname)] : [at(u.hostname)];
}
