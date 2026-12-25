# Real outputs from AMD and Intel GPUs

Maison was developed without an AMD or Intel discrete GPU, so these files are what such cards really printed. Each was
copied from a public issue or pull request, linked below with the card and whether it is verbatim or trimmed.
Identifiers were replaced with zeros: serials, UUIDs, PCI bus addresses (`bdf`, `BDFID`), rocm-smi's `Unique ID`.
Nothing was written by hand. `test/state/gpus.test.mjs` parses each one.

The `bundle-*.json` files are what `maison-worker gpus --raw` would collect on such a machine, put together from
these real outputs (each bundle's `about` field says from which). Sysfs values come from the same machine's capture
where one exists. Where a bundle needed a file nobody posted (vendor and device ids under `/sys/class/drm`), the
ids are the ones that machine's own vulkaninfo or lspci printed.

| File | Source | GPU | Status |
|---|---|---|---|
| amdsmi-static-asic-json_rx7900xtx.json | https://github.com/jurkovic-nikola/OpenLinkHub/issues/458#issuecomment-4757976558 | AMD Radeon RX 7900 XTX (0x744c, gfx1100). `amd-smi static -g 0 --asic --json`, AMD-SMI 26.2.2, ROCm 7.2.4 | Verbatim. Serial scrubbed. |
| amdsmi-static-asic-vram-bus-json-legacy-list_mi300x-vf.json | https://github.com/dstackai/dstack/issues/2900 (comment by Bihan, 2025-07-31, "Step3: amd-smi static --json --asic --vram --bus") | AMD Instinct MI300X VF (0x74b5, gfx942, 196288 MB HBM). Older amd-smi format: a top-level JSON array, with no `gpu_data` wrapper. | Verbatim. Serial scrubbed. |
| amdsmi-static-asic-vram-bus-json-legacy-list_mi300x-vf_marketname-generic.json | https://github.com/dstackai/dstack/issues/2900#issuecomment-3070050428 | Same MI300X VF host, run in an older amd-smi container. `market_name` comes out as the generic "AMD Radeon Graphics". | Trimmed: I removed the `docker run ...` command lines above the JSON. Serial scrubbed. |
| amdsmi-static-json_rx7800xt.json | https://github.com/nathaninline/ajean/issues/39 | AMD Radeon RX 7800 XT (Navi 32, gfx1101). amd-smi 26.x format: top-level `{"gpu_data":[...]}`. Includes `asic`, `bus`, `vbios`, `driver`, `board`, `vram`, `cache_info` and more. | Trimmed: stdout JSON only. I removed the shell prompt and the Python `SyntaxWarning` stderr lines. Serial scrubbed. Note `driver.version` is a mangled kernel `/proc/version` string with the spaces removed, a real quirk of this output. |
| clinfo-l_amd-rocm_gfx1034.txt | https://github.com/AdaptiveCpp/AdaptiveCpp/issues/1202 | ROCm OpenCL, gfx1034 (RX 6500-class) | Trimmed: 3 lines cut from a larger block. |
| clinfo-l_intel-neo_arc-a770m-plus-iris-xe.txt | https://github.com/intel/compute-runtime/issues/597 | Arc A770M plus Iris Xe, two identically named "Intel(R) OpenCL Graphics" platforms | Verbatim. |
| clinfo-l_intel-neo_b580-discrete-plus-cpu-runtime.txt | https://github.com/ggml-org/llama.cpp/issues/31064 | Arc B580 "(discrete)" plus Intel CPU OpenCL running on an AMD CPU | Trimmed: 5 lines, including the prompt line. Trailing spaces are as posted. |
| rocm-smi-productname-meminfo-uniqueid-json_rx6900xt-raphael_prettyprinted.json | https://github.com/LostRuins/koboldcpp/issues/1104#issuecomment-2321143507 | RX 6800/6800 XT/6900 XT (Navi 21, 0x73bf, gfx1030) plus Raphael iGPU (gfx1036). `rocm-smi --showproductname --showmeminfo vram --showuniqueid --json` | Reformatted by the poster: they pretty-printed it ("except the real output is unformatted"). The poster also masked the Unique ID as `0x9246____________`. |
| rocm-smi-productname-memuse-json_rx7800xt.json | https://github.com/LalaloyXyz/System-info-HUD/issues/2#issuecomment-3034873744 | RX 7800 XT (0x747e, gfx1101). `rocm-smi --showproductname --showmemuse --json` | Verbatim, as a single line. I removed the surrounding markdown backticks. |
| rocminfo_2x-rx7900xtx_gfx1201_rx6900xt.txt | https://github.com/ROCm/TheRock/issues/9484 | 2x RX 7900 XTX (gfx1100, "AMD Radeon RX 7900 XTX"), gfx1201 ("AMD Radeon Graphics"), RX 6900 XT (gfx1030). `rocminfo --support` | Verbatim (API; the issue-template section was not fenced). GPU UUIDs scrubbed. |
| rocminfo_mi300x-vf.txt | https://github.com/ROCm/TheRock/issues/9152 | Instinct MI300X VF (gfx942) plus Xeon 8568Y+ | Verbatim. GPU UUID scrubbed. |
| sysfs-amdgpu-mem_info_vram_cat_rx7600-navi33-dgpu-plus-680m-igpu.txt | https://github.com/signerless/llm-checker/issues/59 | Navi 33 dGPU (card1, 8573157376 B VRAM) plus Rembrandt 680M iGPU (card2, 512 MiB carve-out). `mem_info_vram_total` and `mem_info_vram_used`, plus lspci. | Trimmed: the first 11 lines of the block. |
| vulkaninfo-summary-devices_linux-radv_rx7900xtx-plus-raphael-igpu.txt | https://github.com/wayvr-org/wayvr/issues/771 | RX 7900 XTX (RADV NAVI31, 0x744c, Mesa 26.3.2) plus Raphael iGPU | Devices section as posted (HTML). UUIDs scrubbed. |
| vulkaninfo-summary-devices_windows_arc-a750-rtx3080ti-llvmpipe_with-loader-debug-line.txt | https://github.com/KhronosGroup/Vulkan-Loader/issues/1720 | Windows: Arc A750 (DRIVER_ID_INTEL_PROPRIETARY_WINDOWS, 101.5186), RTX 3080 Ti, llvmpipe | Devices section only, as posted. A `[Vulkan Loader] DEBUG` line is interleaved in the middle, as the user posted it. UUIDs scrubbed. |
| vulkaninfo-summary_linux-mesa_arc-b580.txt | https://github.com/WiVRn/WiVRn/issues/813 | Arc B580 (0xe20b), Mesa 25.3.5, DRIVER_ID_INTEL_OPEN_SOURCE_MESA | Verbatim (API). UUIDs scrubbed. |
| vulkaninfo-summary_linux-mesa_uhd-adl-plus-arc-a530m.txt | https://github.com/steelbrain/reims-vgpu/issues/6 | UHD (ADL-S) iGPU, Arc A530M (DG2), llvmpipe | Verbatim (HTML). UUIDs scrubbed. |
| vulkaninfo-summary_windows-amd-proprietary_rx580.txt | https://github.com/SciSharp/LLamaSharp/issues/930 | Windows, Radeon RX 580 Series (0x67df), DRIVER_ID_AMD_PROPRIETARY | Verbatim full summary, including the "Press any key" line. UUIDs scrubbed. |
| xpu-smi-discovery-json_2x-arc-pro-b70-plus-igpu.json | https://github.com/intel/xpumanager/issues/187 | 2x Intel Arc Pro B70 (0xe223) plus iGPU (0x7d67). Newer fields: `device_state`, `drm_device`, `device_function_type`. | Trimmed: I removed the command line. UUIDs scrubbed (the originals encode the BDF and device ID). |
| xpu-smi-discovery-json_arc-b580.json | https://github.com/Syllo/nvtop/issues/414 | Arc B580 (0xe20b), xpu-smi 1.3.5 | Verbatim JSON (the poster pasted it outside a code fence). UUID scrubbed. |
