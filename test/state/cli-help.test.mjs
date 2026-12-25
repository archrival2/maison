// The help comes from one definition per command (packages/cli/src/commands.ts): the overview, maison help --all,
// each command's --help and the parser's checks. These tests hold it to the template and to docs/writing-style.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import { ROOT, tmpDir, rmQuiet, runCliSync, CLI } from "../helpers.mjs";
import { lintText } from "../../scripts/lint-prose.mjs";

const { COMMANDS, OVERVIEW, TOP_LEVEL, resolveCommand, flagsOf } = await import("../../packages/cli/dist/commands.js");
const { commandHelp, overview, allHelp } = await import("../../packages/cli/dist/help.js");

// Port 9 (discard): nothing listens there, so a command that reached for the coordinator would fail.
const cli = (...args) => runCliSync(args);

test("maison, maison --help, -h and help print the same short overview, grouped", () => {
  const r = cli();
  assert.equal(r.status, 0);
  for (const a of [["--help"], ["-h"], ["help"]]) assert.equal(cli(...a).stdout, r.stdout, a.join(" "));
  const lines = r.stdout.trimEnd().split("\n");
  assert.ok(lines.length <= 40, `${lines.length} lines`);
  assert.equal(lines[0], "maison: build, test and render on your own machines");
  for (const [group, names] of OVERVIEW) {
    const at = lines.indexOf(group);
    assert.ok(at > 0, `the ${group} group`);
    names.forEach((n, i) => assert.match(lines[at + 1 + i], new RegExp(`^  ${n} +\\S`), `${n} under ${group}`));
  }
  assert.ok(lines.indexOf("Setup and admin") > lines.indexOf("The pool") && lines.slice(lines.indexOf("Setup and admin")).some((l) => /^  gpus +this machine's GPUs/.test(l)), "gpus is in Setup and admin");
  assert.match(r.stdout, /maison help --all/);
});

test("every top-level command is in the overview, except the plumbing, which is in help --all", () => {
  const listed = new Set(OVERVIEW.flatMap(([, n]) => n));
  for (const top of TOP_LEVEL) {
    const def = COMMANDS.find((c) => c.name === top) ?? COMMANDS.find((c) => c.name.startsWith(`${top} `));
    if (def.group === "Plumbing") assert.ok(!listed.has(top), `${top} is plumbing`);
    else assert.ok(listed.has(top) || (top === "worker" && listed.has("workers")), `${top} is in the overview`);
  }
  const all = cli("help", "--all");
  assert.equal(all.status, 0);
  for (const c of COMMANDS) assert.match(all.stdout, new RegExp(`^  ${c.name.replace(/ /g, " ")} +\\S`, "m"), c.name);
});

test("help CMD and CMD --help print the same, for every command", () => {
  for (const c of COMMANDS.filter((c) => !c.ownArgs || ["coordinator", "helper"].includes(c.name))) {
    const words = c.name.split(" ");
    const a = cli("help", ...words);
    assert.equal(a.status, 0, `${c.name}: ${a.stderr}`);
    assert.equal(a.stdout.trimEnd(), commandHelp(c, 80), c.name);
    if (["coordinator", "helper"].includes(c.name)) continue;
    const b = cli(...words, "--help");
    assert.equal(b.stdout, a.stdout, `${c.name} --help`);
  }
});

test("each command follows the template", () => {
  const names = new Set();
  for (const c of COMMANDS) {
    assert.ok(!names.has(c.name), `${c.name} is defined once`);
    names.add(c.name);
    assert.ok(c.summary.length < 70, `${c.name}'s summary is under 70 characters: ${c.summary.length}`);
    assert.doesNotMatch(c.summary, /[.]$|^(?!Maison\b)[A-Z][a-z]/, `${c.name}'s summary: lower case, no full stop`);
    assert.ok(c.examples.length >= 1 && c.examples.length <= 4, `${c.name}: 1 to 4 examples`);
    for (const [cmd] of c.examples) assert.ok(cmd.length <= 100, `${c.name}: an example under 100 characters`);
    for (const o of c.options) assert.match(o.flag, /^(-[a-z], )?--[a-z][a-z-]*( [A-Z][A-Z_=.|,\[\]A-Z0-9:-]*)?$/, `${c.name}: ${o.flag}`);
    const help = commandHelp(c, 80);
    assert.match(help, new RegExp(`^maison ${c.name}: `));
    // An example's command can't be wrapped; the style guide's limit for code lines is 100.
    const commands = new Set(c.examples.map(([cmd]) => `  ${cmd}`));
    for (const l of help.split("\n")) assert.ok(l.length <= 80 || (commands.has(l) && l.length <= 100), `${c.name}: a line over 80 columns: ${l}`);
  }
});

test("every help text passes the style lint", () => {
  const texts = [overview(80), allHelp(80)];
  for (const c of COMMANDS) {
    texts.push(c.summary, ...c.examples.map(([, w]) => w), ...c.options.map((o) => o.desc), ...(c.notes ?? []), ...(c.exitCodes ?? []).map(([, w]) => w));
  }
  const problems = texts.flatMap((t) => lintText(t).errors.map((e) => `${e}: ${t.slice(0, 80)}`));
  assert.deepEqual(problems, []);
});

test("old names work, with one line on stderr naming the new command; short forms say nothing", () => {
  for (const [old, now] of [["forget-worker", "worker forget"], ["rebench", "worker rebench"], ["join-code", "worker join-code"], ["dashboard-link", "dashboard link"], ["init-agent-docs", "agent init-docs"], ["forget-artifacts", "artifacts forget"], ["move-data", "worker move-data"]]) {
    assert.equal(resolveCommand(old.split(" ")).def.name, now);
    const r = cli(old, "--help");
    assert.equal(r.status, 0);
    assert.equal(r.stderr.trim(), `maison: ${old} is now maison ${now}. The old name works until the next release.`);
  }
  assert.equal(resolveCommand(["workers"]).def.name, "worker list");
  assert.equal(cli("workers", "--help").stderr, "");
});

test("a mistyped command on a computer without a pool is answered at once, with no search of the network", () => {
  const home = tmpDir("bm-typo-");
  try {
    const { MAISON_URL, MAISON_HOME, MAISON_TOKEN, ...env } = process.env;
    const r = spawnSync(process.execPath, [CLI, "jbos"], { encoding: "utf8", env: { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home } });
    assert.equal(r.status, 2);
    assert.equal(r.stderr.trim(), "maison: jbos isn't a command. Run maison help for the list. This computer isn't connected to a pool yet, and a pool can have more commands: run maison login.");
    assert.deepEqual(fs.readdirSync(home), [], "nothing was found, trusted or saved");
  } finally {
    rmQuiet(home);
  }
});

test("typos get one line with the likely command, and exit 2, without the overview", () => {
  const r = cli("wrkers");
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr.trim(), "maison: wrkers isn't a command. Did you mean maison workers? Run maison help for the list.");
  const sub = cli("worker", "lst");
  assert.equal(sub.status, 2);
  assert.equal(sub.stderr.trim(), "maison: worker lst isn't a command. Did you mean maison worker list? Run maison worker --help for the list.");
  assert.equal(cli("help", "wrkers").status, 2);
});

test("a group prints its help; keys, secrets and schedule list with no subcommand", () => {
  const w = cli("worker");
  assert.equal(w.status, 0);
  assert.ok(w.stdout.startsWith("maison worker: "));
  assert.match(w.stdout, /^Commands:\n  list +list the workers, with each one.s state/m);
  assert.equal(resolveCommand(["keys"]).def.name, "keys");
  // `maison keys` reaches for the coordinator to list them (nothing listens here).
  const k = cli("keys");
  assert.notEqual(k.status, 0);
  assert.doesNotMatch(k.stdout, /Usage:/);
});

test("the parser takes its options from the same definition", () => {
  const run = COMMANDS.find((c) => c.name === "run");
  const f = flagsOf(run);
  assert.ok(f.value.includes("--wait") && f.value.includes("--out") && f.bool.includes("--json"));
  assert.equal(f.short.get("-o"), "--out");
  for (const o of run.options) assert.ok(cli("run", "--help").stdout.includes(o.flag) || o.hidden, o.flag);
  // A short form works where the long one does.
  assert.equal(cli("artifacts", "j-1", "-o").status, 2, "-o needs a value, like --out");
});

test("maison --version and -V are maison version", () => {
  const v = cli("version");
  assert.equal(v.status, 0);
  assert.equal(cli("--version").stdout, v.stdout);
  assert.equal(cli("-V").stdout, v.stdout);
});

test("a plugin can't take a command's name: every name, old name and short form is reserved", async () => {
  const { RESERVED_COMMANDS } = await import("../../packages/shared/dist/definitions.js");
  const names = new Set([...TOP_LEVEL, ...COMMANDS.flatMap((c) => [...(c.aliases ?? []), ...(c.shortForms ?? [])]).filter((n) => !n.includes(" ") && !n.startsWith("maison-")), "help"]);
  for (const n of names) assert.ok(RESERVED_COMMANDS.includes(n), `${n} is reserved`);
});

test("--help on a program's command prints the help and never starts the program", () => {
  for (const words of [["worker", "run"], ["worker", "init"], ["coordinator", "run"], ["helper", "serve"], ["worker", "hardware"]]) {
    const t0 = Date.now();
    const r = cli(...words, "--help");
    assert.equal(r.status, 0, `${words.join(" ")}: ${r.stderr}`);
    assert.match(r.stdout, /^maison (worker|coordinator|helper)( [a-z]+)?: /, words.join(" "));
    assert.ok(Date.now() - t0 < 5000, `${words.join(" ")} --help returned at once`);
  }
});

test("the programs print the same help, answer --version, and refuse a mistyped command before anything starts", () => {
  const fs = require("node:fs");
  const home = tmpDir("bm-prog-");
  try {
    const progs = { coordinator: "packages/coordinator/dist/index.js", worker: "packages/worker/dist/index.js", helper: "packages/worker/dist/helper/index.js" };
    const env = { ...process.env, MAISON_HOME: home, MAISON_HELPER_HOME: home, MAISON_URL: "" };
    const prog = (p, ...args) => spawnSync(process.execPath, [path.join(ROOT, progs[p]), ...args], { encoding: "utf8", env, timeout: 20_000 });
    for (const c of COMMANDS.filter((x) => x.program)) {
      const r = prog(c.program, ...c.name.split(" ").slice(1), "--help");
      assert.equal(r.status, 0, `${c.name}: ${r.stderr}`);
      assert.equal(r.stdout, cli(...c.name.split(" "), "--help").stdout, `${c.name}: the program and the CLI print the same help`);
    }
    for (const p of Object.keys(progs)) {
      assert.match(prog(p, "--help").stdout, new RegExp(`^maison ${p}: `));
      assert.match(prog(p, "--version").stdout, new RegExp(`^maison-${p} \\d+\\.\\d+`));
      const typo = prog(p, "rnu");
      assert.equal(typo.status, 2, p);
      assert.match(typo.stderr, new RegExp(`^maison ${p}: rnu isn't a command\\. Did you mean maison ${p} run\\?`));
    }
    assert.deepEqual(fs.readdirSync(home), [], "nothing was written: no config, no log");
  } finally {
    rmQuiet(home);
  }
});

test("each command's own exit codes follow the one rule: 1 the work ran and failed, 2 it couldn't be done", async () => {
  const { EXIT_CODES } = await import("../../packages/shared/dist/commands.js");
  const { STEP_DEFS } = await import("../../packages/cli/dist/setup-help.js");
  const known = new Set(EXIT_CODES.map(([n]) => n));
  for (const c of [...COMMANDS, ...Object.entries(STEP_DEFS).map(([k, d]) => ({ name: `setup ${k}`, ...d }))])
    for (const [n, text] of c.exitCodes ?? []) {
      assert.ok(known.has(n), `${c.name}: exit ${n} isn't one of the codes in EXIT_CODES`);
      // "Couldn't be done" words belong to 2; a failed build or test belongs to 1.
      if (n === 1) assert.doesNotMatch(text, /couldn't|can't|cannot|isn't online|unreachable|refus|no such|not found/i, `${c.name}: exit 1 is for work that ran and failed: "${text}"`);
      if (n === 2) assert.doesNotMatch(text, /(build|tests?) failed|failed: the/i, `${c.name}: exit 2 is for what couldn't be done: "${text}"`);
      if (n === 0) assert.doesNotMatch(text, /fail|error/i, `${c.name}: exit 0: "${text}"`);
    }
});

test("an unknown option to any program command is refused (exit 2) before anything starts, on a real data folder", () => {
  const fs = require("node:fs");
  const progs = { coordinator: "packages/coordinator/dist/index.js", worker: "packages/worker/dist/index.js", helper: "packages/worker/dist/helper/index.js" };
  const base = tmpDir("bm-opt-");
  try {
    const home = { coordinator: path.join(base, "co"), worker: path.join(base, "w"), helper: path.join(base, "h") };
    for (const d of Object.values(home)) fs.mkdirSync(path.join(d, "config"), { recursive: true });
    // Real data folders: a coordinator's config, and a worker's pointing at a coordinator.
    const init = spawnSync(process.execPath, [path.join(ROOT, progs.coordinator), "init"], { env: { ...process.env, MAISON_HOME: home.coordinator }, encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    fs.writeFileSync(path.join(home.worker, "config", "worker.json"), JSON.stringify({ workerId: "w", coordinatorUrl: "http://127.0.0.1:9", token: "t" }));
    const listing = (d) => JSON.stringify(fs.readdirSync(d, { recursive: true }).sort());
    const before = Object.fromEntries(Object.entries(home).map(([k, d]) => [k, listing(d)]));
    for (const c of COMMANDS.filter((x) => x.program)) {
      const env = { ...process.env, MAISON_HOME: home[c.program], MAISON_HELPER_HOME: home.helper, MAISON_URL: "" };
      const t0 = Date.now();
      const r = spawnSync(process.execPath, [path.join(ROOT, progs[c.program]), ...c.name.split(" ").slice(1), "--bogus"], { env, encoding: "utf8", timeout: 20_000 });
      assert.equal(r.status, 2, `${c.name} --bogus: ${r.stdout}${r.stderr}`);
      assert.equal(r.stderr, `maison ${c.name}: unknown option --bogus. Run maison ${c.name} --help for the options.\n`);
      assert.ok(Date.now() - t0 < 10_000, `${c.name}: refused at once`);
    }
    for (const [k, d] of Object.entries(home)) assert.equal(listing(d), before[k], `${k}: nothing written, nothing started`);
  } finally {
    rmQuiet(base);
  }
});

test("run waits until the end only for a person: not for an agent's shell, a pipe, --json or --wait", async () => {
  const { waitsUntilDone } = await import("../../packages/cli/dist/waitmode.js");
  const person = { json: false, stdoutTTY: true, stdinTTY: true, env: {} };
  assert.equal(waitsUntilDone(person), true);
  for (const k of ["CLAUDECODE", "CODEX_SANDBOX", "MAISON_AGENT"]) assert.equal(waitsUntilDone({ ...person, env: { [k]: "1" } }), false, k);
  assert.equal(waitsUntilDone({ ...person, env: { MAISON_AGENT: "0" } }), true, "MAISON_AGENT=0 is a person");
  assert.equal(waitsUntilDone({ ...person, stdoutTTY: false }), false, "a pipe");
  assert.equal(waitsUntilDone({ ...person, json: true }), false, "--json");
  assert.equal(waitsUntilDone({ ...person, wait: "50" }), false, "--wait");
});

test("the CLI's messages in its source follow the writing style (errors, questions, warnings)", () => {
  const fs = require("node:fs");
  const dir = path.join(ROOT, "packages/cli/src");
  // The text of die(...), new MaisonError(...), httpError(...), confirm(...) and console.error(...); what a ${...}
  // fills in counts as one word.
  const re = /(?:die|new MaisonError|httpError|console\.error|confirm)\(\s*(`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*")/g;
  const problems = [];
  let n = 0;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    for (const m of src.matchAll(re)) {
      n++;
      const text = m[1].slice(1, -1).replace(/\$\{[^}]*\}/g, "X");
      const errors = lintText(text).errors;
      if (errors.length) problems.push(`${f}:${src.slice(0, m.index).split("\n").length}: ${JSON.stringify(errors)} ${text}`);
    }
  }
  assert.ok(n > 100, `found ${n} messages`);
  assert.deepEqual(problems, []);
});

test("coordinator key is keys on the coordinator's machine: the same subcommands, options and examples", () => {
  const keys = COMMANDS.filter((c) => c.name === "keys" || c.name.startsWith("keys "));
  const local = COMMANDS.filter((c) => c.name === "coordinator key" || c.name.startsWith("coordinator key "));
  assert.deepEqual(local.map((c) => c.name.replace("coordinator key", "keys")), keys.map((c) => c.name));
  for (const k of keys) {
    const l = local.find((c) => c.name === k.name.replace("keys", "coordinator key"));
    assert.deepEqual(l.options, k.options, `${l.name}: the same options`);
    assert.deepEqual(l.args, k.args, `${l.name}: the same arguments`);
    assert.deepEqual(l.examples.map(([c]) => c.replace("maison coordinator key", "maison keys")), k.examples.map(([c]) => c));
    assert.match(l.notes[0], /without a key\. From another machine, use maison keys/);
  }
});

test("maison coordinator key on a data folder: create, list (text and --json) and revoke print what maison keys prints", () => {
  const fs = require("node:fs");
  const home = tmpDir("bm-ckey-");
  const env = { ...process.env, MAISON_HOME: home, MAISON_URL: "" };
  const co = (...a) => spawnSync(process.execPath, [path.join(ROOT, "packages/coordinator/dist/index.js"), ...a], { encoding: "utf8", env, timeout: 30_000 });
  try {
    assert.equal(co("init").status, 0);
    const made = co("key", "create", "ci", "--scopes", "submit,read");
    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stdout, /^mk_[\w-]{43}\n$/);
    assert.match(made.stderr, /created key k-[0-9a-f]+ \(ci\): submit, read; it is shown once, below/);
    assert.match(co("key", "list").stdout, /k-[0-9a-f]+ {2}ci {19}submit,read {14}never used/);
    assert.equal(JSON.parse(co("key", "list", "--json").stdout)[0].name, "ci");
    assert.match(co("key", "revoke", "ci", "--yes").stdout, /^revoked k-[0-9a-f]+ \(ci\): it stops working everywhere within seconds/);
    const missing = co("key", "revoke", "nope", "--yes");
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /^maison coordinator key revoke: no key nope\. Run maison coordinator key list to see them\./);
    const noScopes = co("key", "create", "x");
    assert.match(noScopes.stderr, /^maison coordinator key create: needs --scopes/);
    assert.match(co("key", "list", "--help").stdout, /^maison coordinator key list: /);
  } finally {
    rmQuiet(home);
  }
});

test("docs/cli.md is the reference generated from the same definitions, and up to date", async () => {
  const fs = await import("node:fs");
  const { cliReference } = await import("../../scripts/gen-cli-docs.mjs");
  const have = fs.readFileSync(path.join(ROOT, "docs", "cli.md"), "utf8");
  assert.ok(have === cliReference(), "docs/cli.md is out of date: run npm run build, then node scripts/gen-cli-docs.mjs");
  for (const c of COMMANDS) assert.ok(have.includes(`### maison ${c.name}\n`), c.name);
});

test("docs/cli.md matches maison help --all: the same groups, commands, summaries and options for every command", () => {
  const r = spawnSync(process.execPath, [CLI, "help", "--all"], { encoding: "utf8", env: { ...process.env, COLUMNS: "400", NO_COLOR: "1" } });
  assert.equal(r.status, 0, r.stderr);
  const doc = fs.readFileSync(path.join(ROOT, "docs", "cli.md"), "utf8");
  // Help wraps long rows onto lines indented under the summary: join them back first.
  const lines = [];
  for (const l of r.stdout.split("\n")) {
    if (/^ {4,}\S/.test(l) && lines.length && /^ {2}\S/.test(lines[lines.length - 1])) lines[lines.length - 1] += " " + l.trim();
    else lines.push(l);
  }
  let group = "";
  let rows = 0;
  for (const l of lines) {
    if (/^\S/.test(l) && !/^(maison:|Usage:)/.test(l)) group = l.trim();
    const m = l.match(/^ {2}(-\S.*?|[a-z][a-z -]*?) {2,}(\S.*)$/);
    if (!m || !group) continue;
    rows++;
    const [, name, summary] = m;
    if (group === "Options for every command") {
      const all = doc.split("\n## ").find((s) => s.startsWith("Options for every command\n")) ?? "";
      assert.ok(all.includes(`- \`${name}\`: ${summary}`), `help --all lists ${name} for every command; docs/cli.md doesn't, or says it differently`);
      continue;
    }
    const section = doc.split("\n## ").find((s) => s.startsWith(`${group}\n`));
    assert.ok(section, `docs/cli.md has no "${group}" section`);
    assert.ok(section.includes(`- [maison ${name}](`) && section.includes(`): ${summary}`), `"${group}": maison ${name}: ${summary}`);
  }
  assert.ok(rows > 40, `read ${rows} rows from help --all`);
});
