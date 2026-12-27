// A sandboxed or agent job, as the worker's job loop sees it: the steps to run (an agent's patch steps; every
// step wrapped in the sandbox), the environment they need, and what to add to the result when they end (what the
// sandbox refused or stopped, the patch, what the agent said).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { JobSpec, JobSummary } from "@maison/shared";
import { fileURLToPath } from "node:url";
import { agentFolders, agentSteps, diffStat, parseFindings, seedAgentHome, type AgentCli } from "./agent.js";
import { homeReadable, sandboxSteps, type SandboxKind } from "./sandbox.js";
import { openInside, shippedFile, readInside } from "@maison/shared";

type Step = { name: string; cmd: string };

export async function isolateJob<S extends Step>(o: {
  job: JobSpec;
  steps: S[];
  /** The job's folder in the checkout, the checkout, the job's own folder and results. */
  cwd: string;
  checkout: string;
  jobDir: string;
  /** The job's temp folder (job-tmp.ts); writable in the sandbox. Default <jobDir>/tmp. */
  tmp?: string;
  resultsDir: string;
  /**
   * The sandbox's own files (profile, proxy socket): outside every folder the job may write, or a step could change the
   * next one's sandbox.
   */
  scratch: string;
  /** The package cache of this repository's sandboxed jobs (not the one trusted jobs share). */
  cache: string;
  kind: SandboxKind | undefined;
  agents: AgentCli[];
  /** The worker's own secrets (its config file with its key, its config folder) and folders jobs read. */
  hidden: string[];
  readable: string[];
  /**
   * Maison's data and work folders: allow-only like the home folder. `repos` (all repositories' mirrors) is
   * narrowed to this job's own.
   */
  private?: string[];
  repos?: string;
  /** More of the home folder jobs may read (worker.json sandboxReadable). */
  homeExtra?: string[];
  emit: (stream: "system", l: string) => void;
}): Promise<{ steps: (S | Step)[]; env: Record<string, string>; /** Values its output must not show. */ secrets: string[]; /** Call it with a step's name before the step starts. */ onStep: (step: string) => void; see: (d: string) => void; deadEnd: () => string | undefined; finish: (r?: { status: string; summary: JobSummary }) => Promise<void> }> {
  const { job, emit } = o;
  const say = (l: string) => emit("system", l);
  if (!o.kind) throw new Error("this worker can't run sandboxed jobs (no sandbox works here)");
  let steps: (S | Step)[] = o.steps;
  const env: Record<string, string> = {};
  // ask and review are read-only: the checkout isn't writable to them (their tools say so too).
  const readOnly = job.type === "agent" && job.agent?.mode !== "patch";
  // (The checkout is inside the job folder, so then only the job folder's own working folders are writable.)
  const tmp = o.tmp ?? path.join(o.jobDir, "tmp");
  // Input files: the same folder serves other jobs, so this one only reads it (one of its own is in the job folder).
  const shared = job.source.kind === "assets" && !o.checkout.startsWith(o.jobDir + path.sep);
  const writable = readOnly ? [path.join(o.jobDir, "sandbox"), tmp, o.resultsDir, o.cache] : [...(shared ? [] : [o.checkout]), o.jobDir, tmp, o.cache];
  let agent: AgentCli | undefined;
  let gitDirOf: string | undefined;
  let gitCommon: string | undefined;
  let agentHome: string | undefined;
  let secrets: string[] = [];
  let signInUntil: number | undefined;
  let signInFiles: string[] = [];
  const diffFile = path.join(o.resultsDir, "maison-patch.diff");
  if (job.type === "agent") {
    agent = o.agents.find((a) => a.name === job.agent?.name);
    if (!job.agent || !agent) throw new Error(`agent ${job.agent?.name ?? "?"} isn't offered on this machine`);
    agentHome = path.join(o.jobDir, "agent-home");
    const seeded = await seedAgentHome(agent, agentHome, say);
    secrets = seeded.tokens;
    signInUntil = seeded.until;
    signInFiles = seeded.files;
    Object.assign(env, seeded.env);
    say(`agent ${agent.name} ${agent.version}, its own config folder (${seeded.files.length ? `sign-in only: ${seeded.files.join(", ")}` : "nothing to copy: it signs in another way"})`);
    // git through a copy of the index and the worktree's git folder as found now (the agent can't redirect it).
    const gitDir = execFileSync("git", ["-C", o.checkout, "rev-parse", "--absolute-git-dir"], { windowsHide: true, encoding: "utf8" }).trim();
    gitDirOf = gitDir;
    const index = path.join(o.jobDir, "sandbox", "git-index");
    fs.mkdirSync(path.dirname(index), { recursive: true });
    if (fs.existsSync(path.join(gitDir, "index"))) fs.copyFileSync(path.join(gitDir, "index"), index);
    // New objects (git add -N's empty blob) into the job's folder; the repository's own stay read-only.
    const common = path.resolve(o.checkout, execFileSync("git", ["-C", o.checkout, "rev-parse", "--git-common-dir"], { windowsHide: true, encoding: "utf8" }).trim());
    gitCommon = common;
    const objects = path.join(o.jobDir, "sandbox", "git-objects");
    fs.mkdirSync(objects, { recursive: true });
    Object.assign(env, { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(common, "objects") });
    Object.assign(env, { GIT_DIR: gitDir, GIT_WORK_TREE: o.checkout, GIT_INDEX_FILE: index, GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false' 'core.hookspath=/dev/null'" });
    // The runner goes into the job's folder (the worker's own install may be in the home folder, which is empty).
    const runner = path.join(o.jobDir, "sandbox", "agent-run.mjs");
    fs.copyFileSync(shippedFile("lib/worker/agent-run.js", () => path.join(path.dirname(fileURLToPath(import.meta.url)), "agent-run.js")), runner);
    // A review's change, applied before the sandbox (which keeps the checkout read-only); one that doesn't apply
    // is still reviewed, as text.
    // A patch that starts from a change (a pipeline's fix step) needs it applied: its diff then holds both.
    if (job.agent.mode === "review" || (job.agent.mode === "patch" && job.agent.diff?.trim())) {
      const df = path.join(o.jobDir, "sandbox", "agent", job.agent.mode === "review" ? "review.diff" : "start.diff");
      fs.mkdirSync(path.dirname(df), { recursive: true });
      fs.writeFileSync(df, job.agent.diff ?? "");
      try {
        execFileSync("git", ["-C", o.checkout, "apply", "--whitespace=nowarn", df], { windowsHide: true, stdio: "pipe" });
        say(job.agent.mode === "review" ? "the change to review is applied to the snapshot" : "the change to start from is applied to the snapshot");
      } catch (e: any) {
        const why = String(e.stderr ?? e.message).trim().split("\n")[0];
        if (job.agent.mode === "patch") throw new Error(`the change to start from doesn't apply to this commit (${why})`);
        say(`the change doesn't apply to this commit (${why}); reviewing it as text`);
      }
    }
    steps = agentSteps(agent, job, { dir: o.checkout, resultsDir: o.resultsDir, work: path.join(o.jobDir, "sandbox", "agent"), runner, node: process.execPath });
    writable.push(agentHome);
  }
  // This job's repository mirror (its checkout is a worktree of it), not every repository's.
  let mirror: string[] = [];
  if (o.repos) {
    try {
      const common = path.resolve(o.checkout, execFileSync("git", ["-C", o.checkout, "rev-parse", "--git-common-dir"], { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
      mirror = [common, ...alternatesOf(common)];
    } catch {
      mirror = [];
    }
  }
  const sb = await sandboxSteps({ kind: o.kind, steps, writable, allowHosts: job.sandbox?.allowHosts ?? [], scratch: o.scratch, tmp, hidden: o.hidden, private: o.private, readable: [...o.readable, ...mirror, o.checkout, ...(readOnly ? [o.jobDir] : []), ...homeReadable(undefined, process.env, o.homeExtra ?? []), ...(gitDirOf ? [gitDirOf, gitCommon!] : []), ...(agent ? agentFolders(agent.path) : [])], log: say });
  say(`sandboxed (${o.kind}): writes only to the checkout, the job folder and its cache; network only to ${job.sandbox?.allowHosts.length ? job.sandbox.allowHosts.join(", ") : "nothing"}`);
  // TMPDIR is the job's own temp folder (the system temp folders are read-only or private in the sandbox).
  fs.mkdirSync(tmp, { recursive: true });
  Object.assign(env, sb.env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  let finished = false;
  // The sign-in is for the agent's own step: the diff, the project's tests and a kept job folder don't get it. A job
  // can have put a link to the user's files in the folder's place. So whatever has its name is moved out of the job's
  // reach first, which follows no link, and deleted there. (The sandbox of the steps that follow has an empty one.)
  let forgotten = 0;
  const forgetSignIn = () => {
    if (!agentHome || !fs.lstatSync(agentHome, { throwIfNoEntry: false })) return;
    const gone = path.join(o.scratch, `agent-home-${forgotten++}`);
    fs.mkdirSync(o.scratch, { recursive: true });
    try {
      const fd = openInside(o.jobDir, agentHome, true); // a read-only folder can't be moved
      fs.fchmodSync(fd, 0o700);
      fs.closeSync(fd);
    } catch {}
    fs.renameSync(agentHome, gone);
    if (fs.lstatSync(gone).isDirectory()) for (const f of signInFiles) fs.rmSync(path.join(gone, f), { recursive: true, force: true });
    try {
      fs.rmSync(gone, { recursive: true, force: true });
    } catch {} // the rest goes with the job's folders
    fs.mkdirSync(agentHome, { mode: 0o700 });
  };
  return {
    secrets,
    onStep: (step) => step === steps[0]?.name || forgetSignIn(),
    steps: sb.steps,
    env,
    see: sb.see,
    deadEnd: sb.deadEnd,
    finish: async (r) => {
      if (finished) return;
      finished = true;
      const rep = await sb.finish();
      try {
        forgetSignIn();
      } catch (e: any) {
        say(`the job's copy of the sign-in is still there: ${e.message}`);
      }
      if (!r) return;
      if (signInUntil && r.status !== "passed" && Date.now() > signInUntil) r.summary.note = `${agent!.name}'s sign-in ran out during the job, and a job can't renew it. Run the job again${r.summary.note ? `; ${r.summary.note}` : ""}`;
      r.summary.sandbox = rep;
      if (rep.refused.length) say(`sandbox refused network to: ${rep.refused.join(", ")}`);
      if (rep.blocked.length) say(`sandbox stopped: ${rep.blocked.length} write(s) or read(s) outside the job's folders`);
      // What the agent said and used: its answer, a review's findings, the usage, and why it was stopped.
      const agentFile = path.join(o.resultsDir, "maison-agent.json");
      if (agent && fs.existsSync(agentFile)) {
        try {
          const a = JSON.parse(readInside(o.jobDir, agentFile).toString("utf8"));
          const findings = job.agent?.mode === "review" ? parseFindings(String(a.answer ?? "")) : undefined;
          r.summary.agent = {
            name: agent.name,
            version: agent.version,
            mode: job.agent!.mode,
            usage: a.usage,
            ...(a.stopped ? { stopped: String(a.stopped).slice(0, 200) } : {}),
            ...(job.agent?.mode !== "patch" && a.answer ? { answer: String(a.answer).slice(0, 8000) } : {}),
            ...(findings ? { findings } : {}),
          };
          if (a.stopped) {
            r.status = "failed";
            r.summary.note = `the agent was stopped: ${a.stopped}`;
          } else if (job.agent?.mode === "review" && !findings) say("the review's reply had no findings block; its answer is the result");
        } catch (e: any) {
          say(`agent result unreadable: ${e.message}`);
        }
      }
      if (agent && job.agent?.mode === "patch" && fs.existsSync(diffFile)) {
        let diff = "";
        try {
          diff = readInside(o.jobDir, diffFile, 256).toString("utf8");
        } catch (e: any) {
          say(`the agent's change is unreadable: ${e.message}`);
        }
        const st = diffStat(diff);
        r.summary.patch = { ...st, agent: agent.name, ...(job.agent?.test ? { tested: r.status === "passed" } : {}) };
        say(`patch: ${st.files} file(s), +${st.insertions} -${st.deletions} (artifact maison-patch.diff)`);
        if (!st.files && r.status === "passed") {
          r.status = "failed";
          r.summary.note = "the agent changed nothing";
        }
      }
    },
  };
}

/** The object stores a repository borrows from (objects/info/alternates), followed a few levels. */
function alternatesOf(gitDir: string, depth = 0): string[] {
  if (depth > 4) return [];
  let lines: string[];
  try {
    lines = fs.readFileSync(path.join(gitDir, "objects", "info", "alternates"), "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  } catch {
    return [];
  }
  return lines.flatMap((l) => {
    const objects = path.resolve(path.join(gitDir, "objects"), l);
    return [objects, ...alternatesOf(path.dirname(objects), depth + 1)];
  });
}
