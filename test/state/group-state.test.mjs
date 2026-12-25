// Whether a group of jobs passed: one answer (groupState), given alike by the pages, the tray icons, the AI apps, the
// command line and the schedules. A group's joining step, a copied piece and a flow's own rule each fooled one of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { shellJob, startCoordinator, waitFor } from "../helpers.mjs";

const { groupView } = await import("../../packages/coordinator/dist/core.js");
const { EventHub, poolState } = await import("../../packages/coordinator/dist/events.js");
const { Views } = await import("../../packages/coordinator/dist/views.js");
const { AgentFlows } = await import("../../packages/coordinator/dist/flows.js");
const { jobResult } = await import("../../packages/shared/dist/index.js");
const { groupOutcome } = await import("../../packages/cli/dist/core.js");
const { parseFindings } = await import("../../packages/worker/dist/agent.js");

test("the page, the tray, the AI apps and the command line say the same of a group", async (t) => {
  const co = await startCoordinator();
  t.after(() => co.close());
  let n = 0; // also in the times, so that no two groups finish in the same millisecond
  const group = (...jobs) => {
    const groupId = `g-${String(++n).padStart(10, "0")}`;
    const ids = jobs.map(([status, over, summary]) => {
      const { id } = co.c.submitJob({ ...shellJob({ kind: "none" }), requirements: { labels: ["nobody"] }, groupId, ...over });
      const over_ = !["queued", "running"].includes(status);
      co.db.prepare("UPDATE jobs SET status=?, worker_id='w', started_at=?, finished_at=?, summary_json=? WHERE id=?").run(status, status === "queued" ? null : Date.now() - 5000, over_ ? Date.now() + n : null, JSON.stringify({ failures: [], errors: [], steps: [], ...summary }), id);
      return id;
    });
    return { groupId, last: ids.at(-1) };
  };
  const piece = (index, over) => ({ shard: { index, count: 2, start: index, end: index, keepGoing: true }, ...over });
  const spec = { name: "none", hash: "0", params: {}, split: "range", gpu: false, key: "plugin:x", unit: "frame", units: "frames", title: "none" };
  const step = (stage) => ({ plugin: { ...spec, stage } });
  const agent = (kind, name, mode = "patch", over) => ({ type: "agent", action: mode, command: undefined, agent: { name, mode, task: "t", test: "npm test", flow: { kind, implementer: "codex", reviewer: "claude", rounds: 1, step: mode === "review" ? "review" : "implement", round: 0, ...over }, chain: { id: "c-1", depth: 0 } } });
  co.c.flows.diff = (j) => (j.agent.mode === "patch" ? "diff --git a/x b/x\n+1" : undefined);

  const hub = new EventHub(co.c);
  t.after(() => hub.close());
  let tray;
  hub.clients.add({ ws: { close() {} } });
  hub.send = (_k, m) => m.type === "finished" && (tray = m.job.status);
  const views = new Views(co.c, () => 30);
  const says = ({ groupId, last }) => {
    hub.finished(last);
    const v = groupView(co.c, groupId), told = tray;
    tray = undefined;
    return { page: views.entry(groupId).state, tray: told, app: jobResult(v).verdict, code: groupOutcome(v).code };
  };
  const passed = { page: "passed", tray: "passed", app: "passed", code: 0 }, failed = { page: "failed", tray: "failed", app: "failed", code: 1 }, error = { ...failed, app: "error", code: 2 };

  assert.deepEqual(says(group(["passed", piece(0, { plugin: spec })], ["passed", piece(1, { plugin: spec })], ["failed", step("join")])), failed, "a joining step that failed");
  assert.deepEqual(says(group(["passed", piece(0, { plugin: spec })], ["error", step("join")])), error);
  assert.deepEqual(says(group(["error", { shard: { index: 0, count: 1, list: true } }])), error, "a listing that failed: no pieces");
  assert.deepEqual(says(group(["passed", piece(0)], ["passed", piece(1)], ["cancelled", piece(1, { dupOf: "j-0" })])), passed, "the copy of a slow piece lost the race");
  assert.deepEqual(says(group(["passed", piece(0)], ["failed", piece(1)])), failed);
  assert.deepEqual(says(group(["passed", piece(0)], ["timeout", piece(1)])), error);
  assert.deepEqual(says(group(["cancelled", piece(0)], ["cancelled", piece(1)])), { page: "cancelled", tray: "cancelled", app: "error", code: 2 });
  assert.deepEqual(says(group(["passed", {}], ["failed", {}])), failed, "the same job on every OS");
  assert.deepEqual(says(group(["passed", {}], ["running", {}])), { page: "running", tray: undefined, app: "running", code: 3 });
  assert.equal(views.entry(group(["queued", {}], ["queued", {}]).groupId).state, "waiting");

  assert.deepEqual(says(group(["passed", agent("compete", "codex")], ["failed", agent("compete", "claude")])), passed, "one of the competing fixes passes");
  assert.deepEqual(says(group(["failed", agent("compete", "codex")], ["failed", agent("compete", "claude")])), failed);
  const pipeline = (end, status = "passed") => {
    const g = group(["passed", agent("pipeline", "codex")], [status, agent("pipeline", "claude", "review")]);
    if (end) co.c.flows.end(g.groupId, end);
    return g;
  };
  assert.deepEqual(says(pipeline("done: the tests pass and the review found nothing blocking")), passed);
  const open = pipeline("unsolved: the review found 1 issue(s) and no fix rounds are left (rounds 1)");
  assert.deepEqual(says(open), failed, "every job passed, the pipeline didn't");
  assert.match(views.entry(open.groupId).error.text, /^unsolved: the review found/);
  assert.deepEqual(says(pipeline("error: not reviewed: the review by claude error; the change of j-1 is kept", "error")), error);
  assert.equal(poolState(co.c).pool.lastFailed, false, "the icon: an error isn't a failure");
  pipeline("unsolved: the tests still fail");
  assert.equal(poolState(co.c).pool.lastFailed, true, "the icon goes by the group, not by its last job");
  // A backup holds the jobs but not the flow's own files: long over, it isn't running.
  const ago = Date.now() - 3 * 86400_000;
  const old = [pipeline(undefined), group(["passed", agent("compete", "codex"), { patch: { files: 1, insertions: 1, deletions: 0 } }], ["cancelled", agent("compete", "claude")])];
  for (const { groupId } of old) co.db.prepare("UPDATE jobs SET finished_at=? WHERE group_id=?").run(ago, groupId);
  const { diff } = co.c.flows;
  delete co.c.flows.diff;
  assert.deepEqual(old.map((g) => says(g).page), ["failed", "passed"]);
  // Cancelled on a machine that is off: nothing will be stored, and nobody waits for it.
  assert.equal(says(group(["cancelled", agent("compete", "codex")], ["cancelled", agent("compete", "claude")])).page, "cancelled");
  // The last candidate leaves no change: told once its record is in.
  const lost = group(["failed", agent("compete", "codex")], ["failed", agent("compete", "claude")]);
  for (const j of co.c.groupJobs(lost.groupId)) co.c.setArtifacts(j.id, { status: "none", files: 0, bytes: 0 });
  await waitFor(() => tray === "failed", { what: "the tray to hear of it" });
  tray = undefined;
  co.c.flows.diff = diff;
  assert.deepEqual(says(pipeline(undefined)), { page: "running", tray: undefined, app: "running", code: 3 }, "between two steps");
  // An older coordinator gives a verdict only for agents.
  assert.equal(groupOutcome({ kind: "all-os", jobs: [{ status: "passed", os: "linux" }], done: true, groupId: "g-1" }).code, 0);
});

