// A worker's settings reports (packages/worker/src/settings.ts): a hand edit of worker.json reaches the coordinator
// as a report with the old values ("before") before any report shows the new value, so the dashboard's history has
// the edit whenever its view does. These run the class directly, so the order is exact, not a matter of timing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDir, rmQuiet } from "../helpers.mjs";
import { WorkerSettings } from "../../packages/worker/dist/settings.js";

function setup() {
  const dir = tmpDir("bm-settings-order-");
  const file = path.join(dir, "worker.json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, workerId: "sw", labels: [], cacheMaxMB: 100 }));
  const sent = [];
  const cfg = { labels: [], cacheMaxMB: 100 };
  const s = new WorkerSettings({ file, cfg, send: (m) => sent.push(m), log: () => {} });
  s.check(); // what the timer does first
  const edit = (over) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...over }));
  return { dir, file, sent, s, edit };
}
const reports = (sent) => sent.filter((m) => m.type === "settings_report");

test("a hand edit, then a full report (registration) before the timer notices: the edit goes first, with the old values", () => {
  const { dir, sent, s, edit } = setup();
  try {
    edit({ labels: ["gpu-box"] });
    s.report();
    const r = reports(sent);
    assert.equal(r.length, 2, JSON.stringify(r));
    assert.deepEqual(r[0].before.labels, [], "first: the hand edit, with what it replaced");
    assert.deepEqual(r[0].values.labels, ["gpu-box"]);
    assert.equal(r[1].before, undefined);
    // Once reported, the timer doesn't report it again.
    s.check();
    assert.equal(reports(sent).length, 2);
  } finally {
    rmQuiet(dir);
  }
});

test("a hand edit, then a change from the dashboard: the edit is reported first, and the worker's own write isn't a hand edit", () => {
  const { dir, sent, s, edit } = setup();
  try {
    edit({ labels: ["gpu-box"] });
    s.set({ id: 7, key: "cacheMaxMB", value: 777 });
    const r = reports(sent);
    assert.deepEqual(r[0].before.labels, [], "the hand edit first");
    assert.equal(sent.find((m) => m.type === "settings_result").ok, true);
    assert.equal(r.at(-1).values.cacheMaxMB, 777);
    assert.deepEqual(r.at(-1).values.labels, ["gpu-box"], "the hand edit is kept");
    const n = reports(sent).length;
    s.check();
    assert.equal(reports(sent).length, n, "its own write isn't reported as a hand edit");
  } finally {
    rmQuiet(dir);
  }
});

test("a change from the dashboard is refused while worker.json can't be read, and the file stays as it is", () => {
  const { dir, file, sent, s } = setup();
  try {
    fs.writeFileSync(file, '{ "token": "keep me", oops');
    s.set({ id: 7, key: "cacheMaxMB", value: 200 });
    const r = sent.find((m) => m.type === "settings_result");
    assert.equal(r.ok, false);
    assert.match(r.error, /can't be read, so nothing was changed/);
    assert.equal(fs.readFileSync(file, "utf8"), '{ "token": "keep me", oops');
  } finally {
    rmQuiet(dir);
  }
});

test("a live setting put back to its default, from the dashboard or by hand, runs with the default at once", () => {
  const { dir, file, sent, s, edit } = setup();
  const cfg = { labels: [], maxConcurrentJobs: 9 };
  const d = new WorkerSettings({ file, cfg, defaults: { maxConcurrentJobs: 3, labels: [] }, send: (m) => sent.push(m), log: () => {} });
  try {
    edit({ maxConcurrentJobs: 9 });
    d.check();
    d.set({ id: 1, key: "maxConcurrentJobs", value: null });
    assert.equal(cfg.maxConcurrentJobs, 3);
    edit({ maxConcurrentJobs: 5 });
    d.check();
    assert.equal(cfg.maxConcurrentJobs, 5);
    edit({ maxConcurrentJobs: undefined });
    d.check();
    assert.equal(cfg.maxConcurrentJobs, 3);
    d.set({ id: 2, key: "cacheMaxMB", value: null });
    assert.ok(!("cacheMaxMB" in cfg), "one without a default is left out");
  } finally {
    s.close();
    d.close();
    rmQuiet(dir);
  }
});

test("waiting while the machine is in use takes effect without a restart", () => {
  const { dir, file, sent } = setup();
  const cfg = {};
  const s = new WorkerSettings({ file, cfg, send: (m) => sent.push(m), log: () => {} });
  const backOff = { thresholdPct: 50, inUseMin: 10 };
  try {
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, backOff }));
    s.check();
    assert.deepEqual([cfg.backOff.thresholdPct, cfg.backOff.inUseMin], [50, 10]);
    assert.ok(sent.at(-1).live.includes("backOff"), "the dashboard doesn't ask for a restart");
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1 }));
    s.check();
    assert.equal(cfg.backOff, undefined);
  } finally {
    s.close();
    rmQuiet(dir);
  }
});
