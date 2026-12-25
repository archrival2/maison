# Maison's GPU probe for Blender: a 32x32 Cycles render forced onto one device type. Cycles' own log line
# ("Path tracing on: <device> [<id>]") then says where it really rendered; a silent CPU fallback says [CPU].
# Args after "--": DEVICE (OPTIX, CUDA, HIP, ONEAPI or METAL) and a folder for the image.
import bpy, os, sys, time
argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
want = (argv[0] if argv else "OPTIX").upper()
out = argv[1] if len(argv) > 1 else bpy.app.tempdir
prefs = bpy.context.preferences.addons["cycles"].preferences
prefs.compute_device_type = want
prefs.refresh_devices()
for d in prefs.devices:
    d.use = d.type == want
print("MAISON_DEVICES", [(d.name, d.type) for d in prefs.devices if d.use], flush=True)
s = bpy.context.scene
s.render.engine = "CYCLES"
s.cycles.device = "GPU"
s.cycles.samples = 4
s.render.resolution_x = s.render.resolution_y = 32
s.render.resolution_percentage = 100
s.render.filepath = os.path.join(out, "maison-probe-%d.png" % os.getpid())
t = time.time()
bpy.ops.render.render(write_still=True)
print("MAISON_RENDERED", round(time.time() - t, 2), flush=True)
try:
    os.remove(s.render.filepath)
except OSError:
    pass
