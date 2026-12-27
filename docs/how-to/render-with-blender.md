# Render a Blender scene on all your computers

This guide is for anyone with a Blender animation to render and more than one computer to render it on. After it, one
command renders your scene on all of them, and the frames are in one folder on yours.

## Before you start

You need these things:

- A pool with two or more machines. [Add a second computer](add-a-computer.md) shows how to get there.
- Blender on each machine that should render. Maison finds it by itself. If you install Blender on a machine that's
  already in the pool, open that machine's page on the dashboard and choose "Check for new tools".
- A scene whose textures and other files are in its own folder, or in folders below it. In Blender, choose File >
  External Data > Make Paths Relative, and save.

## Render the scene

In a terminal, go to the scene's folder and give Maison the frames you want:

```bash
maison render planets.blend --frames 1-240
```

Maison sends everything in the scene's folder, then hands out the frames a few at a time. Keep large files that the
scene doesn't use somewhere else. While it renders, you see how far it is and what each machine has done:

<!-- prose-ok-start: a real run's output, which can't be wrapped -->
```console
maison: frames 133/240 (55%): office-pc 70 frames, mac-mini 22 frames, studio-pc 41 frames; 2 min 20 s
```
<!-- prose-ok-end -->

Once the frames are being rendered, you can close the terminal, and the render goes on. The dashboard shows it too, with
the machine that has each block of frames.

![The page of a render in progress: finished blocks are green, the ones being rendered are yellow, and the rest are
waiting](../images/render.png)

## Get your frames

When the last block is done, the frames are in a folder named `renders`, beside the scene. `--out` puts them somewhere
else. If you closed the terminal, or want them on another computer, choose "Download frames" on the render's page.

The frames are pictures, one file each. To make them into a film with FFmpeg:

```bash
ffmpeg -framerate 24 -i renders/frame_%04d.png -c:v libx264 -pix_fmt yuv420p planets.mp4
```

## Change how it renders

Maison uses the settings saved in the scene. These options change them for one render:

```bash
maison render planets.blend --frames 1,50,100          # only these frames, for a quick look
maison render planets.blend --frames 1-240 --engine CYCLES
maison render planets.blend --frames 1-240 --format OPEN_EXR --out exr
maison render planets.blend --frames 1-240 --device CPU  # no graphics card needed
```

Without `--device`, Cycles uses each machine's graphics card, from NVIDIA, AMD, Intel or Apple. A machine takes part
only when a small test render on its card worked.

## Build the scene with a script

If a Python script builds your scene, it can run on the pool too. Then a slow simulation or bake doesn't keep your
computer busy:

```bash
maison blender build_scene.py -- carry 20
```

Maison sends the script's folder and runs the script in Blender on one machine. What follows `--` goes to the script,
which reads it from `sys.argv`. The script starts in the folder that was sent, and can import the scripts beside it. If
it reads files from a folder further up, name that folder: `--inputs ..`.

The script must save its results in the folder that `MAISON_OUT` names. Files that it writes anywhere else aren't kept,
and Maison lists them:

```python
import os
import bpy

out = os.environ["MAISON_OUT"]
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out, "scene.blend"))
```

The results come back to a folder named `blender-out`. You can render the scene from there, or render it where it is:
take the ID that `maison blender` printed, and nothing has to be sent again:

```bash
maison render scene.blend --from j-81c0d2aa17 --frames 1-240
```

If the scene uses textures, simulation caches or other files, the script has to save them in `MAISON_OUT` as well, or
pack them into the scene.

Blender's cloth simulation gives a slightly different result each time, even on one machine. Files that belong together,
such as a shirt and the pads under it, have to come from one run.

## Look at the frames as one picture

`--sheet` puts up to 12 frames side by side in one picture, each with its number. With `--compare`, the same frames of
an earlier render are above them:

```bash
maison render planets.blend --frames 1-240 --sheet look.png --compare g-81c0d2aa17
```

An AI app that is [connected to Maison](../mcp.md) gets this picture in the answer of the tools `render` and
`blender`. So it sees what it made, and can correct it.

## If something goes wrong

These are the usual cases:

- The scene uses a file that wasn't sent: the render stops before the first frame and names the file. Put the file in
  the scene's folder, make the paths relative again and save.
- A machine doesn't take part: open the render's page and look at "Machines not used". It gives the reason, such as no
  Blender, or a graphics card that failed its test.
- A script fails: the message names the script's file and line, such as `lib/cloth.py:12: ValueError: ...`.
- A machine goes offline in the middle: another machine renders its frames. You don't have to do anything.
- You want to stop: choose "Cancel render" on the page.

[Plugins](../plugins.md#blender) has the rest, such as how Maison chooses a graphics card.
