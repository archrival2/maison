// Browsers that trust the pool: what each system is asked to do, what a certificate may vouch for before anything
// trusts it, setup's step and its button, and taking it out again. The systems' own programs are stand-ins; the
// certificates, the coordinator's TLS and the pages' server are real.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { startCoordinator, tmpDir, rmQuiet, waitFor, freePort } from "../helpers.mjs";
import { STEPS, enter, phase, stubIo } from "../setup-page.mjs";
import { ensureTls } from "../../packages/coordinator/dist/tls.js";
import { makeCa } from "../../packages/coordinator/dist/x509.js";
import { permittedNames, vouchesOnlyForPool } from "../../packages/shared/dist/index.js";
import { parseSetupArgs, setupCommand } from "../../packages/cli/dist/setup.js";
import { webSetup } from "../../packages/cli/dist/setup-web.js";
import { browserDatabases, browsersTrust, poolCa, trustInBrowsers, untrustInBrowsers } from "../../packages/cli/dist/setup-trust.js";

const POOL = "https://mac-mini.local:7878";
const key = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" });
const ca = (o = {}) => makeCa({ key, commonName: "Maison pool on mac-mini (4F2A91)", days: 30, dns: ["mac-mini", "mac-mini.local"], ips: ["192.168.1.9", "fd00::9"], ...o });

/** A data folder of a machine that joined the pool with `cert`. */
function joined(t, cert) {
  const data = tmpDir("bm-trust-");
  t.after(() => rmQuiet(data));
  fs.mkdirSync(path.join(data, "config"));
  fs.writeFileSync(path.join(data, "config", "worker.json"), JSON.stringify({ workerId: "pc-1", coordinatorUrl: POOL, enrollmentToken: "k", coordinatorCa: cert }));
  return data;
}
/** A system whose trusted certificates are the `list`, by name; `say` answers its question. */
function system(platform, home, o = {}) {
  const list = new Set();
  const ran = [];
  const name = "Maison pool on mac-mini (4F2A91)";
  const io = {
    platform,
    home,
    which: (n) => (n === "certutil" && !o.missing ? "/usr/bin/certutil" : undefined),
    exec: async (cmd, args) => {
      ran.push([path.win32.basename(path.basename(cmd)), ...args].join(" "));
      const has = (f) => args.includes(f);
      if (has("add-trusted-cert") || has("-addstore") || has("-A")) {
        if (o.say) return o.say;
        assert.match(fs.readFileSync(args.find((a) => a.endsWith(".crt")), "utf8"), /BEGIN CERTIFICATE/);
        return list.add(name), { status: 0, out: "" };
      }
      if (has("delete-certificate") || has("-delstore") || has("-D")) return list.delete(name), { status: 0, out: "" };
      if (has("dump-trust-settings")) return { status: 0, out: [...list].map((n, i) => `Cert ${i}: ${n}`).join("\n") };
      if (has("-N")) fs.writeFileSync(path.join(args[args.indexOf("-d") + 1].slice(4), "cert9.db"), "");
      return { status: has("-N") || list.has(name) ? 0 : 1, out: "" };
    },
  };
  return { io, ran, list };
}

test("what a certificate may vouch for: a machine on the network, nothing else, or browsers aren't told to trust it", () => {
  assert.deepEqual(permittedNames(ca()), { dns: ["mac-mini", "mac-mini.local"], ips: 2 });
  assert.equal(vouchesOnlyForPool(ca(), POOL), true);
  assert.equal(vouchesOnlyForPool(ca({ dns: ["x9", "x9.local"] }), "https://x9.local:7878"), true);
  // A name of the owner's own is fine when this machine reaches the pool by it, and only then.
  const own = ca({ dns: ["mac-mini", "pool.example.com"] });
  assert.deepEqual([vouchesOnlyForPool(own, "https://pool.example.com:7878"), vouchesOnlyForPool(own, POOL)], [true, false]);
  for (const dns of [["mac-mini", "com"], ["uk"], ["local"], ["bank.example"], [""], [".local"], []]) assert.equal(vouchesOnlyForPool(ca({ dns }), POOL), false, JSON.stringify(dns));
  assert.equal(vouchesOnlyForPool(ca({ ips: [] }), POOL), false, "addresses not limited at all");
  // An ordinary root, which can vouch for every site.
  assert.equal(permittedNames(tls.rootCertificates[0]), undefined);
  assert.equal(vouchesOnlyForPool(tls.rootCertificates[0], POOL), false);
  assert.equal(vouchesOnlyForPool("not a certificate", POOL), false);
});

