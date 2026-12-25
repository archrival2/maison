// Starting a launchd agent right after stopping the one it replaces (macOS answers "5: Input/output error" until the
// old one has ended). The answers here are the ones a Mac gave.
import { test } from "node:test";
import assert from "node:assert/strict";
import { launchdStart } from "../../packages/shared/dist/launchd.js";

const FILE = "/Users/u/Library/LaunchAgents/x.plist";
/** launchd with an old agent that ends after `stopsAfter` refusals; `bad`: a plist it won't load. */
function launchd({ stopsAfter = 0, bad = false }) {
  const ran = [];
  let left = stopsAfter;
  const run = (cmd, args) => {
    ran.push([cmd, ...args].join(" "));
    if (args[0] === "print") return { status: left > 0 ? 0 : 113 };
    if (left > 0) return left--, { status: 5, stderr: "Bootstrap failed: 5: Input/output error" };
    return bad ? { status: 5, stderr: "Bootstrap failed: 5: Input/output error" } : { status: 0 };
  };
  return { ran, run, starts: () => ran.filter((c) => c === `launchctl bootstrap gui/501 ${FILE}`).length };
}
const o = { domain: "gui/501", label: "x", file: FILE, stepMs: 1 };

test("an agent starts at once when nothing is in its way, and nothing more is asked", async () => {
  const l = launchd({});
  assert.equal((await launchdStart(l.run, o)).status, 0);
  assert.deepEqual(l.ran, [`launchctl bootstrap gui/501 ${FILE}`]);
});

test("while the old one is stopping, it waits, however many refusals that takes", async () => {
  const l = launchd({ stopsAfter: 30 });
  assert.equal((await launchdStart(l.run, o)).status, 0);
  assert.equal(l.starts(), 31);
  assert.ok(l.ran.includes("launchctl print gui/501/x"));
});

test("a plist launchd won't load is reported after a few tries, and a service that never ends after the wait", async () => {
  const bad = launchd({ bad: true });
  assert.match((await launchdStart(bad.run, o)).stderr, /Input\/output error/);
  assert.equal(bad.starts(), 4);
  const stuck = launchd({ stopsAfter: Infinity });
  assert.equal((await launchdStart(stuck.run, { ...o, waitMs: 40 })).status, 5);
});
