// A stand-in for Godot 4 in tests (step 7), speaking the parts of its command line and output Maison uses. It
// pretends to be one machine's install, from host.json beside it:
//   {"version": "4.8", "mono": false, "templates": ["windows", "linux", "macos", "web"], "broken": false}
// (broken: it can't run a project, e.g. no GPU driver for even a headless start). Every run is logged to runs.log.
//   --headless --version                                   4.8.stable[.mono].official.fa4e00001
//   --path P --script res://maison_probe.gd -- MODE ...    Maison's probe (plugins/tools/godot/probe): headless,
//                                                          dotnet, export PRESET FILE (as the real probe prints)
//   --path P --import                                      writes P/.godot/ (as Godot does)
//   --path P --quit                                        "SCRIPT ERROR" for a .gd with SYNTAX_ERROR in it, and exit
//                                                          code 0 (as Godot does)
//   --path P DIR/check.tscn                                Maison's check: the same, and exit code 1
//   --path P -s res://addons/gut/gut_cmdln.gd ... -gjunit_xml_file=F           GUT (its console output and JUnit)
//   --path P -s -d res://addons/gdUnit4/bin/GdUnitCmdTool.gd ... -a D -rd R    GdUnit4 (R/report_1/results.xml)
//   --path P --script <plugin>/export.gd -- TARGET OUT     the godot-export plugin's script, its output and files
// The tests are judged as the generated sample's (test/fixtures/godot-sample): Calc.add(2, 3) is 5.
import fs from "node:fs";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const host = { version: "4.8", mono: false, templates: ["windows", "linux", "macos", "web"], broken: false, ...JSON.parse(fs.existsSync(path.join(here, "host.json")) ? fs.readFileSync(path.join(here, "host.json"), "utf8") : "{}") };
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(here, "runs.log"), argv.join(" ") + "\n");
const dd = argv.indexOf("--");
const user = dd >= 0 ? argv.slice(dd + 1) : [];
const args = dd >= 0 ? argv.slice(0, dd) : argv;
const val = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const opt = (p) => args.find((a) => a.startsWith(p))?.slice(p.length);
const ver = `${host.version}.stable${host.mono ? ".mono" : ""}.official.fa4e00001`;
const project = val("--path");
const banner = () => console.log(`Godot Engine v${ver} - https://godotengine.org\n`);

if (args.includes("--version")) {
  console.log(ver);
  process.exit(0);
}
if (host.broken) {
  console.log("ERROR: Unable to create DisplayServer, all display drivers failed.");
  process.exit(1);
}
banner();
if (project && !fs.existsSync(path.join(project, "project.godot"))) {
  console.log(`Invalid project path specified: "${project}", aborting.`);
  process.exit(1);
}
// Godot writes into the project it runs (its import cache).
if (project) fs.mkdirSync(path.join(project, ".godot"), { recursive: true });

const PLATFORM = { "Windows Desktop": "windows", Linux: "linux", macOS: "macos", Web: "web" };
/** Why this install can't export a target (as Godot says it), or "". */
const cannot = (target) =>
  host.mono && target === "web"
    ? "Exporting to Web is currently not supported in Godot 4 when using C#/.NET. Use Godot 3 to target Web with C#/Mono instead. If this project does not use C#, use a non-C# editor build to export the project."
    : !host.templates.includes(target)
      ? `No export template found at the expected path: editor_data/export_templates/${ver.replace(/\.official.*/, "")}/${target}_release.zip`
      : "";

const script = val("--script") ?? (args.includes("-s") ? args[args.indexOf("-s") + 1] === "-d" ? args[args.indexOf("-s") + 2] : args[args.indexOf("-s") + 1] : undefined);

if (script === "res://maison_probe.gd") {
  const [mode, preset, file] = user;
  if (mode === "headless") console.log(`MAISON_GODOT_RAN ${host.version}-stable (official)`);
  else if (mode === "dotnet") console.log(host.mono ? `MAISON_GODOT_DOTNET ${host.version}-stable (official)` : "maison-probe: no C# in this build (the standard one)");
  else if (mode === "export") {
    const why = cannot(PLATFORM[preset]);
    if (why) console.log(`maison-probe: ${preset} export failed (exit 1): ${why}`);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.alloc(70_000, 1));
      console.log(`MAISON_GODOT_EXPORTED ${preset} 70000 bytes`);
    }
  }
  process.exit(0);
}

if (args.includes("--import")) {
  console.log("[ DONE ] loading_editor_layout");
  process.exit(0);
}

