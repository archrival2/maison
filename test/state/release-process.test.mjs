// Semantic versions, 0.x until the public 1.0; CHANGELOG.md kept per release, with the release notes taken from
// it (scripts/release/version.mjs); every release in packaging/releases.json has its section.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, rmQuiet, tmpDir } from "../helpers.mjs";
import { isRelease, sections, versionProblems } from "../../scripts/release/version.mjs";

const SCRIPT = path.join(ROOT, "scripts/release/version.mjs");
const run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: "utf8" });
const changelog = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");

test("one semantic version, 0.x until the public 1.0, in every package file, with its CHANGELOG section", () => {
  assert.deepEqual(versionProblems(), []);
  const v = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  assert.match(v, /^0\.\d+\.\d+$/, "0.x until the public 1.0");
  const s = sections(changelog);
  // This version's section first, or under the next one's, not released yet, as changes land for it.
  const next = s[0].version !== v && s[0].note === "not released yet";
  assert.equal(s[next ? 1 : 0].version, v, "this version's section comes first");
  // Newest first, each version once, each dated except this one before it is released.
  const nums = s.map((x) => x.version.split(".").map(Number));
  for (let i = 1; i < nums.length; i++) assert.ok(nums[i - 1].join(".") !== nums[i].join(".") && (nums[i - 1][0] - nums[i][0] || nums[i - 1][1] - nums[i][1] || nums[i - 1][2] - nums[i][2]) > 0, `${s[i - 1].version} before ${s[i].version}`);
  for (const x of s.slice(next ? 2 : 1)) assert.ok(x.note && x.note !== "not released yet", `${x.version} has been released`);
});

test("every release in packaging/releases.json has its CHANGELOG section", () => {
  const h = JSON.parse(fs.readFileSync(path.join(ROOT, "packaging/releases.json"), "utf8"));
  const have = new Set(sections(changelog).map((x) => x.version));
  for (const r of h.releases) assert.ok(have.has(r.version), `${r.tag} is ${r.version}, which CHANGELOG.md has no section for`);
});

test("only a build from the version's own tag, with nothing changed, is a release", () => {
  assert.equal(isRelease({ version: "0.2.0", tag: "v0.2.0", commit: "3d7000d" }), true);
  assert.equal(isRelease({ version: "0.2.0", tag: "v0.2.0", commit: "3d7000d-dirty" }), false);
  assert.equal(isRelease({ version: "0.2.0", tag: "v0.2.1", commit: "3d7000d" }), false);
  assert.equal(isRelease({ version: "0.2.0", tag: null, commit: "3d7000d" }), false);
});

test("version.mjs set moves every package file and dates the CHANGELOG section; notes prints that section", () => {
  const dir = tmpDir("bm-version-");
  try {
    for (const p of ["", "packages/shared", "packages/coordinator", "packages/worker", "packages/cli"]) {
      fs.mkdirSync(path.join(dir, p), { recursive: true });
      fs.copyFileSync(path.join(ROOT, p, "package.json"), path.join(dir, p, "package.json"));
    }
    fs.copyFileSync(path.join(ROOT, "package-lock.json"), path.join(dir, "package-lock.json"));
    const cl = path.join(dir, "CHANGELOG.md");
    fs.writeFileSync(cl, "# Changelog\n\n## 0.9.1 (not released yet)\n\n- A fix.\n\n## 0.9.0 (2026-01-02)\n\n- Something new.\n");
    let r = run("set", "0.9.x", "--root", dir);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /0\.9\.x isn't a semantic version/);
    r = run("set", "0.9.2", "--root", dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no "## 0\.9\.2 \(not released yet\)" section: write what changed there first/);
    r = run("set", "0.9.1", "--root", dir);
    assert.equal(r.status, 0, r.stderr);
    for (const p of ["", "packages/shared", "packages/coordinator", "packages/worker", "packages/cli"]) {
      const j = JSON.parse(fs.readFileSync(path.join(dir, p, "package.json"), "utf8"));
      assert.equal(j.version, "0.9.1", p);
      for (const [d, v] of Object.entries(j.dependencies ?? {})) if (d.startsWith("@maison/")) assert.equal(v, "0.9.1");
    }
    const lock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"));
    assert.equal(lock.packages["packages/cli"].version, "0.9.1");
    assert.equal(lock.packages["packages/cli"].dependencies["@maison/shared"], "0.9.1");
    assert.match(fs.readFileSync(cl, "utf8"), /^## 0\.9\.1 \(\d{4}-\d\d-\d\d\)$/m);
    assert.equal(run("check", "--root", dir).status, 0);
    assert.equal(run("check", "v0.9.1", "--root", dir).status, 0);
    assert.match(run("check", "v0.9.0", "--root", dir).stderr, /the tag v0\.9\.0 isn't this version's, v0\.9\.1/);
    r = run("notes", "--root", dir);
    assert.match(r.stdout, /^# Maison 0\.9\.1 \(\d{4}-\d\d-\d\d\)\n\n- A fix\.\n$/);
    assert.equal(run("notes", "0.9.0", "--root", dir).stdout, "# Maison 0.9.0 (2026-01-02)\n\n- Something new.\n");
    assert.equal(run("notes", "0.8.0", "--root", dir).status, 1);
    fs.writeFileSync(cl, "# Changelog\n\n## 0.9.1 (not released yet)\n\n- A fix.\n");
    assert.equal(run("check", "--root", dir).status, 0);
    assert.match(run("check", "v0.9.1", "--root", dir).stderr, /section for 0\.9\.1 has no date/, "a tag before the version is dated");
  } finally {
    rmQuiet(dir);
  }
});
