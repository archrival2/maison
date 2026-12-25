// Multi-arch container images: the containers tool (Maison's oci program driving the machine's podman; it
// counts after a tiny image was built and checked, and each architecture where podman builds for it natively) and the
// container-image plugin (`maison container-image`: one piece per architecture, each on a machine of that architecture, joined
// into one OCI image layout whose index names each platform). A stand-in podman (test/fixtures/fake-podman) is each
// machine's; the project is generated.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { ROOT, makeRepo, startCoordinator, startRealWorker, tmpDir, waitFor, rmQuiet, runCli } from "../helpers.mjs";
import { loadDefinitions } from "@maison/shared";
import { checkLayout } from "../../packages/worker/dist/oci.js";
import { ProbeCache, probeInstall, maisonProgram } from "../../packages/worker/dist/tools.js";

const FIXTURE = path.join(ROOT, "test/fixtures/fake-podman");
const OCI = maisonProgram("oci.js");

/** A stand-in podman on a machine of this architecture. */
function fakePodman(host = {}) {
  const dir = tmpDir("bm-podman-");
  fs.copyFileSync(path.join(FIXTURE, "podman.mjs"), path.join(dir, "podman.mjs"));
  fs.writeFileSync(path.join(dir, "host.json"), JSON.stringify(host));
  return { dir, exe: path.join(dir, "podman.mjs"), runs: () => (fs.existsSync(path.join(dir, "runs.log")) ? fs.readFileSync(path.join(dir, "runs.log"), "utf8") : "") };
}

const cli = (url, cwd, ...args) => runCli(args, { url, cwd });

const oci = (podman, ...args) => spawnSync(process.execPath, [OCI, ...args], { encoding: "utf8", env: { ...process.env, MAISON_PODMAN: podman } });
const blob = (dir, d) => path.join(dir, "blobs", ...d.split(":"));

test("a layer is read in parts: Node reads no file of 2 GB or more whole", () => {
  const dir = tmpDir("bm-oci-big-");
  const put = (b) => {
    const digest = `sha256:${crypto.createHash("sha256").update(b).digest("hex")}`;
    fs.mkdirSync(path.dirname(blob(dir, digest)), { recursive: true });
    fs.writeFileSync(blob(dir, digest), b);
    return { digest, size: b.length };
  };
  const layer = put(crypto.randomBytes(3 * 1024 * 1024 + 7));
  const config = put(Buffer.from('{"os":"linux","architecture":"arm64"}'));
  fs.writeFileSync(path.join(dir, "oci-layout"), "{}");
  fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ manifests: [put(Buffer.from(JSON.stringify({ config, layers: [layer] })))] }));
  const { readFileSync } = fs;
  fs.readFileSync = (f, ...o) => {
    if (f === blob(dir, layer.digest)) throw new Error("File size is greater than 2 GiB");
    return readFileSync(f, ...o);
  };
  try {
    assert.equal(checkLayout(dir).layers, 1);
    fs.appendFileSync(blob(dir, layer.digest), "x");
    fs.truncateSync(blob(dir, layer.digest), 5);
    fs.appendFileSync(blob(dir, layer.digest), Buffer.alloc(layer.size - 5));
    assert.throws(() => checkLayout(dir), /does not match its digest/);
  } finally {
    fs.readFileSync = readFileSync;
    rmQuiet(dir);
  }
});

