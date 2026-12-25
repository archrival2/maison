// Reinstall bug 2: after `maison setup` with a data folder that isn't the default, the CLI on that machine
// finds its own coordinator (or its worker's) with no MAISON_HOME and no login; discovery of a TLS-only coordinator
// gives its https address; and an http address refused for HTTPS says what to run.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDir, rmQuiet, startCoordinator, runCli } from "../helpers.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";
import { firstReachable } from "../../packages/shared/dist/index.js";
import { setupCommand } from "../../packages/cli/dist/setup.js";
import { httpError } from "../../packages/cli/dist/core.js";

/** A home with nothing of Maison's, as a new user's: only what `home` and `env` make it. */
function newHome(base) {
  const home = path.join(base, "user");
  fs.mkdirSync(home, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), XDG_CONFIG_HOME: "", XDG_DATA_HOME: "", MAISON_URL: "", MAISON_TOKEN: "", MAISON_TOKEN_FILE: "" };
  return { home, env };
}

/** `maison setup folders` with a data folder of its own, as the wizard's folder step records it. */
async function setupFolders(home, data, role) {
  const said = [];
  const io = { say: (s) => said.push(s), out: () => {}, probe: { platform: process.platform, run: () => ({ status: 0, stdout: "", stderr: "" }), which: () => undefined }, run: () => ({ status: 0, stdout: "", stderr: "" }), env: {}, cliHome: home };
  const rc = await setupCommand(["folders", "--role", role, "--data", data, ...(role === "coordinator" ? [] : ["--work", data]), "--yes"], io);
  assert.equal(rc, 0, said.join("\n"));
}

const cliJson = (home) => (process.platform === "win32" ? path.join(home, "AppData", "Roaming", "maison", "cli.json") : path.join(home, ".config", "maison", "cli.json"));

test("setup with another data folder: the CLI on that machine uses its coordinator's config, no MAISON_HOME, no login", async (t) => {
  const base = tmpDir("setup-data-co-");
  const co = await startCoordinator({ cfg: { requireAuth: true, clientToken: "owner-key-8s4" } });
  t.after(async () => (await co.close(), rmQuiet(base)));
  const { home, env } = newHome(base);
  const data = path.join(base, "External", "maison-data");
  await setupFolders(home, data, "coordinator");
  assert.equal(JSON.parse(fs.readFileSync(cliJson(home), "utf8")).data, data, "setup keeps the chosen folder for the CLI");
  // What the coordinator's own setup leaves in its data folder: its config, with the owner's key.
  fs.writeFileSync(path.join(data, "config", "coordinator.json"), JSON.stringify({ port: co.port, clientToken: "owner-key-8s4" }));
  const r = await runCli(["whoami", "--json"], { home: null, env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.err, /searching the network/, "no mDNS search on the coordinator's own machine");
  assert.match(r.out, /owner/);
  // `maison config --url` keeps the folder.
  const c = await runCli(["config", "--url", co.url], { home: null, env });
  assert.equal(c.code, 0, c.out + c.err);
  assert.equal(JSON.parse(fs.readFileSync(cliJson(home), "utf8")).data, data);
});

test("a worker-only machine with another data folder: the CLI finds its worker's coordinator", async (t) => {
  const base = tmpDir("setup-data-w-");
  const co = await startCoordinator();
  t.after(async () => (await co.close(), rmQuiet(base)));
  const { home, env } = newHome(base);
  const data = path.join(base, "maison-data");
  await setupFolders(home, data, "worker");
  fs.writeFileSync(path.join(data, "config", "worker.json"), JSON.stringify({ workerId: "w-8s4", coordinatorUrl: co.url, enrollmentToken: "worker-scope-only" }));
  const r = await runCli(["workers", "--json"], { home: null, env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.err, /searching the network/);
});

test("discovery of a TLS-only coordinator gives its https address; a plain one keeps http", async (t) => {
  const base = tmpDir("setup-data-tls-");
  const tls = ensureTls(path.join(base, "tls"), "https://127.0.0.1");
  const secure = await startCoordinator({ tls, cfg: { publicUrl: "https://127.0.0.1", requireAuth: true } });
  const plain = await startCoordinator({ cfg: { requireAuth: true } });
  t.after(async () => (await secure.close(), await plain.close(), rmQuiet(base)));
  const http = `http://127.0.0.1:${secure.port}`;
  assert.deepEqual(await (await fetch(`${http}/healthz`)).json(), { ok: true, https: true });
  assert.equal(await firstReachable([http]), `https://127.0.0.1:${secure.port}`);
  assert.equal(await firstReachable([plain.url]), plain.url);
  assert.deepEqual(await (await fetch(`${plain.url}/healthz`)).json(), { ok: true });
});

test("an http address refused for HTTPS says what to run", () => {
  const e = httpError("POST /api/join-codes", 400, "this coordinator only accepts HTTPS: use https://192.0.2.7:7878");
  assert.equal(e.message, "this coordinator only accepts HTTPS. To use https://192.0.2.7:7878, run maison config --url https://192.0.2.7:7878, or pass it in MAISON_URL.");
});
