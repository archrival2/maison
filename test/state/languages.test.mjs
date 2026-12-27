// Builds and tests for any language: each starter language's real output (captured from generated samples
// with one passing and one seeded failing test, test/fixtures/test-output) gives the same short verdict: the failing
// test, its location and message; a folder of each kind is recognised with no type; the steps fit the project
// (wrappers, lockfiles, nextest); a type no worker has is refused naming the toolchain.
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, tmpDir, startCoordinator, FakeWorker, makeRepo, rmQuiet } from "../helpers.mjs";

const shared = await import(pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href);
const { jobEnv, planSteps } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/runner.js")).href);
const { cacheVars, reportDirs, builtinAdapters } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/adapters.js")).href);
const OUT = path.join(ROOT, "test/fixtures/test-output");
const lines = (f) => fs.readFileSync(path.join(OUT, f), "utf8").split("\n");
const reportIn = (file) => {
  const d = tmpDir("bm-reports-");
  fs.copyFileSync(path.join(OUT, file), path.join(d, file));
  return d;
};
const verdict = (o) => shared.summarize({ type: "x", action: "test", lines: [], steps: [], ok: false, ...o });

function tree(files) {
  const dir = tmpDir("bm-lang-");
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  return dir;
}

test("each language's failing test, location and message, from its own output", () => {
  const cases = [
    ["go", verdict({ lines: lines("go-test-v.txt") }), "TestSubtractsSeededFailure", "calc_test.go:13", /Add\(2, -1\) = 1, want 3/],
    ["cargo test", verdict({ lines: lines("cargo-test.txt") }), "tests::subtracts_seeded_failure", "src/lib.rs:16", /left == right.*left: 1.*right: 3/],
    ["cargo nextest", verdict({ lines: lines("cargo-nextest.txt") }), "tests::subtracts_seeded_failure", "src/lib.rs:16", /left == right/],
    ["pytest", verdict({ resultsDir: reportIn("pytest-junit.xml"), results: ["junit"] }), "tests.test_calc.test_subtracts_seeded_failure", "tests/test_calc.py:9", /assert 1 == 3/],
    ["maven surefire", verdict({ resultsDir: tmpDir("bm-empty-"), reportDirs: [reportIn("surefire-junit.xml")], results: ["junit"] }), "calc.CalcTest.subtractsSeededFailure", "CalcTest.java:15", /expected: <3> but was: <1>/],
    ["ctest", verdict({ resultsDir: reportIn("ctest-junit.xml"), results: ["junit"] }), "subtracts_seeded_failure", "tests/calc_tests.cpp:17", /Expected equality: 3 == add\(2, -1\)/],
    ["swift", verdict({ resultsDir: reportIn("swift-junit.xml"), results: ["junit"], lines: lines("swift-testing.txt") }), "CalcTests.subtractsSeededFailure()", "CalcTests.swift:9", /Expectation failed: add\(2, -1\) == 3/],
  ];
  for (const [what, v, name, location, message] of cases) {
    assert.deepEqual(v.tests, { total: 2, passed: 1, failed: 1, skipped: 0 }, what);
    assert.equal(v.failures.length, 1, what);
    assert.equal(v.failures[0].name, name, what);
    assert.equal(v.failures[0].location, location, what);
    assert.match(v.failures[0].message, message, what);
  }
});

test("a folder of each kind is recognised with no type", () => {
  const kinds = {
    go: { "go.mod": "module x\n" },
    rust: { "Cargo.toml": "[package]\n" },
    python: { "requirements.txt": "pytest\n", "tests/test_a.py": "" },
    cmake: { "CMakeLists.txt": "project(x)\n" },
    swift: { "Package.swift": "// swift-tools-version:5.9\n" },
    java: { "pom.xml": "<project/>" },
  };
  for (const [type, files] of Object.entries(kinds)) assert.equal(shared.inferTask(tree(files))?.type, type, type);
  assert.equal(shared.inferTask(tree({ "build.gradle.kts": "", "settings.gradle.kts": "" }))?.type, "java");
});