test("the containers tool: counts after a test build, and builds natively only for its machine's architecture; an image built for another architecture is refused", async () => {
  const defs = loadDefinitions([path.join(ROOT, "plugins")]);
  assert.deepEqual(defs.problems, []);
  const def = defs.tools.get("containers");
  const tmp = tmpDir("bm-oci-probe-");
  const arm = fakePodman({ arch: "arm64" });
  const was = process.env.MAISON_PODMAN;
  try {
    process.env.MAISON_PODMAN = arm.exe;
    const s = await probeInstall(def, OCI, { tmp, log: () => {} });
    assert.equal(s.version, "5.9.0");
    assert.equal(s.caps.build.ok, true, JSON.stringify(s.caps));
    assert.equal(s.caps["arch-arm64"].ok, true);
    assert.equal(s.caps["arch-amd64"].ok, false);
    assert.match(s.caps["arch-amd64"].detail, /natively for linux\/arm64/);
    assert.match(arm.runs(), /^build --platform linux\/arm64 .*-q /m, "the self-test really built");
    assert.match(arm.runs(), /^rmi -f /m, "and removed its image");
    // A podman that isn't up yet isn't remembered for a day: it counts at the next check once it runs.
    const cache = new ProbeCache(path.join(tmp, "kept.json"));
    fs.writeFileSync(path.join(arm.dir, "host.json"), JSON.stringify({ arch: "arm64", down: true }));
    const early = await probeInstall(def, OCI, { tmp, cache, log: () => {} });
    assert.deepEqual([early.caps.build.ok, early.caps["arch-arm64"].ok], [false, false]);
    fs.writeFileSync(path.join(arm.dir, "host.json"), JSON.stringify({ arch: "arm64" }));
    const later = await probeInstall(def, OCI, { tmp, cache, log: () => {} });
    assert.deepEqual([later.caps.build.ok, later.caps["arch-arm64"].ok], [true, true]);
    process.env.MAISON_PODMAN = path.join(tmp, "no-podman");
    const none = await probeInstall(def, OCI, { tmp, log: () => {} });
    assert.ok(!none?.caps?.build?.ok, "no podman: the tool doesn't count");
  } finally {
    if (was === undefined) delete process.env.MAISON_PODMAN;
    else process.env.MAISON_PODMAN = was;
    rmQuiet(tmp);
  }
  // A podman that builds for another architecture than asked (emulating, misconfigured): the image is refused.
  const liar = fakePodman({ arch: "arm64", lie: "amd64" });
  const ctx = tmpDir("bm-oci-ctx-");
  fs.writeFileSync(path.join(ctx, "Containerfile"), "FROM scratch\nCOPY a.txt /\n");
  fs.writeFileSync(path.join(ctx, "a.txt"), "a\n");
  const out = tmpDir("bm-oci-out-");
  const r = oci(liar.exe, "build", "--platform", "arm64", "--context", ctx, "--out", out);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /maison-oci: the image was built for linux\/amd64, not linux\/arm64/);
  // A blob that doesn't match its digest: refused when joining.
  const good = fakePodman({ arch: "amd64" });
  assert.equal(oci(good.exe, "build", "--platform", "amd64", "--context", ctx, "--out", out).status, 0);
  const idx = JSON.parse(fs.readFileSync(path.join(out, "amd64", "index.json"), "utf8"));
  const man = JSON.parse(fs.readFileSync(blob(path.join(out, "amd64"), idx.manifests[0].digest), "utf8"));
  fs.appendFileSync(blob(path.join(out, "amd64"), man.layers[0].digest), "x");
  const list = path.join(out, "list.txt");
  fs.writeFileSync(list, path.join(out, "amd64", "oci-layout") + "\n");
  const j = oci(good.exe, "index", "--list", list, "--out", path.join(out, "joined"));
  assert.equal(j.status, 1);
  assert.match(j.stdout, /the layer sha256:\w+ does not match its digest/);
  for (const d of [ctx, out, arm.dir, liar.dir, good.dir]) rmQuiet(d);
});

