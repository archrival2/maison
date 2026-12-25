// What a worker reports about its GPUs is true, and nothing that identifies the hardware leaves the machine.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { ROOT, wid } from "../lib.mjs";

let mod;
const gpus = async () => (mod ??= await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/gpus.js")).href).catch(() => ({})));
const linux = (w) => w.facts?.os === "linux";

export default [
  {
    id: "gpu-inventory-linux",
    title: "Each Linux worker's reported GPUs match lspci and /sys/class/drm on that machine",
    needs: async (ctx) => {
      if (!(await gpus()).compareLinuxGpus) return "this checkout's worker has no compareLinuxGpus";
      return (await ctx.online(linux)).length ? undefined : "no Linux worker online";
    },
    async run(ctx) {
      const { LINUX_GPU_PROBE_COMMAND, splitLinuxGpuProbe, compareLinuxGpus } = await gpus();
      const b = ctx.push(ctx.makeRepo("accept-gpus", { "a.txt": "a\n" }), "accept-gpus").bundleId;
      for (const w of await ctx.online(linux)) {
        const j = await ctx.waitJob(ctx.submit(b, { command: LINUX_GPU_PROBE_COMMAND, worker: wid(w), timeout: 120 }), 300);
        if (j.status !== "passed") {
          ctx.check(`${wid(w)}: the probe ran`, false, `${j.status}: ${(j.error ?? "").slice(0, 160)}`);
          continue;
        }
        const { lspci, drm } = splitLinuxGpuProbe(ctx.logs(j.id));
        const reported = w.hardware?.gpus ?? [];
        const diff = compareLinuxGpus(reported, lspci, drm);
        ctx.check(`${wid(w)}: ${reported.length} reported GPU(s) match what the machine shows`, diff.length === 0, diff.join("; ") || reported.map((g) => g.name).join(", ") || "none, and none seen");
      }
    },
  },
  {
    id: "gpu-privacy",
    title: "No GPU UUID, serial or PCI bus address in what workers send (the coordinator's records) or in `maison gpus --raw`",
    needs: async () => ((await gpus()).findForbidden ? undefined : "this checkout's worker has no findForbidden"),
    async run(ctx) {
      const { findForbidden } = await gpus();
      const all = await ctx.workers();
      const hits = findForbidden(JSON.stringify(all));
      ctx.check(`/api/workers (${all.length} worker(s), hardware included) holds no hardware identifier`, hits.length === 0, hits.slice(0, 5).join("; "));
      const cli = ctx.cli(undefined, "workers", "--all", "--hardware", "--json");
      const h2 = findForbidden(cli.out);
      ctx.check("maison workers --hardware --json holds none", cli.code === 0 && h2.length === 0, cli.code === 0 ? h2.slice(0, 5).join("; ") : cli.out.slice(0, 200));
      // What a user attaches to an issue, read on this machine (other machines: the same code, run there).
      const raw = spawnSync(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "gpus", "--raw"], { env: ctx.env, encoding: "utf8", timeout: 120_000 });
      const h3 = findForbidden(`${raw.stdout}`);
      ctx.check("maison gpus --raw on this machine holds none", raw.status === 0 && h3.length === 0, raw.status === 0 ? h3.slice(0, 5).join("; ") : `${raw.stderr}`.slice(0, 200));
    },
  },
];
