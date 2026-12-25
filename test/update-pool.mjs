// A pool whose machines are stand-ins that "update" by coming back as another version, for the tests of updating from
// the dashboard: the order (state/updates.test.mjs) and the page (state/updates-browser.test.mjs).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { FakeWorker, rmQuiet, startCoordinator, tmpDir, waitFor } from "./helpers.mjs";

export const OLD = { version: "0.2.0", commit: "aaaaaaa1111", builtAt: "2026-01-01T00:00:00.000Z" };
export const NEW = { version: "0.3.0", commit: "bbbbbbb2222", builtAt: "2026-02-01T00:00:00.000Z" };
export const ID = "0.3.0-bbbbbbb";

export function addRelease(home, v = NEW) {
  const dir = path.join(home, "releases", `${v.version}-${v.commit.slice(0, 7)}`), file = `maison-${v.version}.tar.gz`, body = Buffer.from(v.commit);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), body);
  const changes = [{ version: "0.3.0", at: "2026-01-20T00:00:00Z", text: "Something `--new`." }, { version: "0.2.0", at: "2025-12-01T00:00:00Z", text: "Something old." }];
  fs.writeFileSync(path.join(dir, "release.json"), JSON.stringify({ name: "maison", ...v, archives: [{ file, bytes: body.length, sha256: crypto.createHash("sha256").update(body).digest("hex") }], changes }));
}

/** A pool on one computer with its worker "hub", as versions of it come and go; and the machines beside it. */
export class Pool {
  home = tmpDir("bm-updates-");
  boxes = new Map();
  own = OLD;
  /** What the hub's update does, once asked: the version it comes back with, and the result it leaves. */
  hub = (id) => ({ version: id === "back" ? OLD : NEW });
  asked = [];
  schema = { schema: 999, copy: true };

  async open() {
    const pool = this;
    this.co = await startCoordinator({
      home: this.home,
      cfg: { port: this.port ?? 0 }, // the same one after a restart, as a page open in a browser expects
      updates: {
        tickMs: 20,
        extrasMs: 200,
        self: {
          version: this.own,
          update: (id, archive) => (assert.ok(fs.existsSync(archive)), pool.restart("hub", id)),
          back: (restore) => ((pool.restored = restore), pool.restart("hub", "back")),
          result: () => { const r = pool.left; pool.left = undefined; return r; },
          before: () => pool.schema,
        },
      },
    });
    this.port = this.co.port;
    for (const [id, b] of this.boxes) if (!b.off) b.late ? setTimeout(() => this.connect(id), b.late) : await this.connect(id);
    return this;
  }
  async restart(id, to) {
    this.asked.push(`${id} ${to}`);
    const { version, left } = this.hub(to);
    setTimeout(async () => {
      for (const b of this.boxes.values()) b.w?.close();
      await this.co.close({ keep: true });
      this.own = this.boxes.get("hub").version = version;
      this.left = left;
      await this.open();
    }, 20);
  }
  /** `then(id)`: the version it has after an update, and what it says about it. */
  async add(id, o = {}) {
    this.boxes.set(id, { version: OLD, features: ["update", "shards"], then: (to) => ({ version: to === "back" ? OLD : NEW }), ...o });
    if (!o.off) await this.connect(id);
  }
  async connect(id) {
    const b = this.boxes.get(id);
    b.w = new FakeWorker(this.co.url, id, { runMs: 10, ...b.o, features: b.features, info: { commit: b.version.commit, agentVersion: b.version.version, ...(id === "hub" ? { hostname: os.hostname(), os: { family: { darwin: "macos", win32: "windows" }[process.platform] ?? "linux", version: "1", arch: process.arch } } : {}), ...b.info } });
    const online = b.w.connect();
    b.off = false;
    // Before it is online: the pool may ask at once.
    b.w.ws.on("message", async (raw) => {
      const m = JSON.parse(raw);
      if (m.type !== "update") return;
      this.asked.push(`${id} ${m.id}`);
      const { version, result } = b.then(m.id);
      b.version = version;
      b.w.close();
      await this.connect(id);
      if (result) b.w.send({ type: "update_result", id: m.id, ...result });
    });
    await online;
  }
  /** The helper of `id`, on version `v`. One that `restarts` comes back on `after` when it is asked to. */
  async extras(id, v, { restarts = true, after = NEW } = {}) {
    const ws = new WebSocket(`${this.co.url.replace(/^http/, "ws")}/helper`);
    await once(ws, "open");
    this.helpers.push(ws);
    ws.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.action !== "restart") return;
      this.asked.push(`${id} restart`);
      ws.send(JSON.stringify({ type: "result", id: m.id, ok: true }));
      ws.close();
      setTimeout(() => this.extras(id, after), 300);
    });
    ws.send(JSON.stringify({ type: "hello", protocol: 1, helperId: `${id}-me`, machine: id, hostname: id, user: "me", os: "linux", version: v.version, commit: v.commit, ...(restarts ? { restarts } : {}), features: [], services: [] }));
  }
  helpers = [];
  api = async (body) => {
    const r = await fetch(`${this.co.url}/api/updates`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
    return { status: r.status, ...(await r.json()) };
  };
  steps = async () => Object.fromEntries((await this.api()).machines.map((m) => [m.id, m.step]));
  until = (phase) => waitFor(async () => { const v = await this.api().catch(() => undefined); return v?.phase === phase && v; }, { what: phase, timeoutMs: 6000 });
  async close() {
    for (const b of this.boxes.values()) b.w?.close();
    for (const ws of this.helpers) ws.terminate();
    await this.co.close({ keep: true });
    rmQuiet(this.home);
  }
}
export const pool = async (fn) => {
  const p = await new Pool().open();
  try {
    await p.add("hub");
    addRelease(p.home);
    await fn(p);
  } finally {
    await p.close();
  }
};
