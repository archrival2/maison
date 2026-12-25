# Maison's GPU render benchmark for Blender: a fixed scene made here (no file, nothing downloaded), rendered
# with Cycles on one device type after a warm-up render (which also loads or builds the device's kernels, as any
# first render does). Prints "MAISON_BENCH <million pixel-samples per second>"; higher is faster.
# Args after "--": DEVICE (OPTIX, CUDA, HIP, ONEAPI or METAL).
import bpy, sys, time
argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
want = (argv[0] if argv else "OPTIX").upper()
prefs = bpy.context.preferences.addons["cycles"].preferences
prefs.compute_device_type = want
prefs.refresh_devices()
for d in prefs.devices:
    d.use = d.type == want
if not any(d.use for d in prefs.devices):
    print("MAISON_NODEVICE", want, flush=True)
    sys.exit(4)

s = bpy.context.scene
s.render.engine = "CYCLES"
s.cycles.device = "GPU"
s.cycles.use_adaptive_sampling = False
s.cycles.use_denoising = False
s.render.resolution_x, s.render.resolution_y, s.render.resolution_percentage = 640, 360, 100

def material(name, **inputs):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes.get("Principled BSDF")
    for k, v in inputs.items():
        if k in b.inputs:
            b.inputs[k].default_value = v
    return m

# The factory scene (a cube, a light, a camera) plus a floor and a row of glass and metal spheres: refraction,
# reflection and shadows, as a real scene has.
bpy.ops.mesh.primitive_plane_add(size=30, location=(0, 0, -1))
bpy.context.object.data.materials.append(material("floor", **{"Base Color": (0.6, 0.6, 0.6, 1), "Roughness": 0.4}))
glass = material("glass", **{"Transmission Weight": 1.0, "Transmission": 1.0, "Roughness": 0.05, "IOR": 1.45})
metal = material("metal", **{"Metallic": 1.0, "Roughness": 0.15, "Base Color": (0.9, 0.7, 0.4, 1)})
for i in range(6):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.55, location=(-3.2 + i * 1.3, 2.0, -0.45), segments=64, ring_count=32)
    bpy.ops.object.shade_smooth()
    bpy.context.object.data.materials.append(glass if i % 2 == 0 else metal)

def render(samples):
    s.cycles.samples = samples
    t = time.time()
    bpy.ops.render.render(write_still=False)
    return time.time() - t

render(4)  # warm-up: kernels, scene upload
samples = 32
t = render(samples)
# Long enough to time well (about 4 s), whatever the GPU.
if t < 2.0:
    samples = max(32, min(8192, int(samples * 4.0 / max(t, 0.05))))
    t = render(samples)
print("MAISON_BENCH %.3f" % (s.render.resolution_x * s.render.resolution_y * samples / t / 1e6), samples, "samples in %.2f s" % t, flush=True)