/** The generated sample's tests: [file, name, line, ok] per test function. */
function tests(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith(".gd")) {
        const lines = fs.readFileSync(path.join(d, e.name), "utf8").split("\n");
        lines.forEach((l, i) => {
          const fn = l.match(/^func (test_\w+)/);
          if (!fn) return;
          const body = lines.slice(i + 1).findIndex((x) => x.trim());
          const at = i + 1 + body;
          const want = lines[at].match(/Calc\.add\(2, 3\)\)?[,.]\s*(?:is_equal\()?(\d+)/);
          out.push({ file: path.relative(project, path.join(d, e.name)).replace(/\\/g, "/"), name: fn[1], line: at + 1, ok: !want || want[1] === "5", want: want?.[1] });
        });
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

if (script === "res://addons/gut/gut_cmdln.gd") {
  const dir = path.join(project, (opt("-gdir=") ?? "res://test").replace("res://", ""));
  const ts = tests(dir);
  console.log(`---  GUT  ---\nGodot version:  ${host.version}.0\nGUT version:  9.6.1\n`);
  for (const t of ts) console.log(`* ${t.name}${t.ok ? "" : `\n    [Failed]:  [5] expected to equal [${t.want}]:  2 + 3\n      at line ${t.line}`}`);
  const bad = ts.filter((t) => !t.ok);
  console.log(`\nTotals\n------\nTests                 ${ts.length}\nPassing Tests         ${ts.length - bad.length}\nFailing Tests         ${bad.length}\n`);
  const xmlFile = opt("-gjunit_xml_file=");
  if (xmlFile) {
    const cases = ts.map((t) => `      <testcase name="${t.name}" assertions="1" status="${t.ok ? "pass" : "fail"}" classname="${t.file}" time="0.0005" >\n${t.ok ? "" : `      <failure message="failed"><![CDATA[[5] expected to equal [${t.want}]:  2 + 3\n            at line ${t.line}]]></failure>`}</testcase>`).join("\n");
    fs.mkdirSync(path.dirname(xmlFile), { recursive: true });
    fs.writeFileSync(xmlFile, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="GutTests" failures="${bad.length}" tests="${ts.length}" >\n  <testsuite name="test" tests="${ts.length}" failures="${bad.length}" skipped="0" time="0.001" >\n${cases}\n  </testsuite>\n</testsuites>\n`);
    console.log(`Results saved to ${xmlFile}`);
  }
  process.exit(bad.length ? 1 : 0);
}

if (script === "res://addons/gdUnit4/bin/GdUnitCmdTool.gd") {
  const dir = path.join(project, (val("-a") ?? "res://test").replace("res://", ""));
  const ts = tests(dir);
  const bad = ts.filter((t) => !t.ok);
  for (const t of ts) console.log(`  res://${t.file} > ${t.name} ${t.ok ? "PASSED" : `FAILED\n  Report:\n  Expecting:\n ${t.want}\n but was\n 5\tat '${t.name}' in res://${t.file}:${t.line}`}`);
  console.log(`\nOverall Summary: ${ts.length} test cases | 0 errors | ${bad.length} failures | 0 flaky | 0 skipped | 0 orphans |`);
  const rd = val("-rd");
  if (rd) {
    const cases = ts.map((t) => `\t\t<testcase name="${t.name}" classname="${path.basename(t.file, ".gd")}" time="0.002">${t.ok ? "" : `\n\t\t\t<failure message="FAILED: res://${t.file}:${t.line}" type="FAILURE">\n<![CDATA[\nExpecting:\n ${t.want}\n but was\n 5\n\tat '${t.name}' in res://${t.file}:${t.line}\n]]>\n\t\t\t</failure>\n\t\t`}</testcase>`).join("\n");
    fs.mkdirSync(path.join(rd, "report_1"), { recursive: true });
    fs.writeFileSync(path.join(rd, "report_1", "results.xml"), `<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites id="x" name="report_1" tests="${ts.length}" failures="${bad.length}" skipped="0" flaky="0" time="0.000">\n\t<testsuite id="0" name="suite" package="test" tests="${ts.length}" failures="${bad.length}" errors="0" skipped="0" flaky="0" time="0.010">\n${cases}\n\t</testsuite>\n</testsuites>\n`);
  }
  process.exit(bad.length ? 100 : fs.existsSync(path.join(project, "orphans.gd")) ? 101 : 0);
}

if (script && script.endsWith("export.gd")) {
  const [target, out] = user;
  const why = cannot(target);
  if (why) {
    console.log(`maison-godot: ${target} not exported (exit 1): ${why}\nmaison-godot: not exported (${why})`);
    process.exit(1);
  }
  const name = (fs.readFileSync(path.join(project, "project.godot"), "utf8").match(/config\/name="([^"]+)"/)?.[1] ?? "game").replace(/[^\w-]/g, "_");
  const file = { windows: `${name}.exe`, linux: `${name}.x86_64`, macos: `${name}.zip`, web: "index.html" }[target];
  fs.mkdirSync(out, { recursive: true });
  const head = { windows: "MZ", linux: "\x7fELF", macos: "PK\x03\x04", web: "<html>" }[target];
  fs.writeFileSync(path.join(out, file), Buffer.concat([Buffer.from(head, "latin1"), Buffer.alloc(70_000, target.charCodeAt(0))]));
  if (target !== "macos") fs.writeFileSync(path.join(out, file.replace(/\.\w+$/, ".pck")), "GDPC" + "x".repeat(100));
  if (target === "web") fs.writeFileSync(path.join(out, "index.wasm"), "\0asm" + "x".repeat(100));
  const files = fs.readdirSync(out).length;
  console.log(`maison-godot: ${target} exported ${file} (70000 bytes, preset "${Object.keys(PLATFORM).find((k) => PLATFORM[k] === target)}")\nmaison-godot: exported (${file}, ${files} files, 0.1 MB)`);
  process.exit(0);
}

if (args.at(-1).endsWith("check.tscn")) {
  const bad = fs.readdirSync(project).filter((f) => f.endsWith(".gd") && fs.readFileSync(path.join(project, f), "utf8").includes("SYNTAX_ERROR"));
  for (const f of bad) console.log(`SCRIPT ERROR: Parse Error: Unexpected identifier "SYNTAX_ERROR".\n   at: GDScript::reload (res://${f}:3)\nmaison: res://${f} doesn't load`);
  process.exit(bad.length ? 1 : 0);
}

if (args.includes("--quit")) {
  const bad = fs.readdirSync(project).find((f) => f.endsWith(".gd") && fs.readFileSync(path.join(project, f), "utf8").includes("SYNTAX_ERROR"));
  if (bad) {
    console.log(`SCRIPT ERROR: Parse Error: Unexpected identifier "SYNTAX_ERROR".\n   at: GDScript::reload (res://${bad}:3)`);
  }
  process.exit(0);
}
console.log(`fake godot: don't know ${argv.join(" ")}`);
process.exit(2);