test("the pool's certificate by name stays inside what a browser trusted when the machine gets another address", async (t) => {
  const dir = tmpDir("bm-trust-tls-");
  const before = ensureTls(dir, "https://127.0.0.1", ["pool.local"]);
  const after = ensureTls(dir, "https://127.0.0.1", ["pool.local", "10.9.8.7"]);
  assert.notEqual(after.ca, before.ca, "the certificate names the new address");
  assert.equal(new crypto.X509Certificate(after.ca).subject, new crypto.X509Certificate(before.ca).subject);
  const co = await startCoordinator({ tls: after, cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "o" } });
  t.after(async () => (await co.close(), rmQuiet(dir)));
  const names = (servername) =>
    new Promise((resolve, reject) => {
      // A browser that trusted the certificate from before.
      const s = tls.connect({ port: Number(new URL(co.url).port), host: "127.0.0.1", ca: before.ca, servername, checkServerIdentity: () => undefined, rejectUnauthorized: false }, () => (resolve({ names: s.getPeerX509Certificate().subjectAltName, ok: s.authorized }), s.destroy()));
      s.on("error", reject);
    });
  const byName = await names("pool.local");
  assert.equal(byName.ok, true);
  assert.match(byName.names, /DNS:pool\.local/);
  assert.doesNotMatch(byName.names, /IP Address/);
  assert.match((await names("")).names, /IP Address:10\.9\.8\.7/);
});

for (const [platform, add, remove] of [
  ["darwin", /^security add-trusted-cert -r trustRoot -p ssl -k \S+login\.keychain-db \S+maison-pool\.crt$/, /^security delete-certificate -Z [0-9A-F]{40} -t$/],
  ["win32", /^certutil\.exe -user -addstore Root \S+maison-pool\.crt$/, /^certutil\.exe -user -delstore Root [0-9A-F]{40}$/],
  ["linux", /^certutil -A -d sql:\S+nssdb -n Maison pool on mac-mini \(4F2A91\) -t C,, -i \S+maison-pool\.crt$/, /^certutil -D -d sql:\S+nssdb -n Maison pool/],
])
  test(`trusting on ${platform}: this user only, asked once, and taken out again`, async (t) => {
    const cert = ca();
    const data = joined(t, cert);
    const s = system(platform, data);
    const ran = (re) => s.ran.filter((x) => re.test(x)).length;
    assert.equal(poolCa(data), cert);
    assert.equal(await browsersTrust(s.io, data, cert), false);
    assert.equal(await trustInBrowsers(s.io, data, cert, assert.fail), "trusted");
    assert.equal(ran(add), 1, s.ran.join("\n"));
    assert.equal(await browsersTrust(s.io, data, cert), true);
    // The pool got another address, and so a new certificate of the same key: the one from before still does.
    assert.equal(await browsersTrust(s.io, data, ca({ ips: ["192.168.1.77"] })), true);
    assert.equal(await browsersTrust(s.io, data, ca({ dns: ["other", "other.local"] })), false, "another name isn't covered");
    // Taken out by hand: it isn't trusted any more, whatever the record says.
    const kept = [...s.list];
    s.list.clear();
    assert.equal(await browsersTrust(s.io, data, cert), false);
    s.list.add(kept[0]);
    assert.equal(await untrustInBrowsers(s.io, data, assert.fail), true);
    assert.equal(ran(remove), 1, s.ran.join("\n"));
    assert.equal(s.list.size, 0);
    assert.equal(fs.existsSync(path.join(data, "config", "browser-trust.json")), false);
  });

