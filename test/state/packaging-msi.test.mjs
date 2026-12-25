// The Windows MSI (packaging/windows). These checks read the WiX sources and the custom actions as text, so they run
// on every OS. The build itself runs on Windows (packaging/README.md, "The Windows MSI").
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, rmQuiet, SLOW, tmpDir } from "../helpers.mjs";
import { msiVersion } from "../../packaging/linux/tree.mjs";

const W = path.join(ROOT, "packaging", "windows");
const read = (...p) => fs.readFileSync(path.join(W, ...p), "utf8");
const pkg = read("Package.wxs");
const ui = read("Ui.wxs");
const cs = read("actions", "Actions.cs");
const prereqs = read("shared", "Prereqs.cs");
const wizard = read("ui", "Wizard.cs");
const changes = read("shared", "Changes.cs");
const win = read("ui", "Window.cs");
// XML namespaces are names, not addresses anything fetches.
const all = (pkg + ui + cs + prereqs + changes + wizard + win + read("launcher", "Launcher.cs") + read("build-msi.mjs")).replaceAll(/xmlns(:\w+)?=(["'])http:\/\/(wixtoolset\.org\/schemas|schemas\.microsoft\.com)\/[^"']+\2/g, "");

test("MSI versions: three numeric fields; a test build counts hours since 2026", () => {
  assert.deepEqual(msiVersion({ version: "0.2.0", testBuild: false }), { version: "0.2.0", channel: "release" });
  assert.deepEqual(msiVersion({ version: "0.2.0", testBuild: true, builtAt: "2026-01-02T01:30:00Z" }), { version: "0.2.25", channel: "test" });
  assert.throws(() => msiVersion({ version: "256.0.0", testBuild: false }), /at most 255/);
  assert.throws(() => msiVersion({ version: "0.2.0", testBuild: true, builtAt: "2025-12-31T00:00:00Z" }), /needs its build time/);
});

test("WiX is pinned to one version, and the owner's EULA acceptance is recorded in every project that uses it", () => {
  const proj = read("maison.wixproj");
  const ca = read("actions", "MaisonActions.csproj");
  const tools = JSON.parse(read(".config", "dotnet-tools.json"));
  const v = tools.tools.wix.version;
  assert.match(v, /^7\.\d+\.\d+$/);
  assert.equal(tools.tools.wix.rollForward, false);
  assert.match(proj, new RegExp(`Sdk="WixToolset\\.Sdk/${v.replaceAll(".", "\\.")}"`));
  for (const [name, text] of [["maison.wixproj", proj], ["MaisonActions.csproj", ca], ["MaisonUi.csproj", read("ui", "MaisonUi.csproj")]]) {
    assert.match(text, /<AcceptEula>wix7<\/AcceptEula>/, name);
    for (const m of text.matchAll(/Include="WixToolset\.[\w.]+" Version="([^"]+)"/g)) assert.equal(m[1], v, `${name}: ${m[0]}`);
  }
  assert.match(proj, /accepted the WiX v7 EULA .* on 2026-12-19/s);
  // Accepting is the owner's act, recorded in the projects: nothing runs `wix eula accept`.
  for (const f of ["build-msi.mjs", "Package.wxs", "maison.wixproj"]) assert.doesNotMatch(read(f), /\bwix\s+eula\s+accept\b/i, f);
});

test("the release and test MSIs have their own UpgradeCodes; a release removes a test build", () => {
  const codes = [...pkg.matchAll(/define UpgradeCode = "([0-9A-F-]{36})"/gi)].map((m) => m[1].toUpperCase());
  const guids = new Set([...pkg.matchAll(/\b[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\b/gi)].map((m) => m[0].toUpperCase()));
  assert.ok(codes.length >= 2, "both channels' UpgradeCodes");
  assert.equal(new Set(codes).size, codes.length, "distinct UpgradeCodes");
  assert.ok(guids.size >= 3, "UpgradeCodes and the PATH component's GUID");
  assert.match(pkg, new RegExp(`<Upgrade Id="${codes[1]}">`, "i"), "the release MSI finds test builds");
  assert.match(pkg, /<MajorUpgrade[^>]*AllowSameVersionUpgrades="yes"/);
});

test("every property the dialogs and sequences use is set by an action or declared", () => {
  const used = new Set([...(pkg + ui).matchAll(/\bMAISON_[A-Z_]+\b/g)].map((m) => m[0]));
  const declared = new Set([...pkg.matchAll(/<Property Id="(MAISON_[A-Z_]+)"/g), ...pkg.matchAll(/<PropertyRef Id="(MAISON_[A-Z_]+)"/g)].map((m) => m[1]));
  const set = new Set([...(cs + wizard).matchAll(/session\["(MAISON_[A-Z_]+)"\]\s*=/g)].map((m) => m[1]));
  const setByWindowsInstaller = new Set(["MAISON_TEST_BUILDS"]);
  const fromCommandLine = new Set(["MAISON_INSTALL_PREREQS", "MAISON_REMOVE_DATA", "MAISON_ROLE", "MAISON_URL", "MAISON_JOIN_CODE", "MAISON_DATA", "MAISON_WORK", "MAISON_FINGERPRINT", "MAISON_PORT", "MAISON_RUN_AS_SYSTEM", "MAISON_ANSWERS"]);
  for (const m of wizard.matchAll(/session\["(MAISON_[A-Z_]+)"\]\s*=(?!=)/g)) assert.match(pkg, new RegExp(`<Property Id="${m[1]}"[^>]*Secure="yes"`), `${m[1]}, which the window sets, is Secure`);
  for (const p of used) assert.ok(declared.has(p) || set.has(p) || fromCommandLine.has(p) || setByWindowsInstaller.has(p), `${p} is used but nothing sets it`);
  // The ones a user passes to msiexec, or the UI sets, must reach the server side.
  for (const p of fromCommandLine) assert.match(pkg, new RegExp(`<Property Id="${p}"[^>]*Secure="yes"`), `${p} is Secure`);
  assert.match(pkg, /<Property Id="MAISON_JOIN_CODE"[^>]*Hidden="yes"/, "the join code is hidden in logs");
});

test("each custom action named in the package exists in Actions.cs, and the deferred ones run in order", () => {
  for (const m of pkg.matchAll(/DllEntry="(\w+)"/g)) assert.match(cs, new RegExp(`public static ActionResult ${m[1]}\\(Session session\\)`), m[1]);
  const order = ["MaisonStopServices", "MaisonRemoveServices", "MaisonCheckManifest", "MaisonStartServices", "MaisonRunAnswers"];
  const where = (id) => {
    const m = pkg.match(new RegExp(`<Custom Action="${id}" (Before|After)="(\\w+)"`));
    assert.ok(m, `${id} is sequenced`);
    return m;
  };
  assert.deepEqual(where("MaisonStopServices").slice(1), ["After", "InstallInitialize"]);
  assert.deepEqual(where("MaisonRemoveServices").slice(1), ["Before", "RemoveFiles"]);
  assert.deepEqual(where("MaisonCheckManifest").slice(1), ["After", "InstallFiles"]);
  assert.deepEqual(where("MaisonStartServices").slice(1), ["After", "MaisonCheckManifest"]);
  assert.deepEqual(where("MaisonRunAnswers").slice(1), ["After", "MaisonStartServices"]);
  assert.equal(order.length, 5);
  // A failed installation: what was stopped starts again, after the old files are back.
  assert.deepEqual(where("MaisonStartAgain").slice(1), ["Before", "MaisonStopServices"]);
  assert.match(pkg, /<CustomAction Id="MaisonStartAgain"[^>]*DllEntry="StartServices" Execute="rollback"/);
  // An upgrade's old uninstall leaves the services; only a real removal runs setup uninstall.
  assert.match(pkg, /<Custom Action="MaisonRemoveServices"[^>]*Condition="REMOVE=&quot;ALL&quot; AND NOT UPGRADINGPRODUCTCODE"|<Custom Action="MaisonRemoveServices"[^>]*Condition="REMOVE = &quot;ALL&quot; AND NOT UPGRADINGPRODUCTCODE"/);
  // Any user may start a repair: no answers are taken in one, and no Node of theirs runs as SYSTEM.
  assert.match(pkg, /<Custom Action="MaisonRunAnswers"[^>]*Condition="NOT Installed AND NOT REMOVE"/);
  assert.match(pkg, /<SetProperty Id="MaisonStopServices" Value="INSTALLFOLDER=\[INSTALLFOLDER\];NODE=" After="PrepareDeferred"[^>]*Condition="Installed AND REMOVE &lt;&gt; &quot;ALL&quot;"/);
  assert.match(cs, /ReadAllLines\(StateFile\)\.Where\(l => Roles\.Any/, "only Maison's own services are started from the list");
  // The answers action carries the join code: its data is hidden.
  assert.match(pkg, /<CustomAction Id="MaisonRunAnswers"[^>]*HideTarget="yes"/);
});

test("the stop action adds to the list it restarts, so an upgrade restarts what the old version stopped", () => {
  const stop = cs.slice(cs.indexOf("public static ActionResult StopServices"), cs.indexOf("public static ActionResult StartServices"));
  assert.match(stop, /File\.Exists\(StateFile\) \? File\.ReadAllLines\(StateFile\)/);
  assert.doesNotMatch(stop, /var stopped = new List<string>\(\);/);
});

test("the prerequisite messages name each program, its winget command without --accept flags and a download page", () => {
  for (const [why, id] of [["Maison needs {rule}", "OpenJS.NodeJS.LTS"], ["Maison needs Git", "Git.Git"]]) {
    assert.ok(prereqs.includes(why), why);
    assert.match(prereqs, new RegExp(`Id = "${id.replaceAll(".", "\\.")}", Page = "https://[^"]+"`), `${id}: winget id and download page`);
  }
  assert.match(cs, /winget install --id \{n\.Id\} --exact/);
  assert.doesNotMatch(cs + pkg + ui + win, /--accept-\w/, "what the user reads has no --accept flags");
  // Only the installer's own button, the plain dialogs' and MAISON_INSTALL_PREREQS=1 accept agreements, and each says so.
  assert.equal([...prereqs.matchAll(/--accept-package-agreements --accept-source-agreements/g)].length, 1);
  assert.match(win, /By continuing, you accept its terms/);
  assert.match(win, /By continuing, you accept their terms/);
  assert.match(ui, /accepts the packages' agreements and the winget source's agreements for you/);
  assert.match(pkg, /MAISON_INSTALL_PREREQS=1\. It runs winget for each one and accepts the packages' and the winget source's agreements for you/);
  // Without winget: what's still missing, and where winget comes from.
  assert.match(cs, /App Installer from the Microsoft Store/);
});

test("the installer's window: its settings file, the logo, and no window in a quiet install", () => {
  // Without a file of this name the window never opens, and Windows Installer goes on without asking anything.
  assert.match(read("ui", "MaisonUi.csproj"), /<Content Include="EmbeddedUI\.config"/);
  assert.match(read("ui", "EmbeddedUI.config"), /useLegacyV2RuntimeActivationPolicy="true"[\s\S]*supportedRuntime version="v4\.0"/);
  assert.match(pkg, /<EmbeddedUI Id="\w+" SourceFile="\$\(Window\)"/);
  assert.match(wizard, /\(level & InstallUIOptions\.Full\) != InstallUIOptions\.Full \|\|[^;]*return false;/);
  // The logo is the one in brand/, here and on the pages: packaging/art/make.mjs makes both.
  const brand = (f) => fs.readFileSync(path.join(ROOT, "brand", f), "utf8");
  for (const f of ["maison.svg", "mark.svg"]) assert.ok(read("ui", "Art.cs").includes(/ d="([^"]+)"/.exec(brand(f))[1]), f);
  for (const f of ["maison.svg", "mark.svg", "icon-small.svg"]) assert.equal(fs.readFileSync(path.join(ROOT, "packages/coordinator/static", f), "utf8"), brand(f), f);
  // The top bar and a Mac's menu bar have it in one colour, a file for each state.
  for (const s of ["idle", "running", "failed", "unreachable"]) assert.ok(fs.existsSync(path.join(ROOT, "indicators/gnome/maison-indicator@maison/icons", `maison-${s}-symbolic.svg`)), s);
});

test("the tray app: in the package, closed before its files change, started again for who had it on, gone after a removal", () => {
  assert.match(read("maison.wixproj"), /<BindPath Include="\$\(Indicator\)" BindName="indicator" \/>/);
  assert.match(pkg, /<ComponentGroupRef Id="Indicator" \/>/);
  assert.match(pkg, /<Custom Action="CloseIndicator" Before="InstallValidate" \/>/);
  assert.match(pkg, /<CustomAction Id="StartIndicator"[^>]*Impersonate="yes" Return="asyncNoWait"/);
  assert.match(pkg, /<Custom Action="StartIndicator" After="MaisonRunAnswers" Condition="MAISON_INDICATOR_ON AND NOT REMOVE" \/>/);
  const removal = cs.slice(cs.indexOf("ActionResult RemoveServices"));
  assert.ok(removal.indexOf("RemoveIndicator(session)") >= 0 && removal.indexOf("RemoveIndicator(session)") < removal.indexOf("setup uninstall"));
  // It runs as the system account, so the data folder comes from the tasks; "gone" is only said after looking.
  assert.match(removal, /Select\(r => "maison-" \+ r\)\.Where\(Tasks\.ByAdministrator\)\.Select\(Tasks\.Data\)/);
  assert.match(read("ui/Wizard.cs"), /removeData != null \? Removed\(removeData\.Where\(Directory\.Exists\)/);
  // The same names as maison setup's (packages/cli/src/setup-indicator.ts).
  const cli = fs.readFileSync(path.join(ROOT, "packages/cli/src/setup-indicator.ts"), "utf8");
  assert.match(cli, /RUN_VALUE = "Maison"/);
  assert.match(cs, /RunValue = "Maison"/);
});

test("an update shows both versions and what is new, from the changelog in the release", () => {
  for (const p of ["MAISON_BUILD", "MAISON_CHANGES"]) {
    assert.match(read("build-msi.mjs"), new RegExp(`<Property Id="${p}"`));
    assert.match(pkg, new RegExp(`<PropertyRef Id="${p}"`));
  }
  assert.match(cs, /Changes\.Installed\(session\["INSTALLFOLDER"\]\)/);
  assert.match(cs, /"previous\.json"/);
});

test("Maison is in the Start menu, and opens setup in the browser as the person who starts it", () => {
  assert.match(pkg, /<Shortcut [^>]*Directory="ProgramMenuFolder" Name="Maison"/);
  assert.match(read("launcher", "Launcher.cs"), /setup --browser/);
  assert.match(read("launcher", "Maison.manifest"), /requestedExecutionLevel level="asInvoker"/);
});

test("the prerequisites dialog keeps Next off until everything is found; the remove dialog's box is off by default", () => {
  assert.match(ui, /<Control Id="Next"[^>]*DisableCondition="NOT MAISON_PREREQS_OK"[^>]*EnableCondition="MAISON_PREREQS_OK"/);
  assert.match(ui, /Control="Install" Event="DoAction" Value="InstallPrereqs"/);
  assert.match(ui, /Control="Recheck" Event="DoAction" Value="FindPrereqs"/);
  assert.match(ui, /Property="MAISON_REMOVE_DATA" CheckBoxValue="1"/);
  assert.doesNotMatch(pkg, /<Property Id="MAISON_REMOVE_DATA" Value=/, "no default value: the box starts empty");
  assert.match(pkg, /Installed OR REMOVE OR MAISON_PREREQS_OK/);
});

test("the MSI code assumes no machine: no hosts, addresses, user names or fixed drive paths", () => {
  assert.doesNotMatch(all, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, "no IP addresses");
  assert.doesNotMatch(all, /http:\/\//, "no plain http");
  assert.doesNotMatch(all, /[A-Z]:\\\\?(Users|Claude)\\/i, "no fixed user or work paths");
  // Deferred actions run as LocalSystem (that's Windows Installer), but the services' account is the user's choice:
  // runAsSystem is true only when MAISON_RUN_AS_SYSTEM=1 is passed, and nothing sets that property.
  assert.match(cs, /"runAsSystem\\": \{\(kv\.Value == "1" \? "true" : "false"\)\}/);
  assert.doesNotMatch(pkg, /<Property Id="MAISON_RUN_AS_SYSTEM"[^>]*Value=/);
  assert.doesNotMatch(cs, /session\["MAISON_RUN_AS_SYSTEM"\]\s*=/);
});

test("build-msi refuses off Windows with a reason", { skip: process.platform === "win32" && "on Windows it builds" }, () => {
  const r = spawnSync(process.execPath, [path.join(W, "build-msi.mjs"), path.join(ROOT, "no-such-release")], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the MSI is built on Windows/);
});

const windows = { timeout: 120_000 * SLOW, skip: process.platform !== "win32" && "Windows only" };

test("the system account runs only what administrators alone can change, and only for tasks they made", windows, (t) => {
  if (spawnSync("dotnet", ["--version"]).status !== 0) return t.skip("no .NET SDK on this PC");
  const dir = tmpDir("bm-msi-");
  t.after(() => rmQuiet(dir));
  const at = path.join(ROOT, "test", "fixtures", "installer-checks");
  const built = spawnSync("dotnet", ["build", path.join(at, "checks.csproj"), "-c", "Release", "-o", path.join(dir, "out"), `-p:BaseIntermediateOutputPath=${path.join(dir, "obj")}${path.sep}`, "-v", "q", "--nologo"], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const ask = (...args) => spawnSync(path.join(dir, "out", "checks.exe"), args, { encoding: "utf8" }).stdout.trim().split(/\r?\n/);
  // A copy of Windows' own program in this user's folder, a folder that anyone may add to, and one that isn't there.
  const mine = path.join(dir, "node.exe");
  fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), mine);
  assert.deepEqual(ask("node", path.join(process.env.SystemRoot, "System32", "whoami.exe"), mine, path.join(dir, "nothing.exe")), ["True", "False", "False"]);
  const node = path.join(process.env.ProgramFiles, "nodejs", "node.exe");
  if (fs.existsSync(node)) assert.deepEqual(ask("node", node), ["True"], "Node as its own installer puts it");
  // This user's own task, made without administrator rights, and none.
  const name = `maison-test-${process.pid}`;
  const made = spawnSync("schtasks.exe", ["/create", "/tn", name, "/tr", "whoami.exe", "/sc", "once", "/st", "00:00", "/f"], { encoding: "utf8" });
  t.after(() => spawnSync("schtasks.exe", ["/delete", "/tn", name, "/f"]));
  const elevated = spawnSync("net.exe", ["session"], { stdio: "ignore" }).status === 0;
  assert.deepEqual(ask("task", name, `${name}-none`), [made.status === 0 && elevated ? "True" : "False", "False"], made.stderr);
});

test("a git.exe lying in the project isn't the git that Maison runs", windows, (t) => {
  const dir = tmpDir("bm-git-");
  t.after(() => rmQuiet(dir));
  fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), path.join(dir, "git.exe"));
  const code = `import "@maison/shared/node-check"; import { spawnSync } from "node:child_process"; console.log(spawnSync("git", ["--version"], { cwd: ${JSON.stringify(dir)}, encoding: "utf8" }).stdout)`;
  const f = path.join(ROOT, "packages", "cli", `.git-${process.pid}.mjs`);
  t.after(() => fs.rmSync(f, { force: true }));
  fs.writeFileSync(f, code);
  const env = { ...process.env };
  delete env.NoDefaultCurrentDirectoryInExePath;
  assert.match(spawnSync(process.execPath, [f], { cwd: dir, env, encoding: "utf8" }).stdout, /^git version/);
});
