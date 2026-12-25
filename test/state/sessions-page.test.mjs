// The Sessions page: its words (what an agent did, asks for and changed), the projects a helper finds, and the page
// itself in a browser with a real coordinator and helper and stand-in agents.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startCoordinator, tmpDir, waitFor, rmQuiet, makeRepo, SLOW } from "../helpers.mjs";
import { fakeAgents, startHelper } from "../fake-agents.mjs";
import { findBrowser, launchBrowser } from "../browser.mjs";
import { listProjects } from "../../packages/worker/dist/helper/projects.js";
import { asks, blocks, cantStart, filesOf, noteOf, parts, stateOf, step, summary, whyEnded } from "../../packages/coordinator/static/session-words.js";

test("what an agent did, in words", () => {
  const cwd = "/h/msessions/ms-1/work";
  assert.deepEqual(step(`Read: {"file_path":"${cwd}/src/a.ts"}`, cwd), { kind: "read", text: "src/a.ts" });
  assert.deepEqual(step('Bash: {"command":"npm test","description":"x"}'), { kind: "run", text: "npm test" });
  assert.deepEqual(step("$ npm test (exit 1)\n1 failing"), { kind: "run", text: "npm test (exit 1)", output: "1 failing" });
  assert.deepEqual(step(`edited ${cwd}/a.txt, ${cwd}/b.txt (completed)`, cwd), { kind: "edit", text: "a.txt, b.txt" });
  assert.deepEqual(step('Write: {"file_path":"b.txt","content":"cut sho…'), { kind: "edit", text: "b.txt" }, "an input that was cut short");
  assert.deepEqual(step('exec_command {"cmd":"ls"}'), { kind: "run", text: "ls" }, "as an agent's own file has it");
  assert.equal(step("(tool result)"), undefined);
  const did = ['Read: {"file_path":"a"}', 'Read: {"file_path":"a"}', 'Read: {"file_path":"b"}', "result: x", "$ ls", 'Grep: {"pattern":"y"}'].map((t) => step(t));
  assert.equal(summary(did), "Read 2 files, searched once, ran 1 command");
  assert.equal(summary([step("Look around (pending)")]), "1 step");
});

test("what an agent asks: the whole thing, or a word that it is cut short", () => {
  assert.deepEqual(asks("codex", "codex asks: run: npm test", "needed; in /w", "/w"), { title: "Codex wants to run a command", code: "npm test", note: "needed", cut: false });
  assert.equal(asks("codex", "codex asks: run: ls", "in /etc", "/w").note, "in /etc", "another folder than its own is said");
  assert.equal(asks("codex", "codex asks: edit files").note, "The files aren't listed.");
  assert.equal(asks("codex", "codex asks: edit files", "/w/a.txt\n+x", "/w").code, "a.txt\n+x");
  assert.deepEqual(asks("claude", "claude asks: Bash", '{"command":"rm -r out","description":"tidy"}'), { title: "Claude Code wants to run a command", code: "rm -r out", cut: false });
  assert.equal(asks("claude", "claude asks: Bash", '{"command":"make","dangerouslyDisableSandbox":true}').note, "dangerouslyDisableSandbox: true", "what else it asks for is said");
  const edit = asks("claude", "claude asks: Edit", JSON.stringify({ file_path: "/w/a.ts", old_string: "a", new_string: "b\nc", replace_all: true }), "/w");
  assert.equal(edit.title, "Claude Code wants to change a.ts");
  assert.equal(edit.code, "- a\n+ b\n+ c\n\n(everywhere in the file)");
  const long = asks("claude", "claude asks: Bash", '{"command":"echo aaaa…');
  assert.equal(long.cut, true);
  assert.match(long.code, /echo aaaa/);
  const tool = asks("claude", "claude asks: mcp__x__pay", '{"to":"me","command":"y"}');
  assert.equal(tool.title, "Claude Code wants to use mcp__x__pay");
  assert.match(tool.code, /"to": "me"/, "an input it doesn't know is shown whole");
  assert.match(asks("claude", "claude asks: Bash", '{"cmd":"odd"}').code, /odd/);
  assert.match(asks("copilot", "copilot asks: Write x.txt", '{"path":"x.txt"}').code, /Write x\.txt[\s\S]*x\.txt/);
});

