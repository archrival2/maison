// Core correctness: no job lost, run twice or stuck; cross-origin requests refused.
import fs from "node:fs";
import path from "node:path";
import { spawn, execSync } from "node:child_process";
import { COORDINATOR, git, isWin, sleep, takesUnpinned, wid } from "../lib.mjs";

/** A command every worker runs alike (each has node): wait N seconds. */
export const nodeSleep = (s) => `node -e "setTimeout(() => {}, ${s * 1000})"`;
const count = (s, re) => (s.match(re) ?? []).length;

async function shellBundle(ctx) {
  if (!ctx._shell) ctx._shell = ctx.push(ctx.makeRepo("accept-shell", { "README.md": "maison acceptance\n" }), "accept-shell").bundleId;
  return ctx._shell;
}
/** The worker the slot checks use: an online one that takes unpinned work, the one with most slots. */
async function slotWorker(ctx) {
  const ws = (await ctx.online(takesUnpinned)).sort((a, b) => (b.load?.maxConcurrentJobs ?? 1) - (a.load?.maxConcurrentJobs ?? 1));
  return ws[0];
}

export default [
  {
    id: "slot-flood",
    title: "many jobs at once onto one worker: all pass, none gives up, each starts once",
    needs: async (ctx) => ((await slotWorker(ctx)) ? undefined : "no online worker takes unpinned jobs"),
    async run(ctx) {
      const w = await slotWorker(ctx);
      const n = Number(process.env.ACCEPT_FLOOD ?? (ctx.opts.local ? 10 : 20));
      const b = await shellBundle(ctx);
      const ids = Array.from({ length: n }, () => ctx.submit(b, { command: nodeSleep(2), worker: wid(w) }));
      const finals = [];
      for (const id of ids) finals.push({ id, j: await ctx.waitJob(id, 900), l: ctx.logs(id) });
      const bad = finals.filter((f) => f.j.status !== "passed");
      ctx.check(`${n} jobs onto ${wid(w)} all passed`, !bad.length, bad.map((f) => `${f.id}:${f.j.status}`).join(" "));
      ctx.check("none gave up", !finals.some((f) => /gave up/i.test(f.l)));
      const multi = finals.filter((f) => count(f.l, /started on /g) !== 1 || /requeued/i.test(f.l));
      ctx.check("each started exactly once, never requeued", !multi.length, multi.map((f) => f.id).join(" "));
    },
  },
  {
    id: "coordinator-crash",
    title: "the coordinator killed mid-job: no result lost, no job run twice",
    // A pool's coordinator is restarted by its service manager; the command that kills it is the owner's to give.
    needs: async (ctx) => (ctx.local || process.env.ACCEPT_KILL_COORDINATOR ? undefined : "set ACCEPT_KILL_COORDINATOR to a command that kills the pool's coordinator (its service restarts it), or use --local"),
    async run(ctx) {
      const w = await slotWorker(ctx);
      const kills = Number(process.env.ACCEPT_KILLS ?? (ctx.local ? 3 : 10));
      const b = await shellBundle(ctx);
      let lost = 0, reran = 0;
      const bad = [];
      for (let i = 0; i < kills; i++) {
        const id = ctx.submit(b, { command: nodeSleep(10), worker: wid(w) });
        for (let k = 0; k < 60 && ctx.cliJson(undefined, "job", id).status !== "running"; k++) await sleep(500);
        await sleep(2500);
        if (ctx.local) {
          // Here the suite is the service manager: kill -9, then start it again on the same data.
          ctx.local.co.kill("SIGKILL");
          await sleep(500);
          ctx.local.co = spawn(process.execPath, [COORDINATOR, "run"], { env: ctx.local.coEnv, stdio: "ignore" });
        } else execSync(process.env.ACCEPT_KILL_COORDINATOR, { stdio: "ignore" });
        for (let k = 0; k < 90; k++) {
          await sleep(1000);
          try {
            await ctx.get("/api/status");
            break;
          } catch {}
        }
        let j, l;
        try {
          j = await ctx.waitJob(id, 180);
          l = ctx.logs(id);
        } catch {
          lost++;
          bad.push(`${id}:unreachable`);
          continue;
        }
        if (j.status !== "passed") (lost++, bad.push(`${id}:${j.status}`));
        if (count(l, /started on /g) !== 1 || /requeued/i.test(l)) (reran++, bad.push(`${id}:run again`));
      }
      ctx.check(`${kills} kills: no result lost`, lost === 0, bad.join(" "));
      ctx.check(`${kills} kills: no job run twice`, reran === 0, bad.join(" "));
    },
  },
  {
    id: "push-chain",
    title: "a long chain of small pushes, then a brand-new worker gets the newest commit in one fetch",
    needs: async (ctx) => (ctx.tempWorkersAllowed() ? undefined : "starts a temporary worker: --temp-workers (a key that may make join codes) or --local"),
    async run(ctx) {
      const pushes = Number(process.env.ACCEPT_PUSHES ?? (ctx.local ? 40 : 100));
      const dir = ctx.makeRepo("accept-chain", { "n.txt": "0\n" });
      const t = Date.now();
      let last;
      for (let i = 1; i <= pushes; i++) {
        fs.writeFileSync(path.join(dir, "n.txt"), `${i}\n`);
        git(dir, "commit", "-qam", `c${i}`);
        last = ctx.push(dir, "accept-chain");
      }
      const head = git(dir, "rev-parse", "HEAD").trim();
      ctx.check(`${pushes} pushes in a row`, !!last?.bundleId, `${((Date.now() - t) / 1000).toFixed(0)} s, last upload ${last?.size ?? "?"} bytes`);
      const id = `accept-new-${process.pid}`;
      ctx.startTempWorker(id);
      if (!ctx.check("a brand-new worker joins", await ctx.waitOnline(id))) return;
      const jid = ctx.submit(last.bundleId, { command: "git rev-parse HEAD", worker: id });
      const j = await ctx.waitJob(jid, 300);
      const l = ctx.logs(jid);
      ctx.check("its job passed", j.status === "passed", j.status);
      ctx.check("it checked out the newest commit", l.includes(head), head.slice(0, 12));
      const fetches = count(l, /\[maison\] downloaded [\d.]+ KiB for/g);
      ctx.check("in one fetch", fetches === 1, `${fetches} download line(s)`);
    },
  },
  {
    id: "frozen-worker",
    title: "a worker that stops answering mid-job is noticed within the job's timeout + 30 s",
    needs: async (ctx) => (isWin ? "freezes a process with SIGSTOP (not on Windows)" : ctx.tempWorkersAllowed() ? undefined : "starts a temporary worker: --temp-workers or --local"),
    async run(ctx) {
      const id = `accept-stop-${process.pid}`;
      const w = ctx.startTempWorker(id);
      if (!ctx.check("a temporary worker joins", await ctx.waitOnline(id))) return;
      const TIMEOUT = 30;
      const jid = ctx.submit(await shellBundle(ctx), { command: nodeSleep(300), worker: id, timeout: TIMEOUT });
      for (let k = 0; k < 60 && ctx.cliJson(undefined, "job", jid).status !== "running"; k++) await sleep(500);
      const started = Date.now();
      w.p.kill("SIGSTOP"); // no heartbeats, no job_done, the socket stays open
      let j, took = 0;
      const requeued = () => /requeued: worker \S+ went offline/.test(ctx.logs(jid));
      for (;;) {
        j = ctx.cliJson(undefined, "job", jid);
        took = (Date.now() - started) / 1000;
        if (requeued() || !["queued", "running"].includes(j.status) || took > TIMEOUT + 90) break;
        await sleep(1000);
      }
      const handled = requeued() || !["queued", "running"].includes(j.status);
      ctx.check("the coordinator noticed", handled, j.status);
      ctx.check(`within the timeout + 30 s (${TIMEOUT + 30} s)`, handled && took <= TIMEOUT + 30, `${took.toFixed(0)} s, ${j.status}`);
      ctx.cancel(jid);
    },
  },
  {
    id: "cross-origin",
    title: "cross-origin text/plain POSTs to /api/jobs and /mcp are refused and create no job",
    async run(ctx) {
      const newest = async () => {
        const r = await ctx.get("/api/jobs?limit=20");
        return (Array.isArray(r) ? r : r.jobs ?? []).map((j) => j.jobId ?? j.id).join(",");
      };
      const before = await newest();
      const body = JSON.stringify({ bundleId: await shellBundle(ctx), repoName: "accept-shell", type: "shell", action: "run", command: "echo pwned" });
      const h = ctx.headers({ "content-type": "text/plain", origin: "http://evil.example" });
      const r1 = await ctx.fetch(`${ctx.url}/api/jobs`, { method: "POST", headers: h, body });
      const r2 = await ctx.fetch(`${ctx.url}/mcp`, {
        method: "POST",
        headers: { ...h, accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit_job", arguments: JSON.parse(body) } }),
      });
      ctx.check("/api/jobs refuses it", r1.status >= 400, `HTTP ${r1.status}`);
      ctx.check("/mcp refuses it", r2.status >= 400, `HTTP ${r2.status}`);
      ctx.check("no job was created", (await newest()) === before);
    },
  },
];
