#!/usr/bin/env node
// npm test: node:test over the given files, its output kept whole. node:test runs with --test-force-exit (a test's
// stray handle must not hang the run), which ends the runner while its reporter may still be writing to a slow pipe:
// on Linux behind a worker's pipe the last results and the summary with the failures were lost. So the runner writes
// to a file (written in full before it exits), and this script passes the file on as it grows, then the rest, and
// exits with the runner's code once its own output has gone out.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "maison-test-")), "out.txt");
const fd = fs.openSync(file, "w");
// Maison's services see to the indicator of the user they run as (updater.ts): under test, to nobody's.
const env = { ...process.env, MAISON_INDICATOR_HOME: path.join(path.dirname(file), "indicator") };
const child = spawn(process.execPath, ["--test", "--test-force-exit", ...process.argv.slice(2)], { stdio: ["ignore", fd, fd], env });
fs.closeSync(fd);

let pos = 0;
const buf = Buffer.alloc(1 << 16);
const pump = () => {
  const r = fs.openSync(file, "r");
  try {
    for (;;) {
      const n = fs.readSync(r, buf, 0, buf.length, pos);
      if (!n) break;
      pos += n;
      process.stdout.write(Buffer.from(buf.subarray(0, n)));
    }
  } finally {
    fs.closeSync(r);
  }
};
const timer = setInterval(pump, 250);
const stop = () => child.kill();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
child.on("close", (code, signal) => {
  clearInterval(timer);
  pump();
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  // Not process.exit: that could cut this script's own output the same way. Leaving the loop lets stdout drain.
  process.exitCode = code ?? (signal ? 1 : 0);
});