test("trusting, when it doesn't happen: a no, a failure, no certutil, a certificate for any site", async (t) => {
  const data = joined(t, ca());
  const said = [];
  const get = (platform, o) => trustInBrowsers(system(platform, data, o).io, data, ca(), (x) => said.push(x));
  assert.equal(await get("darwin", { say: { status: 1, out: "SecTrustSettingsSetTrustSettings: The authorization was canceled by the user." } }), "cancelled");
  assert.equal(await get("win32", { say: { status: -2147023673, out: "CertUtil: -addstore FEHLER: 0x800704c7 (WIN32: 1223 ERROR_CANCELLED)" } }), "cancelled");
  assert.equal(await get("darwin", { say: { status: null, out: "" } }), "cancelled", "nobody answered");
  assert.equal(await get("darwin", { say: { status: 1, out: "no user interaction was possible" } }), "failed");
  assert.match(said.at(-1), /no user interaction was possible/);
  assert.equal(await get("linux", { say: { status: 255, out: "SEC_ERROR_BAD_DATABASE" } }), "failed");
  assert.equal(await get("linux", { missing: true }), "no-certutil");
  assert.equal(await browsersTrust(system("linux", data).io, data, ca()), false);
  assert.equal(poolCa(joined(t, tls.rootCertificates[0])), undefined);
  assert.equal(poolCa(joined(t, undefined)), undefined, "plain http");
});

test("Linux: the databases of the browsers a user has, and Chrome's newer place is left in use", (t) => {
  const home = tmpDir("bm-trust-home-");
  t.after(() => rmQuiet(home));
  const db = (d) => (fs.mkdirSync(path.join(home, d), { recursive: true }), fs.writeFileSync(path.join(home, d, "cert9.db"), ""));
  const found = () => browserDatabases(home).map((d) => path.relative(home, d).split(path.sep).join("/"));
  assert.deepEqual(found(), [".pki/nssdb"], "none yet: the one Chrome will use");
  db(".local/share/pki/nssdb");
  db("snap/firefox/common/.mozilla/firefox/abc.default");
  fs.mkdirSync(path.join(home, "snap/firefox/common/.mozilla/firefox/Crash Reports"));
  assert.deepEqual(found(), [".local/share/pki/nssdb", "snap/firefox/common/.mozilla/firefox/abc.default"]);
  db(".pki/nssdb");
  assert.equal(found().length, 3);
});