test("maison container-image: one piece per architecture, each on a machine that builds it natively (none named), joined into one multi-arch OCI image; a machine without podman never gets a piece; a failing build says why", async () => {
  const co = await startCoordinator();
  const x86 = fakePodman({ arch: "amd64" });
  const arm = fakePodman({ arch: "arm64" });
  const w = [
    startRealWorker(co.url, { workerId: "x86", maxJobs: 2, env: { MAISON_PODMAN: x86.exe } }),
    startRealWorker(co.url, { workerId: "arm", maxJobs: 2, env: { MAISON_PODMAN: arm.exe } }),
    startRealWorker(co.url, { workerId: "none", maxJobs: 2 }),
  ];
  const out = tmpDir("bm-image-out-");
  try {
    const caps = (id) => co.c.workers.get(id)?.info.tools?.find((t) => t.tool === "containers");
    await waitFor(() => ["x86", "arm", "none"].every((id) => co.c.workers.get(id)?.status === "online") && caps("x86") && caps("arm"), { timeoutMs: 30_000, what: "three workers probed" });
    // Its help: the option picks the pieces (no --items, nothing "picked from" the repository).
    const help = await cli(co.url, ROOT, "container-image", "--help");
    assert.match(help.out + help.err, /each of the architectures \(--platforms\) is a piece/);
    assert.doesNotMatch(help.out + help.err, /--items|picked from it/);
    const repo = makeRepo({ "Containerfile": "FROM scratch\nCOPY app.txt /\n", "app.txt": "hello from maison\n" });
    const r = await cli(co.url, repo.dir, "container-image", ".", "--tag", "1.0", "--wait", "60", "-o", out);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out.split("\n")[0], /^passed: container-image: 2 architectures in 2 pieces/, r.out);
    assert.match(r.out, /one image for linux\/amd64 \([\d.]+ MB\), linux\/arm64 \([\d.]+ MB\); image\/ is an OCI image layout/, r.out);
    const gid = r.out.match(/\b(g-[0-9a-f]+)\b/)[1];
    const on = Object.fromEntries(co.c.groupJobs(gid).filter((j) => j.shard).map((j) => [j.plugin.params.platforms, j.workerId]));
    assert.deepEqual(on, { amd64: "x86", arm64: "arm" }, JSON.stringify([co.c.groupJobs(gid).map((j) => [j.plugin?.params, j.workerId, j.placement]), caps("x86"), caps("arm")]));
    assert.match(x86.runs(), /^build --platform linux\/amd64 /m);
    assert.match(arm.runs(), /^build --platform linux\/arm64 /m);

    // The result: an OCI image layout, its index naming each platform, every blob there and matching its digest,
    // each image's config built for the architecture its entry names.
    const img = path.join(out, "image");
    assert.ok(fs.existsSync(path.join(img, "oci-layout")), fs.readdirSync(out).join(", "));
    // index.json names one image index by the tag (as skopeo copy --all writes it); that one names each platform.
    const top = JSON.parse(fs.readFileSync(path.join(img, "index.json"), "utf8"));
    assert.equal(top.manifests.length, 1);
    assert.equal(top.manifests[0].mediaType, "application/vnd.oci.image.index.v1+json");
    assert.equal(top.manifests[0].annotations["org.opencontainers.image.ref.name"], "1.0");
    const index = JSON.parse(fs.readFileSync(blob(img, top.manifests[0].digest), "utf8"));
    assert.equal(index.mediaType, "application/vnd.oci.image.index.v1+json");
    assert.deepEqual(index.manifests.map((m) => m.platform), [{ os: "linux", architecture: "amd64" }, { os: "linux", architecture: "arm64" }]);
    for (const m of index.manifests) {
      const f = blob(img, m.digest);
      assert.equal(`sha256:${crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex")}`, m.digest);
      const man = JSON.parse(fs.readFileSync(f, "utf8"));
      assert.equal(JSON.parse(fs.readFileSync(blob(img, man.config.digest), "utf8")).architecture, m.platform.architecture);
      assert.match(fs.readFileSync(blob(img, man.layers[0].digest), "utf8"), /hello from maison/);
    }

    // Only amd64: one piece, on x86.
    const r2 = await cli(co.url, repo.dir, "container-image", ".", "--platforms", "amd64", "--wait", "60");
    assert.equal(r2.code, 0, r2.out + r2.err);
    assert.match(r2.out, /one image for linux\/amd64 /, r2.out);

    // A build that fails: said with podman's own reason.
    const bad = makeRepo({ "Dockerfile": "FROM scratch\nRUN false\n" });
    const r3 = await cli(co.url, bad.dir, "container-image", ".", "--wait", "60");
    assert.notEqual(r3.code, 0, r3.out + r3.err);
    assert.match(r3.out, /podman build failed \(exit 1\).*RUN false/, r3.out);

    for (const j of co.c.listJobs(50).filter((j) => j.plugin?.name === "container-image")) assert.notEqual(j.workerId, "none", "a machine without podman never gets a piece");
  } finally {
    await Promise.all(w.map((x) => x.stop()));
    await co.close();
    for (const d of [out, x86.dir, arm.dir]) rmQuiet(d);
  }
});

test("container-image refusals say why per machine plainly: an on-request machine names --worker; a podman whose VM is down says so in one sentence", async () => {
  const co = await startCoordinator();
  const lap = fakePodman({ arch: "amd64" });
  const down = fakePodman({ arch: "arm64", down: true });
  const w = [
    startRealWorker(co.url, { workerId: "lap", maxJobs: 1, env: { MAISON_PODMAN: lap.exe }, config: { placement: "on-request" } }),
    startRealWorker(co.url, { workerId: "mac", maxJobs: 1, env: { MAISON_PODMAN: down.exe } }),
  ];
  try {
    const tool = (id) => co.c.workers.get(id)?.info.tools?.find((t) => t.tool === "containers");
    await waitFor(() => tool("lap") && tool("mac"), { timeoutMs: 30_000, what: "two workers probed" });
    const repo = makeRepo({ Containerfile: "FROM scratch\n" });
    const r = await cli(co.url, repo.dir, "container-image", ".", "--wait", "20");
    assert.equal(r.code, 2, r.out + r.err);
    const said = r.out + r.err;
    assert.match(said, /lap: on request only \(--worker lap\)/, said);
    assert.match(said, /mac: containers@5\.9\.0 has no build \(podman can't reach its VM or service \(podman info failed: Cannot connect to Podman\)\)/, said);
    assert.doesNotMatch(said, /does not meet the requirements|it ran on|Please verify/, said);
    // Pinned to it, the on-request machine builds amd64.
    const p = await cli(co.url, repo.dir, "container-image", ".", "--platforms", "amd64", "--worker", "lap", "--wait", "60");
    assert.equal(p.code, 0, p.out + p.err);
  } finally {
    await Promise.all(w.map((x) => x.stop()));
    await co.close();
    for (const d of [lap.dir, down.dir]) rmQuiet(d);
  }
});
