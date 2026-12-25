# Teach Maison a new job

This guide is for anyone with a chore that repeats for many files, such as shrinking photos or converting documents.
After it, that chore is a Maison command of your own, and all your machines share the work.

You write one small file, called a plugin. Maison itself stays as it is, and so do your other machines. The example
makes smaller copies of photos for a website. It needs [FFmpeg](https://ffmpeg.org) on the machines, which can resize
pictures as well as video.

## Make the plugin

In your project, a git repository, make a folder for plugins and start one there:

```bash
mkdir -p .maison/plugins
cd .maison/plugins
maison plugin new web-photos
```

The new folder has a `plugin.jsonc`, which describes the job, and a `run.py`, a script to put your own work in. This
job needs no script, because FFmpeg does the work. Delete `run.py`, and put this in `plugin.jsonc`:

```jsonc
{
  "schemaVersion": 1,
  "kind": "plugin",
  "name": "web-photos",
  "description": "Make a smaller copy of each photo, for a website.",
  // The command: maison web-photos --files photos --width 1200
  "expose": { "command": "web-photos", "summary": "Smaller copies of photos, for a website" },
  // The program that does the work. Maison finds it on each machine.
  "tool": "ffmpeg",
  // What a person can choose. {width} below is this value.
  "params": {
    "width": {
      "type": "int", "min": 100, "max": 8000, "default": 1600,
      "description": "The width of the copies, in pixels"
    }
  },
  // One run for each photo, spread across the machines.
  "split": {
    "by": ["files"], "unit": "photo", "units": "photos",
    "each": true, "inputs": "piece", "sameBuild": false
  },
  // What follows "ffmpeg": {input} is the photo, {stem} its name, {out} the results' folder.
  "command": ["-i", "{input}", "-vf", "scale={width}:-2", "-q:v", "3", "{out}/{stem}.jpg"],
  // The files that come back.
  "outputs": { "globs": ["*.jpg"] }
}
```

Check it. This finds mistakes, such as a misspelled name, and starts nothing:

```console
$ maison plugin check web-photos
web-photos is ready. It runs ffmpeg, once for each photo.
Run it: maison web-photos --files FILES
The pool's owner approves it the first time, on the dashboard.
```

## Approve it

Go back to the project's top folder and run your new command:

```bash
cd ../..
maison web-photos --files photos --width 640
```

The first time, Maison refuses it. A plugin can run any program on your machines, so the pool's owner has to agree
first. On the dashboard, open Settings, then Jobs, and choose "Approve":

![The dashboard's settings: web-photos can run any program on your machines, with an Approve
button](../images/plugin-approve.png)

If the plugin's files change, Maison asks again.

## Run it

Now the same command works, and the photos are spread over the machines:

<!-- prose-ok-start: a real run's output, which can't be wrapped -->
```console
$ maison web-photos --files photos --width 640
passed: web-photos: 6 photos in 6 pieces (office-pc 2 photos, mac-mini 2 photos, studio-pc 2 photos) in 0.7 s
```
<!-- prose-ok-end -->

The smaller copies are in `web-photos-out`. Commit the plugin's folder, and everyone who works on the project has the
command. Your coding agent can use it too: it runs plugins with the tool `run_plugin`.

## Use a script of your own

When no program does what you need, write it yourself in Python, JavaScript or shell. The script gets one file and a
folder for its results, and Maison starts it once for each file. `maison plugin new` makes one that already works, for
you to change. [Run your own script](../plugins.md#run-your-own-script) shows it from start to finish.

## If something goes wrong

These are the usual cases:

- `maison plugin check` names a line: fix what it says and check again.
- "The coordinator refused it": the plugin isn't approved yet, or it changed since.
- Maison doesn't know the program you named: `maison plugin check` lists the ones it knows. A script can start any other
  program that's on the machine.

[File format](../file-format.md) describes every field.
