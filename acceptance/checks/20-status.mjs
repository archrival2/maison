// Status and versions: what the pool says about itself, old workers, pinned jobs, staging.
import { spawnSync } from "node:child_process";
import { CLI, sleep, wid } from "../lib.mjs";

/** Search any JSON value for keys matching a pattern; returns [path, value] pairs. */
function findKeys(v, re, p = "") {
  if (v == null || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, x]) => [...(re.test(k) ? [[p + k, x]] : []), ...findKeys(x, re, `${p}${k}.`)]);
}

export default [
  {
    id: "status-api",
    title: "/api/status: workers, the queue with reasons, a job's stage timings, every worker's build commit",
    async run(ctx) {
      const st = await ctx.get("/api/status");
      ctx.check("/api/status has workers and the queue", Array.isArray(st.workers) && "queue" in st, Object.keys(st).join(", "));
      ctx.check("it names the coordinator's build", /^[0-9a-f]{7,40}(-dirty)?$/.test(st.coordinator?.commit ?? ""), st.coordinator?.commit);
      const b = ctx.push(ctx.makeRepo("accept-status", { "a.txt": "a\n" }), "accept-status").bundleId;
      const id = ctx.submit(b, { command: "node --version" });
      const j = await ctx.waitJob(id, 300);
      const stages = findKeys(j, /^(timings|stages|queue|prep|checkout|build|test|run)$/i);
      ctx.check("a finished job reports its stage timings", j.status === "passed" && stages.length >= 1, `${j.status}; ${stages.map(([k]) => k).join(", ")}`);
      const ws = await ctx.online();
      const noCommit = ws.filter((w) => !/[0-9a-f]{7,40}/.test(`${w.agentVersion ?? ""} ${JSON.stringify(w.version ?? "")}`));
      ctx.check("every online worker reports its build commit", !noCommit.length, noCommit.map(wid).join(", "));
    },
  },
  {
    id: "old-worker",
    title: "a worker on another build is shown as out of date (REST and MCP) and still runs jobs",
    needs: async (ctx) => ((await ctx.online((w) => w.upToDate === false)).length ? undefined : "every worker is on the coordinator's build"),
    async run(ctx) {
      const old = (await ctx.online((w) => w.upToDate === false))[0];
      ctx.check(`REST: ${wid(old)} upToDate false`, old.upToDate === false, old.agentVersion);
      const { call } = await ctx.mcp();
      const text = await call("workers", {});
      const at = text.indexOf(wid(old));
      ctx.check("MCP workers says it is out of date", at >= 0 && /out of date|outdated|behind/i.test(text.slice(at, at + 400)), text.slice(at, at + 120));
      const b = ctx.push(ctx.makeRepo("accept-old", { "a.txt": "a\n" }), "accept-old").bundleId;
      const j = await ctx.waitJob(ctx.submit(b, { command: "node --version", worker: wid(old) }), 300);
      ctx.check(`a job on ${wid(old)} passes`, j.status === "passed", j.status);
    },
  },
  {
    id: "pinned-offline",
    title: "a job pinned to an offline worker says so while queued and fails after the grace period, naming it",
    needs: async (ctx) => {
      if (!ctx.tempWorkersAllowed()) return "starts a temporary worker: --temp-workers or --local";
      const grace = Number(process.env.ACCEPT_GRACE_SEC ?? (ctx.local ? 30 : 600));
      if (grace > 300 && !process.env.ACCEPT_SLOW) return `the pool's pinned-offline grace is ${grace} s: set ACCEPT_SLOW=1 to wait it out (or ACCEPT_GRACE_SEC to the configured value)`;
    },
    async run(ctx) {
      const grace = Number(process.env.ACCEPT_GRACE_SEC ?? (ctx.local ? 30 : 600));
      const id = `accept-gone-${process.pid}`;
      const w = ctx.startTempWorker(id);
      if (!ctx.check("a temporary worker joins", await ctx.waitOnline(id))) return;
      w.p.kill("SIGKILL");
      let gone = false;
      for (let i = 0; i < 120 && !gone; i++) {
        const x = (await ctx.workers()).find((x) => wid(x) === id);
        gone = !x || x.online === false;
        if (!gone) await sleep(1000);
      }
      if (!ctx.check("it is marked offline", gone)) return;
      const b = ctx.push(ctx.makeRepo("accept-pinned", { "a.txt": "a\n" }), "accept-pinned").bundleId;
      const jid = ctx.submit(b, { command: "node --version", worker: id, timeout: 60 });
      await sleep(3000);
      const why = JSON.stringify(ctx.cliJson(undefined, "job", jid));
      ctx.check("while queued it says the worker is offline", new RegExp(`${id}[^"]*offline|offline[^"]*${id}`).test(why), why.match(/"(why|reason|waiting)[^"]*":"[^"]*"/)?.[0]);
      const t = Date.now();
      const j = await ctx.waitJob(jid, grace + 120);
      const took = Math.round((Date.now() - t) / 1000);
      ctx.check(`it fails within the grace (${grace} s) + 90 s`, j.status === "failed" && took <= grace + 90, `${j.status} after ${took} s`);
      ctx.check("the failure names the offline worker", new RegExp(`${id}.*offline|offline.*${id}`).test(ctx.logs(jid) + JSON.stringify(j)));
      ctx.cancel(jid);
    },
  },
  {
    id: "staging",
    title: "a staging coordinator beside the pool shares no jobs or repositories with it",
    needs: async () => (process.env.ACCEPT_STAGING_URL ? undefined : "set ACCEPT_STAGING_URL to a staging coordinator"),
    async run(ctx) {
      const s = process.env.ACCEPT_STAGING_URL.replace(/\/+$/, "");
      const ids = (x) => new Set((Array.isArray(x) ? x : x.jobs ?? []).map((j) => j.jobId ?? j.id));
      const prod = ids(await ctx.get("/api/jobs?limit=200"));
      const stag = ids(await (await ctx.fetch(`${s}/api/jobs?limit=200`, { headers: ctx.headers() })).json());
      ctx.check("they share no jobs", ![...prod].some((i) => stag.has(i)));
      const dir = ctx.makeRepo("accept-staging-only", { "a.txt": "a\n" });
      const sr = spawnSync(process.execPath, [CLI, "push", "--repo", "accept-staging-only"], { cwd: dir, env: { ...ctx.env, MAISON_URL: s }, encoding: "utf8" });
      const repos = JSON.stringify(await ctx.get("/api/status"));
      ctx.check("a push to staging doesn't show up in the pool", sr.status === 0 && !repos.includes("accept-staging-only"), sr.status === 0 ? "" : sr.stderr.slice(0, 120));
    },
  },
  {
    id: "unknown-messages",
    title: "an unknown message on the worker socket is ignored: the coordinator keeps running, same process",
    async run(ctx) {
      const before = (await ctx.get("/api/status")).coordinator?.startedAt;
      const ws = new WebSocket(ctx.url.replace(/^http/, "ws") + "/ws", { headers: ctx.headers() });
      const opened = await new Promise((res) => {
        ws.onopen = () => res(true);
        ws.onerror = () => res(false);
        setTimeout(() => res(false), 5000);
      });
      if (opened) {
        ws.send(JSON.stringify({ type: "x-acceptance-unknown", payload: { hello: 1 } }));
        ws.send("not json at all");
        await sleep(2000);
        try {
          ws.close();
        } catch {}
      }
      // With keys required an anonymous socket may be refused outright; either way the coordinator must not fall over.
      const after = (await ctx.get("/api/status")).coordinator?.startedAt;
      ctx.check("still serving, same process", before && before === after, `${opened ? "socket accepted" : "socket refused"}; started ${before} -> ${after}`);
    },
  },
];
