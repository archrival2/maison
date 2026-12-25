// Workers that share one machine (a Windows worker and its WSL one, the Mac and its container): the guest names its
// host (sharesHardwareWith), placement counts them as one machine's slots, and the host is told while its guests run
// Maison jobs, so their VM's load (vmmemWSL, the container's VM) is not taken for other programs (busy back-off).
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeWorker, shellJob, startCoordinator, waitFor, waitJobs } from "../helpers.mjs";
import { isGuestVm } from "../../packages/worker/dist/procs.js";
import { workerLine } from "../../packages/shared/dist/index.js";

const src = { kind: "git", url: "x", ref: "main" };

test("a guest and its host share the machine's slots: at most the larger slot count runs across both, and a waiting job says so", async () => {
  const co = await startCoordinator();
  const host = new FakeWorker(co.url, "box", { maxJobs: 2, runMs: 1500 });
  const guest = new FakeWorker(co.url, "box-wsl", { maxJobs: 2, runMs: 1500, info: { sharesHardwareWith: "box" } });
  try {
    await host.connect();
    await guest.connect();
    const ids = [1, 2, 3, 4].map((i) => co.c.submitJob(shellJob(src, `echo ${i}`)).id);
    await waitFor(() => host.running.size + guest.running.size === 2, { timeoutMs: 5000, what: "two running" });
    let most = 0;
    const t = setInterval(() => (most = Math.max(most, host.running.size + guest.running.size)), 20);
    const queued = ids.map((id) => co.c.getJob(id)).find((j) => j.status === "queued");
    const why = co.c.waitingWhy(queued) ?? "";
    assert.match(why, /box-wsl \(shares box's hardware: its 2 slots are busy, /, why);
    const done = await waitJobs(co.c, ids, 20_000);
    clearInterval(t);
    assert.deepEqual(done.map((j) => j.status), ["passed", "passed", "passed", "passed"]);
    assert.equal(most, 2, "never more than the machine's 2 slots across both");
    const st = await (await fetch(`${co.url}/api/status`)).json();
    assert.equal(st.workers.find((w) => w.id === "box-wsl").sharesHardwareWith, "box");
    // The worker record (/api/workers, MCP workers) and `maison workers` say it too.
    const rec = (await (await fetch(`${co.url}/api/workers`)).json()).find((w) => w.workerId === "box-wsl");
    assert.equal(rec.sharesHardwareWith, "box");
    assert.match(workerLine(rec), /^box-wsl .* \(in box: shares its slots\)/);
  } finally {
    await guest.close();
    await host.close();
    await co.close();
  }
});

test("a job only the host can run, while its slots are shared and full, says so; both rows show the machine's use", async () => {
  const co = await startCoordinator();
  const host = new FakeWorker(co.url, "box", { maxJobs: 2, runMs: 3000 });
  const guest = new FakeWorker(co.url, "box-wsl", { maxJobs: 2, runMs: 3000, info: { sharesHardwareWith: "box" } });
  try {
    await host.connect();
    await guest.connect();
    const on = (w, i) => co.c.submitJob(shellJob(src, `echo ${i}`, { requirements: { workerId: w } })).id;
    const ids = [on("box", 1), on("box-wsl", 2)];
    await waitFor(() => host.running.size === 1 && guest.running.size === 1, { timeoutMs: 5000, what: "one on each" });
    const third = on("box", 3);
    // The host has a slot of its own free, but the machine's 2 are taken: the queued line says so (laptop's finding).
    const said = co.c.explainQueued(co.c.getJob(third));
    assert.match(said, /^waiting for a slot: box \(shares its hardware with box-wsl: its 2 slots are busy, 1 here, 1 in box-wsl\)$/, said);
    const recs = await (await fetch(`${co.url}/api/workers`)).json();
    const line = (id) => workerLine(recs.find((w) => w.workerId === id));
    assert.match(line("box"), /  2\/2 busy \(1 here, 1 in box-wsl\)  /, line("box"));
    assert.match(line("box-wsl"), /\(in box: shares its slots\)  2\/2 busy \(1 on box, 1 here\)  /, line("box-wsl"));
    const done = await waitJobs(co.c, [...ids, third], 20_000);
    assert.deepEqual(done.map((j) => j.status), ["passed", "passed", "passed"]);
  } finally {
    await guest.close();
    await host.close();
    await co.close();
  }
});

test("the host is told when its guests run Maison jobs (only a host that asks for it: guestLoad)", async () => {
  const co = await startCoordinator();
  const host = new FakeWorker(co.url, "mac", { maxJobs: 1, features: ["guestLoad"] });
  const old = new FakeWorker(co.url, "pc", { maxJobs: 1 });
  const guest = new FakeWorker(co.url, "mac-arm", { maxJobs: 2, runMs: 800, info: { sharesHardwareWith: "mac", labels: ["container"] } });
  const guest2 = new FakeWorker(co.url, "pc-wsl", { maxJobs: 1, runMs: 300, info: { sharesHardwareWith: "pc" } });
  try {
    await Promise.all([host.connect(), old.connect(), guest.connect(), guest2.connect()]);
    const id = co.c.submitJob(shellJob(src, "echo hi", { requirements: { workerId: "mac-arm" } })).id;
    const id2 = co.c.submitJob(shellJob(src, "echo hi", { requirements: { workerId: "pc-wsl" } })).id;
    const busy = () => host.received.some((m) => m.type === "guests" && m.guests.some((g) => g.workerId === "mac-arm" && g.kind === "container" && g.running === 1));
    await waitFor(busy, { timeoutMs: 5000, what: "host told its guest runs a job" });
    await waitJobs(co.c, [id, id2], 10_000);
    await waitFor(() => host.received.filter((m) => m.type === "guests").at(-1)?.guests.every((g) => g.running === 0), { timeoutMs: 5000, what: "host told its guest is idle again" });
    // A worker without the feature gets no such message (an older one would log it as unknown).
    assert.equal(old.received.some((m) => m.type === "guests"), false);
  } finally {
    await Promise.all([guest.close(), guest2.close(), host.close(), old.close()]);
    await co.close();
  }
});

test("a guest's VM process is told from other programs, per platform, only for the kinds of guest the machine has", () => {
  assert.equal(isGuestVm("vmmemWSL", ["wsl"], "win32"), true);
  assert.equal(isGuestVm("VmmemWSL.exe", ["wsl"], "win32"), true);
  assert.equal(isGuestVm("vmmem", ["wsl"], "win32"), true);
  assert.equal(isGuestVm("vmmemWSL", [], "win32"), false);
  assert.equal(isGuestVm("blender.exe", ["wsl"], "win32"), false);
  assert.equal(isGuestVm("krunkit", ["container"], "darwin"), true);
  assert.equal(isGuestVm("qemu-system-aarch64", ["container"], "darwin"), true);
  assert.equal(isGuestVm("gvproxy", ["container"], "darwin"), true);
  assert.equal(isGuestVm("krunkit", [], "darwin"), false);
  assert.equal(isGuestVm("Safari", ["container"], "darwin"), false);
  assert.equal(isGuestVm("qemu-system-x86_64", ["vm"], "linux"), false);
});
