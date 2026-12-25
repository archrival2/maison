// Maison's container image builder: ships with the worker and runs with its runtime (a tool's find.maison); it
// drives the machine's own podman, so an image is built natively on a machine of each architecture (no emulation)
// and the pieces are joined into one multi-arch image (an OCI image layout whose index names each platform).
//   oci --version                       podman's version (fails when there is no podman that answers)
//   oci --arch                          the architecture podman builds for natively (its host's)
//   oci --self-test DIR                 build a tiny image from scratch, save it and check it (the tool's probe)
//   oci build --platform ARCH --context DIR [--file F] [--build-arg K=V]... --out DIR
//                                       build for linux/ARCH, saved as an OCI image layout in DIR/ARCH, checked
//   oci index --list FILE --out DIR [--tag NAME]
//                                       join the pieces' layouts (files listed in FILE) into DIR/image
// podman: $MAISON_PODMAN, else podman on PATH, else the usual install folders.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const say = (s: string) => process.stdout.write(s + "\n");
const USUAL: Record<string, string[]> = {
  darwin: ["/opt/podman/bin/podman", "/opt/homebrew/bin/podman", "/usr/local/bin/podman"],
  linux: ["/usr/bin/podman", "/usr/local/bin/podman"],
  win32: [path.join(process.env.ProgramFiles ?? "C:\\Program Files", "RedHat", "Podman", "podman.exe")],
};

export function findPodman(env = process.env): string | undefined {
  if (env.MAISON_PODMAN) return env.MAISON_PODMAN;
  const exe = process.platform === "win32" ? "podman.exe" : "podman";
  for (const d of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) if (fs.existsSync(path.join(d, exe))) return path.join(d, exe);
  return (USUAL[process.platform] ?? []).find((p) => fs.existsSync(p));
}

function podman(args: string[]): { code: number; out: string } {
  const exe = findPodman();
  if (!exe) return { code: 127, out: "no podman found (PATH, the usual folders, or MAISON_PODMAN)" };
  // A script stands in for podman in tests: it runs with this runtime.
  const [cmd, full] = /\.m?js$/i.test(exe) ? [process.execPath, [exe, ...args]] : [exe, args];
  const r = spawnSync(cmd, full, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, maxBuffer: 64 << 20 });
  if (r.error) return { code: 127, out: r.error.message };
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

