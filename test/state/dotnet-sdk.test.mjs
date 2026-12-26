// Which .NET SDK a project's global.json accepts, as Microsoft's rules say it, and which install has one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { namesDotnet, pickInstall, sdkFits, sdkText, sdkWant } from "../../packages/shared/dist/index.js";

const fits = (v, version, rollForward = "patch", allowPrerelease = true) => sdkFits(v, { version, rollForward, allowPrerelease });

test("each rollForward accepts what Microsoft says it does, and nothing older", () => {
  for (const [names, asked, yes, no] of [
    [["disable"], "10.0.400", ["10.0.400"], ["10.0.401", "10.0.399"]],
    [["patch", "latestPatch"], "10.0.402", ["10.0.402", "10.0.405"], ["10.0.401", "10.0.500", "10.1.402"]],
    [["feature", "latestFeature", "LatestFeature"], "10.0.400", ["10.0.405", "10.0.500"], ["10.0.116", "10.1.400", "11.0.101"]],
    [["minor", "latestMinor"], "10.0.400", ["10.0.400", "10.1.100"], ["10.0.399", "11.0.101"]],
    [["major", "latestMajor"], "10.0.400", ["10.0.400", "11.0.101"], ["9.0.500", "10.0.399"]],
  ])
    for (const n of names) {
      for (const v of yes) assert.ok(fits(v, asked, n), `${n} ${asked} takes ${v}`);
      for (const v of no) assert.ok(!fits(v, asked, n), `${n} ${asked} refuses ${v}`);
    }
});

test("a preview comes before its release, and a project can refuse previews", () => {
  assert.equal(fits("11.0.100-preview.3", "11.0.100", "latestMajor"), false);
  assert.equal(fits("11.0.100-preview.3", "10.0.400", "latestMajor"), true);
  assert.equal(fits("11.0.100-preview.3", "10.0.400", "latestMajor", false), false);
  assert.equal(fits("11.0.100-preview.10", "11.0.100-preview.9", "latestPatch"), true, "numbers, not text");
  assert.equal(fits("11.0.100", "11.0.100-rc.2", "latestPatch"), true);
  assert.equal(fits("11.0.100-preview.3", "11.0.100-preview.3", "patch", false), true, ".NET ignores allowPrerelease when a preview is asked for");
});

test("what a global.json asks for; undefined when the choice is .NET's", () => {
  assert.deepEqual(sdkWant('\ufeff// ours\n{ "sdk": { "version": "10.0.400", /* new */ "rollForward": "latestFeature" } }'), { version: "10.0.400", rollForward: "latestFeature", allowPrerelease: true });
  assert.deepEqual(sdkWant('{"sdk":{"version":"10.0.400","allowPrerelease":false}}'), { version: "10.0.400", rollForward: "patch", allowPrerelease: false });
  assert.equal(sdkText({ version: "10.0.400", rollForward: "latestFeature", allowPrerelease: true }), "10.0.400, latestFeature");
  // .NET calls these invalid, and takes its newest SDK.
  for (const t of ['{"sdk":{"version":"10.0.400",}}', '{"sdk":{"version":"10.0.400","allowPrerelease":"no"}}', '{"sdk":{"version":"10.0.400","rollForward":"constructor"}}']) assert.equal(sdkWant(t), undefined, t);
  for (const t of ["", "{", "{}", "null", "[]", '{"sdk":{}}', '{"sdk":{"version":10}}', '{"sdk":{"version":"ten"}}', '{"sdk":{"version":"10.0.400","rollForward":"soon"}}', '{"sdk":{"version":"10.0.400","paths":[".dotnet"]}}'])
    assert.equal(sdkWant(t), undefined, t);
});

test("the first install with one SDK that meets the project and --version", () => {
  const want = { version: "10.0.400", rollForward: "latestFeature", allowPrerelease: true };
  const a = { versions: ["10.0.116", "11.0.101"] };
  const b = { versions: ["10.0.405"] };
  assert.equal(pickInstall([a, b], { want }), b);
  assert.equal(pickInstall([a, b], { version: "11" }), a);
  assert.equal(pickInstall([a, b], { version: "10.0" }), a);
  assert.equal(pickInstall([a, b], { want, version: "10.0.116" }), undefined, "one SDK must meet both");
});

test("whether a command runs dotnet", () => {
  for (const c of ["dotnet test", "cd x && dotnet run", "docker run sdk dotnet test", "dotnet.exe build", '"dotnet" build', "/usr/bin/dotnet build", "(dotnet build)"]) assert.ok(namesDotnet(c), c);
  for (const c of ["npm test", "./dotnet-install.sh", "my.dotnet", "ls ~/.dotnet", "dotnet10 x", undefined]) assert.ok(!namesDotnet(c), String(c));
});