test("states, endings, changes and answers in words", () => {
  assert.equal(whyEnded("over its time budget (60 min)"), "Reached its limit of 60 minutes.");
  assert.equal(whyEnded("over its turn budget (1)"), "Reached its limit of 1 turn.");
  assert.equal(whyEnded("over its cost budget ($2)"), "Reached its limit of $2.");
  assert.equal(stateOf({ status: "failed", stopped: "over its turn budget (1)" })[0], "Stopped at its limit");
  assert.equal(stateOf({ state: "waiting" })[0], "Your turn");
  assert.equal(noteOf({ kind: "decision", text: "denied", decision: { allow: false, by: "timeout" } }, "ls"), "Not allowed (no answer in time): ls");
  assert.equal(noteOf({ kind: "status", text: "stopped: over its turn budget (1)" }), "Session stopped. Reached its limit of 1 turn.");
  assert.equal(noteOf({ kind: "status", text: "ended: Maison was updated on this machine" }), "Session ended. Maison was updated on this machine. You can continue it.");
  assert.equal(noteOf({ kind: "status", text: "ended: stopped from the dashboard" }), "Session ended.");
  assert.equal(stateOf({ status: "stopped", stopped: "Maison was updated on this machine" })[0], "Ended");
  const files = filesOf("diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n one\n--- two\n+++ three\ndiff --git a/p.png b/p.png\nnew file mode 100644\nGIT binary patch\nliteral 3\n");
  assert.deepEqual(files.map((f) => [f.file, f.add, f.del, !!f.binary]), [["a.txt", 1, 1, false], ["p.png", 0, 0, true]], "a removed line that starts with -- is a line, not a header");
  assert.deepEqual(blocks("Two things:\n\n1. one\n\n2. two\n\n```js\na <b>\n```\nDone").map((b) => b.type), ["p", "ol", "pre", "p"]);
  assert.deepEqual(parts("run `x` **now**"), [{ text: "run " }, { code: "x" }, { text: " " }, { bold: "now" }]);
  assert.equal(cantStart("claude", "box", "not signed in").command, "claude auth login");
});

test("the projects in the allowed folders: repositories to three levels down, not hidden ones or links", async (t) => {
  const dir = tmpDir("bm-projects-");
  t.after(() => rmQuiet(dir));
  for (const p of ["app/.git", "app/inner/.git", "work/site/.git", "a/b/c/.git", "a/b/d/e/.git", ".cache/x/.git", "node_modules/y/.git", "plain/src"]) fs.mkdirSync(path.join(dir, p), { recursive: true });
  if (process.platform !== "win32") fs.symlinkSync(path.join(dir, "work"), path.join(dir, "link"));
  const at = (...p) => p.map((x) => path.join(dir, x)).sort();
  assert.deepEqual(await listProjects([dir, path.join(dir, "missing")]), at("app", "work/site", "a/b/c"));
  assert.deepEqual(await listProjects([path.join(dir, "app")]), at("app"), "the folder itself");
  assert.deepEqual(await listProjects([]), []);
});

