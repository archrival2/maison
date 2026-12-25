# Run by Blender before it renders a piece (maison's blender-render plugin): fail early on missing files, render
# every frame asked for (overwrite, no placeholders), and put Cycles on the device asked for.
# Args after "--": DEVICE (OPTIX, CUDA, HIP, ONEAPI, METAL or CPU).
import bpy, os, sys
argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
device = (argv[0] if argv else "CPU").upper()
scene = bpy.context.scene

def own(p):
    """This Blender's copy of a file that comes with Blender, or None. A scene keeps the path it had where it was
    saved, and every scene names one of the brush files."""
    _, found, rest = p.replace("\\", "/").rpartition("/datafiles/assets/")
    copy = os.path.join(bpy.utils.system_resource("DATAFILES"), "assets", *rest.split("/"))
    return copy if found and os.path.exists(copy) else None


missing = []
# Blender's own nodes that the scene uses: connect them to this Blender, or they would be left out of the picture.
for lib in list(bpy.data.libraries):
    p = bpy.path.abspath(lib.filepath)
    if not os.path.exists(p) and own(p):
        try:
            lib.filepath = own(p)
            lib.reload()
            gone = any(i.is_missing for i in lib.users_id)
        except RuntimeError:  # Blender would go on and render without them
            gone = True
        if gone:
            missing.append(p)
for p in bpy.utils.blend_paths(absolute=True, packed=False, local=False):
    if p and "<" not in p and "#" not in p and not os.path.exists(bpy.path.abspath(p)) and not own(p):
        missing.append(p)
if missing:
    for p in missing:
        print("MAISON_MISSING", p, flush=True)
    sys.stdout.flush()
    os._exit(3)
scene.frame_step = 1
scene.render.use_overwrite = True
scene.render.use_placeholder = False
if scene.render.engine == "CYCLES":
    prefs = bpy.context.preferences.addons["cycles"].preferences
    if device in ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"):
        prefs.compute_device_type = device
        prefs.refresh_devices()
        gpus = [d for d in prefs.devices if d.type == device]
        for d in prefs.devices:
            d.use = d.type == device
        if not gpus:
            print("MAISON_NODEVICE", device, flush=True)
            os._exit(4)
        scene.cycles.device = "GPU"
        print("MAISON_DEVICE", device, ", ".join(d.name for d in gpus), flush=True)
    else:
        scene.cycles.device = "CPU"
        print("MAISON_DEVICE CPU", flush=True)
else:
    print("MAISON_DEVICE", scene.render.engine, flush=True)
