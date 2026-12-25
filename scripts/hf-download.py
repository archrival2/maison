# Download a model's files from the Hugging Face Hub into a folder, and say what came: each file's size, and the
# SHA-256 of its weights. For a pool job that fetches outside content, so its command reads plainly, e.g.
#   <python with huggingface_hub> scripts/hf-download.py Qwen/Qwen2.5-0.5B-Instruct C:\ProgramData\Maison\models\Qwen2.5-0.5B-Instruct
# Only the files a model needs to load (configs, tokenizer, safetensors weights, licence): no other weight formats.
import hashlib
import os
import sys

if len(sys.argv) != 3:
    sys.exit("usage: hf-download.py REPO_ID FOLDER")
from huggingface_hub import snapshot_download

repo, dest = sys.argv[1], sys.argv[2]
snapshot_download(repo_id=repo, local_dir=dest, allow_patterns=["*.json", "*.safetensors", "*.txt", "*.model", "LICENSE*"])
total = 0
for f in sorted(os.listdir(dest)):
    p = os.path.join(dest, f)
    if not os.path.isfile(p):
        continue
    n = os.path.getsize(p)
    total += n
    h = ""
    if f.endswith(".safetensors"):
        d = hashlib.sha256()
        with open(p, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                d.update(chunk)
        h = d.hexdigest()
    print("FILE", f, n, h)
print("TOTAL", total)
