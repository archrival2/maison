extends SceneTree

# One target of `maison godot-export`, run by the worker as:
#   godot --headless --path PROJECT --script <def>/export.gd -- TARGET OUTDIR
# Imports the project, exports it with the project's own preset for the target (or a default one when it has
# none), and checks what was written: the format (a Windows or Linux program, a macOS app in a zip, a web page with
# its WebAssembly), the project's pack beside it, and a plausible size. Says which in one line for the job's result.

const PLATFORM := {"windows": "Windows Desktop", "linux": "Linux", "macos": "macOS", "web": "Web"}
const DEFAULTS := {
	"windows": "binary_format/architecture=\"x86_64\"",
	"linux": "binary_format/architecture=\"x86_64\"",
	"macos": "binary_format/architecture=\"universal\"\napplication/bundle_identifier=\"org.example.%s\"\ncodesign/codesign=1\nnotarization/notarization=0",
	"web": "variant/thread_support=false\nvram_texture_compression/for_desktop=true",
}

func _init() -> void:
	var a := OS.get_cmdline_user_args()
	if a.size() < 2 or not PLATFORM.has(a[0]):
		printerr("maison-godot: usage: export.gd -- windows|linux|macos|web OUTDIR")
		quit(2)
		return
	quit(run(a[0], a[1]))

func run(target: String, outdir: String) -> int:
	var root := ProjectSettings.globalize_path("res://")
	var name := _slug(str(ProjectSettings.get_setting("application/config/name", "game")))
	var preset := _preset(target, name)
	var file := outdir.path_join({"windows": name + ".exe", "linux": name + ".x86_64", "macos": name + ".zip", "web": "index.html"}[target])
	DirAccess.make_dir_recursive_absolute(outdir)
	var godot := OS.get_executable_path()
	var out := []
	# Import first: a fresh checkout has no .godot/ (a warm one keeps it, and this is quick).
	OS.execute(godot, ["--headless", "--path", root, "--import"], out, true)
	out = []
	var code := OS.execute(godot, ["--headless", "--path", root, "--export-release", preset, file], out, true)
	print("\n".join(out))
	var why := check(target, file)
	if why != "":
		var said := reason("\n".join(out))
		print("maison-godot: %s not exported (exit %d): %s" % [target, code, said if said != "" else why])
		print("maison-godot: not exported (%s)" % (said if said != "" else why))
		return 1
	var size := _size(file)
	print("maison-godot: %s exported %s (%d bytes, preset \"%s\")" % [target, file.get_file(), size, preset])
	# For the group's result: one line per target (the plugin's remark), with everything the export wrote.
	var total := 0
	var files := DirAccess.get_files_at(outdir)
	for f in files:
		total += _size(outdir.path_join(f))
	print("maison-godot: exported (%s, %d files, %.1f MB)" % [file.get_file(), files.size(), total / 1048576.0])
	return 0

# The first 4 bytes of a file (its magic), empty when there is none.
static func _head(p: String) -> PackedByteArray:
	var f := FileAccess.open(p, FileAccess.READ)
	return f.get_buffer(4) if f else PackedByteArray()

static func _size(p: String) -> int:
	var f := FileAccess.open(p, FileAccess.READ)
	return f.get_length() if f else 0

func _slug(s: String) -> String:
	var r := ""
	for c in s:
		r += c if (c.is_valid_identifier() or c.is_valid_int() or c == "-") else "_"
	return r if r != "" else "game"

# The project's preset for the target's platform (the first), else a default one added to this checkout's file.
func _preset(target: String, name: String) -> String:
	var path := "res://export_presets.cfg"
	var cfg := ConfigFile.new()
	cfg.load(path)
	var n := 0
	for s in cfg.get_sections():
		if s.begins_with("preset.") and not s.ends_with(".options"):
			n += 1
			if cfg.get_value(s, "platform", "") == PLATFORM[target]:
				return str(cfg.get_value(s, "name"))
	var pname: String = "maison %s" % target
	var opts: String = DEFAULTS[target] % name if target == "macos" else DEFAULTS[target]
	var f := FileAccess.open(path, FileAccess.READ_WRITE if FileAccess.file_exists(path) else FileAccess.WRITE)
	f.seek_end()
	f.store_string("\n[preset.%d]\n\nname=\"%s\"\nplatform=\"%s\"\nrunnable=false\nexport_filter=\"all_resources\"\ninclude_filter=\"\"\nexclude_filter=\"\"\nexport_path=\"\"\n\n[preset.%d.options]\n\n%s\n" % [n, pname, PLATFORM[target], n, opts])
	f.close()
	print("maison-godot: no %s preset in export_presets.cfg; exporting with a default one" % PLATFORM[target])
	return pname

# "" when the file is what the target makes, else why not.
static func check(target: String, file: String) -> String:
	if not FileAccess.file_exists(file):
		return "no %s written" % file.get_file()
	var fa := FileAccess.open(file, FileAccess.READ)
	var size := fa.get_length()
	var b := fa.get_buffer(4096)
	fa.seek(max(0, size - 4))
	var tail := fa.get_buffer(4)
	fa.close()
	var pck := file.get_basename() + ".pck"
	var packed := _head(pck).get_string_from_ascii() == "GDPC"
	# A pack can be embedded in the program instead: then the program ends with its magic.
	var embedded := size > 4 and tail.get_string_from_ascii() == "GDPC"
	match target:
		"windows":
			if b.slice(0, 2).get_string_from_ascii() != "MZ":
				return "%s is not a Windows program (no MZ header)" % file.get_file()
			if not packed and not embedded:
				return "no project pack (%s) beside or in it" % pck.get_file()
		"linux":
			if b.slice(0, 4) != PackedByteArray([0x7F, 0x45, 0x4C, 0x46]):
				return "%s is not a Linux program (no ELF header)" % file.get_file()
			if not packed and not embedded:
				return "no project pack (%s) beside or in it" % pck.get_file()
		"macos":
			var z := ZIPReader.new()
			if z.open(file) != OK:
				return "%s is not a zip" % file.get_file()
			var app := false
			var pack := false
			for f in z.get_files():
				app = app or f.contains(".app/Contents/MacOS/")
				pack = pack or (f.contains(".app/Contents/Resources/") and f.ends_with(".pck"))
			z.close()
			if not app:
				return "%s holds no .app with a program" % file.get_file()
			if not pack:
				return "the app in %s has no project pack" % file.get_file()
		"web":
			var wasm := _head(file.get_basename() + ".wasm")
			if wasm != PackedByteArray([0x00, 0x61, 0x73, 0x6D]):
				return "no WebAssembly module beside %s" % file.get_file()
			if not packed:
				return "no project pack (%s) beside it" % pck.get_file()
			if not b.get_string_from_utf8().contains("<html"):
				return "%s is not a web page" % file.get_file()
			return ""
	if size < 64 * 1024:
		return "%s is only %d bytes" % [file.get_file(), size]
	return ""

# Godot's own reason a preset can't export: the lines after "configuration errors:", or its first export error.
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
			if t == "" or t.begins_with("at:") or t.begins_with("ERROR"):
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
