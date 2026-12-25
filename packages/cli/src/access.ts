// maison login (device flow), and the pieces setup-agent.ts uses for maison setup <agent>. No key passes
// through an agent: login saves the key the owner approved straight into cli.json, and setup points each agent at the
// stdio `maison mcp`, which reads it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { askToLogin, checkedPool, discoverCoordinator, pollLogin, writeSecretJson } from "@maison/shared";
import { MaisonError, clientConfig, cliFile, readCliConfig } from "./core.js";
import { inRelease, installedRoot } from "@maison/shared";

/** Ask the coordinator for a key: print the code and where to approve it, wait, save the key and the address. */
export async function login(o: { url?: string; name?: string; fingerprint?: string; say: (m: string) => void; sleep?: (ms: number) => Promise<void> }): Promise<{ file: string; scopes: string[] }> {
  let url = o.url ?? clientConfig().url;
  if (!url) {
    o.say("searching the network for the coordinator (mDNS, up to 5 s)...");
    url = await discoverCoordinator(5000);
  }
  if (!url) throw new MaisonError("no coordinator address: maison login --url URL");
  url = url.replace(/\/+$/, "");
  // Over https: the key seen now is the one kept (trust on first use), unless one was given or cli.json pins one.
  // Another address may be another pool, which has a key of its own.
  const saved = readCliConfig<{ url?: string; coordinatorPin?: string }>();
  const known = saved?.url ? saved : clientConfig();
  const host = (u?: string) => (u && URL.canParse(u) ? new URL(u).host : undefined);
  const pinned = o.fingerprint ?? (process.env.MAISON_FINGERPRINT || (!known.url || host(known.url) === host(url) ? known.coordinatorPin : undefined));
  const pool = await checkedPool(url, pinned);
  if (pool.pin && !pinned) o.say(`trusting the coordinator's key ${pool.pin} (first use; compare it with the dashboard's access page)`);
  const r = await askToLogin(pool, o.name ?? os.hostname().replace(/\.local$/, ""), !!pinned).catch((e: Error) => {
    throw new MaisonError(e.message);
  });
  o.say(`To approve this machine, open ${r.approveAt} (signed in as the owner) and approve it only if it shows the code ${r.code}. Waiting up to ${r.minutes} minutes...`);
  const sleep = o.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms)));
  const until = Date.now() + r.minutes * 60_000;
  while (Date.now() < until) {
    await sleep(3000);
    const p = await pollLogin(pool, r.id, r.secret);
    if (p.state === "approved" && p.key) {
      const file = cliFile();
      const { coordinatorPin: _pin, coordinatorCa: _ca, ...prev } = readCliConfig<Record<string, unknown>>() ?? {};
      // With the coordinator's key pin, this CLI uses https from now on (same host and port).
      writeSecretJson(file, { ...prev, url, token: p.key, ...p.trust });
      return { file, scopes: p.scopes ?? [] };
    }
    if (p.state === "denied") throw new MaisonError("login denied on the coordinator", 1);
    if (p.state === "unknown") throw new MaisonError("the login request is gone (expired, or the coordinator restarted): run maison login again", 1);
  }
  throw new MaisonError("nobody approved the login in time: run maison login again", 3);
}

/**
 * TOML text without the table `name` and its subtables ([name] and [name.*], each up to the next line that starts a
 * table at column 0). Everything else, comments included, stays as it was.
 */
export function withoutTomlTable(text: string, name: string): string {
  const esc = name.replace(/\./g, "\\.");
  const header = new RegExp(`^\\[\\s*${esc}(\\.[^\\]]+)?\\s*\\]\\s*(#.*)?$`);
  const out: string[] = [];
  let skipping = false;
  let pending: string[] = []; // comments at the end of a removed table belong to the table after it
  for (const line of text.split("\n")) {
    if (/^\[/.test(line)) {
      const was = skipping;
      skipping = header.test(line);
      if (was && !skipping) out.push(...pending);
      pending = [];
    } else if (skipping) {
      if (/^\s*(#.*)?$/.test(line)) pending.push(line);
      else pending = [];
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

export const AGENTS = ["claude", "codex", "copilot", "grok", "antigravity", "qwen", "kimi", "opencode"] as const;
type Agent = (typeof AGENTS)[number];

/** The command an agent runs for Maison's MCP server: this checkout's bin/maison, with the argument mcp. */
export function maisonCommand(): string {
  // A release: its bin/maison launcher (bin/maison.cmd on Windows); a checkout: its own.
  if (inRelease()) return path.join(installedRoot()!, "bin", process.platform === "win32" ? "maison.cmd" : "maison");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  return path.join(root, "bin", process.platform === "win32" ? "maison.cmd" : "maison");
}

