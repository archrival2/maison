# Loads every script of the project once, inside the running project, so that its global scripts are known (Godot's own
# --check-only knows none of them). Godot itself ends with 0 when a script doesn't parse. Left out: add-ons, folders
# with a .gdignore file, other projects inside this one, and script templates.
extends Node

func _ready():
	var bad = 0
	var all = 0
	var folders = ["res://"]
	while folders:
		var at = folders.pop_back()
		for d in DirAccess.get_directories_at(at):
			var dir = at.path_join(d)
			if not d.begins_with(".") and dir != "res://addons" and dir != "res://script_templates" and not FileAccess.file_exists(dir.path_join(".gdignore")) and not FileAccess.file_exists(dir.path_join("project.godot")):
				folders.append(dir)
		for f in DirAccess.get_files_at(at):
			if not f.ends_with(".gd"):
				continue
			all += 1
			var script = load(at.path_join(f))
			# An abstract script (Godot 4.5) can't be instantiated either.
			if script == null or not (script.can_instantiate() or (script.has_method("is_abstract") and script.call("is_abstract"))):
				bad += 1
				printerr("maison: %s doesn't load" % at.path_join(f))
	print("maison: %d scripts checked, %d broken" % [all, bad])
	get_tree().quit(1 if bad else 0)
