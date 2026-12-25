// The heartbeat's CPU busy fraction on every OS. On Windows it is Task Manager's "% Processor Utility" from one
// long-lived typeperf process (capped at 100 %); without a working counter, os.cpus() over the last interval.
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, sleep, tmpDir, waitFor } from "../helpers.mjs";

const { CpuMeter, parseTypeperfLine, UTILITY_COUNTER } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/cpu.js")).href);

test("typeperf lines: data lines become a fraction capped at 1; headers and errors are ignored", () => {
  assert.equal(parseTypeperfLine('"12/15/2026 20:24:35.000","64.406012"'), 0.64406012);
  assert.equal(parseTypeperfLine('"12/15/2026 20:24:35.000","129.4"'), 1, "utility above 100 % (turbo) is capped");
  assert.equal(parseTypeperfLine(`"(PDH-CSV 4.0)","\\\\HOST${UTILITY_COUNTER}"`), undefined);
  assert.equal(parseTypeperfLine("Error: No valid counters."), undefined);
  assert.equal(parseTypeperfLine(""), undefined);
});

test("the meter reports the streamed counter while it is fresh, and falls back to os.cpus() when it fails", async () => {
  const dir = tmpDir("bm-cpu-");
  const fake = path.join(dir, "typeperf.js");
  fs.writeFileSync(fake, `console.log('"(PDH-CSV 4.0)","x"'); let v = 70; setInterval(() => console.log('"t","' + (v += 1) + '.5"'), 50);`);
  const m = new CpuMeter({ intervalMs: 100, counter: true, typeperf: [process.execPath, [fake]] }).start();
  try {
    // (Waited for, not slept: a busy machine, e.g. the suite running in parallel, starts the fake slowly.)
    await waitFor(() => m.source() === "counter", { timeoutMs: 10_000, what: "the counter" });
    assert.ok(m.busy() > 0.7 && m.busy() <= 0.9, `busy ${m.busy()}`);
  } finally {
    m.stop();
  }
  const broken = new CpuMeter({ intervalMs: 100, counter: true, typeperf: [path.join(dir, "no-such-typeperf"), []] }).start();
  try {
    await waitFor(() => broken.source() === "os.cpus", { timeoutMs: 10_000, what: "the fallback" });
    assert.ok(broken.busy() >= 0 && broken.busy() <= 1);
  } finally {
    broken.stop();
  }
});
