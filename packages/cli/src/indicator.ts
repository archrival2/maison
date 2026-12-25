// maison indicator: the desktop indicator of this machine. The indicators are native programs (a GNOME Shell
// extension, a macOS menu-bar app, a Windows tray app) that can't run the CLI's discovery, so they are given what the
// CLI uses: the coordinator's address (as configured or found by mDNS), its key, the pinned certificate, this machine's
// name and its worker, in connection.json in the indicator's folder, readable by this user only. `on` and `off` are
// setup-indicator.ts, which `maison setup` uses too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { configDir, indicatorHome, localWorkerId, writeSecretJson } from "@maison/shared";
import { api, chosenData, clientConfig, coordinatorUrl, MaisonError } from "./core.js";
import { which } from "./setup-prereqs.js";
import { indicatorFollow, indicatorHere, indicatorIo, indicatorOff, indicatorOn } from "./setup-indicator.js";

export const connectionFile = () => path.join(indicatorHome(), "connection.json");

/** The settings file of this machine's worker: in the default data folder, or the one setup was given. */
const workerConfigFile = () => process.env.MAISON_WORKER_CONFIG ?? [configDir(), ...(chosenData() ? [path.join(chosenData()!, "config")] : [])].map((d) => path.join(d, "worker.json")).find((f) => fs.existsSync(f)) ?? path.join(configDir(), "worker.json");

/** Writes connection.json with the CLI's own connection. */
export async function connectIndicator(): Promise<{ url: string; host: string; machine: string }> {
  const cfg = clientConfig();
  const url = await coordinatorUrl();
  const host = os.hostname().toLowerCase().replace(/\.local$/, "").replace(/[^a-z0-9.-]/g, "-").slice(0, 63);
  const machine = localWorkerId(workerConfigFile()) ?? host;
  writeSecretJson(connectionFile(), {
    url,
    ...(cfg.token ? { key: cfg.token } : {}),
    ...(cfg.coordinatorPin ? { coordinatorPin: cfg.coordinatorPin } : {}),
    ...(cfg.coordinatorCa ? { coordinatorCa: cfg.coordinatorCa } : {}),
    host,
    machine,
    writtenAt: new Date().toISOString(),
  });
  return { url, host, machine };
}

export async function indicatorCommand(sub: string | undefined): Promise<void> {
  if (sub === "show") {
    const f = connectionFile();
    if (!fs.existsSync(f)) return void console.log("The indicator is off. To turn it on, run: maison indicator on");
    const c = JSON.parse(fs.readFileSync(f, "utf8"));
    return void console.log(`${f}\n  coordinator ${c.url}${c.key ? ", with a key" : ", no key (the coordinator runs without keys)"}\n  this machine: ${c.host}${c.machine ? `, its worker ${c.machine}` : ", no worker"}`);
  }
  const io = () => indicatorIo({ platform: process.platform, which });
  // Not in the help: Maison's services run it as they start (packages/shared/src/updater.ts).
  if (sub === "follow") return void ((await indicatorFollow(io())) && console.log(`${new Date().toISOString()} the indicator is this version's now`));
  // Nor is this: GNOME's indicator opens a sign-in link with it, which comes over its input.
  if (sub === "open") {
    const url = fs.readFileSync(0, "utf8").trim();
    if (!/^https?:\/\//.test(url)) throw new MaisonError("no address on the input", 2);
    const { browserOpener } = await import("./setup.js");
    const open = browserOpener({ platform: process.platform, which }, process.env);
    if (!open) throw new MaisonError("there is no browser to open here", 2);
    return void (await open(url));
  }
  if (sub === "off") return void console.log((await indicatorOff(io())) ? "The indicator is off." : "The indicator wasn't on.");
  if (sub !== "on" && sub !== "setup") throw new MaisonError("usage: maison indicator on | off | show | setup", 2);
  let wrote: Awaited<ReturnType<typeof connectIndicator>> | undefined;
  const connect = async () => (wrote = await connectIndicator());
  if (sub === "on") {
    const here = await indicatorHere(io());
    if (here?.install && process.stdin.isTTY) {
      console.log(`The indicator needs the .NET 10 Desktop Runtime. Installing it with ${here.install.slice(0, 4).join(" ")}`);
      spawnSync(here.install[0]!, here.install.slice(1), { stdio: "inherit" });
    }
    const next = await indicatorOn(io(), connect).catch((e) => {
      throw e instanceof MaisonError ? e : new MaisonError((e as Error).message, 2);
    });
    console.log(`The indicator is on.${next ? ` ${next}` : ` Look for it in ${here!.where}.`}`);
  } else await connect();
  const { url, host, machine } = wrote!;
  if (sub === "setup") console.log(`wrote ${connectionFile()} (this user only): coordinator ${url}, this machine ${host}${machine !== host ? ` (worker ${machine})` : ""}`);
  // The key must at least read; cancel needs submit (said, not refused: a read-only indicator still shows the pool).
  const who = await api<{ name: string; scopes: string[] }>("GET", "/api/whoami").catch(() => undefined);
  if (who && clientConfig().token && !who.scopes.some((s) => s === "owner" || s === "submit")) console.log(`note: this key (${who.name}) can't cancel jobs or change the worker's mode; the indicator will only show the pool`);
}
