// Stages of a split job, around its pieces, all in the pieces' group:
//   length  a time split measures its input first, on one machine (the plugin's split.length: seconds, the times a
//           segment may start at, a count such as frames); the pieces are cut when it passes
//   join    once every piece passed and its outputs are stored, one machine gets them all (under .parts/<piece>/,
//           in order, beside the job's own input files) and runs the plugin's join command; its outputs are the
//           job's result
//   check   a time split's joined result is measured like the input, and must match its length and count
// Nothing here knows any particular plugin.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fourAtOnce, shardLabel, skippedPath, type JobStatus, type JobSummary } from "@maison/shared";
import { readArchive } from "./artifacts.js";
import type { AssetEntry } from "./assets.js";
import { artifactsView, jobView, type Coordinator, type SubmitParams } from "./core.js";
import type { Job } from "./db.js";
import { log } from "./log.js";
import type { PluginSpec } from "./plugins.js";

type Stage = NonNullable<PluginSpec["stage"]>;
type Done = { jobId: string; status: JobStatus; exitCode: number | null; durationMs: number; summary: JobSummary };

const TERMINAL = ["passed", "failed", "error", "cancelled", "timeout"];
const RANK: Record<string, number> = { passed: 0, running: 1, queued: 2, failed: 3, timeout: 3, error: 3, cancelled: 4 };

/** The copy of each piece that counts (a straggler may have run twice), in piece order. */
export function bestPieces(jobs: Job[]): Job[] {
  const by = new Map<number, Job[]>();
  for (const j of jobs) by.set(j.shard?.index ?? 0, [...(by.get(j.shard?.index ?? 0) ?? []), j]);
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([, js]) => [...js].sort((a, b) => (RANK[a.status] ?? 5) - (RANK[b.status] ?? 5) || Number(!!a.dupOf) - Number(!!b.dupOf))[0]);
}

/** May the measured result stand for the input? Undefined when it matches, else why not. */
export function lengthMismatch(want: NonNullable<JobSummary["length"]>, got: NonNullable<JobSummary["length"]>): string | undefined {
  if (want.count !== undefined && got.count !== undefined && want.count !== got.count) return `the result has ${got.count}, the input ${want.count} (count)`;
  const tol = Math.max(0.25, want.seconds * 0.001);
  if (Math.abs(want.seconds - got.seconds) > tol) return `the result is ${got.seconds.toFixed(3)} s long, the input ${want.seconds.toFixed(3)} s`;
  return undefined;
}

/**
 * What the input carries that the result lacks (split.length.keep), counted (two audio tracks need two): the
 * must-keep ones, and those only named (an encode can't carry them, e.g. Dolby Vision).
 */
export function droppedFeatures(want: NonNullable<JobSummary["length"]>, got: NonNullable<JobSummary["length"]>): { must: string[]; noted: string[] } {
  const have = new Map<string, number>();
  for (const f of got.features ?? []) have.set(f.what, (have.get(f.what) ?? 0) + 1);
  const must: string[] = [];
  const noted: string[] = [];
  for (const f of want.features ?? []) {
    const n = have.get(f.what) ?? 0;
    if (n > 0) {
      have.set(f.what, n - 1);
      continue;
    }
    (f.must ? must : noted).push(`${f.what}${f.why ? ` (${f.why})` : ""}`);
  }
  const counted = (xs: string[]) => [...new Set(xs)].map((x) => (xs.filter((y) => y === x).length > 1 ? `${xs.filter((y) => y === x).length} x ${x}` : x));
  return { must: counted(must), noted: counted(noted) };
}