test("setup asks the system once, goes on after a no, and offers it again at the end", { timeout: 60_000 }, async (t) => {
  const dir = tmpDir("bm-trust-web-");
  t.after(() => rmQuiet(dir));
  const data = path.join(dir, "data");
  const o = { say: { status: 1, out: "canceled by the user" } };
  const mac = system("darwin", dir, o);
  const s = stubIo({ platform: "darwin", home: dir });
  const seen = [];
  let page;
  let fails = true;
  const steps = {
    ...STEPS,
    trust: { ...mac.io, exec: async (cmd, args, ms) => (args[0] === "add-trusted-cert" && seen.push((await page.state()).steps ?? []), mac.io.exec(cmd, args, ms)) },
    prepare: async (d) => {
      fs.mkdirSync(path.join(d, "config", "tls"), { recursive: true });
      fs.writeFileSync(path.join(d, "config", "coordinator.json"), JSON.stringify({ tls: "auto", publicUrl: POOL, port: 7878 }));
      fs.writeFileSync(path.join(d, "config", "tls", "ca.crt"), ca());
    },
    service: async () => {
      if (fails) throw ((fails = false), new Error("the service said no"));
    },
  };
  const done = webSetup(s.io, steps, { data, pollMs: 50, idleMs: 3000, firstPort: await freePort() });
  await waitFor(() => s.opened.length, { what: "the page to open" });
  page = await enter(s.opened[0]);
  await phase(page, "welcome");
  await page.act("/api/start", { folder: data, jobs: false });
  await phase(page, "failed");
  const step = seen[0].find((x) => x.id === "trust");
  assert.equal(step.label, "Enter your Mac's password");
  assert.match(step.detail, /^This removes the "not secure" warning in this Mac's browsers\. Maison works without it\.$/);
  assert.equal(seen[0].find((x) => x.id === "coordinator").state, "next", "asked before anything starts");
  // Trying again after the service failed doesn't bring the question back.
  await page.act("/api/retry");
  let v = await phase(page, "ready");
  assert.equal(seen.length, 1);
  assert.deepEqual(v.steps.map((x) => [x.id, x.state]), [["files", "done"], ["trust", "skipped"], ["coordinator", "done"]]);
  assert.deepEqual([v.trust.trusted, v.trust.install], [false, null]);
  // The button on the last page: a no again, then a yes.
  const press = async () => (await page.act("/api/trust"), waitFor(async () => ((x) => (x.trust.asking ? undefined : x))(await page.state()), { what: "the answer" }));
  assert.deepEqual([(await press()).trust.trusted, (await press()).trust.problem], [false, undefined], "a no is no error");
  o.say = { status: 1, out: "some other trouble" };
  assert.match((await press()).trust.problem, /couldn't be added\. Details: .*setup\.log$/);
  o.say = undefined;
  v = await press();
  assert.deepEqual([v.trust.trusted, v.trust.fresh], [true, true]);
  await done;
});

test("setup on Linux without certutil: it isn't installed unasked; the button installs it and trusts the pool", { timeout: 60_000 }, async (t) => {
  const data = joined(t, ca());
  const linux = system("linux", data);
  let has = false;
  const installed = [];
  const s = stubIo({ home: data });
  s.io.probe.which = (n) => (n === "apt-get" ? "/usr/bin/apt-get" : undefined);
  const steps = { ...STEPS, pool: async () => { throw new Error("off"); }, trust: { ...linux.io, which: (n) => (has && n === "certutil" ? "/usr/bin/certutil" : undefined) }, install: async (argv) => (installed.push(argv.join(" ")), (has = true)) };
  const done = webSetup(s.io, steps, { data, pollMs: 50, idleMs: 3000 });
  await waitFor(() => s.opened.length, { what: "the page to open" });
  const page = await enter(s.opened[0]);
  await phase(page, "already");
  await page.act("/api/repair");
  let v = await phase(page, "ready");
  assert.deepEqual(installed, []);
  assert.match(v.trust.install, /apt-get install -y libnss3-tools$/);
  await page.act("/api/trust");
  v = await waitFor(async () => ((x) => (x.trust.trusted ? x : undefined))(await page.state()), { what: "the pool to be trusted" });
  assert.equal(installed.length, 1);
  assert.equal(v.trust.install, null);
  await done;
});

test("maison setup trust --browsers, and uninstall takes the certificate out with the last service", async (t) => {
  const data = joined(t, ca());
  const mac = system("darwin", data);
  const s = stubIo({ platform: "darwin", home: data, io: { trust: mac.io, cliHome: data } });
  assert.equal(await setupCommand(["trust", "--browsers", "--data", data], s.io), 0);
  assert.equal(mac.list.size, 1);
  assert.match(s.said.at(-1), /^This user's browsers trust the pool\./);
  await setupCommand(["uninstall", "--role", "worker", "--data", data], s.io);
  assert.equal(mac.list.size, 0);
  assert.ok(s.said.includes("This user's browsers no longer trust the pool's certificate."), s.said.join("\n"));
  assert.throws(() => parseSetupArgs(["trust", "--browser"]), /Did you mean: --browsers/);
});