test("a pipeline whose review can't be read asks once more, and never passes without a review", () => {
  const flow = { kind: "pipeline", implementer: "codex", reviewer: "copilot", rounds: 1 };
  const change = { id: "j1", status: "passed", agent: { name: "codex", mode: "patch", task: "t", flow: { ...flow, step: "implement", round: 0 } }, summary: {} };
  const review = (id, status, agent, note) => ({ id, status, agent: { name: "copilot", mode: "review", task: "Review this change", diff: "d", flow: { ...flow, step: "review", round: 0 } }, summary: { agent, note } });
  const f = Object.create(AgentFlows.prototype);
  f.diff = () => "diff --git a/x b/x\n+1";
  const next = (...jobs) => f.next(change, jobs.at(-1), [change, ...jobs]);
  const unread = review("j2", "passed", { answer: "Looks fine to me." });
  const again = next(unread);
  assert.deepEqual([again.mode, again.name, again.task, again.diff, again.flow.step, again.flow.round], ["review", "copilot", "Review this change", "d", "review", 0]);
  assert.match(next(unread, review("j3", "passed", {})), /^error: not reviewed: .*\(j3\); the change of j1 is kept$/);
  assert.match(next(unread, review("j3", "passed", { findings: [] })), /^done: the tests pass and the review found nothing blocking$/);
  assert.match(next(review("j2", "error", undefined, "not signed in")), /^error: not reviewed: the review by copilot error \(not signed in\); the change of j1 is kept$/);
  // A finding without a title is still one.
  const [x, y] = parseFindings('```json\n{"findings":[{"severity":"high","description":"deletes user data"},{"file":"a.js"}]}\n```');
  assert.deepEqual([x.severity, x.title, y.title], ["high", "deletes user data", '{"file":"a.js"}']);
});
