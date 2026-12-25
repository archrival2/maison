// A release finds Maison's files in its own folder (share/, lib/) and starts its own programs as this Node
// with their bundles; a checkout keeps using its own files. The release itself is built and run by scripts/release/
// (build.mjs, smoke.mjs), and checked end to end by release-build.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const shared = pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href;

test("runtime: a checkout uses its own files and this Node", async () => {
  const rt = await import(shared);
  assert.equal(rt.inRelease(), false);
  assert.equal(rt.shippedFile("static", () => "/dev/static"), "/dev/static");
  assert.deepEqual(rt.selfCommand("worker", () => "/w/index.js"), [process.execPath, ["/w/index.js"]]);
  assert.equal(rt.nodeSupported("22.19.0"), true);
  assert.equal(rt.nodeSupported("22.18.0"), false);
  assert.equal(rt.nodeSupported("22.13.0"), false, "no setDefaultCACertificates");
  assert.equal(rt.nodeSupported("23.11.0"), false, "Node 23 never had setDefaultCACertificates");
  assert.equal(rt.nodeSupported("24.4.1"), false);
  assert.equal(rt.nodeSupported("24.5.0"), true);
  assert.equal(rt.nodeSupported("25.0.0"), true);
  assert.equal(rt.nodeSupported("22.12.9"), false);
  assert.equal(rt.nodeSupported("24.0.0"), false);
  assert.equal(rt.nodeSupported("20.19.0"), false);
  assert.equal(rt.nodeSupported(process.versions.node), true, "the Node running the tests is supported");
});

test("runtime: a release finds share/, lib/ and bin/ beside the executable", async () => {
  // A fresh process: the release marker is read when a function is called, and set by the executable's entry first.
  const root = path.join(ROOT, "nonexistent-release");
  const code = `
    globalThis.__MAISON_RELEASE__ = { root: ${JSON.stringify(root)}, program: "cli" };
    const rt = await import(${JSON.stringify(shared)});
    const plugins = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "packages/shared/dist/definitions.js")).href)});
    console.log(JSON.stringify({
      inRelease: rt.inRelease(),
      static: rt.shippedFile("share/static", () => { throw new Error("dev path read in a release"); }),
      worker: rt.selfCommand("worker", () => { throw new Error("dev script read in a release"); }),
      plugins: plugins.builtinDefinitionsDir(),
    }));`;
  const out = await new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
    let o = "";
    let e = "";
    c.stdout.on("data", (d) => (o += d));
    c.stderr.on("data", (d) => (e += d));
    c.on("close", (status) => (status === 0 ? resolve(o) : reject(new Error(e))));
  });
  const r = JSON.parse(out);
  assert.equal(r.inRelease, true);
  assert.equal(r.static, path.join(root, "share", "static"));
  assert.deepEqual(r.worker, [process.execPath, [path.join(root, "lib", "worker.mjs")]]);
  assert.equal(r.plugins, path.join(root, "share", "plugins"));
});
