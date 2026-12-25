// scripts/perf-cli.mjs times the release build's everyday commands; a command more than 20% slower than the
// worker's baseline fails, and the targets are reported.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT } from "../helpers.mjs";
import { compare, targets } from "../../scripts/perf-cli.mjs";

test("perf-cli: over 20% slower than the baseline fails; the targets compare with bare Node", () => {
  assert.deepEqual(compare({ help: 130, node: 20 }, { ms: { help: 100, node: 20 } }), [{ cmd: "help", ms: 130, baseline: 100, pct: 30 }]);
  assert.deepEqual(compare({ help: 119 }, { ms: { help: 100 } }), [], "within 20%");
  assert.deepEqual(compare({ help: 500 }, undefined), [], "no baseline yet");
  assert.deepEqual(compare({}, { ms: { gone: 10 } }), [], "a command no longer timed");
  const t = targets({ node: 20, "--version": 100, help: 200, overview: 90, whoami: 95, roundTrip: 1 });
  assert.deepEqual(t.map((x) => x.ok), [true, false, true, true]);
  assert.equal(t[1].ms, 180);
});

test("perf-cli --measure: every command from the release build, with a coordinator of its own", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/perf-cli.mjs"), "--measure", "--runs", "1", "--json"], { encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split("\n").find((l) => l.startsWith("perf-cli: "));
  const m = JSON.parse(line.slice("perf-cli: ".length));
  assert.deepEqual(Object.keys(m.ms), ["node", "--version", "help", "overview", "whoami", "roundTrip"]);
  for (const [k, v] of Object.entries(m.ms)) assert.ok(v >= 0 && v < 30_000, `${k}: ${v}`);
  assert.equal(m.runs, 1);
  assert.ok(line.length < 300, "short enough for maison logs to show it whole");
});