test("python: the environment is made again when anything it is made from changed, and only then", () => {
  const d = tree({ "requirements.txt": "-r reqs/base.txt\n-e ./lib[x]\npytest\n", "reqs/base.txt": "-c ../pins.txt\na\n", "pins.txt": "a==1\n", "lib/setup.py": "1", "setup.py": "open('more.in')", "more.in": "b\n", "app.py": "1" });
  const plan = (type = "python", tools = { ensurepip: "24.0" }) => planSteps({ jobId: "j-1", repoName: "r", action: "test", args: [], env: {}, timeoutSec: 60, type }, d, d, d, { tools })[0];
  const key = () => plan().marker.value;
  let last = key();
  const change = (f, made, text = String(Math.random())) => {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.appendFileSync(path.join(d, f), text);
    const k = key();
    assert.equal(k !== last, made, f);
    last = k;
  };
  for (const f of ["reqs/base.txt", "pins.txt", "lib/setup.py", "setup.py", "more.in", "setup.cfg"]) change(f, true, "\n#");
  for (const f of ["app.py", "lib/x.py", "other.txt"]) change(f, false);
  // A folder installed as a copy: any change in it counts, so it is installed each time.
  change("requirements.txt", true, "\n./lib\n");
  change("app.py", true);
  // Poetry removes what is no longer listed; before 2.0 with an option.
  fs.writeFileSync(path.join(d, "poetry.lock"), "");
  assert.match(plan("python", { poetry: "2.5.3" }).cmd, /^poetry sync /);
  assert.match(plan("python", { poetry: "1.8.5" }).cmd, /^poetry install --sync /);
});

test("cargo-nextest: the documentation tests run after it, once per split, and a project without a library has none", () => {
  const dir = tree({
    // A stand-in for cargo: nextest passes; cargo test --doc fails as FAKE says.
    "cargo.mjs": `const a = process.argv.slice(2); if (a[0] === "metadata") { console.log(process.env.META ?? ""); process.exit(0); } console.log("ran " + a.join(" ")); if (a[0] === "nextest") process.exit(+(process.env.NEXTEST ?? 0));
if (process.env.FAKE) { console.error(process.env.FAKE); process.exit(101); }`,
    cargo: `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/cargo.mjs" "$@"\n`,
  });
  fs.chmodSync(path.join(dir, "cargo"), 0o755);
  const run = (env, ...args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "plugins/adapters/rust/nextest.mjs"), ...args], { env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, ...env }, encoding: "utf8" });
    return [r.status, r.stdout.trim().split("\n")];
  };
  if (process.platform !== "win32") { // (cargo is an .exe there)
    assert.deepEqual(run({}), [0, ["ran nextest run --no-fail-fast", "ran test --doc --no-fail-fast"]]);
    assert.equal(run({ FAKE: "error: doctest failed, to rerun pass `--doc`" })[0], 101);
    assert.equal(run({ FAKE: "error: no library targets found in package `b`" })[0], 0);
    assert.equal(run({ NEXTEST: "100" })[0], 100);
    assert.equal(run({ NEXTEST: "4" })[0], 0, "nothing but documentation tests");
    assert.deepEqual(run({}, "--partition", "count:1/3", "-p", "a", "--all-features")[1], ["ran nextest run --no-fail-fast --partition count:1/3 -p a --all-features", "ran test --doc --no-fail-fast -p a --all-features"]);
    assert.equal(run({}, "--partition", "count:2/3")[1].length, 1);
    // cargo test --doc would run them for a library with "doctest = false" too, which cargo test doesn't.
    const lib = (name, doctest) => ({ name, id: name, targets: [{ kind: ["lib"], doctest }] });
    const META = JSON.stringify({ packages: [lib("a", true), lib("b", false), lib("c", true)], workspace_default_members: ["a", "b"] });
    const docs = (...args) => run({ META }, ...args)[1][1];
    assert.equal(docs(), "ran test --doc --no-fail-fast -p a");
    assert.equal(docs("--workspace"), "ran test --doc --no-fail-fast --workspace --exclude b");
    assert.equal(docs("--all-features", "-p", "b", "--package=c"), "ran test --doc --no-fail-fast --all-features -p c");
    assert.equal(docs("-p", "b"), undefined);
    assert.equal(docs("--workspace", "--exclude", "a", "--exclude=c"), undefined, "none is left");
    assert.equal(run({ META, FAKE: "error: the package 'a' does not contain this feature: foo" }, "--features", "foo")[0], 0);
    assert.equal(run({ NEXTEST: "4" }, "--partition", "count:3/3", "--retries", "2")[0], 0, "an empty piece");
    assert.equal(run({ NEXTEST: "4" }, "no_such_test")[0], 4, "a choice that fits nothing");
    assert.match(run({}, "one_test")[1][1], /not run: the arguments choose/);
  }
  const lines = ["     Summary [   0.004s] 2 tests run: 2 passed, 0 skipped", "   Doc-tests a", "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured"];
  assert.deepEqual(verdict({ lines }).tests, { total: 4, passed: 3, failed: 1, skipped: 0 });
});

