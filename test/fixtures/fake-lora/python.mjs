// A stand-in for a Python with PyTorch, transformers and peft, running plugins/tools/lora/lora.py (7f tests): it
// speaks lora.py's command line and output without training anything.
//   FAKE_LORA_LIBS=0          the libraries are missing (as a plain Python): every lora.py run says so
//   FAKE_LORA_SELFTEST_FAIL   the self-test's loss doesn't drop
//   FAKE_LORA_FLAT            a training run's loss doesn't drop
//   FAKE_LORA_VERSION         peft's version (default 0.18.0)
import fs from "node:fs";
import path from "node:path";
const [script, ...argv] = process.argv.slice(2);
const env = process.env;
const say = (s) => process.stdout.write(s + "\n");
const out = (code) => process.stdout.write("", () => process.exit(code));
if (!script?.endsWith("lora.py")) {
  console.error(`fake python: only lora.py (${script})`);
  process.exit(2);
}
if (env.FAKE_LORA_LIBS === "0") {
  say("MAISON_MISSING torch: pip install torch transformers peft safetensors");
  out(1);
} else {
  const val = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
  if (argv.includes("--version")) {
    say(`maison-lora 1.0 peft ${env.FAKE_LORA_VERSION ?? "0.18.0"} transformers 5.2.0 torch 2.10.0+cpu`);
    out(0);
  } else if (argv.includes("--self-test")) {
    if (env.FAKE_LORA_SELFTEST_FAIL) {
      say("MAISON_FAILED the loss did not drop (5.600 -> 5.590)");
      out(1);
    } else {
      say("lora ok: cpu loss 5.612 -> 2.104, reloaded 2.100");
      out(0);
    }
  } else {
    const data = val("--data");
    const dir = val("--out");
    const model = val("--model", "tiny");
    const steps = Number(val("--steps", 60));
    if (!fs.existsSync(data)) {
      say(`MAISON_INPUT no data file ${data}`);
      out(2);
    } else {
      const lines = fs.readFileSync(data, "utf8").split(/\r?\n/).filter(Boolean);
      const bad = lines.findIndex((l) => {
        try {
          const r = JSON.parse(l);
          return !(typeof r.text === "string" || "prompt" in r);
        } catch {
          return true;
        }
      });
      if (bad >= 0) {
        say(`MAISON_INPUT ${path.basename(data)} line ${bad + 1}: needs "text", or "prompt" and "completion"`);
        out(2);
      } else if (model !== "tiny" && !fs.existsSync(model)) {
        say(`MAISON_INPUT no model folder ${model} on this machine`);
        out(2);
      } else {
        const losses = [];
        for (let i = 1; i <= steps; i++) {
          losses.push(env.FAKE_LORA_FLAT ? 3 : +(3 / (1 + i / 10)).toFixed(4));
          say(`MAISON_STEP ${i}/${steps} loss ${losses.at(-1)}`);
        }
        fs.mkdirSync(path.join(dir, "adapter"), { recursive: true });
        fs.writeFileSync(path.join(dir, "adapter", "adapter_model.safetensors"), Buffer.alloc(4096, 1));
        fs.writeFileSync(path.join(dir, "adapter", "adapter_config.json"), JSON.stringify({ r: Number(val("--rank", 8)), lora_alpha: Number(val("--alpha", 16)) }));
        fs.writeFileSync(path.join(dir, "train.json"), JSON.stringify({ model, steps, examples: lines.length, losses, first: losses[0], last: losses.at(-1) }));
        say(`MAISON_NOTE ${model} on cpu: loss ${losses[0].toFixed(3)} -> ${losses.at(-1).toFixed(3)} over ${steps} steps; adapter 4 KiB`);
        if (env.FAKE_LORA_FLAT) {
          say(`MAISON_FAILED the loss did not drop (${losses[0].toFixed(3)} -> ${losses.at(-1).toFixed(3)}): more --steps or another --lr`);
          out(1);
        } else out(0);
      }
    }
  }
}
