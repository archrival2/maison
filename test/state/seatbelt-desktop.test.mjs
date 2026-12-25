// On macOS a sandboxed job can't reach the user's other programs: no signals to them (its own children still
// work), no clipboard, no Apple events, and no app opened for it. (Linux: its own PID namespace and no session bus already do this.)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { sleep, tmpDir, rmQuiet } from "../helpers.mjs";
import { seatbeltProfile, sandboxKind } from "../../packages/worker/dist/sandbox.js";

const skip = (await sandboxKind()) !== "seatbelt" && "macOS only";

test("seatbelt: no signals to other programs, no clipboard, no Apple events, no app opened; its own children still signal", { skip }, async () => {
  const dir = tmpDir("bm-sbd-"), outside = tmpDir("bm-sbo-");
  const other = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  try {
    const profile = seatbeltProfile({ writable: [dir], readable: [], scratch: dir }, []);
    assert.match(profile, /\(deny signal\)\n\(allow signal \(target same-sandbox\)\)/);
    assert.match(profile, /\(deny appleevent-send\)/);
    assert.match(profile, /com\.apple\.pasteboard\.1/);
    const prof = path.join(dir, "p.sb");
    fs.writeFileSync(prof, profile);
    const inside = (cmd) => spawnSync("/usr/bin/sandbox-exec", ["-f", prof, "/bin/sh", "-c", cmd], { encoding: "utf8", timeout: 20_000 }).stdout.trim();
    assert.equal(inside(`kill -CONT ${other.pid} 2>/dev/null && echo signalled || echo refused`), "refused");
    assert.equal(inside(`sleep 5 & c=$!; kill $c && echo own-child-ok`), "own-child-ok");
    // An app the job made, opened by macOS: outside the sandbox it would write where the job can't. It shows nothing
    // (LSBackgroundOnly), and here it isn't opened at all.
    const app = path.join(dir, "Out.app", "Contents");
    const escaped = path.join(outside, "escaped");
    fs.mkdirSync(path.join(app, "MacOS"), { recursive: true });
    fs.writeFileSync(path.join(app, "MacOS", "out"), `#!/bin/sh\n/usr/bin/touch "${escaped}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(app, "Info.plist"), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>out</string><key>CFBundleIdentifier</key><string>test.maison.out</string><key>CFBundlePackageType</key><string>APPL</string><key>LSBackgroundOnly</key><true/></dict></plist>`);
    assert.equal(inside(`/usr/bin/open -g -j "${path.dirname(app)}" 2>/dev/null && echo opened || echo refused`), "refused");
    const label = `test.maison.${process.pid}`;
    assert.equal(inside(`launchctl submit -l ${label} -- /usr/bin/touch "${escaped}" 2>/dev/null && echo added || echo refused`), "refused");
    await sleep(1500);
    assert.equal(fs.existsSync(escaped), false);
    // The clipboard, where this session has one (a machine without a desktop session has none to begin with).
    if (spawnSync("/usr/bin/pbpaste", [], { timeout: 10_000 }).status === 0) assert.equal(inside(`/usr/bin/pbpaste >/dev/null 2>&1 && echo read || echo refused`), "refused");
  } finally {
    other.kill();
    rmQuiet(dir);
    rmQuiet(outside);
  }
});
