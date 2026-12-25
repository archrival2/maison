// Wording shared by the pages and the setup command: toolchains, sizes, hardware, schedules. No DOM here, so node
// can use and test it.

const CAP_NAMES = { dotnet: ".NET", node: "Node", go: "Go", rust: "Rust", python: "Python", blender: "Blender" };

/** ".NET 10, 11; Node 26; Go 1.27": major versions per toolchain (minor too where majors don't say much). */
export function formatCaps(capabilities = []) {
  return capabilities
    .filter((c) => CAP_NAMES[c.type])
    .map((c) => {
      const keep = ["go", "python", "blender", "rust"].includes(c.type) ? 2 : 1;
      const vs = [...new Set((c.versions ?? []).map((v) => String(v).split(".").slice(0, keep).join(".")))];
      return vs.length ? `${CAP_NAMES[c.type]} ${vs.join(", ")}` : CAP_NAMES[c.type];
    })
    .join("; ");
}

export function fmtBytes(n) {
  if (n == null || n < 0) return "not measured yet";
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) (n /= 1000), i++;
  return `${i === 0 ? n : n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

// A worker's hardware as the dashboard's Hardware panel shows it: a short line, then CPU, virtualization,
// each disk and memory. (The same wording as the CLI's `maison workers --hardware`.)
const KIND = { nvme: "NVMe", ssd: "SSD", hdd: "HDD", usb: "USB", network: "Network", virtual: "Virtual disk", unknown: "Disk" };
export function hardwareView(h) {
  const c = h.cpu ?? {};
  const v = h.virt ?? {};
  const kind = (d) => (d.kind === "usb" && d.solidState ? "USB SSD" : d.kind === "usb" && d.solidState === false ? "USB HDD" : KIND[d.kind] ?? "Disk");
  const work = (h.disks ?? []).find((d) => d.roles?.includes("work")) ?? h.disks?.[0];
  const cpuName = (c.model ?? "").replace(/\((R|TM)\)/gi, "").replace(/\s+CPU\b/, "").replace(/\s*@.*$/, "").replace(/\s+/g, " ").trim();
  const virtWord = v.wsl ? "WSL" : v.vm ? "VM" : v.hyperv ? "Hyper-V" : v.kvm ? "KVM" : v.apple ? "Apple VZ" : "";
  const cores = [c.cores ? `${c.cores} cores` : "", c.threads && c.threads !== c.cores ? `${c.threads} threads` : "", ...(c.coreKinds ?? []).map((k) => `${k.cores} ${k.name}`)].filter(Boolean).join(", ");
  const virt = [
    v.hw === undefined ? "" : v.hw ? "Hardware virtualization on" : "No hardware virtualization",
    v.hyperv ? "Hyper-V running" : "",
    v.kvm === undefined ? "" : v.kvm ? "KVM usable by jobs" : "KVM not usable by jobs",
    v.apple ? "Apple Virtualization framework" : "",
    v.nested === undefined ? "" : v.nested ? "nested guests" : "no nested guests",
    v.iommu === undefined ? "" : v.iommu ? "IOMMU on" : "no IOMMU",
    v.wsl ? "runs in WSL" : v.vm ? "runs in a VM" : "",
  ].filter(Boolean).join(", ");
  const m = h.memory ?? {};
  // GPUs, every vendor; the same wording as the CLI.
  const API = { cuda: "CUDA", rocm: "ROCm/HIP", oneapi: "oneAPI", metal: "Metal", vulkan: "Vulkan", opencl: "OpenCL", directml: "DirectML", nvenc: "NVENC", nvdec: "NVDEC", amf: "AMF", qsv: "QSV", vaapi: "VA-API", videotoolbox: "VideoToolbox" };
  const gpus = (h.gpus ?? []).map((g) => {
    const mem = g.vramMB ? `${Math.round(g.vramMB).toLocaleString()} MB` : g.sharedMB ? `${Math.round(g.sharedMB / 1024)} GB shared` : "";
    const all = [...Object.entries(g.apis ?? {}), ...Object.entries(g.media ?? {})];
    const group = (st) => all.filter(([, a]) => a.state === st).map(([k, a]) => `${API[k] ?? k}${a.version ? ` ${a.version}` : ""}${a.detail || (st === "used" && a.by) ? ` (${[a.detail, st === "used" ? a.by : ""].filter(Boolean).join("; ")})` : ""}`);
    const apis = [["Used", group("used")], ["Listed", group("listed")], ["Unusable", group("unusable")]].filter(([, xs]) => xs.length).map(([l, xs]) => `${l}: ${xs.join(", ")}`).join(". ");
    return {
      line: [g.name, g.integrated === undefined ? "" : g.integrated ? "integrated" : "discrete", g.cores ? `${g.cores} GPU cores` : "", mem, g.driver ? `driver ${g.driver}` : ""].filter(Boolean).join(", "),
      apis: apis || "No interfaces found",
    };
  });
  const main = (h.gpus ?? []).filter((g) => !g.integrated).sort((a, b) => (b.vramMB ?? 0) - (a.vramMB ?? 0))[0] ?? h.gpus?.[0];
  const gpuWord = main ? `${main.name.replace(/\((R|TM)\)/gi, "").replace(/^NVIDIA GeForce /, "").replace(/\s+/g, " ").trim()}${main.vramMB ? ` ${Math.round(main.vramMB / 1024)} GB` : ""}` : "";
  return {
    gpus,
    gpusNote: h.gpus === undefined ? "" : h.gpus.length ? "" : `None${h.gpusUnknown ? `: ${h.gpusUnknown}` : ""}`,
    short: [cpuName, gpuWord, work ? `${kind(work)}${work.speed ? ` ${Math.round(work.speed.seqReadMBps).toLocaleString()} MB/s` : ""}` : "", virtWord].filter(Boolean).join(" · "),
    cpu: `${c.model || "Unknown CPU"}${cores ? ` (${cores})` : ""}`,
    features: c.features?.length ? c.features.join(" ") + (c.featuresUnknown ? ` (${c.featuresUnknown})` : "") : c.featuresUnknown ?? "No features read",
    virt: virt || "Unknown",
    disks: (h.disks ?? []).map((d) => ({
      role: (d.roles ?? []).map((r) => (r === "work" ? "Work folder" : "Data folder")).join(" and "),
      line: `${kind(d)}${d.model ? `, ${d.model}` : ""}${d.sizeGB ? `, ${d.freeGB ?? "?"} of ${d.sizeGB.toLocaleString()} GB free` : ""}`,
      speed: d.speed
        ? `Read ${Math.round(d.speed.seqReadMBps).toLocaleString()} MB/s, write ${Math.round(d.speed.seqWriteMBps).toLocaleString()} MB/s${d.speed.rand4kReadIops != null ? `, ${Math.round(d.speed.rand4kReadIops).toLocaleString()} random 4K reads/s` : ""} (measured ${String(d.speed.measuredAt).slice(0, 10)})`
        : `Not measured${d.unmeasured ? `: ${d.unmeasured}` : ""}`,
    })),
    memory: `${Math.round((m.totalMB ?? 0) / 1024)} GB${m.type ? ` ${m.type}${m.speedMTs ? `-${m.speedMTs}` : ""}` : ""}${m.modules ? `, ${m.modules} module${m.modules > 1 ? "s" : ""}` : ""}`,
  };
}

/** A version's name with its time as the reader's language and region write it: "0.2.0 (Dec 23, 5:38 PM)". */
export const localTimes = (text) => text.replace(/\((\d{4}-\d\d-\d\dT[\d:.]+Z)\)/g, (_, t) => `(${new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).replace(/\u202f/g, " ")})`);

/** "1 model", "2 models". */
export const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const CRON_ALIASES = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@nightly": "0 2 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *" };
const hhmm = (h, m) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;

/** A schedule's cron in words ("every day at 03:00"); the expression itself when it isn't one of the common shapes. */
export function cronWords(expr) {
  const e = CRON_ALIASES[expr?.trim()] ?? expr?.trim() ?? "";
  const f = e.split(/\s+/);
  if (f.length !== 5) return expr;
  const [mi, ho, dom, mon, dow] = f;
  const num = (x) => /^\d+$/.test(x);
  if (mon !== "*") return expr;
  const step = /^\*\/(\d+)$/.exec(mi);
  if (step && ho === "*" && dom === "*" && dow === "*") return `every ${step[1]} min`;
  if (num(mi) && ho === "*" && dom === "*" && dow === "*") return Number(mi) ? `every hour at :${mi.padStart(2, "0")}` : "every hour";
  if (!num(mi) || !num(ho)) return expr;
  const at = hhmm(ho, mi);
  if (dom === "*" && dow === "*") return `every day at ${at}`;
  if (dom === "*" && (dow === "1-5" || dow === "MON-FRI")) return `weekdays at ${at}`;
  if (dom === "*" && /^[0-7]$/.test(dow)) return `every ${DAYS[Number(dow) % 7]} at ${at}`;
  if (num(dom) && dow === "*") return `on day ${dom} of each month at ${at}`;
  return expr;
}
