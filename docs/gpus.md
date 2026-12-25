# Graphics cards

This page is for anyone whose jobs need a graphics card. After reading it, you can send a job to a machine with the
right card, and you know why Maison chose one machine over another.

## Send a job to a machine with the right card

Renders and encodes need nothing from you: Maison finds the machines whose cards can do them, and gives the most work to
the fastest. For a job of your own, say what it needs:

```bash
maison run --needs gpu.cuda --command "python train.py"          # an NVIDIA card with CUDA
maison run --needs "gpu.vram>=16000" --command "python train.py" # 16 GB of its own memory
maison run --needs gpu.metal --command "swift test"              # a Mac
```

[The table below](#gpu-facts-for-needs) has everything you can ask for. The rest of the page says how Maison knows what
a card can do, and is there for when a machine isn't chosen and you expected it to be.

## See what a machine has

`maison worker list --hardware`, the machine's page on the dashboard and the MCP `workers` tool (`detail`) show each
worker's GPUs. On a machine itself, `maison gpus` prints what it finds, and `maison gpus --raw` prints everything it
read, with no serial numbers, UUIDs or bus addresses. `maison gpus --fresh` reads them again, after a driver update.

## GPU facts for needs

Each interface a GPU offers is in one of three states:

- **used**: a tool really used it. vulkaninfo made a Vulkan device, clinfo or rocminfo listed the GPU, or a Blender
  or FFmpeg capability probe ran on it.
- **listed**: the driver or OS says it is installed, through a library, a registry entry or an ICD file.
- **unusable**: a tool that would have used it failed, such as every FFmpeg NVENC encoder on a card without NVENC.
  It isn't a fact then.

The facts for `needs` have one value per GPU, so any one GPU can meet them:

| Fact | Example | Meaning |
|---|---|---|
| `gpu.count`, `gpu.vendor` | `gpu.vendor=amd` | nvidia, amd, intel, apple, qualcomm |
| `gpu.vram` | `gpu.vram>=20000` | MB of a GPU's own memory, not an iGPU's or Apple's shared memory |
| `gpu.discrete`, `gpu.integrated` | `gpu.discrete` | the kind of GPU |
| `gpu.cuda`, `gpu.computecap` | `gpu.cuda>=12`, `gpu.computecap>=8` | the CUDA version the driver supports; compute capability |
| `gpu.rocm`, `gpu.oneapi`, `gpu.metal`, `gpu.vulkan`, `gpu.opencl`, `gpu.directml` | `gpu.metal`, `gpu.vulkan>=1.3` | compute and graphics interfaces, with versions where known |
| `gpu.nvenc`, `gpu.nvdec`, `gpu.amf`, `gpu.qsv`, `gpu.vaapi`, `gpu.videotoolbox` | `gpu.qsv` | video engines |

[Facts and needs](job-reference.md#facts-and-needs) covers the other things a job can ask for.

## What is read

The worker reads its GPUs once when it starts, in the background, without admin rights. Nothing is compiled on the
machine. Each vendor's reading gives these details:

- NVIDIA: `nvidia-smi`, on PATH, inside WSL at `/usr/lib/wsl/lib`, or where the Windows drivers put it, gives the
  name, memory, driver, CUDA version and compute capability.
- AMD: `amd-smi` or `rocm-smi` where installed. On Linux the amdgpu driver's sysfs files work without any tool, and
  `rocminfo` gives ROCm and each GPU's gfx target.
- Intel, integrated and Arc: `xpu-smi` where installed. It goes through Level Zero, so oneAPI counts as used. On
  Linux the i915 and xe sysfs files say a card is discrete when it has local memory.
- Apple: `system_profiler` gives the GPU cores and Metal family. Unified memory is shared, so it never counts as
  VRAM.
- Windows, any vendor: the display adapters from CIM and the display class's registry keys give dedicated memory,
  the driver, and each driver's Vulkan and OpenCL entries. The installed runtimes are DirectML, Level Zero, AMF,
  HIP and NVENC. Windows PowerShell does the reading.
- Every OS: `vulkaninfo --summary` and `clinfo -l`, where installed. NVIDIA and Intel drivers ship vulkaninfo on
  Windows.

The sources, per OS:

| | Linux | Windows | macOS |
|---|---|---|---|
| Any GPU | `/sys/class/drm/card*/device` (vendor, device, driver), names from the system's `pci.ids` | CIM `Win32_VideoController`, the display class's registry keys (`HardwareInformation.qwMemorySize`, `VulkanDriverName`, `OpenCLDriverName`, driver version), runtimes in System32 | `system_profiler SPDisplaysDataType` |
| NVIDIA | `nvidia-smi` (also `/usr/lib/wsl/lib/nvidia-smi` in WSL) | `nvidia-smi` | |
| AMD | amdgpu sysfs (`mem_info_vram_total`), `amd-smi static --json` or `rocm-smi --json`, `rocminfo`, `/opt/rocm/.info/version` | registry; `amdhip64*.dll`, the HIP SDK under `Program Files\AMD\ROCm`, `amfrt64.dll` | |
| Intel | i915 `lmem_total_bytes` / xe `tile0/...vram...` (discrete cards only), `xpu-smi discovery -j` | registry; `ze_loader.dll`, `libvpl.dll` | |
| Interfaces | Vulkan ICD manifests (`/usr/share/vulkan/icd.d`), OpenCL ICDs (`/etc/OpenCL/vendors`), Level Zero, VA-API and NVENC libraries | the driver's Vulkan manifest (its `api_version`), DirectML + D3D12 | Metal family, OpenCL and VideoToolbox frameworks |
| Used for real, where installed | `vulkaninfo --summary`, `clinfo -l`, `rocminfo`, `xpu-smi` | `vulkaninfo --summary` (shipped by NVIDIA and Intel drivers), `clinfo -l` | `vulkaninfo` (MoltenVK) |

Tool probes add proof. A Blender capability (CUDA, OptiX, HIP, oneAPI, Metal) or an FFmpeg hardware encoder
(`*_nvenc`, `*_qsv`, `*_amf`, `*_videotoolbox`) that ran marks that interface used on the matching vendor's GPU.
When every encoder of an engine fails, on a card without that engine, the engine is unusable and not a fact.

Never kept: serial numbers, UUIDs (vulkaninfo prints device and driver UUIDs: they are removed), PCI bus addresses,
the attached displays (macOS lists their serials).

## Live load, every vendor

The worker reads each GPU's load and memory in use while it runs. Two rules apply to every vendor: `maxGpuJobs`,
and the [back-off rule](plugins.md#backing-off-for-the-user). When other programs' GPU use is over 30% for a minute,
the worker takes no new pieces. The readings come from these sources:

| | Whole GPU | Whose use (per process) |
|---|---|---|
| NVIDIA | `nvidia-smi --query-gpu ... -l 2` (Windows, Linux, WSL) | Windows counters; Linux `nvidia-smi pmon` |
| Windows, any vendor | "GPU Engine" use and "GPU Adapter Memory" per adapter | "GPU Engine" and "GPU Process Memory" per process |
| Linux amdgpu | sysfs `gpu_busy_percent`, `mem_info_vram_used`/`_total` (every user's work) | DRM client statistics |
| Linux i915, xe, others | DRM client statistics (`/proc/<pid>/fdinfo`: busy time or cycles per engine) | the same |
| macOS | IOAccelerator `PerformanceStatistics` from `ioreg` ("Device Utilization %") | none: whole GPU, minus while a Maison GPU job runs |

These details apply to the readings:

- A process's GPU use is its busiest engine aside from copy, as Task Manager counts it.
- Linux DRM statistics are read only for processes the worker's user may see (its own user's: a desktop's games,
  browsers and model servers). Another user's GPU work counts only through amdgpu's sysfs or nvidia-smi.
- On Windows the counters name adapters by a LUID that nothing else gives, so the readings are matched to the
  inventory: NVIDIA's to nvidia-smi's by memory in use, a discrete card to the adapter with the most dedicated
  memory in use, an integrated GPU to the busiest one left.
- An integrated GPU's memory is system memory: it is shown, but never counts as GPU memory for placement
  (`gpuMemMB` checks use GPUs with memory of their own; a Mac places as before).
- `MAISON_GPU_LOAD=nvidia` keeps only the NVIDIA reading. The tests set it, so a developer's GPU doesn't change
  placement. `MAISON_FAKE_GPU_LOAD=<file>` gives recorded readings instead.

Tested live: the M6 (ioreg) and the Comet Lake UHD's DRM statistics (recorded on a laptop). The Windows adapter
counters and amdgpu sysfs are covered by recorded and constructed readings (`test/state/gpuload.test.mjs`).

## Benchmarks by kind

While a machine's GPU is idle, its worker measures how fast it does each kind of GPU work, with the tools already
there. A render or encode with no machine named goes where its kind's score is best:

| Kind | Benchmark | Score | Defined in |
|---|---|---|---|
| render | Blender Cycles renders a fixed scene (made by the script: spheres of glass and metal on a floor) after a warm-up, about 4 s on any GPU, for each backend whose probe passed: OptiX, CUDA, HIP, oneAPI, Metal | million pixel-samples per second | `plugins/tools/blender` (`bench.py`) |
| encode | FFmpeg encodes 20 s of 1080p60 test pattern at 8 Mbit/s with each hardware encoder whose test encode passed: NVENC, Quick Sync, AMF, VideoToolbox (H.264, HEVC, AV1, ProRes) | × real time | `plugins/tools/ffmpeg` |
| compute | PyTorch (the LoRA tool's, where installed) multiplies fp16 matrices of random numbers on its GPU (CUDA or ROCm, MPS, XPU) | TFLOPS | `plugins/tools/lora` |

The benchmarks follow these rules:

- Only tools already installed run; nothing is compiled (a GPU driver building its own shader or kernel cache on a
  first render is the driver's, as for any render). No model is loaded and no model server is asked anything.
- A benchmark runs only while the GPU has been idle for 2 minutes (no program over 5%), no Maison job runs, the
  machine isn't in use or backing off, and placement is normal: a machine "on request only" or paused runs none.
  One runs at a time; a run during which another program used the GPU (over 15%) is thrown away and tried later.
- Results are kept in the worker's `gpu-bench.json` and run again only when the install, the definition or the GPUs
  (names, drivers, memory) change. `maison worker rebench ID` runs them again once the GPU is idle. A benchmark that
  gave no score is tried again after a day.
- Placement: a job on a capability with a benchmark (a render with device GPU: OptiX where it passed, else CUDA,
  HIP, oneAPI, Metal; an encode with `h264_nvenc`) expects to run faster where that score is higher, in place of the
  CPU score. A machine without a result counts as the median of those with one; with none anywhere, the CPU score
  decides as before. The job's placement line names the score and the others'.
- `maison worker list --hardware`, the worker list (`/api/workers`) and the MCP `workers` tool (`detail`) show
  them.
- Tested live: OptiX, CUDA and NVENC on an RTX 3090 and an RTX 5090 Laptop GPU (Windows), oneAPI rendering on an
  Intel iGPU (Windows; its first render builds kernels for about 4.5 minutes, so that probe's result is kept 30
  days), VideoToolbox on an Apple M6. A render with no machine named gave most pieces to the machine with the best
  render score, its placement line naming it. Quick Sync encoding was measured on an Intel iGPU (H.264, HEVC, AV1).
  Not tested live (no such hardware, or no Blender there): HIP and Metal rendering, AMF, and ROCm or XPU compute;
  their definitions follow the vendors' documented names.
- A kind with nothing to measure says why, from the probe that failed: "Bench compute  not run: lora gpu: PyTorch
  sees no GPU here (a CPU-only build, or no driver)". An install with its own name shows its version too
  ("ffmpeg@9.1, install btbn").
- A worker on another's hardware that sees that machine's GPU (WSL lists the same GPU) uses the machine's result for a
  capability where it has none of its own and its own probe of that capability passed, shown "(shared with ...)";
  placement counts it at that score (and the machine once in the median). WSL whose FFmpeg can't open NVENC shows only
  its own "encode not run", and the machine's render results only if its own Blender passed. A VM or container
  without the GPU passed through lists none of the machine's GPUs and gets none.
- An FFmpeg nightly snapshot keeps its name as its version ("N-130073", shown "ffmpeg N-130073"): it isn't release
  130073, so `--needs ffmpeg>=7` leaves it out.
- The encode plugin (`maison encode --codec`) takes Quick Sync (`h264_qsv`, `hevc_qsv`, `av1_qsv`, quality as
  `-global_quality`) and AMF (`h264_amf`, `hevc_amf`, `av1_amf`, quality as `-qp`) as well as NVENC and
  VideoToolbox; each piece runs only where FFmpeg passed a test encode with the codec.

## Tested live, and not

| | Tested live | Covered by replayed outputs |
|---|---|---|
| NVIDIA | RTX 3090 (Windows, and in WSL), RTX 5090 Laptop (Windows), Quadro P520 (Linux) | |
| Intel integrated | Arrow Lake "Intel Graphics" (Windows), Comet Lake UHD (Linux) | |
| Apple | M6 | |
| AMD | not tested live | Linux: amdgpu sysfs, amd-smi (both formats), rocm-smi, rocminfo, vulkaninfo, clinfo from RX 6900 XT / 7600 / 7800 XT / 7900 XTX, Radeon 680M and Raphael iGPUs, Instinct MI300X (`test/fixtures/gpus/vendors/`); Windows: vulkaninfo from an RX 580 |
| Intel Arc / data-centre | not tested live | Linux: xpu-smi, vulkaninfo, clinfo from Arc B580, Pro B70, A530M, A770M; Windows: vulkaninfo from an A750 |

On Windows, AMD and Intel discrete cards go through the same vendor-neutral reading as the tested Intel iGPU: CIM
and the display class's registry keys. No one has published those registry values for a Radeon or Arc card, so that
path is not tested with one. Two things known from bug reports are handled: AMD drivers
have written `OpenCLDriverName` as a multi-string, and some Intel drivers give only the 4-byte
`HardwareInformation.MemorySize`. On Linux, upstream i915 and xe have no VRAM-size file (`lmem_*` comes from Intel's
backport driver only), so an Intel card's memory comes from xpu-smi where installed.

## If you have AMD or Intel discrete hardware

Run these on that machine:

```
maison gpus
maison gpus --raw > gpu-raw.json
```

Then open an issue with both. The first is what Maison understood. The second is everything it read, already
without identifiers: check it before sending. A bundle becomes a test: put it in `test/fixtures/gpus/vendors/`
and add what it should give to `test/state/gpus.test.mjs`.
