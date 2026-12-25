#!/usr/bin/env node
// A generated Godot sample (step 7): a tiny game with a GDScript class, tests for it (GUT or GdUnit4), and export
// presets for Windows, Linux, macOS and Web. The test framework itself is not generated: --addons names a folder
// holding it (addons/gut or addons/gdUnit4, as its release unpacks), copied in.
//   node make-sample.mjs DIR [--runner gut|gdunit4] [--broken] [--addons FOLDER] [--csharp]
import fs from "node:fs";
import path from "node:path";

export function makeGodotSample(dir, { runner = "gut", broken = false, addons, csharp = false } = {}) {
  const w = (f, s) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), s.replace(/^\n/, ""));
  };
  w("project.godot", `
config_version=5

[application]

config/name="maison-sample"
run/main_scene="res://main.tscn"
${runner === "gdunit4" ? '\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdUnit4/plugin.cfg")\n' : ""}
[rendering]

renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
textures/vram_compression/import_etc2_astc=true
${csharp ? '\n[dotnet]\n\nproject/assembly_name="maison-sample"\n' : ""}`);
  w("calc.gd", `
class_name Calc
extends RefCounted

static func add(a: int, b: int) -> int:
	return a + b

static func scale(v: Vector2, k: float) -> Vector2:
	return v * k
`);
  w("main.tscn", `
[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://main.gd" id="1"]

[node name="Main" type="Node"]
script = ExtResource("1")
`);
  w("main.gd", `
extends Node

# The exported game prints a sum and quits: a check that the export runs.
func _ready() -> void:
	print("maison-sample: 2 + 3 = %d" % Calc.add(2, 3))
	get_tree().quit()
`);
  const presets = [
    ["Windows Desktop", 'binary_format/architecture="x86_64"'],
    ["Linux", 'binary_format/architecture="x86_64"'],
    ["macOS", 'binary_format/architecture="universal"\napplication/bundle_identifier="org.maison.sample"\ncodesign/codesign=1\nnotarization/notarization=0'],
    ["Web", "variant/thread_support=false\nvram_texture_compression/for_desktop=true"],
  ];
  w("export_presets.cfg", presets.map(([n, o], i) => `[preset.${i}]\n\nname="${n}"\nplatform="${n}"\nrunnable=true\nexport_filter="all_resources"\ninclude_filter=""\nexclude_filter="addons/*, test/*"\nexport_path=""\n\n[preset.${i}.options]\n\n${o}\n`).join("\n"));
  const wrong = broken ? 6 : 5;
  if (runner === "gut")
    w("test/test_calc.gd", `
extends GutTest

func test_add() -> void:
	assert_eq(Calc.add(2, 3), ${wrong}, "2 + 3")

func test_scale() -> void:
	assert_eq(Calc.scale(Vector2(1, 2), 2.0), Vector2(2, 4))
`);
  else
    w("test/calc_test.gd", `
extends GdUnitTestSuite

func test_add() -> void:
	assert_int(Calc.add(2, 3)).is_equal(${wrong})

func test_scale() -> void:
	assert_vector(Calc.scale(Vector2(1, 2), 2.0)).is_equal(Vector2(2, 4))
`);
  if (addons) fs.cpSync(addons, path.join(dir, "addons"), { recursive: true });
  w(".gitignore", ".godot/\n");
  return dir;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("make-sample.mjs")) {
  const a = process.argv.slice(2);
  const opt = (n) => (a.includes(n) ? a[a.indexOf(n) + 1] : undefined);
  if (!a[0]) {
    console.error("usage: node make-sample.mjs DIR [--runner gut|gdunit4] [--broken] [--addons FOLDER] [--csharp]");
    process.exit(2);
  }
  makeGodotSample(a[0], { runner: opt("--runner") ?? "gut", broken: a.includes("--broken"), addons: opt("--addons"), csharp: a.includes("--csharp") });
  console.log(`sample written to ${a[0]}`);
}
