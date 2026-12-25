// A stand-in for nvidia-smi in tests (step 5c): the two queries Maison makes, answered from a JSON state file
// (FAKE_SMI_STATE) the test rewrites: {"util": 0, "memUsed": 1000, "memTotal": 24576, "enc": 0,
// "apps": [{"pid": 123, "name": "blender"}]}.
//   --query-gpu=... -l N        one CSV line per reading, every FAKE_SMI_MS milliseconds (default 200), until the
//                               parent (the worker) goes away
//   --query-compute-apps=...    "pid, name" lines, once
//   pmon -s um [-d N]           per-process load and GPU memory from "loads": [{"pid": 123, "name": "blender",
//                               "pct": 80, "memMB": 900, "gpu": 1}], a block per reading; without "loads" it fails, as where
//                               pmon isn't supported
import fs from "node:fs";

const state = () => {
  try {
    return JSON.parse(fs.readFileSync(process.env.FAKE_SMI_STATE, "utf8"));
  } catch {
    return {};
  }
};
const argv = process.argv.slice(2);
if (argv.some((a) => a.startsWith("--query-compute-apps"))) {
  for (const a of state().apps ?? []) console.log(`${a.pid}, ${a.name}`);
  process.exit(0);
}
if (argv[0] === "pmon") {
  // pmon -s um [-d N]: a block of rows per reading (every FAKE_SMI_MS ms in tests), until the parent goes away.
  if (!state().loads) process.exit(6);
  const parent = process.ppid;
  let n = 0;
  const block = () => {
    if (n++ % 10 === 0) {
      console.log("# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command");
      console.log("# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name");
    }
    for (const l of state().loads ?? []) console.log(`    ${l.gpu ?? 0}    ${String(l.pid).padStart(8)}     C    ${String(l.pct).padStart(3)}      0      -      -      -      -  ${String(l.memMB ?? 0).padStart(6)}      0    ${l.name}`);
  };
  block();
  if (argv.includes("-c")) process.exit(0);
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      process.exit(0);
    }
    block();
  }, Number(process.env.FAKE_SMI_MS ?? 200));
} else {
// FAKE_SMI_FAIL_UNTIL (epoch ms): fail before then, as nvidia-smi can right after the driver was busy.
// FAKE_SMI_FAIL_WHILE (a file): fail while it exists (a test removes it once the worker is up, however slow it starts).
if (Date.now() < Number(process.env.FAKE_SMI_FAIL_UNTIL ?? 0) || (process.env.FAKE_SMI_FAIL_WHILE && fs.existsSync(process.env.FAKE_SMI_FAIL_WHILE))) {
  console.error("Unable to determine the device handle for GPU0000:01:00.0: Unknown Error");
  process.exit(15);
}
const parent = process.ppid;
const line = () => {
  const s = state();
  return `0, ${s.name ?? "Fake GPU"}, ${s.util ?? 0}, ${s.memUsed ?? 1000}, ${s.memTotal ?? 24576}, ${s.enc ?? 0}`;
};
console.log(line());
if (!argv.includes("-l")) process.exit(0);
setInterval(() => {
  try {
    process.kill(parent, 0);
  } catch {
    process.exit(0);
  }
  console.log(line());
}, Number(process.env.FAKE_SMI_MS ?? 200));
}
