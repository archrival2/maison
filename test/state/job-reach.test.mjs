// What a job gets of the machine it runs on: no project the machine's user signs in to, no folder outside its checkout,
// no change to the input files other jobs read, no service of the machine, and no hidden files with a render's inputs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { execFile } from "node:child_process";
import { ROOT, makeRepo, cliPush, rmQuiet, startCoordinator, startRealWorker, tmpDir, waitFor, waitJobs, SLOW } from "../helpers.mjs";
import { isolateJob } from "../../packages/worker/dist/isolate.js";
import { ensureSource } from "../../packages/worker/dist/git.js";
import { sandboxKind } from "../../packages/worker/dist/sandbox.js";
import { sandboxReason } from "../../packages/coordinator/dist/sandbox.js";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";
import { assetFiles, commonDir, sentLine } from "../../packages/cli/dist/plugin.js";

const KIND = await sandboxKind();
const skip = !KIND && `no sandbox here (${process.platform})`;
const folder = (t) => {
  const d = fs.realpathSync(tmpDir("bm-reach-"));
  t.after(() => rmQuiet(d));
  return d;
};
const json = { "content-type": "application/json" };

test("a job's git address is a public https one: no folder, no address the machine signs in to", async (t) => {
  const co = await startCoordinator();
  t.after(() => co.close());
  const send = async (gitUrl) => {
    const r = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: json, body: JSON.stringify({ repoName: "x", gitUrl, ref: "main", type: "shell", action: "run", command: "id" }) });
    return [r.status, (await r.json()).error];
  };
  for (const url of ["/home/me/private", "C:\\private", "file:///home/me/private", "git@github.com:me/private.git", "ssh://git@github.com/me/private", "http://example.invalid/x", "ext::sh -c id", "https:///etc"]) {
    const [status, error] = await send(url);
    assert.equal(status, 400, url);
    assert.match(error, /public https:\/\/ address/, url);
  }
  assert.equal((await send("https://example.invalid/x.git"))[0], 201);
});

test("fetching it uses none of the machine's sign-ins", async (t) => {
  const dir = folder(t);
  const tls = ensureTls(path.join(dir, "tls"), "https://127.0.0.1");
  const asked = [];
  const srv = https.createServer({ key: tls.key, cert: tls.cert }, (q, s) => {
    asked.push(q.headers.authorization ?? "nobody");
    s.writeHead(401, { "www-authenticate": ["Negotiate", 'Basic realm="x"'] }).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const url = `https://127.0.0.1:${srv.address().port}/me/private.git`;
  // A home folder that signs in: git's stored passwords, and curl's.
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "stored"), `${url.replace("https://", "https://me:hunter2@").replace("/me/private.git", "")}\n`);
  fs.writeFileSync(path.join(home, ".gitconfig"), `[credential]\n\thelper = store --file=${path.join(home, "stored").replaceAll("\\", "/")}\n`);
  for (const n of [".netrc", "_netrc"]) fs.writeFileSync(path.join(home, n), "machine 127.0.0.1 login me password hunter2\n", { mode: 0o600 });
  const before = { HOME: process.env.HOME, GIT_SSL_NO_VERIFY: process.env.GIT_SSL_NO_VERIFY };
  Object.assign(process.env, { HOME: home, GIT_SSL_NO_VERIFY: "1" });
  t.after(() => {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  await assert.rejects(ensureSource(path.join(dir, "repos"), "r", { kind: "git", url, ref: "main" }, { baseUrl: "" }, () => {}), /git fetch failed/);
  assert.ok(asked.length, "it was asked");
  assert.deepEqual([...new Set(asked)], ["nobody"]);
  // Once: git asks again with the user's Kerberos ticket or Windows sign-in when it may use one.
  assert.equal(asked.length, 1);
});

test("fetching it uses the proxy of the user's git config, but not one with a password", async (t) => {
  const dir = folder(t);
  const asked = [];
  const proxy = http.createServer().on("connect", (q, s) => (asked.push(q.url), s.end("HTTP/1.1 502 no\r\n\r\n")));
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  t.after(() => proxy.close());
  const before = process.env.GIT_CONFIG_GLOBAL;
  t.after(() => (before === undefined ? delete process.env.GIT_CONFIG_GLOBAL : (process.env.GIT_CONFIG_GLOBAL = before)));
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, "gitconfig");
  for (const [who, want] of [["", ["x.invalid:443"]], ["me:hunter2@", []]]) {
    asked.length = 0;
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, `[http]\n\tproxy = http://${who}127.0.0.1:${proxy.address().port}\n`);
    await assert.rejects(ensureSource(path.join(dir, "repos"), "r", { kind: "git", url: "https://x.invalid/a.git", ref: "main" }, { baseUrl: "" }, () => {}), /git fetch failed/);
    assert.deepEqual(asked, want);
  }
});

