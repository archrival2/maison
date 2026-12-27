// An app kept open for pictures (packages/worker/src/helper/apps.ts): real programs, and a stand-in for the desktop, so
// no window is shown and no screen is read.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDir, waitFor, rmQuiet } from "../helpers.mjs";
import { decodePng, encodePng } from "../../packages/worker/dist/imgdiff.js";
import { NotNow, OpenApp } from "../../packages/worker/dist/helper/apps.js";
import { parseStep } from "../../packages/shared/dist/app-steps.js";

const GAME = { id: "1", title: "Game", x: 10, y: 10, w: 60, h: 40, popup: false };
const lives = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** A desktop that the test controls. The app's processes are the first one and those that it notes in the file `pids`. */
function desktop(dir, o = {}) {
  const d = { windows: [GAME], idleSec: 3600, locked: false, shots: 0, ended: 0, closed: 0, onShot: () => {}, ...o };
  const pids = (root) => [root, ...(fs.existsSync(path.join(dir, "pids")) ? fs.readFileSync(path.join(dir, "pids"), "utf8").split("\n").filter(Boolean).map(Number) : [])];
  // As the real ones do: nothing is answered after close.
  const there = () => assert.equal(d.closed, 0, "the program that reads the desktop ended (exit code 0)");
  d.desk = {
    look: async (root) => (there(), d.onLook?.(), { windows: root ? d.windows : [], idleSec: d.idleSec, locked: d.locked, alive: !!root && pids(root).some(lives) }),
    shoot: async (box, file) => {
      d.shots++;
      d.onShot();
      const rgba = Buffer.alloc(box.w * box.h * 4, 120);
      fs.writeFileSync(file, encodePng({ width: box.w, height: box.h, rgba }));
    },
    end: async (root) => {
      there();
      d.ended++;
      for (const p of pids(root)) if (lives(p)) process.kill(p, "SIGKILL");
    },
    close: () => void d.closed++,
  };
  return d;
}

const LIMITS = { windowMs: 5000, settleMs: 0, lookMs: 600, stepMs: 60_000, totalMs: 60_000, pollMs: 50 };
async function opened(t, script, o = {}, limits = {}) {
  const dir = tmpDir("bm-open-");
  const d = desktop(dir, o);
  o.d = d;
  fs.writeFileSync(path.join(dir, "app.mjs"), script);
  const pictures = [];
  const over = [];
  const app = await OpenApp.open({ program: o.program ?? process.execPath, args: [path.join(dir, "app.mjs")], cwd: dir, desk: d.desk, picture: async (p) => void pictures.push(p), ended: (why) => over.push(why), cancelled: o.cancelled, limits: { ...LIMITS, ...limits } }).catch((e) => e);
  t.after(async () => {
    if (app instanceof OpenApp) await app.close("the test is over");
    rmQuiet(dir);
  });
  return { app, d, dir, pictures, over };
}
const STAYS = "setInterval(() => {}, 1000);";

