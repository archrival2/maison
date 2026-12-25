extends Node

# The exported game: says it ran, and quits.
func _ready() -> void:
	print("MAISON_GODOT_GAME_RAN")
	get_tree().quit()