test("steps fit the project: wrappers, environments, nextest, Ninja; nothing to run is refused", () => {
  const job = (o) => ({ jobId: "j-1", repoName: "r", action: "test", args: [], env: {}, timeoutSec: 60, ...o });
  const win = process.platform === "win32";
  // Java: the repository's wrapper first, else the worker's own tool; neither is refused rather than run as nothing.
  const g = tree({ "settings.gradle.kts": "", "gradlew": "", "app/build.gradle.kts": "" });
  assert.match(planSteps(job({ type: "java" }), g, g, g).at(-1).cmd, win ? /^gradlew\.bat test / : /^sh \.\/gradlew test /);
  // Run in a module's folder: the wrapper is the one at the top, also where this machine has a Gradle of its own.
  const app = path.join(g, "app");
  const mod = planSteps(job({ type: "java" }), app, app, g, { tools: { gradle: "8.1" } }).at(-1);
  assert.match(mod.cmd, win ? /^\.\.\\gradlew\.bat test / : /^sh \.\.\/gradlew test /);
  assert.equal(mod.cwd, undefined, "in the module's folder");
  const mm = tree({ mvnw: "", "pom.xml": "<project/>", "a b/c/pom.xml": "<project/>" });
  const mc = path.join(mm, "a b/c");
  assert.match(planSteps(job({ type: "java" }), mc, mc, mm)[0].cmd, win ? /^\.\.\\\.\.\\mvnw\.cmd -B test/ : /^sh \.\.\/\.\.\/mvnw -B test/);
  const m = tree({ "pom.xml": "<project/>" });
  assert.match(planSteps(job({ type: "java" }), m, m, m, { tools: { mvn: "3.9.9" } })[0].cmd, /^mvn -B test/);
  // Maven splits MAVEN_OPTS at spaces, so the warm cache goes on its command line, quoted.
  const spaced = path.join(m, "Big Disk");
  const mvn = planSteps(job({ type: "java" }), m, m, m, { tools: { mvn: "3.9.9" }, vars: cacheVars(spaced) })[0].cmd;
  assert.ok(mvn.includes(win ? `-Dmaven.repo.local="${spaced}"/m2/repository` : `-Dmaven.repo.local='${spaced}'/m2/repository`), mvn);
  assert.equal(planSteps(job({ type: "java" }), m, m, m, { tools: { mvn: "3.9.9" }, vars: cacheVars("/cache") })[0].cmd, "mvn -B test", "MAVEN_OPTS does without a space");
  assert.equal(jobEnv(spaced, job({ type: "java" })).MAVEN_OPTS, undefined);
  assert.throws(() => planSteps(job({ type: "java" }), m, m, m), /java\/test: nothing to run for this project/);
  // Reports from each subproject (*/build/test-results).
  fs.mkdirSync(path.join(g, "app/build/test-results"), { recursive: true });
  assert.deepEqual(reportDirs(builtinAdapters().get("java"), g), [path.join(g, "app/build/test-results")]);

  // Python: uv with uv.lock when uv is here; else a virtual environment with the requirements; else plain pytest.
  const uv = tree({ "pyproject.toml": "[project]\nname='x'\n", "uv.lock": "" });
  const uvSteps = planSteps(job({ type: "python" }), uv, uv, uv, { tools: { uv: "0.9.0" } });
  assert.deepEqual(uvSteps.map((s) => [s.name, s.cmd.split(" -rf")[0]]), [["environment", "uv sync --frozen"], ["test", "uv run --frozen python -m pytest"]]);
  const req = tree({ "requirements.txt": "pytest\n" });
  const vs = planSteps(job({ type: "python" }), req, req, req, { tools: { ensurepip: "24.0" } });
  assert.match(vs[0].cmd, /-m venv --clear \.venv && .*-m pip install .* -r requirements\.txt/);
  assert.ok(vs[0].marker?.file.endsWith(path.join(".venv", ".maison-env")), "the environment is skipped while its inputs are unchanged");
  assert.match(vs[1].cmd, /\.venv.*-m pytest -rf --junitxml=/);
  assert.match(planSteps(job({ type: "python" }), req, req, req, { tools: { pytest: "8.0" } })[0].cmd, /^python3? -m pytest/);
  // The project itself comes after its requirements, and what uv add --dev wrote where there is no uv; a project that
  // can't be installed goes on with its requirements alone.
  const env = (files) => {
    const d = tree(files);
    return planSteps(job({ type: "python" }), d, d, d, { tools: { ensurepip: "24.0" } })[0].cmd;
  };
  const project = "[project]\nname='x'\n";
  assert.doesNotMatch(vs[0].cmd, / -e /, "nothing to install");
  for (const files of [{ "pyproject.toml": project }, { "setup.py": "" }]) assert.match(env({ ...files, "requirements-dev.txt": "a\n" }), /&& [^()]* -r requirements-dev\.txt && \(\([^()]* -e \. \|\| \([^()]* --upgrade pip && [^()]* -e \.\)\) \|\| \(echo Maison: [^()]*\)\) && \(/);
  assert.match(env({ "pyproject.toml": `${project}[dependency-groups]\ndev = ["b"]\n`, "requirements.txt": "a\n" }), / --group dev /);
  assert.doesNotMatch(vs[0].cmd, /--upgrade/, "nor a newer pip needed");
  const groups = env({ "uv.lock": "", "pyproject.toml": `${project}[project.optional-dependencies]\ntest = ["a"]\n[dependency-groups]\ndev = [\n  "b",\n]\n[tool.x]\ndev = 1\n` });
  assert.match(groups, / -e ["']?\.\[test,dev\]["']?\)\) && \(\([^()]* --group dev \|\| /);
  // What couldn't be installed is tried again after an hour.
  const half = tree({ "pyproject.toml": project, "requirements.txt": "a\n", ".venv/.maison-partial": "x" });
  const plan = () => planSteps(job({ type: "python" }), half, half, half, { tools: { ensurepip: "24.0" } });
  const [first] = plan();
  fs.writeFileSync(path.join(half, ".venv/.maison-env"), first.marker.value);
  assert.deepEqual(plan().map((s) => [s.name, !!s.skip]), [["environment", true], ["test", false]]);
  fs.utimesSync(path.join(half, ".venv/.maison-partial"), 1, 1);
  const steps = plan();
  assert.deepEqual(steps.map((s) => [s.name, !!s.skip]), [["environment", true], ["environment-again", false], ["test", false]]);
  assert.ok(/ -e \. /.test(steps[1].cmd) && !/venv --clear|requirements/.test(steps[1].cmd), steps[1].cmd);
  assert.match(env({ "pyproject.toml": project }), / && \([^()]* -q -e \. \|\| \(/);

  // Rust: cargo-nextest when installed. CMake: Ninja when installed; configure, build, CTest with a JUnit report.
  const r = tree({ "Cargo.toml": "" });
  assert.equal(planSteps(job({ type: "rust" }), r, r, r).at(-1).cmd, "cargo test --no-fail-fast");
  assert.equal(planSteps(job({ type: "rust" }), r, r, r, { tools: { nextest: "0.9.0" } }).at(-1).cmd.replace(/^.*[\\/]/, ""), "nextest.mjs", "and then the documentation tests");
  // Bun: "bun test" is Bun's own test runner; the project's script may do more.
  const bun = tree({ "bun.lock": "", "package.json": JSON.stringify({ scripts: { test: "tsc && bun test" } }) });
  assert.equal(planSteps(job({ type: "node" }), bun, bun, bun).at(-1).cmd, "bun run test");
  fs.writeFileSync(path.join(bun, "package.json"), "{}");
  assert.equal(planSteps(job({ type: "node" }), bun, bun, bun).at(-1).cmd, "bun test");
  const c = tree({ "CMakeLists.txt": "" });
  const cs = planSteps(job({ type: "cmake" }), c, path.join(c, "res"), c, { tools: { ninja: "1.12", ctest: "3.30" } });
  assert.deepEqual(cs.map((s) => s.name), ["configure", "build", "test"]);
  assert.match(cs[0].cmd, /-G Ninja/);
  assert.match(cs[2].cmd, /--output-junit .*ctest\.xml$/);
  assert.match(cs[1].cmd, / --config Debug$/, "Visual Studio and Xcode take it here");
  assert.match(cs[2].cmd, / -C Debug /);
});

test("a build job for a toolchain no worker has is refused naming it; an action a worker lacks names what it needs", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "only-node", {
    info: {
      capabilities: [
        { type: "node", versions: ["22.0.0"], actions: ["install", "build", "test", "lint", "run"], tools: {} },
        { type: "python", versions: ["3.12.0"], actions: ["run"], tools: {} },
        { type: "shell", versions: ["sh"], actions: ["run"], tools: {} },
      ],
    },
  });
  await w.connect();
  try {
    const why = (type, action) => co.c.explainQueued(co.c.getJob(co.c.submitJob({ repoName: "t", source: { kind: "git", url: "x", ref: "main" }, type, action, args: [] }).id));
    assert.match(why("rust", "test"), /^no registered worker satisfies .*: no worker has the rust toolchain \(the pool has node, python, shell\)/);
    assert.match(why("python", "test"), /no worker can python\/test \(python can run; test needs pytest or uv or poetry or ensurepip\)/);
    assert.match(why("evil", "build"), /^no toolchain adapter named evil \(known: cmake, dotnet, go, godot, java, node, python, rust, shell, swift\)$/, "a type nothing defines is named as such");
    // Through the API: refused at submit, no job made.
    const before = co.c.listJobs(100).length;
    const r = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ gitUrl: "https://example.invalid/x.git", ref: "main", type: "evil", action: "build" }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /^no toolchain adapter named evil \(known: /);
    assert.equal(co.c.listJobs(100).length, before);
  } finally {
    w.ws?.close();
    await co.close();
  }
});

test("found live: report folders the step itself creates are read (Gradle's first run); cache paths inside values; Swift Testing's plugin loaded explicitly", async () => {
  const { runSteps } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/runner.js")).href);
  const dir = tree({ "settings.gradle.kts": "" });
  const src = path.join(OUT, "surefire-junit.xml").replace(/\\/g, "/");
  const write = `node -e "require('fs').mkdirSync('build/test-results/test',{recursive:true});require('fs').copyFileSync('${src}','build/test-results/test/TEST-calc.xml')"`;
  const job = { jobId: "j-1", repoName: "r", type: "java", action: "test", args: [], env: {}, timeoutSec: 60 };
  const h = runSteps({ job, steps: [{ name: "test", cmd: `${write} && exit 1` }], cwd: dir, env: process.env, resultsDir: tmpDir("bm-res-"), results: ["junit"], reportDirs: () => reportDirs(builtinAdapters().get("java"), dir), emit: () => {} });
  const r = await h.done;
  assert.equal(r.summary.tests?.failed, 1, "the report written by the step was read");
  assert.equal(r.summary.failures[0].location, "CalcTest.java:15");
  // The same workspace later: what an earlier run left there says nothing about this one.
  await new Promise((r) => setTimeout(r, 300));
  const later = await runSteps({ job: { ...job, action: "build" }, steps: [{ name: "build", cmd: "node -v" }], cwd: dir, env: process.env, resultsDir: tmpDir("bm-res-"), results: ["junit"], reportDirs: () => reportDirs(builtinAdapters().get("java"), dir), emit: () => {} }).done;
  assert.deepEqual([later.status, later.summary.tests], ["passed", undefined]);
  const upToDate = await runSteps({ job, steps: [{ name: "test", cmd: `node -e "console.log(String.fromCharCode(62)+' Task :test UP-TO-DATE')"` }], cwd: dir, env: process.env, resultsDir: tmpDir("bm-res-"), results: ["junit"], reportDirs: () => reportDirs(builtinAdapters().get("java"), dir), emit: () => {} }).done;
  assert.equal(upToDate.summary.tests?.total, r.summary.tests.total, "Gradle needn't run them again: its earlier reports hold");
  const says = (l) => runSteps({ job, steps: [{ name: "test", cmd: `node -e "console.log(String.fromCharCode(62)+' Task ${l} UP-TO-DATE')"` }], cwd: dir, env: process.env, resultsDir: tmpDir("bm-res-"), results: ["junit"], reportDirs: () => reportDirs(builtinAdapters().get("java"), dir), emit: () => {} }).done;
  for (const l of [":compileTestJava", ":other:test"]) assert.equal((await says(l)).summary.tests, undefined, `${l} says nothing of this module's old reports`);

  const cache = path.join(tmpDir("bm-cache-"), "c");
  const e = jobEnv(cache, { ...job, type: "shell" });
  assert.equal(e.MAVEN_OPTS, `-Dmaven.repo.local=${path.join(cache, "m2", "repository")}`, "only the {cache} path is a path");
  assert.equal(e.GRADLE_USER_HOME, path.join(cache, "gradle"));

  const sw = tree({ "Package.swift": "" });
  const s = planSteps({ ...job, type: "swift" }, sw, path.join(sw, "res"), sw).at(-1).cmd;
  assert.match(s, /^swift test (-Xswiftc -load-plugin-library -Xswiftc \S*TestingMacros\S* )?--xunit-output /, "the toolchain's Swift Testing plugin, when it has one, is loaded explicitly");
});

test("go subtests: the failing subtest with its own file:line and message; parents failing only through it don't count", async () => {
  const { summarize } = await import(pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href);
  const read = (f) => fs.readFileSync(path.join(OUT, f), "utf8").split("\n");
  const want = [
    { name: "TestUpper/b", message: 'Upper("b") = "b", want "B"', location: "rev_test.go:9" },
    { name: "TestNested/outer/inner", message: "deep failure 7", location: "rev_test.go:18" },
  ];
  const v = summarize({ type: "go", action: "test", lines: read("go-subtests-v.txt"), steps: [], ok: false });
  assert.deepEqual(v.tests, { passed: 4, failed: 2, skipped: 0, total: 6 });
  assert.deepEqual(v.failures.map(({ id, ...f }) => f), want);
  assert.equal(v.failures[0].id, "example.com/gostr\tTestUpper/b", "with its package");
  const plain = summarize({ type: "go", action: "test", lines: read("go-subtests.txt"), steps: [], ok: false });
  assert.deepEqual(plain.failures.map(({ id, ...f }) => f), want, "without -v: messages indented under their --- FAIL line");
  assert.equal(plain.tests.failed, 2);
});

test("go: two packages with a test of the same name are two tests, and the failing one is never lost", () => {
  const pass = (pkg) => ["=== RUN   TestNew", "--- PASS: TestNew (0.00s)", "PASS", `ok  \t${pkg}\t0.01s`];
  const fail = (pkg, f) => ["=== RUN   TestNew", `    ${f}: bad`, "--- FAIL: TestNew (0.00s)", "FAIL", `FAIL\t${pkg}\t0.01s`];
  const both = verdict({ lines: [...pass("ex/a"), ...fail("ex/b", "b_test.go:5")] });
  assert.deepEqual([both.tests.passed, both.tests.failed, both.tests.total], [1, 1, 2]);
  assert.deepEqual(both.failures.map((f) => [f.name, f.location]), [["TestNew", "b_test.go:5"]]);
  const two = verdict({ lines: [...fail("ex/b", "b_test.go:5"), ...fail("ex/c", "c_test.go:9")] });
  assert.equal(two.tests.failed, 2);
  assert.deepEqual(two.failures.map((f) => [f.name, f.location]), [["TestNew", "b_test.go:5"], ["TestNew (ex/c)", "c_test.go:9"]]);
});

const job = (o) => ({ jobId: "j-1", repoName: "r", action: "test", args: [], env: {}, timeoutSec: 60, ...o });

test("arguments that choose test files refuse the split: each piece would run them again", () => {
  const dir = tree({ "tests/test_a.py": "", "pytest.ini": "" });
  const plan = (...args) => planSteps({ ...job({ type: "python", action: "test" }), args, shard: { index: 0, count: 2, items: ["tests/test_a.py"], tests: true } }, dir, dir, dir, { tools: { pytest: "9" } });
  assert.throws(() => plan("-x", "--", "tests/test_a.py::test_x"), /the job's argument tests\/test_a\.py::test_x already chooses which tests run; run them whole/);
  assert.match(plan("-c", "pytest.ini", "-m", "slow").at(-1).cmd, /-c pytest\.ini -m slow$/);
});

test("Node packages: a workspace package's own package.json counts; what runs when the install is skipped is what the install would run", () => {
  const plan = (files, change = {}) => {
    const repo = makeRepo(files);
    const steps = () => planSteps(job({ type: "node", action: "test" }), repo.dir, repo.dir, repo.dir, { tools: {} });
    const marker = steps().find((s) => s.marker).marker;
    fs.mkdirSync(path.dirname(marker.file), { recursive: true });
    fs.writeFileSync(marker.file, marker.value);
    for (const [f, text] of Object.entries(change)) fs.writeFileSync(path.join(repo.dir, f), text);
    const now = steps();
    rmQuiet(repo.dir);
    return [!!now.find((s) => s.marker).skip, now.find((s) => s.name === "install-scripts")?.cmd ?? ""];
  };
  const root = JSON.stringify({ workspaces: ["packages/*"], scripts: { test: "x", postinstall: "y", prepare: "z" }, devDependencies: { a: "1" } });
  const npm = { "package.json": root, "package-lock.json": "{}", "packages/a/package.json": '{"dependencies":{"x":"1"}}' };
  assert.equal(plan(npm)[0], true);
  assert.equal(plan(npm, { "packages/a/package.json": "{}" })[0], false);
  assert.match(plan({ "package.json": root, "pnpm-lock.yaml": "", "pnpm-workspace.yaml": "packages: [packages/*]" })[1], /pnpm -r --include-workspace-root run --if-present postinstall/);
  assert.equal(plan({ "package.json": root, "yarn.lock": "", ".yarnrc.yml": "" })[1], "yarn run postinstall");
});