test("the steps an agent can ask for", () => {
  assert.deepEqual(parseStep("look"), { do: "look" });
  assert.deepEqual(parseStep('look "Save as"'), { do: "look", title: "Save as" });
  assert.deepEqual(parseStep(" wait  500 "), { do: "wait", ms: 500 });
  for (const s of ["wait", "wait 60001", "wait -1", "dance", "look Save as", ""]) assert.match(parseStep(s).why, /look, look "TITLE" and wait MS \(at most 60000\)/, s);
  assert.match(parseStep("click 1,2").why, /^click isn't available: an open app can only be looked at/);
});

test("the app opens, and each look is a picture of it as it is then", async (t) => {
  const { app, d, pictures } = await opened(t, `console.log("ready"); console.error("a warning"); ${STAYS}`);
  await waitFor(() => pictures.length === 1, { what: "the first picture" });
  assert.deepEqual([pictures[0].n, pictures[0].title, pictures[0].w, pictures[0].h], [1, "Game", 60, 40]);
  assert.equal(decodePng(pictures[0].small).width, 60);
  assert.equal(decodePng(pictures[0].full).height, 40);
  d.windows = [{ ...GAME, id: "3", title: "Save as", w: 20 }, GAME];
  const r = await app.steps([{ do: "look" }, { do: "wait", ms: 20 }, { do: "look", title: "game" }]);
  assert.deepEqual(r.pictures.map((p) => [p.n, p.title, p.w, p.others]), [[2, "Save as", 20, ["Game"]], [3, "Game", 60, ["Save as"]]]);
  let printed = r.printed;
  await waitFor(async () => /ready/.test(printed) && /a warning/.test(printed) || void (printed += (await app.steps([{ do: "wait", ms: 0 }])).printed), { what: "both of its outputs" });
  assert.equal((await app.steps([{ do: "wait", ms: 0 }])).printed, "", "only what is new");
  assert.equal(r.pictures[0].full, undefined, "the pictures themselves went to `picture`");
});

test("a picture is there after the last step, asked for or not", async (t) => {
  const { app } = await opened(t, STAYS);
  assert.equal((await app.steps([{ do: "wait", ms: 1 }])).pictures.length, 1);
});

test("the app is all that it started: a launcher may end", async (t) => {
  const { app, d, dir, over } = await opened(t, `
    import { spawn } from "node:child_process"; import fs from "node:fs";
    const p = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true, windowsHide: true });
    fs.writeFileSync("pids", p.pid + "\\n"); p.unref();`);
  const child = Number(await waitFor(() => fs.existsSync(path.join(dir, "pids")) && fs.readFileSync(path.join(dir, "pids"), "utf8").trim()));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(over, []);
  assert.equal((await app.steps([{ do: "look" }])).pictures.length, 1);
  await app.close("closed");
  await app.close("again");
  assert.deepEqual([d.ended, d.closed], [1, 1]);
  await waitFor(() => !lives(child), { what: "what it started to end" });
  assert.deepEqual(over, ["closed"]);
  assert.equal((await app.steps([{ do: "look" }])).ended, "closed");
});

test("an app that ends by itself says how, and what it printed", async (t) => {
  const { app, over } = await opened(t, `console.log("x".repeat(9000)); setTimeout(() => { console.error("Unhandled exception"); process.exitCode = 3; }, 300);`);
  await waitFor(() => over.length, { what: "its end" });
  assert.deepEqual(over, ["the app ended by itself, with exit code 3"]);
  const r = await app.steps([{ do: "look" }]);
  assert.equal(r.ended, over[0]);
  assert.match(r.printed, /Unhandled exception\s*$/);
  assert.ok(r.printed.length <= 4000);
});

test("one that ends before it shows a window, never shows one, or can't start isn't open", async (t) => {
  assert.match((await opened(t, `console.log("no display"); process.exitCode = 2;`, { windows: [] })).app.message, /^the app ended by itself, with exit code 2, before it showed a window\. It printed:\nno display/);
  const slow = await opened(t, STAYS, { windows: [] }, { windowMs: 300 });
  assert.equal(slow.app.message, "the app shows no window");
  assert.deepEqual([slow.d.ended, slow.d.closed], [1, 1]);
  const d = desktop("/nowhere");
  await assert.rejects(OpenApp.open({ program: path.join(tmpDir("bm-none-"), "missing"), args: [], desk: d.desk, picture: async () => {}, ended: () => {}, limits: LIMITS }), /^Error: could not start /);
  assert.equal(d.closed, 1);
});

for (const [what, set, why] of [
  ["someone uses the machine", { idleSec: 0 }, "someone is using this machine"],
  ["the screen locks", { locked: true }, "the screen was locked"],
  ["nobody can tell any more", { idleSec: undefined }, "this machine can't tell whether someone is using it"],
])
  test(`the app closes when ${what}, between steps and during one`, async (t) => {
    const a = await opened(t, STAYS);
    Object.assign(a.d, set);
    await waitFor(() => a.over.length, { what: "its end" });
    assert.deepEqual([a.over, a.d.ended, a.d.closed], [[why], 1, 1]);
    const b = await opened(t, STAYS);
    const r = b.app.steps([{ do: "wait", ms: 30_000 }, { do: "look" }]);
    const shots = b.d.shots;
    Object.assign(b.d, set);
    const { ended, pictures } = await r;
    assert.deepEqual([ended, pictures, b.d.shots], [why, [], shots]);
  });

for (const [what, set, why] of [
  ["used it 4 minutes ago", { idleSec: 299 }, /^someone used this machine 4 minutes ago; an app opens after 5 minutes without mouse or keyboard/],
  ["is using it", { idleSec: 3 }, /^someone is using this machine; an app opens after 5 minutes/],
  ["may be there", { idleSec: undefined }, /^this machine can't tell whether someone is using it/],
  ["locked the screen", { locked: true }, /^the screen is locked/],
])
  test(`nothing opens when someone ${what}`, async (t) => {
    const { app, d, dir } = await opened(t, `import fs from "node:fs"; fs.writeFileSync("started", "");`, set);
    assert.match(app.message, why);
    assert.deepEqual([fs.existsSync(path.join(dir, "started")), d.closed], [false, 1]);
  });

test("a title that changes all the time is no reason for no picture; windows that move are", async (t) => {
  const { app, d } = await opened(t, STAYS);
  let n = 0;
  d.onLook = () => (d.windows = [{ ...GAME, title: `Game - ${++n} FPS` }]);
  const r = await app.steps([{ do: "look" }]);
  assert.match(r.pictures[0]?.title ?? r.why, /^Game - \d+ FPS$/);
  d.onLook = () => (d.windows = [{ ...GAME, x: ++n }]);
  assert.equal((await app.steps([{ do: "look" }])).why, "no picture: the app's windows keep moving");
});

test("the program is fetched only when nobody is there, and not started when it isn't wanted any more", async (t) => {
  const started = `import fs from "node:fs"; fs.writeFileSync("started", ""); ${STAYS}`;
  let fetched = 0;
  const program = async () => (fetched++, process.execPath);
  const used = await opened(t, started, { idleSec: 3, program });
  assert.match(used.app.message, /^someone is using this machine/);
  assert.equal(fetched, 0);
  // While it's fetched: cancelled, or someone comes back.
  let why;
  const off = await opened(t, started, { cancelled: () => why, program: async () => ((why = "switched off"), process.execPath) });
  assert.deepEqual([off.app.message, off.app instanceof NotNow], ["switched off", true]);
  const o = { program: async () => ((o.d.idleSec = 1), process.execPath) };
  const back = await opened(t, started, o);
  assert.match(back.app.message, /^someone is using this machine/);
  for (const x of [used, off, back]) assert.ok(!fs.existsSync(path.join(x.dir, "started")));
});

test("one that ends, or whose user is back, during the first picture says only that", async (t) => {
  const o = { onShot: () => (o.d.idleSec = 1) };
  const back = await opened(t, STAYS, o);
  assert.deepEqual([back.app.message, back.app instanceof NotNow, back.d.ended, back.d.closed], ["someone is using this machine", true, 1, 1]);
});

test("it closes when no step comes, and after its time in all", async (t) => {
  const a = await opened(t, STAYS, {}, { stepMs: 700 });
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 250));
    await a.app.steps([{ do: "look" }]);
  }
  assert.deepEqual(a.over, [], "a step starts the time again");
  await waitFor(() => a.over.length, { what: "the end without a step" });
  assert.match(a.over[0], /^no step came for /);
  const b = await opened(t, STAYS, {}, { totalMs: 400 });
  await waitFor(() => b.over.length, { what: "the end in all" });
  assert.match(b.over[0], /^it was open for /);
});

test("a desktop that stops answering ends it", async (t) => {
  const { d, over } = await opened(t, STAYS);
  d.desk.look = async () => {
    throw new Error("the desktop program ended");
  };
  await waitFor(() => over.length, { what: "its end" });
  assert.deepEqual([over, d.ended], [["the desktop program ended"], 1]);
});

test("an app that can't be ended is reported, and nothing else breaks", async (t) => {
  const { app, d, over } = await opened(t, STAYS);
  const end = d.desk.end;
  d.desk.end = async (root) => {
    await end(root);
    throw new Error("access is denied");
  };
  d.idleSec = 0;
  await waitFor(() => over.length, { what: "its end" });
  assert.deepEqual([over, d.closed], [["someone is using this machine; it couldn't be closed: access is denied"], 1]);
  assert.equal(await app.close("closed"), "it couldn't be closed: access is denied", "whoever closes it hears it too");
});