test("a schedule with a git address is the owner's to write: the coordinator fetches it as its own user", async (t) => {
  const co = await startCoordinator({ core: { sandbox: { trustedRepos: ["*"] } }, cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  t.after(() => co.close());
  const put = async (scopes, source) => {
    const r = await fetch(`${co.url}/api/schedules/s`, { method: "PUT", headers: { ...json, authorization: `Bearer ${co.c.auth.createKey(`k-${scopes[0]}-${source.url ? "url" : "repo"}`, scopes).key}` }, body: JSON.stringify({ when: { cron: "@daily" }, source, job: { type: "shell", action: "run", command: "id" } }) });
    return [r.status, (await r.json()).error];
  };
  const [status, error] = await put(["settings", "submit"], { url: "/home/me/private", repo: "private" });
  assert.equal(status, 403);
  assert.match(error, /only the owner adds or changes a schedule that fetches a git address/);
  assert.equal((await put(["settings", "submit"], { repo: "app" }))[0], 200, "one on what was pushed");
  assert.equal((await put(["owner"], { url: "/home/me/private", repo: "private" }))[0], 200);
});

test("with untrusted projects sandboxed, so is a plugin whose arguments are the sender's own, unless the owner sent it", async (t) => {
  const cfg = { untrustedRepos: "sandbox", trustedRepos: ["mine"] };
  const job = { repoName: "clip", type: "plugin" };
  assert.equal(sandboxReason(cfg, job), undefined, "an approved plugin with fixed arguments");
  assert.ok(sandboxReason(cfg, { ...job, ownArgs: true }));
  assert.ok(sandboxReason(cfg, { repoName: "mine", type: "plugin", ownArgs: true }, () => ({ trusted: true })), "naming a trusted project doesn't change whose arguments they are");
  assert.equal(sandboxReason({ untrustedRepos: "off" }, { ...job, ownArgs: true }), undefined, "the setting is off");
  const co = await startCoordinator({ core: { sandbox: cfg }, cfg: { requireAuth: true, enrollmentToken: "enroll-secret", clientToken: "client-secret" } });
  t.after(() => co.close());
  const { resolveSubmit } = await import("../../packages/coordinator/dist/api.js");
  const sent = (by) => !!resolveSubmit(co.c, { plugin: "ffmpeg", params: { args: JSON.stringify(["-version"]) } }, by).requirements?.sandbox;
  assert.deepEqual([sent({ id: "k", owner: false }), sent(undefined), sent({ id: "o", owner: true })], [true, true, false]);
});

test("a job's folder can't be a link that leads out of its checkout", { skip: process.platform === "win32" && "making links needs a right" }, async (t) => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "links" });
  t.after(async () => {
    await w.stop();
    await co.close();
  });
  const home = folder(t);
  fs.writeFileSync(path.join(home, "key"), "PRIVATE");
  const repo = makeRepo({ "sub/f.txt": "mine" });
  fs.symlinkSync(home, path.join(repo.dir, "out"));
  fs.symlinkSync("sub", path.join(repo.dir, "in"));
  repo.git("add", "-A");
  repo.git("commit", "-qm", "links");
  await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 20_000 * SLOW, what: "worker" });
  const { bundleId } = await cliPush(co.url, repo.dir);
  const run = async (cwd, command) => {
    const r = await (await fetch(`${co.url}/api/jobs`, { method: "POST", headers: json, body: JSON.stringify({ bundleId, type: "shell", action: "run", command, cwd }) })).json();
    const [done] = await waitJobs(co.c, [r.jobId], 60_000 * SLOW);
    return [done.status, co.c.getLogs(r.jobId, 0, 1000).lines.join("\n")];
  };
  const [bad, log] = await run("out", "cat key");
  assert.notEqual(bad, "passed");
  assert.doesNotMatch(log, /PRIVATE/);
  assert.match(log, /cwd escapes the repo/);
  assert.deepEqual((await run("in", "cat f.txt"))[0], "passed", "a link to a folder of the project");
});

