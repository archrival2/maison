# LoRA fine-tuning for Maison: one script for the tool's probes and the plugin's jobs. It needs PyTorch,
# transformers and peft (and safetensors); it never downloads anything: a model is a folder on the machine, or "tiny",
# a small model made here with random weights (the probes and the sample use it).
#   lora.py --version
#   lora.py --self-test DIR [--device cpu|cuda|mps]   a real training run on the tiny model, saved and loaded back
#   lora.py --gpu                                     which GPU PyTorch can use (CUDA or ROCm, Apple's MPS, Intel's XPU)
#   lora.py --bench                                   a GPU compute benchmark: fp16 matrix multiply, in TFLOPS
#   lora.py --data FILE --out DIR [--model tiny|FOLDER] [--steps N] [--rank R] [--alpha A] [--lr X] [--batch B]
#           [--max-len L] [--seed S] [--device auto|cpu|cuda|mps]
# Data: JSON lines with "text", or "prompt" and "completion" (joined). Out: adapter/ (adapter_model.safetensors,
# adapter_config.json), train.json (the loss at each step), MAISON_STEP lines, a MAISON_NOTE line.
import argparse
import gc
import json
import math
import os
import random
import sys


def fail(kind, msg):
    print(f"MAISON_{kind} {msg}", flush=True)
    sys.exit(2 if kind == "INPUT" else 1)


def libs():
    try:
        import peft
        import torch
        import transformers
    except ImportError as e:
        fail("MISSING", f"{e.name or e}: pip install torch transformers peft safetensors")
    # No progress bars in a job's log (they read as errors there).
    transformers.utils.logging.disable_progress_bar()
    return torch, transformers, peft


class Bytes:
    """The tiny model's tokenizer: one token per byte (no vocabulary file, no download)."""

    vocab = 258
    pad = 256
    eos = 257

    def encode(self, s, n):
        ids = list(s.encode("utf-8"))[: n - 1] + [self.eos]
        return ids


def tiny_model(transformers, seed):
    import torch

    torch.manual_seed(seed)
    cfg = transformers.LlamaConfig(vocab_size=Bytes.vocab, hidden_size=64, intermediate_size=128, num_hidden_layers=2, num_attention_heads=4, num_key_value_heads=4, max_position_embeddings=512, pad_token_id=Bytes.pad, eos_token_id=Bytes.eos, bos_token_id=Bytes.eos)
    return transformers.LlamaForCausalLM(cfg), Bytes()


def load(model, transformers, seed, device):
    if model == "tiny":
        return tiny_model(transformers, seed)
    if not os.path.isdir(model):
        fail("INPUT", f"no model folder {model} on this machine")
    tok = transformers.AutoTokenizer.from_pretrained(model, local_files_only=True)
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token
    import torch

    dtype = torch.float32 if device == "cpu" else (torch.bfloat16 if device == "cuda" and torch.cuda.is_bf16_supported() else torch.float16)
    m = transformers.AutoModelForCausalLM.from_pretrained(model, local_files_only=True, dtype=dtype)

    class Tok:
        pad = tok.pad_token_id
        eos = tok.eos_token_id

        def encode(self, s, n):
            return tok(s, truncation=True, max_length=n - 1)["input_ids"] + [tok.eos_token_id]

    return m, Tok()


def read_data(file):
    out = []
    try:
        with open(file, encoding="utf-8") as f:
            for i, line in enumerate(f, 1):
                line = line.strip()
                if not line:
                    continue
                try:
                    r = json.loads(line)
                except json.JSONDecodeError as e:
                    fail("INPUT", f"{os.path.basename(file)} line {i}: not JSON ({e.msg})")
                t = r.get("text") if isinstance(r, dict) else None
                if t is None and isinstance(r, dict) and "prompt" in r:
                    t = str(r["prompt"]) + str(r.get("completion", ""))
                if not isinstance(t, str) or not t:
                    fail("INPUT", f"{os.path.basename(file)} line {i}: needs \"text\", or \"prompt\" and \"completion\"")
                out.append(t)
    except FileNotFoundError:
        fail("INPUT", f"no data file {file}")
    if not out:
        fail("INPUT", f"{os.path.basename(file)} has no examples")
    return out


