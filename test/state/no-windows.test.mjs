// Maison opens no window that nobody asked for: no dialog of its own, no console that flashes on Windows, and no
// "install the developer tools" on a Mac.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../helpers.mjs";
import { standIns } from "../../packages/shared/dist/index.js";

const sources = ["worker", "coordinator", "cli", "shared"].flatMap((p) =>
  fs.readdirSync(path.join(ROOT, "packages", p, "src"), { recursive: true }).filter((f) => /\.ts$/.test(f)).map((f) => path.join("packages", p, "src", f)),
);
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

test("the programs open no dialog of their own", () => {
  const found = sources.filter((f) => /display (dialog|alert|notification)|ShowDialog|MessageBox|xmessage|zenity|kdialog|notify-send/.test(read(f)));
  assert.deepEqual(found, []);
});

test("a program started in the background shows no console on Windows", () => {
  // Never started on Windows, or meant to be seen there.
  const other = /^\W*(["'](xcrun|ioreg|plutil|systemctl|launchctl|id|logger|avahi-browse|\/usr\/bin\/[\w-]+)["']|sudo\b)|stdio: "inherit"/;
  const notWindows = ["packages/worker/src/apple.ts"];
  const seen = { "packages/worker/src/helper/screenshots.ts": "the app a picture is taken of", "packages/cli/src/setup-indicator.ts": "the tray icon the user turns on" };
  const found = [];
  for (const f of sources.map((x) => x.split(path.sep).join("/"))) {
    if (notWindows.includes(f) || seen[f]) continue;
    const s = read(f);
    for (const m of s.matchAll(/(?<![.\w])(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\(/g)) {
      let i = m.index + m[0].length;
      for (let n = 1; n && i < s.length; i++) n += s[i] === "(" ? 1 : s[i] === ")" ? -1 : 0;
      const call = s.slice(m.index + m[0].length, i);
      // A declaration, or a method of the same name.
      if (/^\w*\??: |^\)$/.test(call) || /windowsHide/.test(call) || other.test(call)) continue;
      found.push(`${f}:${s.slice(0, m.index).split("\n").length}: ${call.slice(0, 80)}`);
    }
  }
  assert.deepEqual(found, []);
});

test("a Mac's stand-in for a tool that isn't installed is never started", () => {
  let tools = false, java = false, asked = 0, now = 0;
  const empty = standIns({
    platform: "darwin",
    ino: (f) => (["clang", "git", "python3", "swift"].includes(path.posix.basename(f)) && f.startsWith("/usr/bin/") ? 7 : 8),
    ok: (f) => (asked++, assert.match(f, /^\/usr\/(bin\/xcode-select|libexec\/java_home)$/), f.endsWith("java_home") ? java : tools),
    now: () => now,
  });
  assert.ok(empty("/usr/bin/git") && empty("/usr/bin/python3") && empty("/usr/bin/xcrun") && empty("/usr/bin/java"));
  assert.equal(asked, 2, "asked once for all of them, and once for Java");
  assert.ok(!empty("/usr/bin/ssh") && !empty("/opt/homebrew/bin/git"));
  tools = true;
  assert.ok(empty("/usr/bin/git"));
  now = 11_000;
  assert.ok(!empty("/usr/bin/git"), "installed meanwhile");
  assert.ok(!standIns({ platform: "linux", ino: () => 7, ok: () => false, now: () => 0 })("/usr/bin/git"));
});
