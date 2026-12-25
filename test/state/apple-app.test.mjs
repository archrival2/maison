// macOS apps: the apple tool (Maison's apple program driving a Mac's Command Line Tools; each architecture
// counts once a tiny app was built, signed and checked, and run where it is the Mac's own; dmg once a disk image was
// mounted and checked; developer-id while the keychain has one) and the apple-app plugin (`maison apple-app`: one app
// per architecture, each on a Mac that can build it, signed, in a checked .dmg). Stand-ins for the tools
// (test/fixtures/fake-apple) are each Mac's; the package is generated.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT, makeRepo, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli } from "../helpers.mjs";
import { loadDefinitions } from "@maison/shared";
import { probeInstall, maisonProgram, programHash } from "../../packages/worker/dist/tools.js";
import crypto from "node:crypto";

const FIXTURE = path.join(ROOT, "test/fixtures/fake-apple");
const APPLE = maisonProgram("apple.js");
const DEV_ID = "Developer ID Application: Test Maker (TEAM123456)";

/** Stand-ins for one Mac's Command Line Tools. */
function fakeMac(host = {}) {
  const dir = tmpDir("bm-apple-");
  for (const f of fs.readdirSync(FIXTURE)) fs.copyFileSync(path.join(FIXTURE, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, "host.json"), JSON.stringify(host));
  return { dir, runs: () => (fs.existsSync(path.join(dir, "runs.log")) ? fs.readFileSync(path.join(dir, "runs.log"), "utf8") : "") };
}

const cli = (url, cwd, ...args) => runCli(args, { url, cwd });

const pkg = (main = 'print("hello from maison")\n') =>
  makeRepo({
    "Package.swift": '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "Hello", products: [.executable(name: "Hello", targets: ["Hello"])], targets: [.executableTarget(name: "Hello", resources: [.copy("Resources")])])\n',
    "Sources/Hello/main.swift": main,
    "Sources/Hello/Resources/greeting.txt": "hi\n",
  });

test("the apple tool: each architecture counts only after a tiny app was built, signed and checked (and run natively); dmg after a mounted check; developer-id only with an identity", async () => {
  const defs = loadDefinitions([path.join(ROOT, "plugins")]);
  assert.deepEqual(defs.problems, []);
  const def = defs.tools.get("apple");
  const tmp = tmpDir("bm-apple-probe-");
  const m1 = fakeMac({ archs: ["arm64"], native: "arm64" });
  const intel = fakeMac({ archs: ["arm64", "x86_64"], native: "x86_64", identities: [DEV_ID] });
  const was = process.env.MAISON_APPLE_TOOLS;
  const probe = async (mac) => {
    process.env.MAISON_APPLE_TOOLS = mac;
    return probeInstall(def, APPLE, { tmp, log: () => {} });
  };
  try {
    const a = await probe(m1.dir);
    assert.equal(a.version, "6.4");
    assert.equal(a.caps.arm64.ok, true, JSON.stringify(a.caps));
    assert.equal(a.caps.dmg.ok, true, JSON.stringify(a.caps.dmg));
    assert.equal(a.caps.x86_64.ok, false);
    assert.equal(a.caps.x86_64.detail, "swift build for x86_64 failed (exit 1): ld: symbol(s) not found for architecture x86_64 (these Command Line Tools have no x86_64 Swift libraries)");
    assert.equal(a.caps.universal.ok, false);
    assert.equal(a.caps["developer-id"].ok, false);
    assert.match(a.caps["developer-id"].detail, /no Developer ID Application identity in the login keychain/);
    // The arm64 app really ran (natively), and the disk image was mounted and checked.
    assert.match(m1.runs(), /^run .*MaisonProbe$/m);
    // With diskutil image (macOS 27): no deprecated hdiutil create, attach or detach.
    assert.match(m1.runs(), /^diskutil image create from --format UDZO /m);
    assert.match(m1.runs(), /^diskutil image attach --readOnly --nobrowse --mountPoint /m);
    assert.match(m1.runs(), /^diskutil eject /m);
    assert.doesNotMatch(m1.runs(), /^hdiutil (create|attach|detach)/m);

    // An older macOS without diskutil image: hdiutil, as before.
    const old = fakeMac({ archs: ["arm64"], native: "arm64", noDiskutilImage: true });
    const o = await probe(old.dir);
    assert.equal(o.caps.dmg.ok, true, o.caps.dmg.detail);
    assert.match(old.runs(), /^hdiutil attach .* -readonly /m);
    assert.match(old.runs(), /^hdiutil detach /m);
    rmQuiet(old.dir);

    const b = await probe(intel.dir);
    for (const c of ["arm64", "x86_64", "universal", "dmg", "developer-id"]) assert.equal(b.caps[c].ok, true, `${c}: ${b.caps[c].detail}`);

    process.env.MAISON_APPLE_TOOLS = path.join(tmp, "none");
    const none = await probeInstall(def, APPLE, { tmp, log: () => {} });
    assert.ok(!none?.caps?.arm64?.ok, "no tools: no apps");
  } finally {
    if (was === undefined) delete process.env.MAISON_APPLE_TOOLS;
    else process.env.MAISON_APPLE_TOOLS = was;
    for (const d of [tmp, m1.dir, intel.dir]) rmQuiet(d);
  }
});