def pick_device(torch, want, model):
    if want == "auto":
        # The tiny model trains on the CPU: a GPU is for real models (and may be someone else's).
        if model == "tiny":
            return "cpu"
        return "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
    if want == "cuda" and not torch.cuda.is_available():
        fail("MACHINE", "no CUDA GPU PyTorch can use here")
    if want == "mps" and not torch.backends.mps.is_available():
        fail("MACHINE", "no Apple GPU (MPS) PyTorch can use here")
    return want


def train(a, quiet=False):
    torch, transformers, peft = libs()
    random.seed(a.seed)
    device = pick_device(torch, a.device, a.model)
    model, tok = load(a.model, transformers, a.seed, device)
    texts = read_data(a.data) if isinstance(a.data, str) else a.data
    # Every linear layer but the output head (attention and MLP): what most LoRA plugins use.
    cfg = peft.LoraConfig(r=a.rank, lora_alpha=a.alpha, lora_dropout=0.0, target_modules="all-linear", task_type="CAUSAL_LM")
    model = peft.get_peft_model(model, cfg).to(device)
    torch.manual_seed(a.seed)
    opt = torch.optim.AdamW([p for p in model.parameters() if p.requires_grad], lr=a.lr)
    seqs = [tok.encode(t, a.max_len) for t in texts]
    losses = []
    model.train()
    for step in range(1, a.steps + 1):
        batch = [seqs[random.randrange(len(seqs))] for _ in range(a.batch)]
        n = max(len(s) for s in batch)
        ids = torch.tensor([s + [tok.pad] * (n - len(s)) for s in batch], device=device)
        mask = torch.tensor([[1] * len(s) + [0] * (n - len(s)) for s in batch], device=device)
        labels = ids.masked_fill(mask == 0, -100)
        loss = model(input_ids=ids, attention_mask=mask, labels=labels).loss
        if not math.isfinite(loss.item()):
            fail("FAILED", f"the loss is {loss.item()} at step {step} (try a lower --lr)")
        loss.backward()
        opt.step()
        opt.zero_grad()
        losses.append(round(loss.item(), 5))
        if not quiet:
            print(f"MAISON_STEP {step}/{a.steps} loss {losses[-1]}", flush=True)
    adapter = os.path.join(a.out, "adapter")
    os.makedirs(adapter, exist_ok=True)
    model.save_pretrained(adapter)
    # Read back: the adapter loads onto the base model and gives the trained model's loss. A GPU rarely has room for the
    # model twice, so the trained one goes first.
    del model, opt, loss, ids, mask, labels
    gc.collect()
    if device in ("cuda", "mps"):
        getattr(torch, device).empty_cache()
    base, _ = load(a.model, transformers, a.seed, device)
    back = peft.PeftModel.from_pretrained(base, adapter).to(device)
    back.eval()
    with torch.no_grad():
        s = seqs[0]
        ids = torch.tensor([s], device=device)
        again = back(input_ids=ids, labels=ids).loss.item()
    first = sum(losses[: max(1, len(losses) // 10)]) / max(1, len(losses) // 10)
    last = sum(losses[-max(1, len(losses) // 10) :]) / max(1, len(losses) // 10)
    files = {f: os.path.getsize(os.path.join(adapter, f)) for f in os.listdir(adapter)}
    if not any(f.endswith(".safetensors") and n > 0 for f, n in files.items()):
        fail("FAILED", f"no adapter weights were written ({', '.join(files) or 'nothing'})")
    with open(os.path.join(a.out, "train.json"), "w") as f:
        json.dump({"model": a.model, "device": device, "steps": a.steps, "rank": a.rank, "alpha": a.alpha, "lr": a.lr, "examples": len(texts), "losses": losses, "first": first, "last": last, "reloaded": again, "files": files}, f, indent=1)
    return device, first, last, again, files


def gpu_device():
    """The GPU PyTorch can use here, as (device, name), or None. CUDA covers ROCm builds too."""
    import torch
    if torch.cuda.is_available():
        return "cuda", torch.cuda.get_device_name(0)
    if getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
        return "mps", "Apple GPU (MPS)"
    if hasattr(torch, "xpu") and torch.xpu.is_available():
        return "xpu", torch.xpu.get_device_name(0)
    return None


def sync(torch, device):
    getattr(torch, device).synchronize()


def bench():
    """fp16 matrix multiply on random numbers (no model): about 3 s of work after a warm-up. Prints TFLOPS."""
    import time
    import torch
    g = gpu_device()
    if not g:
        fail("NO GPU", "PyTorch sees no GPU here")
    device = g[0]
    n = 4096
    a = torch.randn(n, n, device=device, dtype=torch.float16)
    b = torch.randn(n, n, device=device, dtype=torch.float16)
    for _ in range(3):
        a @ b
    sync(torch, device)
    iters, t = 8, 0.0
    while True:
        start = time.time()
        for _ in range(iters):
            a @ b
        sync(torch, device)
        t = time.time() - start
        if t >= 2.0 or iters >= 4096:
            break
        iters *= 2
    print(f"MAISON_BENCH {2 * n ** 3 * iters / t / 1e12:.3f} TFLOPS on {g[1]} ({iters} x {n}x{n} fp16 in {t:.2f} s)", flush=True)


def main():
    p = argparse.ArgumentParser(prog="lora.py")
    p.add_argument("--version", action="store_true")
    p.add_argument("--gpu", action="store_true")
    p.add_argument("--bench", action="store_true")
    p.add_argument("--self-test")
    p.add_argument("--data")
    p.add_argument("--out")
    p.add_argument("--model", default="tiny")
    p.add_argument("--steps", type=int, default=60)
    p.add_argument("--rank", type=int, default=8)
    p.add_argument("--alpha", type=int, default=16)
    p.add_argument("--lr", type=float, default=1e-3)
    p.add_argument("--batch", type=int, default=4)
    p.add_argument("--max-len", type=int, default=256)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda", "mps"])
    a = p.parse_args()
    if a.gpu:
        g = gpu_device()
        if not g:
            fail("NO GPU", "PyTorch sees no GPU here (a CPU-only build, or no driver)")
        print(f"lora gpu: {g[1]} ({g[0]})")
        return
    if a.bench:
        bench()
        return
    if a.version:
        torch, transformers, peft = libs()
        print(f"maison-lora 1.0 peft {peft.__version__} transformers {transformers.__version__} torch {torch.__version__}")
        return
    if a.self_test:
        # A real run: the tiny model learns 8 lines; its loss must drop, its adapter load back.
        a.out, a.model, a.steps, a.lr = a.self_test, "tiny", 60, 1e-2
        a.data = [f"maison lora self-test line {i}: the quick brown fox" for i in range(8)]
        if a.device == "auto":
            a.device = "cpu"
        device, first, last, again, files = train(a, quiet=True)
        if not last < first * 0.9:
            fail("FAILED", f"the loss did not drop ({first:.3f} -> {last:.3f})")
        print(f"lora ok: {device} loss {first:.3f} -> {last:.3f}, reloaded {again:.3f}")
        return
    if not a.data or not a.out:
        p.error("--data and --out are needed")
    device, first, last, again, files = train(a)
    size = sum(files.values())
    print(f"MAISON_NOTE {a.model} on {device}: loss {first:.3f} -> {last:.3f} over {a.steps} steps; adapter {size / 1024:.0f} KiB", flush=True)
    if not last < first:
        fail("FAILED", f"the loss did not drop ({first:.3f} -> {last:.3f}): more --steps or another --lr")


if __name__ == "__main__":
    main()
