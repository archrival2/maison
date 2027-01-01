// A new release on GitHub: the pool looks for it, says so, and gets it once the owner presses the button. GitHub and the
// machines are stand-ins (test/update-pool.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startCoordinator, waitFor } from "../helpers.mjs";
import { addRelease, GitHub, ID, NEW, OLD, Pool } from "../update-pool.mjs";

/** A pool with no release of its own yet, and a GitHub that has NEW. */
const withGitHub = async (fn, looks = {}, set = {}) => {
  const gh = await new GitHub().open();
  const p = Object.assign(new Pool(), set);
  p.looks = { github: gh.url, ...looks };
  try {
    await p.open();
    await p.add("hub");
    await fn(p, gh);
  } finally {
    await p.close();
    gh.close();
  }
};
const stored = (p) => fs.existsSync(path.join(p.home, "releases")) ? fs.readdirSync(path.join(p.home, "releases")) : [];
const home = async (p) => (await (await fetch(`${p.co.url}/api/home`)).json()).update;

test("Check for updates finds a release, says what's new, and downloads nothing; the button gets it and updates every machine", () =>
  withGitHub(async (p, gh) => {
    await p.add("desk");
    assert.equal((await p.api()).phase, "current");
    assert.equal((await p.api()).check.at, undefined, "never looked");
    const v = await p.api({ do: "check" });
    assert.equal(v.status, 200);
    assert.deepEqual([v.phase, v.to, v.download, v.news, v.check.error], ["ready", "0.3.0", true, ["Something from `GitHub`."], undefined]);
    assert.ok(Date.now() - v.check.at < 10_000);
    assert.deepEqual(await home(p), { state: "ready", to: "0.3.0" });
    assert.deepEqual(stored(p), []);
    assert.deepEqual(gh.asked.map((a) => a.url), ["/latest/download/release.json", "/download/v0.3.0/release.json"]);
    // Nothing about this pool goes along.
    for (const { headers } of gh.asked) assert.deepEqual([headers["user-agent"], headers.cookie, headers.authorization, headers.referer], ["maison", undefined, undefined, undefined]);

    assert.equal((await p.api({ do: "start" })).status, 200);
    assert.deepEqual(stored(p), [ID]);
    assert.deepEqual(fs.readdirSync(path.join(p.home, "releases", ID)).filter((f) => !f.endsWith(".sha256")).sort(), ["maison-0.3.0.tar.gz", "maison-0.3.0.zip", "release.json"]);
    await p.until("done");
    assert.deepEqual(p.asked, [`hub ${ID}`, `desk ${ID}`]);
    assert.equal((await p.api({ do: "check" })).phase, "done", "the same release isn't news");
  }));

test("it looks by itself every hour, not again after a restart, and not at all when that is off; the button always works", async () => {
  await withGitHub(async (p, gh) => {
    await waitFor(async () => (await home(p))?.to === "0.3.0", { what: "the first look" });
    await new Promise((r) => setTimeout(r, 200));
    await p.co.close({ keep: true });
    await p.open();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(gh.asked.length, 2, "one look in this hour");
    assert.equal((await home(p))?.to, "0.3.0", "what it found is kept");
  }, { lookMs: 20 });
  await withGitHub(async (p, gh) => {
    await waitFor(() => gh.asked.length >= 6, { what: "three looks" });
  }, { lookMs: 20, everyMs: 50 });
  await withGitHub(async (p, gh) => {
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(gh.asked.length, 0);
    assert.equal((await p.api({ do: "check" })).phase, "ready");
  }, { lookMs: 20, everyMs: 50 }, { cfg: { checkForUpdates: false } });
});

test("an older release, the same one, and one older than the pool's own test build aren't news", () =>
  withGitHub(async (p, gh) => {
    for (const latest of [{ ...OLD, version: "0.1.0", commit: "ccccccc3333", builtAt: "2025-01-01T00:00:00.000Z" }, OLD]) {
      gh.latest = latest;
      const v = await p.api({ do: "check" });
      assert.deepEqual([v.phase, v.check.error], ["current", undefined], latest.version);
    }
    addRelease(p.home, { version: "0.4.0", commit: "ddddddd4444", builtAt: "2026-03-01T00:00:00.000Z", testBuild: true });
    gh.latest = NEW;
    assert.match((await p.api({ do: "check" })).to, /^0\.4\.0/, "a newer build that was added by hand comes first");
  }));

test("GitHub can't be reached, or answers with something else: the page says so, and what was found before stays", () =>
  withGitHub(async (p, gh) => {
    await p.api({ do: "check" });
    for (const [wrong, says] of [
      [{ status: 503 }, /^GitHub answered with an error \(503\)$/],
      [{ body: "<html>Sign in to this network</html>" }, /^GitHub's answer isn't a Maison release$/],
      [{ body: JSON.stringify({ name: "maison", tag: "v0.9.0/../../x", version: "0.9.0", commit: "eeeeeee5555", builtAt: "2027-01-01T00:00:00Z", archives: [] }) }, /^GitHub's answer isn't a Maison release$/],
      [{ body: JSON.stringify({ name: "maison", tag: "v0.9.0", version: "0.9.0", commit: "eeeeeee5555", builtAt: "2027-01-01T00:00:00Z", testBuild: true, archives: [] }) }, /^GitHub's answer isn't a Maison release$/],
      [{ body: "x".repeat(3 * 1024 * 1024) }, /^GitHub's answer isn't a Maison release$/],
    ]) {
      gh.wrong = { "release.json": wrong };
      const v = await p.api({ do: "check" });
      assert.match(v.check.error, says);
      assert.deepEqual([v.status, v.phase, v.to], [200, "ready", "0.3.0"]);
    }
    gh.close();
    assert.equal((await p.api({ do: "check" })).check.error, "Couldn't reach GitHub");
  }));