test("in the sandbox: input files are read, not changed", { skip }, async (t) => {
  const dir = folder(t);
  const [inputs, jobDir] = ["inputs", "job"].map((n) => path.join(dir, n));
  for (const d of [inputs, path.join(jobDir, "out"), path.join(jobDir, "results")]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(inputs, "scene.txt"), "as sent");
  const run = (source, command) =>
    isolateJob({
      job: { type: "plugin", source, sandbox: { allowHosts: [] } }, steps: [{ name: "x", cmd: command }], cwd: inputs, checkout: inputs, jobDir, scratch: path.join(dir, "sandbox"),
      resultsDir: path.join(jobDir, "results"), cache: path.join(dir, "cache"), kind: KIND, agents: [], hidden: [], readable: [process.execPath], emit: () => {},
    }).then(async (iso) => {
      const r = await new Promise((done) => execFile("/bin/sh", ["-c", iso.steps[0].cmd], { cwd: inputs, env: { ...process.env, ...iso.env }, timeout: 20_000 }, (e, out, err) => done(`${out}${err}${e ? " FAILED" : ""}`)));
      await iso.finish();
      return r;
    });
  const change = `cat scene.txt && echo done > ${jobDir}/out/r && echo changed > scene.txt`;
  assert.match(await run({ kind: "assets", manifest: "0" }, change), /^as sent[\s\S]*FAILED$/);
  assert.equal(fs.readFileSync(path.join(inputs, "scene.txt"), "utf8"), "as sent");
  assert.equal(fs.readFileSync(path.join(jobDir, "out", "r"), "utf8"), "done\n", "its outputs are written");
  assert.doesNotMatch(await run({ kind: "bundle" }, change), /FAILED/, "a checkout of its own stays writable");
});

test("in the Linux sandbox, a service that listens outside /run isn't there", { skip: (KIND !== "bwrap" && "Linux only") || (ROOT.startsWith("/tmp/") && "the sandbox empties /tmp") }, async (t) => {
  const { wrapCommand } = await import("../../packages/worker/dist/sandbox.js");
  const dir = fs.mkdtempSync(path.join(ROOT, ".reach-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sock = path.join(dir, "s");
  const srv = net.createServer((c) => c.end("FULL CONTROL")).listen(sock);
  await new Promise((r) => srv.once("listening", r));
  t.after(() => srv.close());
  const ask = `${process.execPath} -e 'require("net").connect(process.argv[1]).on("data",d=>console.log(String(d))).on("error",e=>console.log(e.code))' ${sock}`;
  const scratch = folder(t);
  // A folder the job reads, as it does the system's.
  const w = wrapCommand("bwrap", ask, { writable: [path.join(scratch, "w")], readable: [dir, process.execPath], scratch: path.join(scratch, "s") });
  const run = () => new Promise((done) => execFile("/bin/sh", ["-c", w.cmd], { env: { ...process.env, ...w.env }, timeout: 20_000 }, (_e, o, err) => done(o + err)));
  const out = await run();
  assert.doesNotMatch(out, /FULL CONTROL/);
  assert.match(out, /ECONNREFUSED|ENOTSOCK|EACCES/);
  // The service stops, and its file goes, before the job's next step: that one runs too.
  await new Promise((r) => srv.close(r));
  fs.rmSync(sock, { force: true });
  assert.match(await run(), /ENOENT/);
});

test("hidden files stay here, and are counted; a plugin's own folder is sent whole", (t) => {
  const dir = folder(t);
  for (const f of ["scene.blend", ".env", "tex/wood.png", "tex/.secret", ".cache/x"]) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), "x");
  }
  const left = [];
  assert.deepEqual(assetFiles(dir, [], (p) => left.push(p)).map((e) => e.path), ["scene.blend", "tex/wood.png"]);
  assert.deepEqual(left.sort(), [".cache", ".env", path.join("tex", ".secret")]);
  assert.equal(assetFiles(dir).length, 5);
  // A link leads to files that weren't meant: not sent, but named. A folder's link works on Windows without rights.
  const links = [];
  fs.symlinkSync(path.join(dir, "tex"), path.join(dir, "shared"), "junction");
  assert.equal(assetFiles(dir, [], undefined, (p) => links.push(p)).length, 5);
  assert.deepEqual(links, ["shared"]);
  assert.match(sentLine({ sent: 1, sentBytes: 0, links }), /1 link\(s\) not sent: shared/);
  // Two drives have no folder in common.
  if (process.platform === "win32") assert.throws(() => commonDir(["C:\\a\\b.png", "D:\\c.png"]), /on different drives/);
  assert.equal(commonDir([path.join(dir, "tex", "a"), path.join(dir, "b")]), dir);
});