test("the page: start one, answer it, see its changes, end it and go on", { timeout: 120_000 * SLOW, skip: findBrowser() ? false : "no Chrome, Edge or Chromium on this machine" }, async (t) => {
  const root = tmpDir("bm-sesspage-");
  const repo = path.join(root, "Projects", "football");
  fs.mkdirSync(path.dirname(repo), { recursive: true });
  const made = makeRepo({ "a.txt": "hello\n" }).dir;
  fs.cpSync(made, repo, { recursive: true });
  rmQuiet(made);
  const agents = { ...fakeAgents(path.join(root, "bin")), copilot: path.join(root, "missing") };
  const stores = { claude: path.join(root, "claude"), codex: path.join(root, "codex"), copilot: path.join(root, "copilot") };
  const co = await startCoordinator();
  const b = await launchBrowser({ width: 1200, height: 900 });
  let h;
  t.after(async () => (await b.close(), await h?.stop(), await co.close(), rmQuiet(root)));
  const shot = (name, full = true) => process.env.MAISON_TEST_SHOTS && b.screenshot(path.join(process.env.MAISON_TEST_SHOTS, `${name}.png`), { full });
  const text = () => b.eval("document.body.innerText");
  const sees = (re, what = String(re)) => waitFor(async () => re.test(await text()), { timeoutMs: 20_000 * SLOW, what }).catch(async (e) => assert.fail(`${e.message}\n${await text()}\n${h?.log().slice(-1500) ?? ""}`));
  const click = (name) => b.eval(`(()=>{const e=[...document.querySelectorAll("main button,main a,main summary")].find(x=>x.textContent===${JSON.stringify(name)}||x.querySelector(".name")?.textContent===${JSON.stringify(name)}); if(!e) throw new Error("no "+${JSON.stringify(name)}+" in "+document.body.innerText); if(e.disabled) throw new Error("disabled"); e.click(); return 1})()`);
  const type = (sel, value) => b.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); e.focus(); e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event("input",{bubbles:true})); return 1})()`);

  // Before any machine allows it: what to do.
  await b.open(`${co.url}/sessions`);
  await sees(/Turn on sessions for a machine[\s\S]*Extras/);
  await b.eval("window.__e=[]; addEventListener('error',e=>__e.push(e.message)); addEventListener('unhandledrejection',e=>__e.push(String(e.reason))); 1");

  // A session its user opened there, long ago.
  const proj = path.join(stores.claude, "projects", "x");
  fs.mkdirSync(proj, { recursive: true });
  const old = path.join(proj, "11111111-aaaa-bbbb-cccc-000000000001.jsonl");
  const line = (o) => JSON.stringify({ cwd: repo, sessionId: "11111111-aaaa-bbbb-cccc-000000000001", timestamp: new Date(Date.now() - 7200_000).toISOString(), ...o }) + "\n";
  fs.writeFileSync(old, line({ type: "user", message: { role: "user", content: "How does wind work?" } }) + line({ type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "tool_use", name: "Read", input: { file_path: "wind.ts" } }, { type: "text", text: "Wind slows the **ball**." }] } }));
  fs.utimesSync(old, new Date(Date.now() - 7200_000), new Date(Date.now() - 7200_000));
  const folders = [path.dirname(repo)];
  // (A machine can be there before its projects are.)
  await b.eval("(()=>{const f=fetch; window.__none=1; window.fetch=async(...a)=>{const r=await f(...a); if(!window.__none||!String(a[0]).endsWith('/api/msessions')) return r; const j=await r.json(); for(const x of j.folders) x.projects=[]; return new Response(JSON.stringify(j),{status:r.status,headers:r.headers})}; return 1})()");
  const begin = () => startHelper(co.url, "box1", { features: { agentStart: { enabled: true, allowWithoutAuth: true, folders, agents }, agentSessions: { enabled: true, folders, stores } } }, { CLAUDE_CONFIG_DIR: stores.claude });
  h = begin();
  await sees(/Start a session[\s\S]*A folder on box1/);
  await b.eval("window.__none=0");

  // It appears by itself: the project by name, and why Copilot can't.
  await sees(/Start a session[\s\S]*football on box1/);
  await sees(/Copilot doesn't start on box1[\s\S]*Check again/);
  await sees(/Earlier[\s\S]*How does wind work\?[\s\S]*Claude Code in football on box1/);
  await click("Codex");
  await type("main textarea", "EDIT one");
  await b.eval("new Promise(r=>setTimeout(r,4500))"); // a redraw with news from the pool
  assert.equal(await b.eval("document.querySelector('main textarea').value"), "EDIT one", "what is typed stays");
  assert.equal(await b.eval("document.querySelector('main .seg [aria-pressed=true]').textContent"), "Codex");
  // The machine is away for a moment: the choice stays, and nothing starts elsewhere.
  const chosen = () => b.eval("(()=>{const s=document.querySelector('main select'); return [s.selectedOptions[0].textContent, document.querySelector('main .seg [aria-pressed=true]')?.textContent, document.querySelector('main button.primary').disabled].join()})()");
  const ready = await chosen();
  assert.equal(ready, "football on box1,Codex,false");
  for (const picked of [false, true]) {
    // (A list the person has used keeps its value by itself, another way.)
    if (picked) await b.eval("document.querySelector('main select').dispatchEvent(new Event('change',{bubbles:true})), 1");
    await h.stop();
    await sees(/You can start when it is available again/);
    assert.equal(await chosen(), "football on box1 (not available now),Codex,true");
    await shot("away");
    h = begin();
    await waitFor(async () => (await chosen()) === ready, { timeoutMs: 20_000 * SLOW, what: "the machine back in the form" });
  }
  assert.equal(await b.eval("document.querySelector('main textarea').value"), "EDIT one");
  await click("Change limits");
  await type("[data-key='limit:turns']", "7");
  await shot("list");
  await click("Start");

  // On to its page: it asks.
  await sees(/EDIT one[\s\S]*Codex wants to change files[\s\S]*Allow/);
  assert.match(await b.eval("location.search"), /^\?id=ms-/);
  assert.match(await b.eval("document.title"), /^Needs your answer/);
  await sees(/of 7 turns/);
  await shot("asks");
  // The dashboard says so too, and the list has it on top.
  const here = await b.eval("location.href");
  await b.open(co.url);
  await sees(/Sessions \(1\)[\s\S]*Codex on box1 needs your answer: EDIT one/);
  await shot("dashboard", false);
  await b.open(`${co.url}/sessions`);
  await sees(/Codex wants to change files[\s\S]*Needs your answer/);
  await shot("list-asks");
  await click("Allow");
  await sees(/Your turn/);
  await b.open(here);
  await sees(/Allowed[\s\S]*wrote one\.txt/);
  await sees(/one\.txt\s*\+1 \u22120[\s\S]*These changes are in a copy of your project/);
  await click("Show");
  await sees(/\+made by codex/);
  await shot("changes");
  assert.ok(!fs.existsSync(path.join(repo, "one.txt")), "the project itself is as it was");

  // A follow-up, denied; then ended; then on in a new one that has the change.
  await type(".send textarea", "EDIT two");
  await click("Send");
  await sees(/Codex wants to change files/);
  assert.equal(await b.eval("document.querySelector('.send textarea').value"), "", "sent, so the box is empty");
  await click("Don't allow");
  await sees(/Not allowed[\s\S]*not allowed to write two\.txt/);
  await click("End session");
  await sees(/Session ended\.[\s\S]*Continue/);
  assert.doesNotMatch(await text(), /End session/);
  await type(".send textarea", "hello again");
  await click("Continue");
  await sees(/Continued from an earlier session[\s\S]*you said: hello again/);
  await sees(/one\.txt\s*\+1/);

  // The one its user opened: read here, with its text in shape.
  await click("All sessions");
  await sees(/Now[\s\S]*hello again/);
  await click("How does wind work?");
  await sees(/How does wind work\?[\s\S]*Read 1 file[\s\S]*Wind slows the ball\./);
  assert.equal(await b.eval("document.querySelector('.said strong').textContent"), "ball");
  await sees(/The original isn't changed/);
  await shot("theirs");

  // On a phone, nothing is wider than the screen; in the dark, too.
  await b.size(390, 844, true);
  for (const [name, url] of [["phone-one", here], ["phone-list", `${co.url}/sessions`]]) {
    await b.open(url);
    await sees(name === "phone-one" ? /one\.txt/ : /Earlier/);
    if (name === "phone-one") await click("Show");
    await b.eval("document.documentElement.dataset.theme='dark'");
    assert.equal(await b.eval("document.documentElement.scrollWidth-innerWidth"), 0, `${name}: no sideways scrolling`);
    await shot(name);
  }
});