test("maison apple-app: each architecture on a Mac that can build it (none named), signed, in a disk image that was mounted and checked; Developer ID only where the keychain has one; compile errors with file:line; never on a machine without the tools", async () => {
  const co = await startCoordinator();
  const m1 = fakeMac({ archs: ["arm64"], native: "arm64" });
  const intel = fakeMac({ archs: ["arm64", "x86_64"], native: "x86_64", identities: [DEV_ID] });
  const w = [
    startRealWorker(co.url, { workerId: "m1", maxJobs: 2, env: { MAISON_APPLE_TOOLS: m1.dir } }),
    startRealWorker(co.url, { workerId: "intel", maxJobs: 2, env: { MAISON_APPLE_TOOLS: intel.dir } }),
    startRealWorker(co.url, { workerId: "linux", maxJobs: 2 }),
  ];
  const out = tmpDir("bm-apple-out-");
  try {
    const tool = (id) => co.c.workers.get(id)?.info.tools?.find((t) => t.tool === "apple");
    await waitFor(() => tool("m1") && tool("intel") && co.c.workers.get("linux")?.status === "online", { timeoutMs: 60_000, what: "three workers probed" });
    const repo = pkg();
    const help = await cli(co.url, repo.dir, "apple-app", "--help");
    assert.match(help.out + help.err, /each of the architectures \(--archs\) is a piece/);

    const r = await cli(co.url, repo.dir, "apple-app", ".", "--archs", "arm64,universal", "--version", "2.1", "--wait", "60", "-o", out);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out.split("\n")[0], /^passed: apple-app: 2 architectures in 2 pieces/, r.out);
    assert.match(r.out, /universal \(Hello\.app \(arm64\+x86_64, signed ad-hoc; Hello-2\.1-universal\.dmg [\d.]+ [KM]B, mounted and checked\)/, r.out);
    const gid = r.out.match(/\b(g-[0-9a-f]+)\b/)[1];
    const on = Object.fromEntries(co.c.groupJobs(gid).filter((j) => j.shard).map((j) => [j.plugin.params.archs, j.workerId]));
    assert.equal(on.universal, "intel", "only intel builds universal");
    assert.ok(["m1", "intel"].includes(on.arm64), JSON.stringify(on));
    // The bundle: the executable, its Info.plist, the package's resources, a signature; the disk image beside it.
    const app = path.join(out, "universal", "Hello.app", "Contents");
    assert.match(fs.readFileSync(path.join(app, "MacOS", "Hello"), "utf8"), /^FAKE-MACHO arch=arm64,x86_64\nhello from maison\n/);
    const plist = fs.readFileSync(path.join(app, "Info.plist"), "utf8");
    for (const [k, v] of [["CFBundleExecutable", "Hello"], ["CFBundleIdentifier", "local.maison.Hello"], ["CFBundlePackageType", "APPL"], ["CFBundleShortVersionString", "2.1"]]) assert.match(plist, new RegExp(`<key>${k}</key>\\s*<string>${v.replace(/\./g, "\\.")}</string>`), plist);
    assert.doesNotMatch(plist, /http:/);
    assert.equal(fs.readFileSync(path.join(app, "Resources", "pkg_Hello.bundle", "greeting.txt"), "utf8"), "hi\n");
    assert.ok(fs.existsSync(path.join(app, "_CodeSignature", "CodeResources")));
    assert.ok(fs.existsSync(path.join(out, "universal", "Hello-2.1-universal.dmg")));
    assert.ok(fs.existsSync(path.join(out, "arm64", "Hello.app", "Contents", "MacOS", "Hello")));

    // Developer ID: only intel's keychain has one; hardened runtime.
    const d = await cli(co.url, repo.dir, "apple-app", ".", "--archs", "arm64", "--sign", "developer-id", "--format", "app", "--wait", "60");
    assert.equal(d.code, 0, d.out + d.err);
    assert.match(d.out, /signed Developer ID Application: Test Maker \(TEAM123456\)\)/, d.out);
    assert.match(intel.runs(), /^codesign --force --sign Developer ID Application: Test Maker \(TEAM123456\) --options runtime --timestamp /m);
    // Pinned to the Mac without one: refused up front, saying why.
    const p = await cli(co.url, repo.dir, "apple-app", ".", "--archs", "arm64", "--sign", "developer-id", "--worker", "m1", "--wait", "20");
    assert.equal(p.code, 2, p.out + p.err);
    assert.match(p.out + p.err, /m1: apple@6\.4 can't do sign=developer-id \(developer-id: no Developer ID Application identity in the login keychain\)/, p.out + p.err);

    // A compile error: the file and line.
    const bad = pkg('print("x")\nundefinedThing()\n');
    const e = await cli(co.url, bad.dir, "apple-app", ".", "--archs", "arm64", "--wait", "60");
    assert.notEqual(e.code, 0);
    assert.match(e.out, /swift build for arm64 failed \(exit 1\): \S*Sources[\\/]Hello[\\/]main\.swift:2:1: error: cannot find 'undefinedThing' in scope/, e.out);

    for (const j of co.c.listJobs(50).filter((j) => j.plugin?.name === "apple-app")) assert.notEqual(j.workerId, "linux", "a machine without the tools never gets a piece");
  } finally {
    await Promise.all(w.map((x) => x.stop()));
    await co.close();
    for (const d of [out, m1.dir, intel.dir]) rmQuiet(d);
  }
});

test("a kept probe result of a program that ships with Maison is keyed by the program's content, so an update probes it again", () => {
  assert.equal(programHash(APPLE), crypto.createHash("sha256").update(fs.readFileSync(APPLE)).digest("hex").slice(0, 16));
  assert.equal(programHash(path.join(ROOT, "test/fixtures/fake-apple/swift.mjs")), "", "only Maison's own programs");
});
