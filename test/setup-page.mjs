// What the tests of setup in the browser share: a stand-in for the machine, the page's side of the conversation, and
// a systemctl that runs the real programs from a temporary folder, so nothing is registered on this machine.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, waitFor } from "./helpers.mjs";
import { defaultIo } from "../packages/cli/dist/setup.js";

export const none = () => ({ status: 0, stdout: "", stderr: "" });

/** An Io for the page's server: `opened` is the address it would open in the browser. */
export function stubIo(o = {}) {
  const said = [];
  const opened = [];
  const run = o.run ?? none;
  const io = { say: (s) => said.push(s), out: () => {}, run, probe: { platform: o.platform ?? "linux", run, which: (n) => o.which?.[n], execPath: process.execPath, nodeVersion: process.versions.node, osRelease: () => "" }, env: {}, home: o.home, program: defaultIo().program, browser: (u) => opened.push(u), ...o.io };
  return { io, said, opened };
}

/** The page's side: enters with the opened address's secret, then calls with the key it got. */
export async function enter(url) {
  const u = new URL(url);
  const post = (p, body, headers = {}) => fetch(`${u.origin}${p}`, { method: "POST", headers: { "content-type": "application/json", origin: u.origin, ...headers }, body: JSON.stringify(body) });
  const r = await post("/api/enter", { secret: u.hash.slice(1) });
  const { key } = await r.json();
  return {
    entered: r.status,
    origin: u.origin,
    key,
    state: async () => (await fetch(`${u.origin}/api/state`, { headers: { "x-setup-key": key } })).json(),
    act: async (p, body = {}) => {
      const x = await post(p, body, { "x-setup-key": key });
      return { status: x.status, ...(await x.json()) };
    },
  };
}
export const phase = (page, want, timeoutMs = 20_000) => waitFor(async () => ((v) => (v.phase === want ? v : undefined))(await page.state()), { timeoutMs, what: `the page to be ${want}` });

export const STEPS = { prereqs: () => [], discover: async () => undefined, folders: async (_r, d) => (fs.mkdirSync(path.join(d, "logs"), { recursive: true }), d), service: async () => {}, serviceActive: () => false };

export const edit = (f, o) => fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), ...o }));

/** The stand-in systemctl: a restart runs the real program from the unit's data folder. `kids` gets its processes. */
export const standInServices = (home, kids) => (cmd, args = []) => {
  const off = /^systemctl --user disable --now maison-(\w+)\.service$/.exec([cmd, ...args].join(" "))?.[1];
  if (off && kids.has(off)) {
    kids.get(off).kill();
    kids.delete(off);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); // as systemctl does: it has ended when this returns
  }
  const role = /^systemctl --user (?:restart|is-active) maison-(\w+)\.service$/.exec([cmd, ...args].join(" "))?.[1];
  if (args.includes("is-active")) return { ...none(), stdout: kids.has(role) ? "active" : "inactive" };
  if (!role) return none();
  const data = /MAISON_HOME=([^"]+)"/.exec(fs.readFileSync(path.join(home, ".config", "systemd", "user", `maison-${role}.service`), "utf8"))[1].replace(/\\\\/g, "\\");
  if (role === "worker") edit(path.join(data, "config", "worker.json"), { probeCapabilities: false, findTools: false });
  const env = { ...process.env, MAISON_HOME: data, MAISON_LOG_FILE: path.join(data, "logs", `${role}.log`), MAISON_FAKE_BENCH: "1000", MAISON_GPU_BENCH: "0", MAISON_LLM_URLS: "" };
  delete env.NODE_TEST_CONTEXT;
  delete env.MAISON_WORK;
  kids.get(role)?.kill();
  kids.set(role, spawn(process.execPath, [path.join(ROOT, `packages/${role}/dist/index.js`), "run"], { env, stdio: "ignore", cwd: data }));
  return none();
};
