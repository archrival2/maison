# Standalone encoders and media helpers

Tool definitions for encoders that come as programs of their own (LAME, FLAC, opusenc, oggenc, x264, x265,
SvtAv1EncApp, rav1e, aomenc) and helpers (SoX, mkvmerge, MP4Box, HandBrakeCLI). Every install found is reported with
its version, so jobs can ask for one (`--needs x265>=3.5`, or a named build such as `x265@tuned` added by path in
worker.json). An encoder counts only after a 1-second test encode of the files here passed:

- `test-1s.wav`: one second of a 440 Hz tone, 8 kHz mono, 16-bit;
- `test-1s.y4m`: one second of FFmpeg's testsrc2 pattern, 64x64 at 10 frames a second.

An encoder built into FFmpeg (plugins/tools/ffmpeg) stands for the same fact (libx265 provides x265), so a need is met
by either.