test("a download that fails touches no machine and says why; pressing again goes on", () =>
  withGitHub(async (p, gh) => {
    await p.api({ do: "check" });
    for (const [wrong, says] of [
      [{ "maison-0.3.0.tar.gz": { body: "something else" } }, /^Couldn't download Maison 0\.3\.0\. A file was damaged on the way\. Nothing was updated\.$/],
      [{ "maison-0.3.0.zip": { status: 404 } }, /^Couldn't download Maison 0\.3\.0\. GitHub answered with an error \(404\)\. Nothing was updated\.$/],
    ]) {
      gh.wrong = wrong;
      const r = await p.api({ do: "start" });
      assert.equal(r.status, 409);
      assert.match(r.error, says);
      assert.equal((await p.api()).phase, "ready");
    }
    // Another release took its place since: what the page showed isn't what would come.
    gh.wrong = { "release.json": { body: JSON.stringify({ name: "maison", tag: "v0.3.0", version: "0.3.0", commit: "fffffff6666", archives: [] }) } };
    assert.match((await p.api({ do: "start" })).error, /^Couldn't download Maison 0\.3\.0\. It changed on GitHub\. Check for updates again\. Nothing was updated\.$/);
    assert.deepEqual(p.asked, []);
    gh.wrong = {};
    const both = await Promise.all([p.api({ do: "start" }), p.api({ do: "start" })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], "two presses, one update");
    await p.until("done");
  }));

test("a pool that runs from source never looks; one that can't update itself says what there is, and how", async () => {
  const gh = await new GitHub().open(), co = await startCoordinator({ updates: { github: gh.url, lookMs: 20 } });
  try {
    await new Promise((r) => setTimeout(r, 200));
    const r = await fetch(`${co.url}/api/updates`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ do: "check" }) });
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /runs from source code/);
    assert.equal((await (await fetch(`${co.url}/api/updates`)).json()).check, undefined);
    assert.equal(gh.asked.length, 0);
  } finally {
    await co.close();
    gh.close();
  }
  await withGitHub(async (p) => {
    const v = await p.api({ do: "check" });
    assert.deepEqual([v.phase, v.to, v.cannot], ["current", "0.3.0", "Run this once."]);
    assert.equal((await p.api({ do: "start" })).error, "Run this once.");
    assert.deepEqual(stored(p), []);
  }, {}, { self: { cannot: "Run this once." } });
});

const NEXT = { version: "0.4.0", commit: "ddddddd4444", builtAt: "2026-03-01T00:00:00.000Z" };

test("a release that turns up later: the last update can still be rolled back, and a machine that was off still gets it", () =>
  withGitHub(async (p, gh) => {
    await p.add("attic");
    p.boxes.get("attic").off = true;
    p.boxes.get("attic").w.close();
    await waitFor(async () => (await p.steps()).attic === "offline");
    await p.api({ do: "check" });
    await p.api({ do: "start" });
    await p.until("done");
    gh.latest = NEXT;
    const v = await p.api({ do: "check" });
    assert.deepEqual([v.phase, v.to, v.canGoBack?.name], ["ready", "0.4.0", "0.2.0"]);
    await p.connect("attic");
    await waitFor(() => p.asked.includes(`attic ${ID}`), { what: "the update of the machine that was off" });
    await p.until("ready");
    assert.equal((await p.api({ do: "back" })).status, 200);
    await waitFor(() => p.asked.includes("hub back"), { what: "the way back" });
    await p.until("ready");
  }));

test("an update that failed on the pool's own machine: a later release that may fix it can be installed instead", () =>
  withGitHub(async (p, gh) => {
    p.hub = () => ({ version: OLD, left: { ok: false, reason: "It didn't start." } });
    await p.api({ do: "check" });
    await p.api({ do: "start" });
    assert.equal((await p.until("failed")).newer, undefined, "the one that failed isn't a way out");
    gh.latest = NEXT;
    const v = await p.api({ do: "check" });
    assert.deepEqual([v.phase, v.to, v.newer], ["failed", "0.3.0", "0.4.0"]);
    p.hub = () => ({ version: NEXT });
    assert.equal((await p.api({ do: "start" })).status, 200);
    assert.equal((await p.until("done")).to, "0.4.0");
  }));

test("what the hourly look found goes away with the switch, and after a rollback with the release; the button brings it back", () =>
  withGitHub(async (p) => {
    const set = (value) => fetch(`${p.co.url}/api/settings/coordinator`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "checkForUpdates", value }) });
    await waitFor(async () => (await home(p))?.to === "0.3.0", { what: "the first look" });
    assert.equal((await set(false)).status, 200);
    assert.equal(await home(p), undefined);
    assert.equal((await p.api({ do: "check" })).phase, "ready");
    await p.api({ do: "start" });
    await p.until("done");
    await p.api({ do: "back" });
    await p.until("ready");
    fs.rmSync(path.join(p.home, "releases", ID), { recursive: true });
    assert.equal((await p.api()).phase, "current");
    assert.equal((await p.api({ do: "check" })).phase, "ready");
  }, { lookMs: 20 }));

test("half a release with other files under the same name doesn't stand in the way", () =>
  withGitHub(async (p) => {
    const dir = path.join(p.home, "releases", ID);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "release.json"), JSON.stringify({ name: "maison", ...NEW, archives: [{ file: "maison-0.3.0.tar.gz", bytes: 1, sha256: "0".repeat(64) }] }));
    await p.api({ do: "check" });
    assert.equal((await p.api({ do: "start" })).status, 200);
    await p.until("done");
  }));
