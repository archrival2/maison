// maison app and the tool use_app, against a pool with real workers and helpers and a stand-in for the desktop
// (test/app-pool.mjs): what they print, their exit codes, the files, and the pictures in the tool's answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CLI, runCli, waitFor, SLOW } from "../helpers.mjs";
import { UseAppResult } from "../../packages/shared/dist/index.js";
import { pool, GAME, ON } from "../app-pool.mjs";
import { decodePng } from "../../packages/worker/dist/imgdiff.js";

async function start(t, machines) {
  const p = await pool(t, machines);
  p.dir = path.join(p.root, "project");
  fs.mkdirSync(path.join(p.dir, "out"), { recursive: true });
  for (const [name, text] of Object.entries(GAME)) fs.writeFileSync(path.join(p.dir, "out", name), text, { mode: 0o755 });
  fs.writeFileSync(path.join(p.root, "key"), p.owner);
  p.env = { MAISON_TOKEN_FILE: path.join(p.root, "key"), MAISON_FINGERPRINT: p.pin };
  p.cli = (...args) => runCli(args, { url: p.co.url, cwd: p.dir, env: p.env });
  return p;
}
const small = (b) => [decodePng(b).width, decodePng(b).height];

test("maison app: open, look, close, with pictures as files and exit codes that say how it went", { timeout: 240_000 * SLOW }, async (t) => {
  const p = await start(t, { a: ON, b: ON, used: ON });
  p.set("used", { idleSec: 20 });
  const no = await p.cli("app", "open", "Game", "--inputs", "out", "--on", "used");
  assert.equal(no.code, 2, no.out + no.err);
  assert.match(no.out + no.err, /used: closed: someone is using this machine/);

  const o = await p.cli("app", "open", "Game", "--inputs", "out", "--on", "a,b", "--arg", "--level", "--arg", "2");
  assert.equal(o.code, 0, o.out + o.err + p.logs());
  const id = /^opened Game on a \(\w+\), b \(\w+\): (g-[0-9a-f]+)$/m.exec(o.out)?.[1];
  assert.ok(id, o.out);
  assert.match(o.out, /^ {2}a: "Game", 120x80\n {4}https:\S+\/api\/apps\/g-[0-9a-f]+\/pictures\/a-1-full\.png$/m);
  assert.ok(o.out.includes(`all pictures: ${p.co.url}/groups/${id}`), o.out);

  // Steps on one machine; a step it can't do; one there isn't.
  const d = await p.cli("app", "do", id, "wait 1500", "look", "--on", "a", "-o", "new");
  assert.equal(d.code, 0, d.out + d.err);
  assert.match(o.out + d.out, /it printed:\n {6}the game is up --level 2/, "in the first answer after it was printed");
  assert.match(d.out, new RegExp(`^step 1 of ${id}: wait 1500, look$`, "m"));
  assert.doesNotMatch(d.out, /^ {2}b:/m);
  const files = fs.readdirSync(path.join(p.dir, "new")).sort();
  assert.ok(files.length >= 2 && files.every((f) => f.startsWith(`${id}-a-`)) && files.some((f) => f.endsWith("-full.png")), files.join());
  assert.deepEqual(small(fs.readFileSync(path.join(p.dir, "new", files[0]))), [120, 80]);
  const cant = await p.cli("app", "do", id, 'look "Settings"', "--on", "b");
  assert.equal(cant.code, 1, cant.out + cant.err);
  assert.match(cant.out, /^ {2}b: .*Settings/m);
  const click = await p.cli("app", "do", id, "click 1,2");
  assert.deepEqual([click.code, /can only be looked at/.test(click.err)], [2, true], click.err);

  // The last answer again, and as data; a job's command knows it too.
  const again = JSON.parse((await p.cli("app", "do", id, "--json")).out);
  assert.deepEqual([again.groupId, again.exitCode, again.steps.length], [id, 1, 3]);
  const job = await p.cli("job", id);
  assert.equal(job.code, 3, job.out + job.err);
  assert.match(job.out, /It stays open until it's closed/);

  // One ends by itself: the other goes on, and the reason is there.
  fs.writeFileSync(path.join(p.desks.a, "crash"), "");
  await waitFor(() => p.co.c.groupJobs(id).some((j) => j.status === "failed"), { what: "the crash", timeoutMs: 30_000 * SLOW });
  const rest = await p.cli("app", "do", id, "look");
  assert.equal(rest.code, 0, rest.out + rest.err);
  assert.match(rest.out, /^ {2}a: closed: the app ended by itself, with exit code 3 \(maison logs j-[0-9a-f]+\)$/m);
  assert.match(rest.out, /^ {2}b: "Game"/m);

  const c = await p.cli("app", "close", id, "-o", "all");
  assert.equal(c.code, 0, c.out + c.err);
  assert.match(c.out, /^closed\. 3 steps, \d+ pictures: https:/);
  const all = fs.readdirSync(path.join(p.dir, "all")).length;
  assert.match(c.out, new RegExp(`^${all / 2} pictures in `, "m"));
  assert.ok(all > files.length);
  const late = await p.cli("app", "do", id, "look");
  assert.deepEqual([late.code, /isn't open any more on a \(the app ended/.test(late.err)], [2, true], late.err);

  // One that can't be closed is no success.
  const open2 = /: (g-[0-9a-f]+)$/m.exec((await p.cli("app", "open", "Game", "--inputs", "out", "--on", "b")).out)[1];
  p.set("b", { stuck: true });
  const stuck = await p.cli("app", "close", open2);
  assert.equal(stuck.code, 1, stuck.out + stuck.err);
  assert.match(stuck.out, /^not closed everywhere\..*\n {2}b: it couldn't be closed: access is denied \(maison logs j-/m);
});

test("use_app: the agent sees the pictures, six at most, and the rest as addresses", { timeout: 240_000 * SLOW }, async (t) => {
  const p = await start(t, { a: ON, b: ON });
  const client = new Client({ name: "test-agent", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: p.dir, env: { ...process.env, MAISON_URL: p.co.url, MAISON_HOME: path.join(p.root, "home"), ...p.env }, stderr: "pipe" }));
  t.after(() => client.close());
  await client.listTools();
  const use = async (args) => {
    const r = await client.callTool({ name: "use_app", arguments: args });
    const text = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    if (!r.isError) assert.ok(UseAppResult.safeParse(r.structuredContent).success, JSON.stringify(r.structuredContent));
    return { text, isError: !!r.isError, data: r.structuredContent, images: r.content.filter((c) => c.type === "image") };
  };
  const o = await use({ program: "Game", inputs: "out" });
  assert.equal(o.isError, false, o.text + p.logs());
  assert.deepEqual(o.images.map((i) => [i.mimeType, ...small(Buffer.from(i.data, "base64"))]), [["image/png", 120, 80], ["image/png", 120, 80]], o.text);
  const app = o.data.app;
  assert.deepEqual([o.data.open, o.data.step, o.data.pictures.length, o.data.machines.map((m) => m.state)], [true, 0, 2, ["open", "open"]]);

  const many = await use({ app, steps: ["look", "look", "look", "look"] });
  assert.equal(many.images.length, 6, many.text);
  assert.ok(many.data.pictures.length >= 8 && many.data.pictures.every((x) => many.text.includes(x.address)), many.text);

  // A step that gave no picture still answers in words.
  const none = await use({ app, on: ["a"], steps: ['look "Settings"', "wait 1"] });
  assert.equal(none.isError, false);
  assert.match(none.data.machines.find((m) => m.machine === "a").why, /Settings/);

  assert.match((await use({ app, program: "Game" })).text, /app names one that is open, so program can't go with it/);
  assert.match((await use({ program: "Game", steps: ["look"] })).text, /open the app first/);
  assert.ok((await use({})).isError);

  const end = await use({ app, steps: ["look"], close: true });
  assert.match(end.text, /^closed$/m);
  assert.deepEqual([end.data.open, end.images.length], [false, 2], end.text);
  assert.ok((await use({ app, steps: ["look"] })).isError);
});
