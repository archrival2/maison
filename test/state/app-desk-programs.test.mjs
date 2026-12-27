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
  assert.deepEqual(now.windows, [], "no other program's window is even named");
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
  assert.deepEqual([later.alive, later.windows], [true, []]);
  await desk.end(app.pid);
  await waitFor(() => !lives(child), { what: "what the launcher started to end" });
  await waitFor(async () => !(await desk.look(app.pid)).alive, { what: "the app to be gone" });
  await desk.end(app.pid); // twice does no harm
});

test("when the helper dies, the app goes with it, and so does what it started", { skip: process.platform === "linux" && "no desktop program there yet", timeout: 120_000 }, async (t) => {
  const dir = tmpDir("bm-desk-");
  t.after(() => rmQuiet(dir));
  const child = async (name) => Number(await waitFor(() => fs.existsSync(path.join(dir, name)) && fs.readFileSync(path.join(dir, name), "utf8"), { what: `the ${name} one`, timeoutMs: 30_000 }));
  // (On macOS an app is its process group; on Windows whatever it starts, also detached.)
  fs.writeFileSync(path.join(dir, "app.mjs"), `
    import { spawn } from "node:child_process"; import fs from "node:fs";
    const more = (name) => {
      const p = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });
      fs.writeFileSync(${JSON.stringify(dir)} + "/" + name, String(p.pid)); p.unref();
    };
    more("early"); setTimeout(more, 4000, "late"); setInterval(() => {}, 1000);`);
  fs.writeFileSync(path.join(dir, "helper.mjs"), `
    import { spawn } from "node:child_process"; import fs from "node:fs";
    import { openDesk } from ${JSON.stringify(new URL("../../packages/worker/dist/helper/desk-programs.js", import.meta.url).href)};
    const app = spawn(process.execPath, [${JSON.stringify(path.join(dir, "app.mjs"))}], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
    while (!fs.existsSync(${JSON.stringify(path.join(dir, "early"))})) await new Promise((r) => setTimeout(r, 50));
    const desk = openDesk();
    await desk.look(app.pid);
    console.log(app.pid);
    setInterval(() => desk.look(app.pid), 500);`);
  const helper = spawn(process.execPath, [path.join(dir, "helper.mjs")], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const first = Number(await new Promise((r) => helper.stdout.once("data", (d) => r(String(d)))));
  const all = [first, await child("early"), await child("late")];
  assert.ok(all.every(lives));
  helper.kill("SIGKILL");
  await waitFor(() => !all.some(lives), { what: "all to end", timeoutMs: 15_000 });
});

test("a desktop program that hangs is no way for the app to stay open", { skip: process.platform !== "win32" && "Windows only", timeout: 120_000 }, async (t) => {
  const app = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  t.after(() => app.kill());
  const desk = openDesk(process.platform, { endMs: 1 });
  t.after(() => desk.close());
  await desk.look(app.pid);
  await desk.end(app.pid); // (no answer comes in 1 ms)
  await waitFor(() => !lives(app.pid), { what: "the app to end", timeoutMs: 15_000 });
});

test("an error of the desktop is an answer, and a closed one says so", { skip: process.platform !== "win32" && "Windows only" }, async () => {
  const desk = openDesk();
  await assert.rejects(desk.shoot({ id: "1", x: 0, y: 0, w: 0, h: 0 }, "nowhere.png"), /the window is gone/);
  assert.equal((await desk.look(0)).alive, false, "it goes on");
  desk.close();
  await assert.rejects(waitFor(() => desk.look(0).then(() => false)), /the program that reads the desktop ended/);
});