/** podman with its output passed on as it comes (a build's steps), the last of it kept for a failure's reason. */
function podmanLive(args: string[]): Promise<{ code: number; out: string }> {
  const exe = findPodman();
  if (!exe) return Promise.resolve({ code: 127, out: "no podman found (PATH, the usual folders, or MAISON_PODMAN)" });
  const [cmd, full] = /\.m?js$/i.test(exe) ? [process.execPath, [exe, ...args]] : [exe, args];
  return new Promise((resolve) => {
    let tail = "";
    const p = spawn(cmd, full, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const add = (d: Buffer, to: NodeJS.WriteStream) => {
      to.write(d);
      tail = (tail + d.toString()).slice(-4000);
    };
    p.stdout.on("data", (d) => add(d, process.stdout));
    p.stderr.on("data", (d) => add(d, process.stderr));
    p.on("error", (e) => resolve({ code: 127, out: e.message }));
    p.on("close", (code) => resolve({ code: code ?? 1, out: tail.trim() }));
  });
}

/** The exit code when podman isn't up: that says nothing about this machine for long, so its answer isn't kept (tools.ts). */
export const NOT_NOW = 75; // EX_TEMPFAIL

/** Why podman info failed, short: its first sentence ("Cannot connect to Podman" when its VM or service is down). */
export function infoFailed(out: string): string {
  const first = (out.split(/\r?\n/).find((l) => l.trim()) ?? "no output").replace(/^Error:\s*/, "").trim();
  const sentence = (/^(.+?[.!?])(\s|$)/.exec(first)?.[1] ?? first).replace(/\.$/, "").slice(0, 160);
  return /Cannot connect to Podman/i.test(out)
    ? `podman can't reach its VM or service (podman info failed: ${sentence})`
    : `podman info failed: ${sentence}`;
}

/** In parts: Node reads no file of 2 GB or more whole, and a layer can be that big. */
function sha(f: string): string {
  const h = crypto.createHash("sha256");
  const part = Buffer.allocUnsafe(1 << 20);
  const fd = fs.openSync(f, "r");
  try {
    for (let n; (n = fs.readSync(fd, part)); ) h.update(part.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}
const blob = (dir: string, digest: string) => path.join(dir, "blobs", ...digest.split(":"));

export type Checked = { manifest: { mediaType: string; digest: string; size: number }; os: string; architecture: string; variant?: string; layers: number; bytes: number };

/** One OCI image layout with one image: its blobs are all there and match their digests; what it was built for. */
export function checkLayout(dir: string): Checked {
  const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
  if (!fs.existsSync(path.join(dir, "oci-layout"))) throw new Error(`${dir}: not an OCI image layout (no oci-layout)`);
  const m = index.manifests?.[0];
  if (!m || index.manifests.length !== 1) throw new Error(`${dir}: expected one image, found ${index.manifests?.length ?? 0}`);
  const sure = (d: { digest: string; size: number }, what: string) => {
    const f = blob(dir, d.digest);
    if (!fs.existsSync(f)) throw new Error(`${dir}: the ${what} ${d.digest} is missing`);
    if (fs.statSync(f).size !== d.size || `sha256:${sha(f)}` !== d.digest) throw new Error(`${dir}: the ${what} ${d.digest} does not match its digest`);
    return f;
  };
  const man = JSON.parse(fs.readFileSync(sure(m, "manifest"), "utf8"));
  const cfg = JSON.parse(fs.readFileSync(sure(man.config, "config"), "utf8"));
  let bytes = 0;
  for (const l of man.layers ?? []) sure(l, "layer"), (bytes += l.size);
  return { manifest: { mediaType: m.mediaType, digest: m.digest, size: m.size }, os: cfg.os, architecture: cfg.architecture, ...(cfg.variant ? { variant: cfg.variant } : {}), layers: (man.layers ?? []).length, bytes };
}

const INDEX = "application/vnd.oci.image.index.v1+json";
const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;
const tagFor = () => `localhost/maison-oci-${crypto.randomBytes(6).toString("hex")}:latest`;

/** Build for linux/ARCH, save as an OCI layout in out, and check it was built for ARCH. */
async function build(arch: string, context: string, out: string, file: string | undefined, buildArgs: string[], quiet = false): Promise<Checked> {
  const tag = tagFor();
  try {
    const args = ["build", "--platform", `linux/${arch}`, ...(file ? ["-f", file] : []), ...buildArgs.flatMap((a) => ["--build-arg", a]), "-t", tag, ...(quiet ? ["-q"] : []), context];
    const b = quiet ? podman(args) : await podmanLive(args);
    // podman's reason: its last error line, else its last line.
    const lines = b.out.split(/\r?\n/).filter((l) => l.trim());
    const why = [...lines].reverse().find((l) => /^Error:|error/i.test(l)) ?? lines[lines.length - 1];
    if (b.code) throw new Error(`podman build failed (exit ${b.code})${why ? `: ${why.trim().slice(0, 300)}` : ""}`);
    fs.rmSync(out, { recursive: true, force: true });
    // podman makes the folder itself, not its parents.
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const s = podman(["save", "--format", "oci-dir", "-o", out, tag]);
    if (s.code) throw new Error(`podman save failed: ${s.out.split("\n").slice(-2).join(" ")}`);
  } finally {
    podman(["rmi", "-f", tag]);
  }
  const c = checkLayout(out);
  if (c.os !== "linux" || c.architecture !== arch) throw new Error(`the image was built for ${c.os}/${c.architecture}, not linux/${arch}`);
  return c;
}

/** The pieces' layouts joined into one: every blob once, an index naming each image's platform. */
export function joinLayouts(dirs: string[], out: string, tag?: string): Checked[] {
  const all = dirs.map((d) => ({ d, c: checkLayout(d) }));
  const seen = new Set<string>();
  for (const { c } of all) {
    const p = `${c.os}/${c.architecture}${c.variant ? `/${c.variant}` : ""}`;
    if (seen.has(p)) throw new Error(`two images for ${p}`);
    seen.add(p);
  }
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, "blobs", "sha256"), { recursive: true });
  for (const { d } of all)
    for (const f of fs.readdirSync(path.join(d, "blobs", "sha256"))) {
      const dest = path.join(out, "blobs", "sha256", f);
      if (!fs.existsSync(dest)) fs.copyFileSync(path.join(d, "blobs", "sha256", f), dest);
    }
  const manifests = all
    .sort((a, b) => a.c.architecture.localeCompare(b.c.architecture))
    .map(({ c }) => ({ ...c.manifest, platform: { os: c.os, architecture: c.architecture, ...(c.variant ? { variant: c.variant } : {}) } }));
  // As skopeo copy --all writes a multi-arch image: index.json names one image index (by its tag), which names an
  // image per platform; so podman load, skopeo and registries take it as one image.
  const list = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: INDEX, manifests }, null, 2) + "\n");
  const d = crypto.createHash("sha256").update(list).digest("hex");
  fs.writeFileSync(path.join(out, "blobs", "sha256", d), list);
  fs.writeFileSync(path.join(out, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }));
  const top = { mediaType: INDEX, digest: `sha256:${d}`, size: list.length, annotations: { "org.opencontainers.image.ref.name": tag ?? "latest" } };
  fs.writeFileSync(path.join(out, "index.json"), JSON.stringify({ schemaVersion: 2, mediaType: INDEX, manifests: [top] }, null, 2) + "\n");
  return all.map((a) => a.c);
}

