extends SceneTree

# Maison's probe (plugins/tools/godot/tool.jsonc), run as: godot --headless --path <copy> --script res://maison_probe.gd -- MODE ...
#   headless              a real headless run: prints the engine's version
#   dotnet                the .NET build (C# support compiled in)
#   export PRESET FILE    exports the project with a preset (as its own headless Godot) and checks the file it wrote
func _init() -> void:
	var a := OS.get_cmdline_user_args()
	var mode: String = a[0] if a.size() > 0 else "headless"
	match mode:
		"headless":
			print("MAISON_GODOT_RAN %s" % Engine.get_version_info().string)
		"dotnet":
			if ClassDB.class_exists("CSharpScript"):
				print("MAISON_GODOT_DOTNET %s" % Engine.get_version_info().string)
			else:
				print("maison-probe: no C# in this build (the standard one)")
		"export":
			_export(a[1], a[2])
	quit()

func _export(preset: String, file: String) -> void:
	DirAccess.make_dir_recursive_absolute(file.get_base_dir())
	var out := []
	var code := OS.execute(OS.get_executable_path(), ["--headless", "--path", ProjectSettings.globalize_path("res://"), "--export-release", preset, file], out, true)
	var why := check(preset, file)
	if why == "":
		print("MAISON_GODOT_EXPORTED %s %d bytes" % [preset, FileAccess.get_file_as_bytes(file).size()])
	else:
		var said := reason("\n".join(out))
		print("maison-probe: %s export failed (exit %d): %s" % [preset, code, said if said != "" else why])

# Godot's own reason a preset can't export: the lines after "configuration errors:" (a missing template names its
# path there), or its first export error.
static func reason(out: String) -> String:
	var lines := out.replace("\r", "").split("\n")
	var got := []
	var on := false
	for l in lines:
		var t := l.strip_edges()
		if t.contains("due to configuration errors"):
			on = true
			continue
		if on:
			if t == "" or t.begins_with("at:") or t.begins_with("ERROR") or t.contains("RemoteException"):
				if got.size() > 0:
					break
				continue
			got.append(t)
	if got.size() > 0:
		return " ".join(got)
	for l in lines:
		if l.contains("ERROR:") and not l.contains("_filter"):
			return l.strip_edges().trim_prefix("ERROR: ")
	return ""

# "" when the file is what the preset makes, else why not: the right format, a plausible size, the parts beside it.
static func check(preset: String, file: String) -> String:
	if not FileAccess.file_exists(file):
		return "no %s written" % file.get_file()
	var b := FileAccess.get_file_as_bytes(file)
	var head := b.slice(0, 4)
	var pck := file.get_basename() + ".pck"
	match preset:
		"Windows Desktop":
			if head.slice(0, 2) != PackedByteArray([0x4D, 0x5A]):
				return "%s is not a Windows program (no MZ header)" % file.get_file()
			if not FileAccess.file_exists(pck):
				return "no %s beside it" % pck.get_file()
		"Linux":
			if head != PackedByteArray([0x7F, 0x45, 0x4C, 0x46]):
				return "%s is not a Linux program (no ELF header)" % file.get_file()
			if not FileAccess.file_exists(pck):
				return "no %s beside it" % pck.get_file()
		"macOS":
			var z := ZIPReader.new()
			if z.open(file) != OK:
				return "%s is not a zip" % file.get_file()
			var app := false
			for f in z.get_files():
				if f.contains(".app/Contents/MacOS/"):
					app = true
			z.close()
			if not app:
				return "%s holds no .app with a program" % file.get_file()
		"Web":
			var wasm := FileAccess.get_file_as_bytes(file.get_basename() + ".wasm")
			if wasm.slice(0, 4) != PackedByteArray([0x00, 0x61, 0x73, 0x6D]):
				return "no WebAssembly module beside %s" % file.get_file()
			if not FileAccess.file_exists(pck):
				return "no %s beside it" % pck.get_file()
	if b.size() < 1024:
		return "%s is only %d bytes" % [file.get_file(), b.size()]
	return ""
