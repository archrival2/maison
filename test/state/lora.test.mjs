// LoRA fine-tuning. The lora tool counts only after a real training run (here a stand-in Python speaking
// lora.py's command line); a machine without it never gets the job; the adapter and the losses come back, with the
// loss in the note; bad data and a missing model folder fail the job as the input's fault.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { ROOT, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli } from "../helpers.mjs";

const PY = path.join(ROOT, "test/fixtures/fake-lora/python" + (process.platform === "win32" ? ".cmd" : ""));

const cli = (url, home, cwd, ...args) => runCli(args, { url, home, cwd });

const worker = (url, id, env = {}) => startRealWorker(url, { workerId: id, maxJobs: 2, env, config: { tools: { lora: [{ path: PY }] }, findTools: false, jobEnv: { pass: ["FAKE_*"] } } });

test("lora: only a machine whose Python trains gets the job; the adapter, the losses and the note come back; bad input says why", { timeout: 180_000 }, async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-cli-");
  const src = tmpDir("bm-lora-");
  fs.copyFileSync(path.join(ROOT, "test/fixtures/lora-sample/qa.jsonl"), path.join(src, "qa.jsonl"));
  // a: trains; b: a Python without the libraries; c: the libraries, but its training run fails.
  const ws = [worker(co.url, "a"), worker(co.url, "b", { FAKE_LORA_LIBS: "0" }), worker(co.url, "c", { FAKE_LORA_SELFTEST_FAIL: "1" })];
  try {
    await waitFor(() => ["a", "b", "c"].every((id) => co.c.workers.get(id)?.status === "online" && co.c.workers.get(id).info.tools), { what: "3 workers with their tools", timeoutMs: 60_000 });
    const tools = (id) => co.c.workers.get(id).info.tools.filter((t) => t.tool === "lora");
    assert.equal(tools("a").length, 1);
    assert.equal(tools("a")[0].version, "0.18.0");
    assert.equal(tools("a")[0].caps.train.ok, true);
    assert.equal(tools("b").length, 0, "no libraries: no tool");
    assert.equal(tools("c")[0]?.caps.train.ok ?? false, false, "the training run failed: no train capability");

    for (let i = 0; i < 2; i++) {
      const out = path.join(home, `o${i}`);
      const r = await cli(co.url, home, src, "lora", "qa.jsonl", "--steps", "20", "--rank", "4", "--out", out);
      assert.equal(r.code, 0, r.out + r.err);
      const id = (r.out.match(/j-[0-9a-f]{10}/) ?? [])[0];
      assert.match(co.c.getJob(id).summary?.note ?? "", /tiny on cpu: loss 2\.727 -> 1\.000 over 20 steps; adapter 4 KiB/, JSON.stringify(co.c.getJob(id).summary));
      assert.match(r.out, /passed: qa plugin\/lora-train on a in [\d.]+ s: tiny on cpu: loss 2\.727 -> 1\.000/, "the note on the verdict line");
      const t = JSON.parse(fs.readFileSync(path.join(out, "train.json"), "utf8"));
      assert.equal(t.losses.length, 20);
      assert.equal(t.examples, 8);
      assert.ok(fs.statSync(path.join(out, "adapter", "adapter_model.safetensors")).size > 0);
      assert.equal(JSON.parse(fs.readFileSync(path.join(out, "adapter", "adapter_config.json"), "utf8")).r, 4);
    }
    const ran = co.c.listJobs(50).filter((j) => j.plugin?.name === "lora-train").map((j) => j.workerId);
    assert.ok(ran.length >= 2 && ran.every((w) => w === "a"), `only a: ${ran}`);

    // Pinned to a machine without the tool: refused at once; the one that could says it wasn't the one named.
    let p = await cli(co.url, home, src, "lora", "qa.jsonl", "--worker", "b", "--wait", "0", "--no-download");
    assert.notEqual(p.code, 0);
    assert.match(p.out + p.err, /a: not the machine named \(--worker b\)/);

    // The input's fault: a line that isn't an example, a model folder the machine doesn't have.
    fs.writeFileSync(path.join(src, "bad.jsonl"), '{"text": "fine"}\n{"words": "no"}\n');
    let r = await cli(co.url, home, src, "lora", "bad.jsonl", "--out", path.join(home, "bad"));
    assert.notEqual(r.code, 0);
    assert.match(r.out + r.err, /bad\.jsonl line 2: needs "text", or "prompt" and "completion"/);
    r = await cli(co.url, home, src, "lora", "qa.jsonl", "--model", path.join(src, "no-such-model"), "--out", path.join(home, "nomodel"));
    assert.notEqual(r.code, 0);
    assert.match(r.out + r.err, /no model folder .*no-such-model on this machine/);
  } finally {
    await Promise.all(ws.map((w) => w.stop()));
    await co.close();
    rmQuiet(home);
    rmQuiet(src);
  }
});

test("the trained model goes before the base model is loaded again to check the adapter: a GPU rarely has room for both", { skip: spawnSync("python3", ["--version"]).status !== 0 && "no python3 here" }, () => {
  const dir = tmpDir("bm-lora-mem-");
  // Stand-ins for the libraries; each model loaded says whether the one before is still there.
  fs.writeFileSync(path.join(dir, "try.py"), `
import os, sys, types, weakref
sys.path.insert(0, sys.argv[1])
sys.dont_write_bytecode = True
import lora

class Any:
    def __getattr__(self, n): return self
    def __call__(self, *a, **k): return self
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def __eq__(self, o): return self
    def item(self): return 1.0

class Model:
    def __init__(self): self.me = self  # a cycle, as real ones have
    def to(self, d): return self
    def train(self): pass
    eval = train
    def parameters(self): return []
    def __call__(self, **k): return types.SimpleNamespace(loss=Loss(self))
    def save_pretrained(self, d): open(os.path.join(d, "a.safetensors"), "w").write("x")

class Loss:
    def __init__(self, m): self.m = m
    def item(self): return 1.0
    def backward(self): pass

class Peft(Model):
    def __init__(self, base): self.base = base

seen = []
def load(*a):
    print("still loaded:", sum(1 for r in seen if r()), flush=True)
    m = Model()
    seen.append(weakref.ref(m))
    return m, types.SimpleNamespace(encode=lambda t, n: [1, 2], pad=0)

torch = Any()
freed = []
torch.__dict__["cuda"] = types.SimpleNamespace(empty_cache=lambda: freed.append(1))
torch.__dict__["optim"] = types.SimpleNamespace(AdamW=lambda p, lr: Any())
peft = types.SimpleNamespace(LoraConfig=Any(), get_peft_model=lambda m, c: Peft(m), PeftModel=types.SimpleNamespace(from_pretrained=lambda b, d: Peft(b)))
lora.libs = lambda: (torch, None, peft)
lora.load = load
lora.pick_device = lambda *a: "cuda"
lora.train(types.SimpleNamespace(seed=1, device="cuda", model="m", data=["a"], rank=1, alpha=1, lr=1, max_len=8, steps=2, batch=1, out=sys.argv[2]))
print("cache emptied:", len(freed))
`);
  try {
    const r = spawnSync("python3", [path.join(dir, "try.py"), path.join(ROOT, "plugins/tools/lora"), path.join(dir, "out")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split(/\r?\n/).filter((l) => !/^MAISON/.test(l) && l), ["still loaded: 0", "still loaded: 0", "cache emptied: 1"]);
  } finally {
    rmQuiet(dir);
  }
});
