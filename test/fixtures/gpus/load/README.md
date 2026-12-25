# Live GPU load readings

- `ioreg-m6.txt`: `ioreg -r -d 1 -c IOAccelerator`'s PerformanceStatistics on mac-mini (Apple M6), idle.
- `fdinfo-i915-laptop.txt`: a DRM client's `/proc/<pid>/fdinfo/<fd>` on a laptop (Comet Lake UHD, i915),
  a Chrome GPU process: the drm-* lines as read (the capture printed only those, and was cut after `copy`).
