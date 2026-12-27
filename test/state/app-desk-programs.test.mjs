// The programs that read the real desktop for an open app (packages/worker/src/helper/desk-programs.ts). No window is
// opened and no picture taken: this runs where there may be no desktop at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { tmpDir, waitFor, rmQuiet } from "../helpers.mjs";
import { openDesk } from "../../packages/worker/dist/helper/desk-programs.js";

const lives = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test("on Linux it says that it can't yet", () => assert.throws(() => openDesk("linux"), /can't keep an app open on Linux yet/));

test("the desktop answers, knows an app by all its processes, and ends them", { skip: process.platform === "linux" && "no desktop program there yet", timeout: 120_000 }, async (t) => {
  const dir = tmpDir("bm-desk-");
  const desk = openDesk();
  t.after(() => (desk.close(), rmQuiet(dir)));
  const now = await desk.look(0);
  t.diagnostic(`${now.windows.length} windows, ${JSON.stringify({ ...now, windows: undefined })}`);
  assert.equal(now.alive, false);
  assert.ok(now.windows.every((w) => !w.own && !w.title), "no other program's title is read");
  assert.equal(typeof now.locked, "boolean");
  assert.ok(now.idleSec === undefined || (Number.isInteger(now.idleSec) && now.idleSec >= 0));

  // A launcher that ends, and what it started.
  fs.writeFileSync(path.join(dir, "app.mjs"), `
    import { spawn } from "node:child_process"; import fs from "node:fs";
    setTimeout(() => {
      const p = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });
      fs.writeFileSync(${JSON.stringify(path.join(dir, "pid"))}, String(p.pid)); p.unref();
    }, 2000);`);
  const app = spawn(process.execPath, [path.join(dir, "app.mjs")], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
  assert.equal((await desk.look(app.pid)).alive, true);
  if (app.exitCode === null) await new Promise((r) => app.once("exit", r));
  const child = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
  const later = await desk.look(app.pid);
  assert.deepEqual([later.alive, later.windows.filter((w) => w.own)], [true, []]);
  await desk.end(app.pid);
  await waitFor(() => !lives(child), { what: "what the launcher started to end" });
  await waitFor(async () => !(await desk.look(app.pid)).alive, { what: "the app to be gone" });
  await desk.end(app.pid); // twice does no harm
});

test("an error of the desktop is an answer, and a closed one says so", { skip: process.platform !== "win32" && "Windows only" }, async () => {
  const desk = openDesk();
  await assert.rejects(desk.shoot({ id: "1", x: 0, y: 0, w: 0, h: 0 }, "nowhere.png"), /./);
  assert.equal((await desk.look(0)).alive, false, "it goes on");
  desk.close();
  await assert.rejects(waitFor(() => desk.look(0).then(() => false)), /the program that reads the desktop ended/);
});
