// A stand-in for the user's systemd, for tests that restart Maison's real programs: `systemctl` and `systemd-run` in a
// folder that goes first on PATH. It starts what a unit file says, starts it again when it ends, and stops it.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SYSTEMCTL = `#!${process.execPath}
const fs = require("fs"), path = require("path"), { spawn } = require("child_process");
const [verb, name] = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const unit = (name ?? "").replace(/\\.service$/, "");
const file = path.join(process.env.HOME, ".config/systemd/user", unit + ".service"), pidFile = path.join(__dirname, unit + ".pid");
const pid = () => { try { const p = Number(fs.readFileSync(pidFile, "utf8")); process.kill(p, 0); return p; } catch { return 0; } };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const stop = () => { const p = pid(); if (p) process.kill(p, "SIGTERM"); while (pid()) sleep(20); };
if (verb === "run-unit") {
  const text = fs.readFileSync(file, "utf8"), words = (l) => [...l.matchAll(/"((?:[^"\\\\]|\\\\.)*)"|(\\S+)/g)].map((m) => m[1] ?? m[2]);
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, INVOCATION_ID: "test", ...Object.fromEntries([...text.matchAll(/^Environment=(.*)$/gm)].flatMap((m) => words(m[1])).map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)])) };
  const [cmd, ...args] = words(/^ExecStart=(.*)$/m.exec(text)[1]);
  let child, over = false;
  const out = fs.openSync(path.join(__dirname, unit + ".journal"), "a");
  const start = () => { child = spawn(cmd, args, { env, stdio: ["ignore", out, out] }); child.on("exit", () => (over ? process.exit() : setTimeout(() => (over ? process.exit() : start()), 300))); };
  process.on("SIGTERM", () => { over = true; if (child.exitCode !== null || child.signalCode !== null || !child.kill("SIGTERM")) process.exit(); });
  start();
} else if (verb === "is-active") { const on = pid(); console.log(on ? "active" : "inactive"); process.exit(on ? 0 : 3); }
else if (verb === "stop") stop();
else if (verb === "start" || verb === "restart") {
  stop();
  const c = spawn(process.execPath, [__filename, "run-unit", unit], { detached: true, stdio: "ignore" });
  fs.writeFileSync(pidFile, String(c.pid));
  c.unref();
}
`;
const SYSTEMD_RUN = `#!${process.execPath}
const { spawn } = require("child_process"), fs = require("fs");
const args = process.argv.slice(2), i = args.findIndex((a) => !a.startsWith("--")), opts = args.slice(0, i);
const env = { HOME: process.env.HOME, ...Object.fromEntries(opts.filter((a) => a.startsWith("--setenv=")).map((a) => a.slice(9)).map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)])) };
const file = opts.find((a) => a.includes("StandardOutput=append:")).split("append:")[1], out = fs.openSync(file, "a");
spawn(args[i], args.slice(i + 1), { env, detached: true, stdio: ["ignore", out, out] }).unref();
`;

export class FakeSystemd {
  constructor(dir) {
    this.dir = path.join(dir, "bin");
    this.home = path.join(dir, "home");
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(path.join(this.home, ".config/systemd/user"), { recursive: true });
    fs.writeFileSync(path.join(this.dir, "package.json"), '{ "type": "commonjs" }');
    for (const [n, t] of [["systemctl", SYSTEMCTL], ["systemd-run", SYSTEMD_RUN]]) fs.writeFileSync(path.join(this.dir, n), t, { mode: 0o755 });
    this.path = `${this.dir}:${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
  }
  /** A unit that runs `node ENTRY run`, as `maison setup service` writes one. */
  unit(name, entry, env) {
    const set = Object.entries({ PATH: this.path, ...env }).map(([k, v]) => `Environment="${k}=${v}"\n`).join("");
    fs.writeFileSync(path.join(this.home, ".config/systemd/user", `${name}.service`), `[Service]\n${set}ExecStart="${process.execPath}" "${entry}" run\nRestart=always\n`);
    return this;
  }
  systemctl(...args) {
    return spawnSync(path.join(this.dir, "systemctl"), ["--user", ...args], { env: { HOME: this.home, PATH: this.path }, encoding: "utf8" });
  }
  journal(name) {
    try {
      return fs.readFileSync(path.join(this.dir, `${name}.journal`), "utf8");
    } catch {
      return "";
    }
  }
  stopAll() {
    for (const f of fs.readdirSync(this.dir)) if (f.endsWith(".pid")) this.systemctl("stop", f.slice(0, -4));
  }
}