/** The pieces' times and the input's frame rate (count over seconds, from the length stage), for the seam check. */
function seamsOf(all: Job[]): NonNullable<PluginSpec["seams"]> | undefined {
  const pieces = bestPieces(all.filter((j) => !j.plugin?.stage && j.shard?.time))
    .map((j) => [j.shard!.time!.start, j.shard!.time!.end] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  if (pieces.length < 2) return undefined;
  const L = all.find((j) => j.plugin?.stage === "length")?.summary?.length;
  const fps = L?.count && L.seconds > 0 ? L.count / L.seconds : undefined;
  return { pieces, ...(fps && fps < 1000 ? { fps } : {}) };
}

export class Stages {
  private busy = new Set<string>();
  private again = new Set<string>();

  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly c: Coordinator) {
    // Catch up on groups whose next stage was due while the coordinator was down (and any missed notice).
    this.timers.push(setInterval(() => void this.sweep(), 60_000), setTimeout(() => void this.sweep(0), 5000));
    for (const t of this.timers) t.unref?.();
  }

  /** Stop the sweeps (the coordinator is closing: its database goes next). */
  private stopped = false;
  stop() {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
  }

  /** A job finished or its outputs arrived: start its group's next stage if it is due. */
  changed(jobId: string) {
    const j = this.c.getJob(jobId);
    if (!j?.groupId || !j.plugin) return;
    // Not while a piece is open, unless its copy passed: reading the whole group after each piece adds up. (+: by the copy, not by all jobs that passed.)
    const open = this.c.db.prepare(
      "SELECT 1 FROM jobs j WHERE group_id=? AND status IN ('queued','running') AND NOT EXISTS (SELECT 1 FROM jobs t WHERE t.id=j.dup_of AND +t.status='passed') AND NOT EXISTS (SELECT 1 FROM jobs t WHERE t.dup_of=j.id AND +t.status='passed') LIMIT 1",
    );
    if (!open.get(j.groupId)) this.advance(j.groupId);
  }

  /** A stage's verdict, settled by the coordinator: a length that wasn't read, or a result that doesn't match, fails. */
  judge(job: Job, msg: Done): Done {
    const stage = job.plugin?.stage;
    if (msg.status !== "passed" || (stage !== "length" && stage !== "check")) return msg;
    const got = msg.summary?.length;
    const fail = (why: string): Done => ({ ...msg, status: "failed", summary: { ...msg.summary, note: why, errors: [why, ...(msg.summary?.errors ?? [])] } });
    if (!got) return fail(`the ${stage} step printed no length`);
    if (stage === "length") return msg;
    const want = this.c.groupJobs(job.groupId!).find((j) => j.plugin?.stage === "length")?.summary?.length;
    if (!want) return msg;
    const bad = lengthMismatch(want, got);
    if (bad) return fail(`the joined result doesn't match the input: ${bad}`);
    // What the input carries must come back; what can't is named in the result.
    if (!want.features?.length || !got.features) return msg;
    const lost = droppedFeatures(want, got);
    if (lost.must.length) return fail(`the joined result lacks what the input has: ${lost.must.join("; ")}`);
    const kept = want.features.length - lost.noted.length;
    const note = `kept: ${kept} of the input's ${want.features.length} tracks, chapters and markers${lost.noted.length ? `; dropped: ${lost.noted.join("; ")}` : ""}`;
    return { ...msg, summary: { ...msg.summary, note: msg.summary?.note ? `${msg.summary.note}; ${note}` : note } };
  }

  /** The stages of a group for its view: their jobs, whether all are settled, what is due next, and the result's job. */
  view(groupId: string, all: Job[]): { jobs: any[]; done: boolean; pending?: string; result?: string } {
    const stageJobs = all.filter((j) => j.plugin?.stage);
    const jobs = stageJobs.map((j) => ({ ...(jobView(this.c, j) as any), stage: j.plugin!.stage }));
    const pending = this.due(groupId, all)?.why;
    const join = stageJobs.find((j) => j.plugin!.stage === "join");
    const plugin = all[0]?.plugin ? this.c.pluginOf(all[0].plugin) : undefined;
    return {
      jobs,
      done: stageJobs.every((j) => TERMINAL.includes(j.status)) && !pending,
      ...(pending ? { pending } : {}),
      ...(join?.status === "passed" || (join?.status === "failed" && plugin?.join?.keepFailed) ? { result: join.id } : {}),
    };
  }

  /** Groups with a job that ended in the last hour; at the start all, however long the coordinator was away. */
  private async sweep(since = Date.now() - 3600_000) {
    try {
      const rows = this.c.db.prepare("SELECT DISTINCT group_id FROM jobs WHERE group_id IS NOT NULL AND plugin_json IS NOT NULL AND finished_at > ?").all(since) as { group_id: string }[];
      for (const [n, r] of rows.entries()) {
        if (n % 50 === 49) await new Promise((next) => setImmediate(next)); // thousands of them don't hold up the rest
        if (this.stopped) return;
        this.advance(r.group_id);
      }
    } catch (e: any) {
      log.warn(`stages: sweep failed: ${e.message}`);
    }
  }

  private advance(groupId: string) {
    if (this.busy.has(groupId)) {
      this.again.add(groupId);
      return;
    }
    this.busy.add(groupId);
    void this.step(groupId)
      .catch((e) => log.warn(`group ${groupId}: next stage failed: ${e.message}`))
      .finally(() => {
        this.busy.delete(groupId);
        if (this.again.delete(groupId)) this.advance(groupId);
      });
  }

  /** What the group needs next (and, for people, what it waits for), or undefined. */
  due(groupId: string, all = this.c.groupJobs(groupId)): { stage: Stage | "pieces"; why: string; ready: boolean } | undefined {
    const spec = all[0]?.plugin;
    const plugin = spec && this.c.pluginOf(spec);
    if (!plugin) return undefined;
    const of = (s: Stage) => all.find((j) => j.plugin?.stage === s);
    const length = of("length");
    const pieces = bestPieces(all.filter((j) => !j.plugin?.stage));
    if (length && !pieces.length) return length.status === "passed" && !of("join") ? { stage: "pieces", why: "cutting the pieces", ready: true } : undefined;
    if (!plugin.join || !pieces.length || pieces.some((p) => p.status !== "passed")) return undefined;
    // An old group whose first pieces were already deleted: it ended long ago.
    if (pieces.length < (pieces[0].shard?.count ?? 0)) return undefined;
    const join = of("join");
    if (!join) {
      const waiting = pieces.filter((p) => !p.artifactRecord);
      return { stage: "join", why: waiting.length ? `joining once the outputs of ${waiting.length} piece(s) are stored` : "joining the pieces", ready: !waiting.length };
    }
    if (join.status !== "passed" || !length || !plugin.join.check || of("check")) return undefined;
    return { stage: "check", why: join.artifactRecord ? "checking the result" : "checking the result once it is stored", ready: !!join.artifactRecord };
  }

  /** A cancelled group: the steps that would still come are noted as cancelled, so that nothing starts them. How many. */
  cancelRest(groupId: string, all: Job[]): number {
    if (!all[0]?.plugin || !this.c.pluginOf(all[0].plugin)) return 0;
    const { plugin, spec, params } = this.params(groupId, all);
    const has = (s: Stage) => all.some((j) => j.plugin?.stage === s);
    const rest: Stage[] = [];
    if ((plugin.join || !all.some((j) => !j.plugin?.stage)) && !has("join")) rest.push("join");
    else if (has("join") && has("length") && plugin.join?.check && !has("check")) rest.push("check");
    for (const stage of rest) this.c.submitJob({ ...params, plugin: { ...spec, stage, key: `${spec.key}:${stage}` }, cancelled: "the group was cancelled" });
    return rest.length;
  }

  /** What a group's later steps share. */
  private params(groupId: string, all: Job[]) {
    const base = all.find((j) => !j.plugin?.stage) ?? all[0];
    const plugin = this.c.pluginOf(base.plugin!)!;
    // The pieces' own spec: the stage's spec without the stage.
    const { stage: _s, timeoutSec: pieceTimeout, ...pieceSpec } = base.plugin!;
    const spec: PluginSpec = { ...pieceSpec, key: pieceSpec.key.replace(/:(length|join|check)$/, "") };
    const params: SubmitParams = {
      repoName: base.repoName,
      source: base.source,
      type: base.type,
      action: base.action,
      // A split over machines pins each piece; its stages go wherever they can run.
      requirements: plugin.split?.machines && base.requirements ? (({ workerId: _w, ...r }) => r)(base.requirements) : base.requirements,
      groupId,
      plugin: spec,
      by: "pool",
    };
    return { base, plugin, pieceTimeout, spec, params };
  }

  private async step(groupId: string) {
    const all = this.c.groupJobs(groupId);
    const next = this.due(groupId, all);
    if (!next?.ready) return;
    const { base, plugin, pieceTimeout, spec, params } = this.params(groupId, all);
    if (next.stage === "pieces") {
      const length = all.find((j) => j.plugin?.stage === "length")!;
      const m = length.summary!.length!;
      const p: SubmitParams = { ...params, ...(pieceTimeout ?? base.plugin!.timeoutSec ? { timeoutSec: pieceTimeout ?? base.plugin!.timeoutSec } : {}), artifacts: plugin.outputs.globs };
      const able = this.c.ableWorkers(p);
      if (!able.length) {
        this.c.submitJob({ ...params, plugin: { ...spec, stage: "join", key: `${spec.key}:join` }, failed: `no registered worker can run the pieces of ${spec.title} now` });
        return;
      }
      // A fixed piece size when the job asks for one (split.pieceParam: --segment), else sized for the pool.
      const fixed = plugin.split?.pieceParam ? Number(spec.params[plugin.split.pieceParam]) : NaN;
      const g = this.c.submitPieces(p, able, { seconds: m.seconds, keyframes: m.keyframes ?? [] }, Number.isFinite(fixed) && fixed > 0 ? { size: fixed } : {});
      this.c.appendSystemLog(length.id, `${m.seconds.toFixed(2)} s${m.count !== undefined ? `, count ${m.count}` : ""}${m.keyframes?.length ? `, ${m.keyframes.length} keyframes` : ""}: ${g.jobs.length} pieces (${g.jobs.map((j) => shardLabel(j.shard!)).slice(0, 8).join(", ")}${g.jobs.length > 8 ? ", ..." : ""})`);
      return;
    }
    const stage = next.stage;
    // The check scores the seams when the plugin says how: it gets the pieces' times and the input too.
    const seams = stage === "check" && plugin.join?.seams ? seamsOf(all) : undefined;
    const stageSpec: PluginSpec = { ...spec, stage, key: `${spec.key}:${stage}`, ...(seams ? { seams } : {}) };
    // The check decodes the whole result: at half its speed or faster, or as long as the job's own --timeout.
    const asked = all.find((j) => j.plugin?.stage === "length");
    const L = Math.max(plugin.split?.length?.timeoutSec ?? 0, Math.ceil(2 * (asked?.summary?.length?.seconds ?? 0)), asked?.plugin?.timeoutSec ?? 0);
    // Comparing with a whole encode encodes around every seam too: three times the scoring's allowance.
    const C = plugin.join?.seams?.compare;
    const more = seams ? plugin.join!.seams!.timeoutSec * (C && spec.params[C.param] === C.value ? 3 : 1) : 0;
    const timeoutSec = stage === "join" ? (plugin.join?.timeoutSec ?? plugin.timeoutSec) : L + more;
    const into: SubmitParams = { ...params, plugin: stageSpec, ...(timeoutSec ? { timeoutSec } : {}), ...(stage === "join" ? { artifacts: plugin.join!.outputs } : {}) };
    let files: AssetEntry[];
    try {
      if (stage === "join") {
        const pieces = bestPieces(all.filter((j) => !j.plugin?.stage));
        const bad = pieces.filter((p) => p.artifactRecord?.status !== "stored");
        if (bad.length) throw new Error(`the outputs of ${bad.map((p) => `piece ${(p.shard?.index ?? 0) + 1} (${p.artifactRecord?.status}${p.artifactRecord?.message ? `: ${p.artifactRecord.message}` : ""})`).slice(0, 3).join(", ")} were not stored`);
        this.roomFor(pieces);
        const own = base.source.kind === "assets" ? (this.c.assets.manifest(base.source.manifest) ?? []) : [];
        files = [...own.filter((f) => !f.path.startsWith(".parts/"))];
        files.push(...(await fourAtOnce(pieces, (p) => this.toAssets(p.id, `.parts/${String(p.shard?.index ?? 0).padStart(5, "0")}/`))).flat());
      } else {
        const join = all.find((j) => j.plugin?.stage === "join")!;
        if (join.artifactRecord?.status !== "stored") throw new Error(`the joined result was not stored (${join.artifactRecord?.status}${join.artifactRecord?.message ? `: ${join.artifactRecord.message}` : ""})`);
        this.roomFor([join]);
        files = await this.toAssets(join.id, seams ? ".result/" : "");
        if (seams) {
          const own = base.source.kind === "assets" ? (this.c.assets.manifest(base.source.manifest) ?? []) : [];
          files.push(...own.filter((f) => !f.path.startsWith(".parts/") && !f.path.startsWith(".result/")));
        }
      }
      if (!files.length) throw new Error(stage === "join" ? "the pieces made no outputs" : "the join made no output");
      const m = this.c.assets.putManifest(files, true);
      if (!m.id) throw new Error(`${m.missing.length} file(s) missing from the asset store`);
      if (this.due(groupId)?.stage !== stage) return; // cancelled meanwhile
      const j = this.c.submitJob({ ...into, source: { kind: "assets", manifest: m.id } });
      log.info(`group ${groupId}: ${stage} ${j.id} (${files.length} file(s))`);
    } catch (e: any) {
      if (this.due(groupId)?.stage !== stage) return;
      this.c.submitJob({ ...into, failed: `${stage}: ${e.message}` });
    }
  }

  /** The jobs whose files are the result of a run (a job or a group). A joined result is that; the pieces it was joined from are not. */
  resultJobs(id: string): Job[] {
    const jobs = id.startsWith("g-") ? this.c.groupJobs(id) : [this.c.getJob(id)].filter((j) => !!j);
    const joined = jobs.filter((j) => j.plugin?.stage === "join");
    return (joined.length ? joined : jobs).filter((j) => !j.dupOf || (j.status === "passed" && jobs.find((o) => o.id === j.dupOf)?.status !== "passed"));
  }

  /** The files that a run kept, for a job that starts from them. Throws, with an HTTP status, when it can't give them. */
  async keptFiles(id: string): Promise<AssetEntry[]> {
    const no = (status: number, why: string) => Object.assign(new Error(why), { status });
    if (!/^[gj]-[0-9a-f]+$/.test(id)) throw no(400, `${id}: expected the ID of a run (j-... or g-...)`);
    const all = () => (id.startsWith("g-") ? this.c.groupJobs(id) : [this.c.getJob(id)].filter((j) => !!j));
    if (!all().length) throw no(404, `no such run ${id}`);
    // A run has passed before its files have all come: they are given a moment.
    const onTheWay = () => this.resultJobs(id).some((j) => artifactsView(this.c, j)?.status === "uploading");
    for (const until = Date.now() + 30_000; ; await new Promise((r) => setTimeout(r, 200))) {
      if (all().some((j) => !TERMINAL.includes(j.status)) || (id.startsWith("g-") && this.due(id))) throw no(409, `${id} is still running`);
      if (!onTheWay()) break;
      if (Date.now() > until) throw no(409, `the files that ${id} kept are still on their way; try again soon`);
    }
    const jobs = this.resultJobs(id);
    const from = jobs.filter((j) => j.artifactRecord?.status === "stored" && this.c.artifacts.archive(j.id));
    if (!from.length) {
      const r = jobs.find((j) => j.artifactRecord)?.artifactRecord;
      if (r && ["stored", "deleted", "expired"].includes(r.status)) throw no(410, `the files that ${id} kept are deleted; run it again`);
      throw no(409, `${id} kept no files ${r ? `(${r.message ?? r.status})` : jobs.some((j) => j.artifacts?.length) ? "(it didn't run)" : "(run it with --artifacts)"}`);
    }
    try {
      this.roomFor(from);
    } catch (e) {
      throw no(507, (e as Error).message);
    }
    const by = new Map<string, AssetEntry>();
    for (const j of from)
      for (const f of await this.toAssets(j.id, "", true)) {
        if (skippedPath(f.path)) continue; // never sent either: Blender's run.blend1 beside run.blend
        const same = by.get(f.path.toLowerCase());
        if (same && same.sha256 !== f.sha256) throw no(409, `several jobs of ${id} kept ${f.path}: give the j- ID of one`);
        by.set(f.path.toLowerCase(), same ?? f);
      }
    return [...by.values()];
  }

  /**
   * Throws when unpacking these jobs' outputs would leave too little of the disk that also holds the database.
   * shortcut: steps of several groups that unpack at the same moment each see the same free space; count what the others still write if a disk fills that way.
   */
  roomFor(jobs: Job[]) {
    const bytes = jobs.reduce((n, j) => n + (j.artifactRecord?.bytes ?? 0), 0);
    const free = this.c.artifacts.freeBytes();
    const mb = (b: number) => `${Math.round(b / 1048576)} MB`;
    if (free !== undefined && free - bytes < this.c.artifactMinFreeMB * 1048576)
      throw new Error(`the coordinator has ${mb(free)} free and keeps ${this.c.artifactMinFreeMB} MB spare; this step needs ${mb(bytes)} there. Free some space, then run it again`);
  }

  /** A job's stored outputs as asset entries under `prefix` (unpacked into the asset store by content hash). modes: which are programs. */
  async toAssets(jobId: string, prefix: string, modes = false): Promise<AssetEntry[]> {
    const a = this.c.artifacts.archive(jobId);
    if (!a) throw new Error(`no stored outputs for ${jobId}`);
    const out: AssetEntry[] = [];
    let cur: { fd: number; tmp: string; h: crypto.Hash; path: string; size: number; mode: number } | undefined;
    const close = async () => {
      if (!cur) return;
      await promisify(fs.fsync)(cur.fd); // before it gets its name, as in assets.ts
      const { fd, tmp, h, size, path: rel, mode } = cur;
      cur = undefined;
      fs.closeSync(fd);
      const sha = h.digest("hex");
      // One that is there stays: on Windows it can't be replaced while someone reads it. It counts as used from now.
      if (this.c.assets.has(sha)) {
        this.c.assets.touch(this.c.assets.blobPath(sha));
        fs.rmSync(tmp, { force: true });
      } else fs.renameSync(tmp, this.c.assets.blobPath(sha));
      out.push({ path: prefix + rel, sha256: sha, size, mode: modes ? mode : 0o644 });
    };
    try {
      await readArchive(a.file, a.encoding, async (e) => {
        await close();
        if (e.type !== "file") return undefined;
        const tmp = path.join(this.c.assets.blobs, `.upload-${crypto.randomBytes(6).toString("hex")}`);
        const c = { fd: fs.openSync(tmp, "w"), tmp, h: crypto.createHash("sha256"), path: e.path, size: 0, mode: e.mode & 0o777 };
        cur = c;
        return (chunk: Buffer) => {
          c.h.update(chunk);
          c.size += chunk.length;
          fs.writeSync(c.fd, chunk);
        };
      });
      await close();
    } catch (e) {
      if (cur) {
        fs.closeSync(cur.fd);
        fs.rmSync(cur.tmp, { force: true });
      }
      throw e;
    }
    return out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  }
}
