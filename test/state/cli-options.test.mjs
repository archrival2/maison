// The options every command takes (-v, -q, --no-input), --yes and --dry-run on the commands that delete,
// --json on the read commands, MAISON_TOKEN_FILE, and errors that say what to do.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { startCoordinator, tmpDir, FakeWorker, waitFor, ROOT, rmQuiet, runCli, CLI } from "../helpers.mjs";
import { lintText } from "../../scripts/lint-prose.mjs";


const run = (env, args, { input, cwd } = {}) => runCli(args, { home: "inherit", env, cwd, input: input ?? "" });

test("MAISON_TOKEN_FILE holds the key; MAISON_TOKEN still works, with one warning; a missing file says so", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "c" } });
  const home = tmpDir("bm-opts-");
  try {
    const key = co.c.auth.createKey("laptop", ["read"]).key;
    const file = path.join(home, "key.txt");
    fs.writeFileSync(file, key + "\n");
    const base = { MAISON_URL: co.url, MAISON_HOME: home, MAISON_TOKEN: undefined };
    const viaFile = await run({ ...base, MAISON_TOKEN_FILE: file }, ["whoami"]);
    assert.equal(viaFile.code, 0, viaFile.err);
    assert.equal(viaFile.out.trim(), "laptop: read");
    assert.equal(viaFile.err, "");
    const viaVar = await run({ ...base, MAISON_TOKEN: key }, ["whoami"]);
    assert.equal(viaVar.code, 0, viaVar.err);
    assert.equal(viaVar.err.match(/MAISON_TOKEN stops working in the next release/g)?.length, 1, viaVar.err);
    const missing = await run({ ...base, MAISON_TOKEN_FILE: path.join(home, "nope.txt") }, ["whoami"]);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /^maison whoami: MAISON_TOKEN_FILE is .*nope\.txt, which can't be read \(ENOENT\)\. Check the path, or unset it to use the saved key\.\n$/);
  } finally {
    rmQuiet(home);
    await co.close();
  }
});

test("an error says what to do; -v adds the HTTP request behind it; --json prints the data", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "c" } });
  const home = tmpDir("bm-opts-");
  try {
    const owner = co.c.auth.createKey("owner", ["owner"]).key;
    const reader = co.c.auth.createKey("reader", ["read"]).key;
    const env = (k) => ({ MAISON_URL: co.url, MAISON_HOME: home, MAISON_TOKEN: undefined, MAISON_TOKEN_FILE: k ? path.join(home, k) : undefined });
    fs.writeFileSync(path.join(home, "owner"), owner);
    fs.writeFileSync(path.join(home, "reader"), reader);
    fs.writeFileSync(path.join(home, "wrong"), "mk_wrong");
    const bad = await run(env("wrong"), ["whoami"]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /^maison whoami: the coordinator needs a key for this, .*Run maison login to get one\.\n$/);
    assert.doesNotMatch(bad.err, /HTTP/);
    const verbose = await run(env("wrong"), ["whoami", "-v"]);
    assert.match(verbose.err, /^maison: GET \/api\/whoami: HTTP 401 in \d+ ms\n/, "-v shows each request");
    assert.match(verbose.err, /\n {2}\(GET \/api\/whoami: HTTP 401/);
    const quiet = await run(env("reader"), ["job", "j-0000000000", "-v"]);
    assert.match(quiet.err, /GET \/api\/jobs\/j-0000000000: HTTP 404 in \d+ ms/, "-v on a command that works too");
    const cancel = await run(env("owner"), ["cancel", "j-0000000000"]);
    assert.equal(cancel.code, 2, "cancel of no such job is an error, as job says it");
    assert.equal(cancel.out, "");
    assert.match(cancel.err, /^maison cancel: no such job j-0000000000\n$/);
    const waited = await run(env("reader"), ["job", "j-0000000000", "--wait", "3"]);
    assert.match(waited.err, /^maison job: no such job j-0000000000\n$/, "the id alone, not ?wait=3 after it");
    const refused = await run(env("reader"), ["keys", "list"]);
    assert.match(refused.err, /^maison keys list: the coordinator refused: /);
    for (const r of [bad, refused]) assert.deepEqual(lintText(r.err.replace(/^maison [a-z ]+: /, "")).errors, [], r.err);
    const keys = JSON.parse((await run(env("owner"), ["keys", "list", "--json"])).out);
    assert.deepEqual(keys.map((k) => k.name).sort(), ["owner", "reader"]);
    assert.deepEqual(JSON.parse((await run(env("reader"), ["whoami", "--json"])).out).scopes, ["read"]);
    const ver = JSON.parse((await run(env("reader"), ["version", "--json"])).out);
    assert.ok(ver.version, JSON.stringify(ver));
  } finally {
    rmQuiet(home);
    await co.close();
  }
});

