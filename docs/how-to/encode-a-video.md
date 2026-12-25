# Encode a long video on all your computers

This guide is for anyone who converts long videos, such as recordings, films or camera footage. After it, one command
cuts a video into pieces, encodes them on all your machines and gives you back one file.

## Before you start

You need a pool with two or more machines, and [FFmpeg](https://ffmpeg.org) on each one that should help. Maison finds
FFmpeg by itself and tests which encoders work there. If you install FFmpeg on a machine that's already in the pool,
open that machine's page on the dashboard and choose "Check for new tools".

## Encode it

Name the video and the encoder:

```bash
maison encode holiday.mp4 --codec libx264 --quality 20
```

A lower `--quality` number looks better and makes a bigger file. This is what comes back:

<!-- prose-ok-start: a real run's output, which can't be wrapped -->
```console
passed: ffmpeg-encode holiday.mp4: 240 seconds in 24 pieces (office-pc 100 seconds, mac-mini 80 seconds, linux-box 40 seconds, studio-pc 20 seconds), joined and checked in 15.3 s
```
<!-- prose-ok-end -->

The new video is in a folder named `encoded`. It's an MKV file, which has room for every sound track, subtitle and
chapter of the original. The page on the dashboard shows which machine encoded which part:

![The page of a finished encode: blocks of ten seconds, each with the machine that encoded it, then the join and the
check](../images/encode.png)

## Is the result as good as in one go?

Maison checks that before it says "passed". It decodes the joined file from start to end, and compares its length and
number of frames with the original. Then it looks at the places where two pieces meet, and compares those frames with
the original too. If a join shows, the encode fails and names the place.

## Choose an encoder

These are common choices:

```bash
maison encode film.mov --codec libx265 --quality 24            # smaller files, more work
maison encode film.mov --codec libsvtav1 --quality 30          # AV1
maison encode film.mov --codec hevc_nvenc --quality 24         # on NVIDIA graphics cards
maison encode film.mov --codec hevc_videotoolbox --quality 24  # on Macs
```

All pieces of a video are made by the same version of an encoder, so that they look the same. Machines with another
version sit out, and the result names them. If a machine you count on is left out, install the same FFmpeg on all of
them.

## More than one file

For a folder of music or recordings, each machine takes whole files:

```bash
maison transcode-audio --files album/ --formats flac,mp3
```

For a single FFmpeg command, put `maison` in front. It runs on the machine that suits it best:

```bash
maison ffmpeg -i in.mov -c:v libx265 -crf 24 out.mp4
```

## If something goes wrong

These are the usual cases:

- No machine has the encoder: Maison says so before it sends anything. Choose another `--codec`, or install an FFmpeg
  that has it.
- Only one machine works: the others have another version of the encoder. The result lists them under "not used".
- The original is damaged: the check names what doesn't match.

[Media](../media.md) has every detail, including how to cut at scene changes.
