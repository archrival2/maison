// A stand-in podman (7b tests): host.json beside it says the machine's architecture ({"arch": "arm64"}), and
// {"lie": "amd64"} builds for that one whatever was asked (an emulating or misconfigured podman). Images live in
// images/ beside it; every call is logged to runs.log. A Containerfile with a line "RUN false" fails to build.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const host = fs.existsSync(path.join(here, "host.json")) ? JSON.parse(fs.readFileSync(path.join(here, "host.json"), "utf8")) : {};
const arch = host.arch ?? "amd64";
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(here, "runs.log"), argv.join(" ") + "\n");
const store = path.join(here, "images");
fs.mkdirSync(store, { recursive: true });
const key = (tag) => path.join(store, crypto.createHash("sha256").update(tag).digest("hex") + ".json");
const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);

if (argv[0] === "--version") console.log("podman version 5.9.0");
else if (argv[0] === "info") {
  // {"down": true}: the VM or service podman talks to isn't running.
  if (host.down) {
    console.error("Cannot connect to Podman. Please verify your connection to the Linux system using `podman system connection list`, or try `podman machine init` and `podman machine start` to manage a new Linux VM");
    console.error("Error: unable to connect to Podman socket: dial unix /run/podman.sock: connect: no such file or directory");
    process.exit(125);
  }
  console.log(arch);
}
else if (argv[0] === "build") {
  const want = (opt("--platform") ?? `linux/${arch}`).split("/")[1];
  const ctx = argv[argv.length - 1];
  const file = opt("-f") ?? ["Containerfile", "Dockerfile"].map((f) => path.join(ctx, f)).find((f) => fs.existsSync(f));
  if (!file || !fs.existsSync(file)) {
    console.error(`Error: no Containerfile or Dockerfile specified or found in context directory, ${ctx}`);
    process.exit(125);
  }
  const text = fs.readFileSync(file, "utf8");
  console.log(`STEP 1/2: FROM scratch\nSTEP 2/2: building for linux/${want}`);
  if (/^RUN false$/m.test(text)) {
    console.error("Error: building at STEP \"RUN false\": while running runtime: exit status 1");
    process.exit(1);
  }
  const files = {};
  for (const f of fs.readdirSync(ctx)) if (fs.statSync(path.join(ctx, f)).isFile()) files[f] = fs.readFileSync(path.join(ctx, f), "utf8");
  fs.writeFileSync(key(opt("-t")), JSON.stringify({ arch: host.lie ?? want, files }));
  console.log("COMMIT\n" + crypto.randomBytes(32).toString("hex"));
} else if (argv[0] === "save") {
  const out = opt("-o");
  const img = JSON.parse(fs.readFileSync(key(argv[argv.length - 1]), "utf8"));
  // As podman: it makes the folder, not its parents.
  if (!fs.existsSync(path.dirname(out))) {
    console.error(`Error: mkdir ${out}: no such file or directory`);
    process.exit(125);
  }
  fs.mkdirSync(path.join(out, "blobs", "sha256"), { recursive: true });
  const put = (buf) => {
    const d = crypto.createHash("sha256").update(buf).digest("hex");
    fs.writeFileSync(path.join(out, "blobs", "sha256", d), buf);
    return { digest: `sha256:${d}`, size: buf.length };
  };
  const layer = put(Buffer.from(JSON.stringify(img.files)));
  const config = put(Buffer.from(JSON.stringify({ architecture: img.arch, os: "linux", rootfs: { type: "layers", diff_ids: [layer.digest] } })));
  const man = put(Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config }, layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar", ...layer }] })));
  fs.writeFileSync(path.join(out, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }));
  fs.writeFileSync(path.join(out, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: "application/vnd.oci.image.manifest.v1+json", ...man }] }));
} else if (argv[0] === "rmi") fs.rmSync(key(argv[argv.length - 1]), { force: true });
else {
  console.error(`fake podman: ${argv.join(" ")}?`);
  process.exit(2);
}
