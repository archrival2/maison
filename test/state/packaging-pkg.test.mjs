// The macOS pkg (packaging/macos): the version rule everywhere; on a Mac, a pkg built from a generated tree is
// taken apart and checked. Its installation check runs against stand-in file lists, and postinstall runs against a
// stand-in volume, so nothing is installed on the machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync, execFileSync } from "node:child_process";
import { ROOT, tmpDir, rmQuiet } from "../helpers.mjs";
import { fakeTree } from "./packaging-tree.mjs";
import { pkgVersion, PKG_ID, PKG_TEST_ID, NODE_RULE } from "../../packaging/linux/tree.mjs";

const onMac = process.platform === "darwin" && spawnSync("pkgbuild", ["--help"]).error === undefined;

test("pkg versions: a release keeps its version; a test build has its own identifier and the build time", () => {
  assert.deepEqual(pkgVersion({ version: "0.2.0", testBuild: false }), { id: PKG_ID, version: "0.2.0", channel: "release" });
  assert.deepEqual(pkgVersion({ version: "0.2.0", testBuild: true, builtAt: "2026-12-18T14:30:05.000Z" }), { id: PKG_TEST_ID, version: "0.2.0.202612181430", channel: "test" });
  assert.throws(() => pkgVersion({ version: "0.2.0", testBuild: true, builtAt: "soon" }), /isn't a time/);
});

test("the pkg: payload, scripts, installation check and postinstall", { skip: !onMac && "needs macOS (pkgbuild)" }, () => {
  const d = tmpDir("pkg-mac-");
  try {
    const t = fakeTree(d);
    // A stand-in for the menu-bar app: building the real one takes Swift.
    const bar = path.join(d, "Maison Indicator.app");
    fs.mkdirSync(path.join(bar, "Contents/MacOS"), { recursive: true });
    fs.writeFileSync(path.join(bar, "Contents/MacOS/MaisonIndicator"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(bar, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>io.github.archrival2.maison.indicator</string><key>CFBundleExecutable</key><string>MaisonIndicator</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>1</string></dict></plist>\n`);
    execFileSync(process.execPath, [path.join(ROOT, "packaging/macos/build-pkg.mjs"), t, "--out", path.join(d, "out"), "--no-dmg", "--indicator", bar], { encoding: "utf8" });
    const pkg = path.join(d, "out", "maison-0.1.0-test.202612181430.pkg");
    assert.ok(fs.existsSync(pkg) && fs.existsSync(`${pkg}.sha256`));
    const x = path.join(d, "x");
    execFileSync("pkgutil", ["--expand-full", pkg, x]);
    const comp = path.join(x, "maison-component.pkg");

    // What lands on the disk, owned by root, with only the launchers executable.
    const bom = execFileSync("lsbom", ["-p", "fmUG", path.join(comp, "Bom")], { encoding: "utf8" });
    const entry = (p) => bom.split("\n").find((l) => l.startsWith(`./${p}\t`));
    assert.match(entry("Library/Maison/bin/maison"), /\t100755\troot\twheel$/);
    assert.match(entry("Library/Maison/lib/maison.mjs"), /\t100644\troot\twheel$/);
    assert.match(entry("Library/Maison/bin/maison.cmd"), /\t100644\t/);
    assert.ok(entry("Library/Maison/manifest.json") && entry("Library/Maison/sha256sums"));
    assert.match(entry("usr/local/bin/maison"), /\t120755\troot\twheel$/);
    assert.equal(fs.readlinkSync(path.join(comp, "Payload/usr/local/bin/maison")), "/Library/Maison/bin/maison");
    assert.match(entry("Applications/Maison.app/Contents/MacOS/maison"), /\t100755\t/);
    assert.match(entry("Library/Maison/Maison Indicator.app/Contents/MacOS/MaisonIndicator"), /\t100755\troot\twheel$/);
    assert.match(entry("Applications/Utilities/Remove Maison.app/Contents/MacOS/remove-maison"), /\t100755\t/);
    assert.match(entry("Applications/Utilities/Remove Maison.app/Contents/Resources/remove-files"), /\t100755\troot/);
    for (const a of ["Maison.app", "Utilities/Remove Maison.app"]) execFileSync("plutil", ["-lint", path.join(comp, "Payload/Applications", a, "Contents/Info.plist")]);
    assert.doesNotMatch(bom, /node(\.exe)?\t|nssm|winsw|\.node\t/i, "no third-party program inside");

    // The component's identity, and the scripts with every placeholder filled in.
    const info = fs.readFileSync(path.join(comp, "PackageInfo"), "utf8");
    assert.match(info, new RegExp(`identifier="${PKG_TEST_ID.replaceAll(".", "\\.")}"`));
    assert.match(info, /version="0\.1\.0\.202612181430"/);
    assert.match(info, /<bundle [^>]*id="io\.github\.archrival2\.maison\.pkg\.test\.app"/);
    for (const f of ["Scripts/preinstall", "Scripts/postinstall", "Payload/Applications/Utilities/Remove Maison.app/Contents/Resources/remove-files"]) {
      assert.doesNotMatch(fs.readFileSync(path.join(comp, f), "utf8"), /@[A-Z_]+@/, `${f}: a placeholder left`);
    }
    assert.ok(fs.readFileSync(path.join(comp, "Scripts/postinstall"), "utf8").includes(`Maison needs ${NODE_RULE}.`));

    // The installer's own pages, in the pages' look: every file the distribution names is there.
    const named = [...fs.readFileSync(path.join(x, "Distribution"), "utf8").matchAll(/<(?:background|background-darkAqua|welcome|conclusion) file="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(named, ["background.png", "background-dark.png", "welcome.html", "conclusion.html"]);
    for (const f of named) assert.ok(fs.statSync(path.join(x, "Resources", f)).size > 300, f);

    // The installation check, run as Installer runs it, with stand-in file lists.
    const dist = fs.readFileSync(path.join(x, "Distribution"), "utf8");
    assert.match(dist, /<title>Maison 0\.1\.0 \(test build\)<\/title>/);
    const js = dist.match(/<script><!\[CDATA\[([\s\S]*?)\]\]><\/script>/)[1];
    const check = (present, home = "/Users/someone") => {
      const ctx = { system: { env: { HOME: home }, files: { fileExistsAtPath: (p) => present.includes(p) } }, my: { result: {} } };
      vm.runInNewContext(`${js}\nok = maisonCheck();`, ctx);
      return { ok: ctx.ok, ...ctx.my.result };
    };
    const clt = "/Library/Developer/CommandLineTools/usr/bin/git";
    assert.equal(check(["/opt/homebrew/bin/node", clt]).ok, true);
    assert.equal(check(["/Users/someone/.nvm/versions/node", "/opt/homebrew/bin/git"]).ok, true, "nvm's Node counts");
    const noNode = check([clt]);
    assert.equal(noNode.ok, false);
    assert.equal(noNode.type, "Fatal");
    assert.equal(noNode.title, "Maison needs Node");
    assert.ok(noNode.message.endsWith(`\n\n${NODE_RULE}: brew install node, or the installer from nodejs.org`), noNode.message);
    assert.ok(noNode.message.includes(NODE_RULE));
    const neither = check([], "/var/root");
    assert.equal(neither.title, "Maison needs Node and git");
    assert.match(neither.message, /xcode-select --install/);

    // postinstall against a stand-in volume: the files check, the Node it finds, and nothing to restart.
    const vol = path.join(d, "vol");
    fs.cpSync(path.join(comp, "Payload"), vol, { recursive: true, verbatimSymlinks: true });
    const post = (extra = {}) => spawnSync("sh", [path.join(comp, "Scripts/postinstall"), pkg, "/", vol, "/"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...extra } });
    let r = post();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Maison couldn't see your Node from the installer, so no service was restarted\. If Maison ran on this Mac before, open Maison in Applications and choose Repair in Health\./);
    // The console user's nvm Node counts, as it does for the installer's check.
    // With no one at the screen, postinstall uses SUDO_USER, as `sudo installer` sets it.
    const console_ = (execFileSync("/usr/sbin/scutil", { input: "show State:/Users/ConsoleUser\n", encoding: "utf8" }).match(/^  Name : (.*)$/m) ?? ["", ""])[1];
    const who = ["", "root", "loginwindow"].includes(console_) ? os.userInfo().username : console_;
    const home = (execFileSync("dscl", [".", "-read", `/Users/${who}`, "NFSHomeDirectory"], { encoding: "utf8" }).match(/NFSHomeDirectory: (.*)/) ?? [])[1];
    {
      assert.ok(home, `a home folder for ${who}`);
      const nvm = path.join(vol, home, ".nvm/versions/node/v24.5.0/bin");
      fs.mkdirSync(nvm, { recursive: true });
      fs.symlinkSync(process.execPath, path.join(nvm, "node"));
      r = post({ SUDO_USER: os.userInfo().username });
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stdout, /couldn't see your Node/);
      assert.match(r.stdout, /no Maison service is running/);
      fs.rmSync(path.join(vol, home.split("/")[1]), { recursive: true });
    }
    fs.mkdirSync(path.join(vol, "opt/homebrew/bin"), { recursive: true });
    fs.symlinkSync(process.execPath, path.join(vol, "opt/homebrew/bin/node"));
    r = post();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /no Maison service is running, so none was restarted/);
    // Setup opens for the person at the screen, and not for a command line (stand-in volumes never open anything).
    assert.match(post({ SUDO_USER: os.userInfo().username }).stdout, new RegExp(`maison: opening setup for ${who}`));
    assert.match(post({ SUDO_USER: os.userInfo().username, COMMAND_LINE_INSTALL: "1" }).stdout, /to set up this Mac or see what is new, open Maison in Applications, or run: maison setup/);
    // The app runs the install it belongs to, in the user's login shell, and is over at once; setup carries on.
    const app = path.join(vol, "Applications/Maison.app/Contents/MacOS/maison");
    const as = { HOME: path.join(d, "home"), SHELL: "/bin/zsh", PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` };
    fs.mkdirSync(as.HOME, { recursive: true });
    fs.writeFileSync(path.join(as.HOME, ".zshrc"), `export PATH="${path.dirname(process.execPath)}:$PATH"\n`);
    const bin = path.join(vol, "usr/local/bin/maison");
    fs.rmSync(bin);
    fs.writeFileSync(bin, `#!/bin/sh\nsleep 1; echo "ran: $*, node $(command -v node)"\n`, { mode: 0o755 });
    assert.equal(spawnSync(app, [], { env: as, stdio: "ignore", timeout: 900 }).status, 0, "it doesn't wait for setup");
    const log = path.join(as.HOME, "Library/Logs/Maison/setup.log");
    for (let i = 0; i < 50 && !/ran:/.test(fs.existsSync(log) ? fs.readFileSync(log, "utf8") : ""); i++) spawnSync("sleep", ["0.2"]);
    assert.ok(fs.readFileSync(log, "utf8").includes(`ran: setup --browser, node ${path.dirname(process.execPath)}`), fs.readFileSync(log, "utf8"));
    fs.writeFileSync(path.join(vol, "Library/Maison/setup-answers.json"), "{not json");
    r = post();
    assert.match(r.stderr, /isn't valid JSON, so setup didn't run/);
    assert.doesNotMatch(r.stderr, /SyntaxError|at JSON\.parse/, "no stack trace");
    assert.equal(fs.statSync(path.join(vol, "Library/Maison/setup-answers.json")).mode & 0o777, 0o600, "an unused answers file is private");
    fs.appendFileSync(path.join(vol, "Library/Maison/lib/maison.mjs"), "// changed\n");
    r = post();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /don't match the release's manifest/);

    // An older install's agent moves to Maison's label with its settings; other agents stay.
    const la = path.join(vol, "Users/someone/Library/LaunchAgents");
    fs.mkdirSync(la, { recursive: true });
    const plist = (label) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>EnvironmentVariables</key><dict><key>MAISON_HOME</key><string>/Users/someone/maison-data</string></dict></dict></plist>\n`;
    fs.writeFileSync(path.join(la, "com.maison.worker.plist"), plist("com.maison.worker"));
    fs.writeFileSync(path.join(la, "com.maison.container-arm.plist"), plist("com.maison.container-arm"));
    fs.writeFileSync(path.join(vol, "Library/Maison/lib/maison.mjs"), fs.readFileSync(path.join(comp, "Payload/Library/Maison/lib/maison.mjs")));
    fs.rmSync(path.join(vol, "Library/Maison/setup-answers.json"));
    r = post();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /moved the worker service of someone from com\.maison\.worker to io\.github\.archrival2\.maison\.worker/);
    assert.deepEqual(fs.readdirSync(la).sort(), ["com.maison.container-arm.plist", "io.github.archrival2.maison.worker.plist"]);
    const moved = fs.readFileSync(path.join(la, "io.github.archrival2.maison.worker.plist"), "utf8");
    assert.match(moved, /<key>Label<\/key>\s*<string>io\.github\.archrival2\.maison\.worker<\/string>/);
    assert.match(moved, /<string>\/Users\/someone\/maison-data<\/string>/, "its settings kept");

    // As root (id and sudo stand in, and sudo notes what it's asked for): what is in a user's own folders is done as
    // that user, a Node included. A folder of root's own is left alone.
    const shims = path.join(d, "shims");
    fs.mkdirSync(shims);
    fs.writeFileSync(path.join(shims, "id"), '#!/bin/sh\n[ "$*" = -u ] && { echo 0; exit; }\nexec /usr/bin/id "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(shims, "sudo"), `#!/bin/sh\necho "$*" >> "${d}/sudo.log"\nwhile [ "$1" != -- ]; do shift; done\nshift\nMAISON_TEST_AS=1 exec "$@"\n`, { mode: 0o755 });
    const nodeLink = path.join(vol, "opt/homebrew/bin/node");
    fs.rmSync(nodeLink);
    fs.writeFileSync(nodeLink, `#!/bin/sh\n[ -n "$MAISON_TEST_AS" ] || echo "$*" >> "${d}/as-root.log"\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    fs.renameSync(path.join(la, "io.github.archrival2.maison.worker.plist"), path.join(la, "com.maison.worker.plist"));
    r = post({ PATH: `${shims}:/usr/bin:/bin:/usr/sbin:/sbin` });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /moved the worker service of someone/);
    const asked = fs.readFileSync(path.join(d, "sudo.log"), "utf8");
    assert.ok(asked.includes(`-H -u #${process.getuid()} -- sh -c cp -p`), asked);
    assert.match(asked, /-H -u \S+ -- \S+\/opt\/homebrew\/bin\/node -e/);
    assert.ok(!fs.existsSync(path.join(d, "as-root.log")), "no Node runs as root");
    assert.doesNotMatch(fs.readFileSync(path.join(vol, "Applications/Utilities/Remove Maison.app/Contents/Resources/remove-files"), "utf8"), /"\$1"|maison\.mjs/, "nor when Maison is removed");

    // preinstall clears the old program files and keeps a waiting answers file.
    fs.writeFileSync(path.join(vol, "Library/Maison/setup-answers.json"), "{}");
    fs.writeFileSync(path.join(vol, "Library/Maison/lib/dropped.mjs"), "");
    r = spawnSync("sh", [path.join(comp, "Scripts/preinstall"), pkg, "/", vol, "/"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(path.join(vol, "Library/Maison")).sort(), ["previous.json", "setup-answers.json"]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(vol, "Library/Maison/previous.json"), "utf8")).version, "0.1.0", "which version the update replaces");
  } finally {
    rmQuiet(d);
  }
});