export async function main(argv: string[]): Promise<number> {
  const arg = (k: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  try {
    if (argv[0] === "--version") {
      const r = podman(["--version"]);
      const v = /(\d+\.\d+(?:\.\d+)?)/.exec(r.out)?.[1];
      if (r.code || !v) return say(`maison-oci: ${r.out || "podman gave no version"}`), 1;
      return say(`maison-oci podman ${v}`), 0;
    }
    if (argv[0] === "--arch") {
      const r = podman(["info", "--format", "{{.Host.Arch}}"]);
      if (r.code) return say(`maison-oci: ${infoFailed(r.out)}`), NOT_NOW;
      const a = r.out.trim();
      return say(`arch ${a} (podman builds natively for linux/${a} here)`), 0;
    }
    if (argv[0] === "--self-test") {
      const dir = argv[1] ?? fs.mkdtempSync(path.join(os.tmpdir(), "maison-oci-"));
      const a = podman(["info", "--format", "{{.Host.Arch}}"]);
      if (a.code) return say(`maison-oci: ${infoFailed(a.out)}`), NOT_NOW;
      const arch = a.out.trim();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(path.join(dir, "ctx"), { recursive: true });
      fs.writeFileSync(path.join(dir, "ctx", "Containerfile"), "FROM scratch\nCOPY probe.txt /\n");
      fs.writeFileSync(path.join(dir, "ctx", "probe.txt"), `maison ${Date.now()}\n`);
      const c = await build(arch, path.join(dir, "ctx"), path.join(dir, "out"), undefined, [], true);
      fs.rmSync(dir, { recursive: true, force: true });
      return say(`oci ok: built and saved an image for linux/${c.architecture} (${c.layers} layer)`), 0;
    }
    if (argv[0] === "build") {
      const arch = arg("--platform");
      const context = arg("--context");
      const out = arg("--out");
      if (!arch || !context || !out) return say("usage: oci build --platform ARCH --context DIR [--file F] [--build-arg K=V]... --out DIR"), 2;
      const buildArgs = argv.flatMap((a, i) => (a === "--build-arg" && argv[i + 1] ? [argv[i + 1]] : []));
      const file = arg("--file");
      const c = await build(arch, context, path.join(out, arch), file ? path.resolve(context, file) : undefined, buildArgs);
      say(`maison-oci: built linux/${arch} (${c.layers} layer${c.layers === 1 ? "" : "s"}, ${mb(c.bytes)})`);
      return 0;
    }
    if (argv[0] === "index") {
      const list = arg("--list");
      const out = arg("--out");
      if (!list || !out) return say("usage: oci index --list FILE --out DIR [--tag NAME]"), 2;
      // The layouts: the folders of the oci-layout files among the pieces' outputs.
      const dirs = [...new Set(fs.readFileSync(list, "utf8").split(/\r?\n/).filter((f) => path.basename(f) === "oci-layout").map((f) => path.dirname(f)))];
      if (!dirs.length) return say("MAISON_NOTE no image came back"), 1;
      const cs = joinLayouts(dirs, path.join(out, "image"), arg("--tag") || undefined);
      say(`MAISON_NOTE one image for ${cs.map((c) => `${c.os}/${c.architecture} (${mb(c.bytes)})`).join(", ")}; image/ is an OCI image layout`);
      return 0;
    }
  } catch (e: any) {
    say(`maison-oci: ${e.message}`);
    return 1;
  }
  say("usage: oci --version | --arch | --self-test DIR | build ... | index ...");
  return 2;
}

// Run as a program (not when imported by the worker or a test).
if (process.argv[1] && /oci\.(js|mjs|ts)$/.test(process.argv[1])) void main(process.argv.slice(2)).then((c) => (process.exitCode = c));
