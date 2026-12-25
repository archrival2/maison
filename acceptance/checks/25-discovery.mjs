// mDNS discovery from every Linux machine: 5 searches in a row, each must find this coordinator. A machine whose
// LAN doesn't include the coordinator's address (WSL's NAT network, a container's bridge) can't hear mDNS by design:
// skipped with its addresses. Each machine runs the single-file CLI (no install, no build): a few seconds of work.
import fs from "node:fs";
import os from "node:os";
import dns from "node:dns/promises";
import path from "node:path";
import { ROOT, osOf, wid } from "../lib.mjs";

const TIMES = 5;
const v4num = (a) => a.split(".").reduce((n, x) => (n << 8) + Number(x), 0) >>> 0;
/** Is IPv4 `a` inside one of "name a.b.c.d/nn" (maison discover's lan list)? */
const onLan = (a, lan) =>
  lan.some((l) => {
    const m = l.match(/(\d+\.\d+\.\d+\.\d+)\/(\d+)$/);
    if (!m) return false;
    const mask = +m[2] === 0 ? 0 : (~0 << (32 - +m[2])) >>> 0;
    return (v4num(a) & mask) === (v4num(m[1]) & mask);
  });

/**
 * The coordinator's LAN addresses: its public name resolved, leaving out loopback (a machine's own name may resolve to
 * 127.0.0.1 there); if only loopback is left, this run is on the coordinator's machine: its own LAN addresses.
 */
async function coordinatorV4(ctx) {
  const pub = (await ctx.get("/api/status"))?.coordinator?.url ?? ctx.url;
  const h = new URL(pub).hostname.replace(/^\[|\]$/g, "");
  let all = [];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) all = [h];
  else
    try {
      all = (await dns.lookup(h, { family: 4, all: true })).map((a) => a.address);
    } catch {}
  const lan = all.filter((a) => !a.startsWith("127."));
  if (lan.length) return lan;
  if (all.length)
    return Object.values(os.networkInterfaces())
      .flat()
      .filter((a) => a && a.family === "IPv4" && !a.internal)
      .map((a) => a.address);
  return [];
}

export default [
  {
    id: "discovery",
    title: `mDNS discovery from each Linux machine: ${TIMES} of ${TIMES} searches find this coordinator`,
    needs: async (ctx) => {
      if (ctx.opts.local) return "the local pool doesn't announce itself (mdns off, loopback only)";
      if (!fs.existsSync(path.join(ROOT, "packages/cli/dist/maison.mjs"))) return "no single-file CLI (npm run build)";
      return (await ctx.online((w) => /^linux\b/.test(osOf(w) ?? ""))).length ? undefined : "no Linux machine online";
    },
    async run(ctx) {
      const coords = await coordinatorV4(ctx);
      const port = Number(new URL((await ctx.get("/api/status"))?.coordinator?.url ?? ctx.url).port || 443);
      const repo = ctx.makeRepo("accept-discovery", { "maison.mjs": fs.readFileSync(path.join(ROOT, "packages/cli/dist/maison.mjs")) });
      const b = ctx.push(repo, "accept-discovery").bundleId;
      const ws = await ctx.online((w) => /^linux\b/.test(osOf(w) ?? ""));
      // On-request machines too: a pinned job of seconds, and the Wi-Fi laptops are where discovery is hardest.
      const jobs = ws.map((w) => ({ w, id: ctx.submit(b, { command: `node maison.mjs discover --times ${TIMES} --json`, worker: wid(w), timeout: 120 }) }));
      for (const { w, id } of jobs) {
        const j = await ctx.waitJob(id, 300);
        const line = ctx.logs(id).split("\n").find((l) => l.trim().startsWith('{"times"'));
        let r;
        try {
          r = JSON.parse(line.trim());
        } catch {
          ctx.check(`${wid(w)}: discover ran`, false, `${id}: ${j.status}, no result line`);
          continue;
        }
        if (coords.length && !coords.some((c) => onLan(c, r.lan))) {
          ctx.skip(`${wid(w)}: ${TIMES} of ${TIMES}`, `not on the coordinator's network (${coords.join(", ")}; this machine: ${r.lan.join(", ") || "no LAN"}): mDNS can't reach it, use --url`);
          continue;
        }
        const right = r.runs.filter((x) => x.url && Number(new URL(x.url).port) === port).length;
        const slowest = Math.max(...r.runs.map((x) => x.ms));
        ctx.check(`${wid(w)}: ${TIMES} of ${TIMES}`, right === TIMES, `${right}/${TIMES} found :${port}, slowest ${slowest} ms (${id})`);
      }
    },
  },
];