test("worker forget: --dry-run changes nothing, an online worker is refused, and without a terminal nothing asks", async () => {
  const co = await startCoordinator({ core: { offlineAfterMs: 3000, sweepMs: 100 } });
  const home = tmpDir("bm-opts-");
  const env = { MAISON_URL: co.url, MAISON_HOME: home, MAISON_TOKEN: undefined, MAISON_TOKEN_FILE: undefined };
  const w = new FakeWorker(co.url, "old-pc");
  try {
    await w.connect();
    await waitFor(() => co.c.workers.get("old-pc")?.status === "online", { what: "old-pc online" });
    const online = await run(env, ["worker", "forget", "old-pc"]);
    assert.equal(online.code, 2);
    assert.match(online.err, /^maison worker forget: old-pc is online, so it would join again\. Stop its worker first/);
    await w.close();
    await waitFor(() => co.c.workers.get("old-pc")?.status !== "online", { what: "old-pc offline" });
    const dry = await run(env, ["worker", "forget", "old-pc", "--dry-run"]);
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /old-pc is offline and would be removed/);
    assert.ok(co.c.workers.has("old-pc"), "a dry run removes nothing");
    const gone = await run(env, ["worker", "forget", "old-pc"]);
    assert.equal(gone.code, 0, gone.err);
    assert.match(gone.out, /old-pc removed/);
    assert.ok(!co.c.workers.has("old-pc"));
    const none = await run(env, ["worker", "forget", "old-pc", "--yes"]);
    assert.match(none.err, /no worker old-pc\. Run maison workers --all to see them all\./);
  } finally {
    rmQuiet(home);
    await co.close();
  }
});

test("the CLI's settings are in XDG_CONFIG_HOME/maison; a cli.json in the old place is read until the next release", async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-opts-");
  try {
    const xdg = path.join(home, "xdg");
    const env = { MAISON_URL: undefined, MAISON_HOME: undefined, MAISON_TOKEN: undefined, MAISON_TOKEN_FILE: undefined, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: path.join(home, "data"), APPDATA: xdg, LOCALAPPDATA: path.join(home, "data") };
    const where = process.platform === "darwin" ? path.join(home, "Library", "Application Support", "maison") : path.join(home, "data", "maison");
    // A cli.json from before, in the data folder's config: still used. (A checkout beside a maison-data folder uses
    // that folder as its data folder, so there the old place isn't one this test may write to.)
    if (!fs.existsSync(path.join(ROOT, "..", "maison-data"))) {
      fs.mkdirSync(path.join(where, "config"), { recursive: true });
      fs.writeFileSync(path.join(where, "config", "cli.json"), JSON.stringify({ url: co.url }));
      const old = await run(env, ["config", "--json"]);
      assert.equal(JSON.parse(old.out).url, co.url, old.err);
    }
    assert.equal((await run(env, ["config", "--url", co.url])).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(xdg, "maison", "cli.json"), "utf8")).url, co.url, "saved in the new place");
    assert.equal(JSON.parse((await run(env, ["config", "--json"])).out).file, path.join(xdg, "maison", "cli.json"));
  } finally {
    rmQuiet(home);
    await co.close();
  }
});

test("config with no options shows what's saved; secrets set takes FILE or -; init-docs --dry-run writes nothing", async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-opts-");
  const env = { MAISON_URL: undefined, MAISON_HOME: home, MAISON_TOKEN: undefined, MAISON_TOKEN_FILE: undefined };
  try {
    const empty = await run(env, ["config", "--json"]);
    assert.equal(JSON.parse(empty.out).url, null);
    assert.equal((await run(env, ["config", "--url", co.url])).code, 0);
    const shown = await run(env, ["config"]);
    assert.match(shown.out, new RegExp(`^${co.url.replace(/[.:/]/g, "\\$&")}, with no key`));
    const value = path.join(home, "v.txt");
    fs.writeFileSync(value, "from-a-file\n");
    assert.equal((await run(env, ["secrets", "set", "A_FILE", value])).code, 0);
    assert.equal((await run(env, ["secrets", "set", "A_PIPE", "-"], { input: "from-stdin\n" })).code, 0);
    const names = co.c.listSecrets?.() ?? JSON.parse((await run(env, ["secrets", "list", "--json"])).out);
    assert.ok(JSON.stringify(names).includes("A_FILE") && JSON.stringify(names).includes("A_PIPE"), JSON.stringify(names));
    const repo = tmpDir("bm-opts-repo-");
    const dry = await run(env, ["agent", "init-docs", repo, "--dry-run"]);
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /AGENTS\.md: would be created/);
    assert.deepEqual(fs.readdirSync(repo), []);
    rmQuiet(repo);
  } finally {
    rmQuiet(home);
    await co.close();
  }
});
