// Builds bundle-*.json from the real outputs in this folder (see README.md): what `maison-worker gpus --raw` would
// collect on each machine. Run after `npm run build`: node test/fixtures/gpus/vendors/make-bundles.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubGpuRaw } from "../../../../packages/worker/dist/gpus.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(here, f), "utf8");
const ok = (out) => ({ code: 0, out });
const card = (n, vendor, device, driver, extra = {}) => ({
  [`/sys/class/drm/card${n}/device/vendor`]: `0x${vendor}\n`,
  [`/sys/class/drm/card${n}/device/device`]: `0x${device}\n`,
  [`/sys/class/drm/card${n}/device/class`]: "0x030000\n",
  [`/sys/class/drm/card${n}/device/uevent`]: `DRIVER=${driver}`,
  ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`/sys/class/drm/card${n}/device/${k}`, `${v}\n`])),
});
const write = (name, b) => fs.writeFileSync(path.join(here, `bundle-${name}.json`), JSON.stringify({ about: b.about, ...scrubGpuRaw(b.raw) }, null, 2) + "\n");

// An RX 7600 (Navi 33) with a Ryzen's Radeon 680M: the sysfs values and lspci names of one machine
// (sysfs-amdgpu-mem_info_vram_cat_rx7600-navi33-dgpu-plus-680m-igpu.txt); ids are pci.ids' for those names.
write("amd-rx7600-680m", {
  about: "sysfs mem_info_vram_total and lspci names from sysfs-amdgpu-mem_info_vram_cat_rx7600-navi33-dgpu-plus-680m-igpu.txt; no vendor tool installed",
  raw: {
    v: 1,
    platform: "linux",
    ramMB: 32000,
    files: {
      ...card(1, "1002", "7480", "amdgpu", { mem_info_vram_total: 8573157376 }),
      ...card(2, "1002", "1681", "amdgpu", { mem_info_vram_total: 536870912 }),
      "pci.ids": "1002  Advanced Micro Devices, Inc. [AMD/ATI]\n\t1681  Rembrandt [Radeon 680M]\n\t7480  Navi 33 [Radeon RX 7600/7600 XT/7600M XT/7600S/7700S / PRO W7600]",
    },
    exists: [],
    cmds: {},
  },
});

// An RX 7900 XTX with a Ryzen 9 7950X3D's Raphael iGPU: that machine's vulkaninfo, and amd-smi from a 7900 XTX.
write("amd-7900xtx-raphael", {
  about: "vulkaninfo-summary-devices_linux-radv_rx7900xtx-plus-raphael-igpu.txt (ids from it) and amdsmi-static-asic-json_rx7900xtx.json",
  raw: {
    v: 1,
    platform: "linux",
    ramMB: 64000,
    files: {
      ...card(0, "1002", "744c", "amdgpu"),
      ...card(1, "1002", "164e", "amdgpu"),
      "pci.ids": "1002  Advanced Micro Devices, Inc. [AMD/ATI]\n\t164e  Raphael\n\t744c  Navi 31 [Radeon RX 7900 XT/7900 XTX/7900 GRE/7900M]",
    },
    exists: ["/dev/kfd"],
    cmds: { vulkaninfo: ok(read("vulkaninfo-summary-devices_linux-radv_rx7900xtx-plus-raphael-igpu.txt")), "amd-smi": ok(read("amdsmi-static-asic-json_rx7900xtx.json")) },
  },
});

// An Arc B580 on the upstream xe driver (no VRAM file there): xpu-smi, vulkaninfo and clinfo from B580 machines.
write("intel-arc-b580", {
  about: "xpu-smi-discovery-json_arc-b580.json, vulkaninfo-summary_linux-mesa_arc-b580.txt, clinfo-l_intel-neo_b580-discrete-plus-cpu-runtime.txt; ids from them",
  raw: {
    v: 1,
    platform: "linux",
    ramMB: 32000,
    files: { ...card(1, "8086", "e20b", "xe"), "pci.ids": "8086  Intel Corporation\n\te20b  Battlemage G21 [Arc B580]" },
    exists: ["/usr/lib/x86_64-linux-gnu/libze_loader.so.1", "/usr/lib/x86_64-linux-gnu/libze_intel_gpu.so.1"],
    cmds: {
      "xpu-smi": ok(read("xpu-smi-discovery-json_arc-b580.json")),
      vulkaninfo: ok(read("vulkaninfo-summary_linux-mesa_arc-b580.txt")),
      clinfo: ok(read("clinfo-l_intel-neo_b580-discrete-plus-cpu-runtime.txt")),
    },
  },
});
console.log("written");
