// Build toolchains: what a job of a type runs, its environment and the worker's capabilities all come
// from adapter files (plugins/adapters/<name>/adapter.jsonc, and any the owner adds). This file only has the
// generic machinery, plus the project helpers: logic about a project's files that a file can't say well, which only
// adds variables the adapter's commands use.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { emptyStandIn, builtinDefinitionsDir, expand, fill, globPaths, type ToolchainInstall, loadDefinitions, type AdapterDef, type AdapterStep, type Capability, type JobSpec, type ToolInstall, type TplVars, readInside, realInside } from "@maison/shared";

import { realKey } from "./tools.js";

const isWin = process.platform === "win32";

export type Adapters = Map<string, AdapterDef>;

let builtin: Adapters | undefined;
/** The adapters shipped in plugins/adapters (used when the caller has none of its own, e.g. tests). */
export function builtinAdapters(): Adapters {
  return (builtin ??= loadDefinitions([builtinDefinitionsDir()]).adapters);
}

export interface Step {
  name: string;
  cmd: string;
  /** Where to run it, when not the job's folder (e.g. install at the lockfile's folder). */
  cwd?: string;
  /** Folders searched for programs before PATH. */
  path?: string[];
  /** Not run, with this reason (e.g. dependencies unchanged since the last install in this workspace). */
  skip?: string;
  /** Written after the step succeeds (removed before it runs): lets a later job skip it. */
  marker?: { file: string; value: string };
  /** Exit codes besides 0 that mean it went well. */
  okExit?: number[];
  /** The same, but only if at least one test passed and none failed. */
  okExitWithTests?: number[];
  /** One value of a sweep piece: a failure is recorded and the next value still runs. */
  each?: string;
  /** A test split's list step: lines matching this regex name the units. */
  list?: string;
  /** A test split's piece: lines matching this regex give one test's time (groups dur, unit). */
  times?: string;
  /** The units of a split's piece that must show in the report: listed from tests' names, so each has one. */
  expected?: string[];
}

/** Text for inside double quotes on Windows. A program reads \\" as a quote in the text, so a backslash before one is doubled. */
export const winText = (a: string, atEnd: boolean) => (atEnd ? a.replace(/\\+$/, "$&$&") : a).replace(/(\\*)"/g, '$1$1""');

/** Quote one argument for the platform shell. */
export function q(a: string): string {
  // A bare backslash is an ordinary character only for cmd; sh drops it.
  if ((isWin ? /^[\w@%+=:,./\\-]+$/ : /^[\w@%+=:,./-]+$/).test(a)) return a;
  return isWin ? `"${winText(a, true)}"` : `'${a.replace(/'/g, `'\\''`)}'`;
}

// ---------------- project helpers ----------------

/** The nearest folder from `dir` up to `root` (inclusive) that has one of `names`. */
export function findUp(dir: string, root: string, names: string[]): string | undefined {
  let d = path.resolve(dir);
  const top = path.resolve(root);
  for (;;) {
    if (names.some((n) => fs.existsSync(path.join(d, n)))) return d;
    if (d === top || !d.startsWith(top)) return undefined;
    const up = path.dirname(d);
    if (up === d) return undefined;
    d = up;
  }
}

const readPkg = (dir: string, root: string): any => {
  try {
    return JSON.parse(readInside(root, path.join(dir, "package.json")).toString("utf8"));
  } catch {
    return undefined;
  }
};

const LOCKFILES: [string, string, string][] = [
  ["pnpm-lock.yaml", "pnpm", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn", "yarn install --frozen-lockfile"],
  ["bun.lockb", "bun", "bun install --frozen-lockfile"],
  ["bun.lock", "bun", "bun install --frozen-lockfile"],
  ["package-lock.json", "npm", "npm ci --no-audit --no-fund"],
  ["npm-shrinkwrap.json", "npm", "npm ci --no-audit --no-fund"],
];

/**
 * Package manager, install command and where to install: the nearest lockfile from the job's folder up to
 * the repository root, else a `packageManager` field, else npm in the job's folder.
 */
export function nodeInstall(dir: string, root: string): { pm: string; install: string; installDir: string; lockfile?: string } {
  const lockDir = findUp(dir, root, LOCKFILES.map((l) => l[0]));
  if (lockDir) {
    const [file, pm, install] = LOCKFILES.find((l) => fs.existsSync(path.join(lockDir, l[0])))!;
    return { pm, install, installDir: lockDir, lockfile: path.join(lockDir, file) };
  }
  const top = path.resolve(root);
  for (let d = path.resolve(dir); d.startsWith(top); d = path.dirname(d)) {
    const pm = String(readPkg(d, root)?.packageManager ?? "").split("@")[0];
    if (pm === "pnpm" || pm === "yarn" || pm === "bun") return { pm, install: `${pm} install`, installDir: d };
    if (pm === "npm") return { pm, install: "npm install --no-audit --no-fund", installDir: d };
    if (d === top || path.dirname(d) === d) break;
  }
  return { pm: "npm", install: "npm install --no-audit --no-fund", installDir: dir };
}

export const INSTALL_MARKER = ".maison-install";

/** What `program flag` says now (its version): the project's own, which may have changed since the last job. */
const says = (program: string, flag: string) => spawnSync(program, [flag], { encoding: "utf8", timeout: 10_000, windowsHide: true }).stdout ?? "";

/** Files besides the lockfile and package.json that decide what an install puts into node_modules. */
const INSTALL_FILES = [".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", "pnpm-workspace.yaml", "bunfig.toml"];

/** What an install depends on: if it is unchanged, node_modules from the last install is still right. */
function installKey(install: string, installDir: string, dir: string, root: string, lockfile?: string): string {
  const h = crypto.createHash("sha256").update(`${install}\n${says("node", "-v")}\n`);
  // An add-on in C++ is built by the install, from any of the project's files: never skipped.
  if (fs.existsSync(path.join(installDir, "binding.gyp"))) h.update(crypto.randomUUID());
  const patches = ["patches", ".yarn/patches"].flatMap((d) => {
    try {
      return fs.readdirSync(path.join(installDir, d), { recursive: true }).map((f) => path.join(installDir, d, String(f))).sort();
    } catch {
      return [];
    }
  });
  // Every package.json of the repository from here on, for a workspace's packages.
  const pkgs = (spawnSync("git", ["-C", installDir, "ls-files", "-z", "--", ":(glob)**/package.json"], { encoding: "utf8", timeout: 10_000, maxBuffer: 16e6, windowsHide: true }).stdout ?? "").split("\0").filter(Boolean).map((f) => path.join(installDir, f));
  for (const f of [lockfile, ...pkgs, path.join(installDir, "package.json"), path.join(dir, "package.json"), ...INSTALL_FILES.map((x) => path.join(installDir, x)), ...patches]) {
    if (!f) continue;
    h.update(`${f === lockfile ? "lock" : path.relative(installDir, f)}\n`);
    try {
      h.update(readInside(root, f));
    } catch {
      h.update("-");
    }
  }
  return h.digest("hex");
}

/**
 * What the package manager runs of the project's own after an install (e.g. "prisma generate"), for a job that skips
 * the install: it can depend on any file. With npm and pnpm, the workspace's other packages too.
 * shortcut: with yarn and bun only the top package's, when a project needs the others'.
 */
function installScripts(pm: string, installDir: string, root: string): string {
  for (const f of [".npmrc", ".yarnrc"]) {
    try {
      if (/^\s*ignore-scripts[\s=]+true/m.test(readInside(root, path.join(installDir, f)).toString("utf8"))) return ""; // the install doesn't either
    } catch {}
  }
  const pkg = readPkg(installDir, root);
  const all = pm === "npm" && pkg?.workspaces ? "npm run --workspaces --include-workspace-root --if-present" : pm === "pnpm" && fs.existsSync(path.join(installDir, "pnpm-workspace.yaml")) ? "pnpm -r --include-workspace-root run --if-present" : undefined;
  const scripts = ["install", "postinstall", "prepare"].filter((s) => (all || pkg?.scripts?.[s]) && !(s === "prepare" && pm === "yarn" && fs.existsSync(path.join(installDir, ".yarnrc.yml")))) /* (Yarn 2 and later never run it) */;
  return scripts.map((s) => `${all ?? `${pm} run`} ${s}`).join(" && ");
}

function hasNodeDeps(dir: string, root: string): boolean {
  const pkg = readPkg(dir, root);
  return !!pkg && (Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }).length > 0 || !!pkg.workspaces);
}

/** global.json from the job's folder up opts in to Microsoft.Testing.Platform. */
function usesMtp(dir: string, root: string): boolean {
  const d = findUp(dir, root, ["global.json"]);
  try {
    return !!d && /Microsoft\.Testing\.Platform/.test(readInside(root, path.join(d, "global.json")).toString("utf8"));
  } catch {
    return false;
  }
}

/**
 * Which option makes the repo's test projects write TRX reports: the TRX extension's, or xUnit's own when there is no
 * other framework, which would refuse it (bounded scan).
 */
function trxOption(root: string): "trxReport" | "xunitReport" | undefined {
  let seen = 0;
  const found = new Set<string>();
  const walk = (d: string, depth: number): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      if (++seen > 5000) return found.add("too many files"), false;
      if (e.isDirectory()) {
        if (depth < 6 && !/^(bin|obj|node_modules|\..*)$/.test(e.name) && walk(path.join(d, e.name), depth + 1)) return true;
      } else if (/\.(csproj|fsproj|vbproj|props|targets)$/i.test(e.name)) {
        try {
          const text = readInside(root, path.join(d, e.name)).toString("utf8");
          if (text.includes("Microsoft.Testing.Extensions.TrxReport")) return true;
          if (/"xunit\.v3\b/i.test(text)) found.add("xunit");
          if (/"(MSTest|NUnit|TUnit)/i.test(text)) found.add("another");
        } catch {}
      }
    }
    return false;
  };
  return walk(root, 0) ? "trxReport" : found.has("xunit") && found.size === 1 ? "xunitReport" : undefined;
}

const SETUP = ["pyproject.toml", "setup.py", "setup.cfg"];
const REQUIREMENTS = ["requirements.txt", "requirements-dev.txt", "requirements-test.txt", "dev-requirements.txt", "test-requirements.txt"];

/**
 * Python: which environment to test in. uv with uv.lock (uv sync), poetry with poetry.lock, else a virtual
 * environment in the project (.venv, kept in a warm workspace) with its requirements files or pyproject installed,
 * else the machine's own Python with pytest. Each needs its tool on this worker (tool.uv, tool.poetry, tool.ensurepip).
 */
function pythonProject(dir: string, root: string, vars: TplVars): TplVars {
  const base = findUp(dir, root, ["uv.lock", "poetry.lock", "pyproject.toml", ...REQUIREMENTS]) ?? dir;
  const has = (f: string) => fs.existsSync(path.join(base, f));
  const py = isWin ? "python" : "python3";
  const reqs = REQUIREMENTS.filter(has);
  let pyproject = "";
  try {
    pyproject = readInside(root, path.join(base, "pyproject.toml")).toString("utf8");
  } catch {}
  // [dependency-groups] is what uv add --dev writes: pip has an option of its own for those.
  const grouped = pyproject.match(/^\[dependency-groups\][\s\S]*?(?=^\[[\w.-]+\]|(?![\s\S]))/m)?.[0] ?? "";
  const named = (text: string) => [...text.matchAll(/^[ \t]*(test|tests|testing|dev)[ \t]*=/gm)].map((m) => m[1]);
  const extras = named(pyproject.replace(grouped, ""));
  const groups = named(grouped);
  const installable = /^\[project\]/m.test(pyproject) || /^\[tool\.poetry\]/m.test(pyproject);
  // What the environment depends on: the Python, these files, and every file that they name (-r, -c, a setup.py that
  // reads one), and so on.
  const key = (names: string[], commands = "") => {
    const h = crypto.createHash("sha256").update(`${commands}${says(py, "--version")}${String(vars["tool.uv"] ?? "")}${String(vars["tool.poetry"] ?? "")}\n`);
    const files = names.map((f) => path.join(base, f));
    for (let i = 0; i < files.length && i < 200; i++) {
      let text = "";
      try {
        text = readInside(root, files[i]).toString("latin1");
      } catch {}
      h.update(`${path.relative(base, files[i])}\n${text}\n`);
      if (/\.(whl|gz|zip)$/.test(files[i])) continue;
      for (const m of text.matchAll(/^[ \t]*(?:(-e|--editable)[ =]*|(?:-r|-c|--requirement|--constraint)[ =]*|(?=\.\.?[\\/]))([^\s;#[]+)|[\w.\\/-]+\.(?:txt|in|toml|whl|gz|zip)\b/gm)) {
        const f = path.resolve(path.dirname(files[i]), m[2] ?? m[0]);
        const st = fs.statSync(f, { throwIfNoEntry: false });
        // A folder installed as a copy is stale after any change in it: always installed again.
        if (st?.isDirectory() && !m[1]) h.update(crypto.randomUUID());
        for (const g of st?.isDirectory() ? SETUP.map((x) => path.join(f, x)) : st ? [f] : []) if (!files.includes(g)) files.push(g);
      }
    }
    return h.digest("hex");
  };
  const at = { projectDir: base };
  const commands = (python: string) => ({ python, pytest: `${python} -m pytest` });
  if (has("uv.lock") && vars["tool.uv"]) return { ...at, uv: true, ...commands("uv run --frozen python") };
  if (has("poetry.lock") && vars["tool.poetry"]) return { ...at, poetry: true, envKey: key(["poetry.lock", "pyproject.toml"]), poetrySync: /^1\./.test(String(vars["tool.poetry"])) ? "poetry install --sync" : "poetry sync", ...commands("poetry run python") };
  if ((reqs.length || installable) && vars["tool.ensurepip"]) {
    const vpy = path.join(base, ".venv", isWin ? "Scripts" : "bin", isWin ? "python.exe" : "python");
    const pip = `${q(vpy)} -m pip install --disable-pip-version-check -q`;
    // The pip that came with the Python first: a newer one refuses some old packages. It can be too old, though: that of
    // macOS's own Python can't install a project with only a pyproject.toml, and groups need one of 2025.
    const install = (what: string) => `(${pip} ${what} || (${pip} --upgrade pip && ${pip} ${what}))`;
    // Its tests may do without: a project of scripts can't be installed.
    const partial = path.join(".venv", ".maison-partial");
    const ifItGoes = (cmd: string, what: string) => `(${cmd} || (echo Maison: ${what} not installed, going on without && echo ${what} not installed > ${q(partial)}))`;
    const project = installable || has("setup.py");
    const withExtras = q(extras.length ? `.[${extras.join(",")}]` : ".");
    const optional = [
      ...(reqs.length && project ? [ifItGoes(install("-e ."), "the project itself is")] : []),
      ...(reqs.length && extras.length ? [ifItGoes(install(`-e ${withExtras}`), `the extras ${extras.join(", ")} are`)] : []),
      ...(groups.length ? [ifItGoes(install(groups.map((g) => `--group ${g}`).join(" ")), `the dependency groups ${groups.join(", ")} are`)] : []),
    ];
    // Tried again after an hour, as it may have been the network. The rest of the environment stays.
    const since = fs.statSync(path.join(base, partial), { throwIfNoEntry: false })?.mtimeMs;
    const again = since && Date.now() - since > 3600_000 && realInside(root, path.join(base, ".venv"));
    if (again) fs.rmSync(path.join(base, partial), { force: true });
    const parts = [
      ...reqs.map((r) => `${pip} -r ${q(r)}`),
      ...(!reqs.length ? [install(`-e ${withExtras}`)] : []),
      ...optional,
      // pytest itself when the project doesn't bring it.
      `(${q(vpy)} -c "import pytest" || ${pip} pytest)`,
    ];
    return { ...at, venv: true, venvPython: vpy, envKey: key([...reqs, ...SETUP], parts.join()), venvCreate: `${py} -m venv --clear .venv`, venvInstall: parts.join(" && "), ...(again ? { venvAgain: optional.join(" && ") } : {}), ...commands(q(vpy)) };
  }
  return { ...at, plain: true, ...commands(py) };
}

/**
 * Java: the build tool, run in the nearest folder with its build file. The nearest wrapper of the repository (gradlew,
 * mvnw; a module's is usually at the top) is preferred; else Gradle or Maven as installed on this worker (tool.gradle,
 * tool.mvn). Adds gradle or maven, and the command for it.
 */
function javaProject(dir: string, root: string, vars: TplVars): TplVars {
  const gradleDir = findUp(dir, root, ["gradlew", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"]);
  const mavenDir = findUp(dir, root, ["mvnw", "pom.xml"]);
  const wrapper = (from: string | undefined, name: string, onWindows: string) => {
    const at = from && findUp(from, root, [name]);
    if (!at) return undefined;
    const up = path.relative(from, at);
    return isWin ? q(path.join(up, onWindows)) : `sh ${q(`${up || "."}/${name}`)}`;
  };
  const gradleCmd = wrapper(gradleDir, "gradlew", "gradlew.bat") ?? (vars["tool.gradle"] ? "gradle" : undefined);
  if (gradleDir && gradleCmd) return { gradle: true, projectDir: gradleDir, gradleCmd };
  const mavenCmd = wrapper(mavenDir, "mvnw", "mvnw.cmd") ?? (vars["tool.mvn"] ? "mvn" : undefined);
  if (mavenDir && mavenCmd) return { maven: true, projectDir: mavenDir, mavenCmd };
  return { projectDir: gradleDir ?? mavenDir ?? dir, none: true };
}

let swiftPlugin: string | null | undefined;
/**
 * Swift: the Swift Testing macro plugin of the toolchain in use (xcrun's on macOS, else the swift on PATH),
 * when it exists. Some toolchains intermittently fail to find it on their own (Command Line Tools 6.4).
 */
function swiftProject(): TplVars {
  if (swiftPlugin === undefined) {
    swiftPlugin = null;
    try {
      const r = process.platform === "darwin" ? emptyStandIn("/usr/bin/xcrun") ? { status: 1, stdout: "" } : spawnSync("xcrun", ["--find", "swift"], { encoding: "utf8", timeout: 10_000 }) : spawnSync(isWin ? "where" : "which", ["swift"], { windowsHide: true, encoding: "utf8", timeout: 10_000 });
      const swift = r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : "";
      if (swift) {
        const lib = path.join(path.dirname(fs.realpathSync(swift)), "..", "lib", "swift", "host", "plugins", "testing", isWin ? "TestingMacros.dll" : process.platform === "darwin" ? "libTestingMacros.dylib" : "libTestingMacros.so");
        if (fs.existsSync(lib)) swiftPlugin = path.normalize(lib);
      }
    } catch {}
  }
  return swiftPlugin ? { testingPlugin: swiftPlugin } : {};
}

/**
 * A test script that runs `node --test FILES...` (after optional `... &&` steps) can be split by file: the
 * files (globs as written), and the script without them, to run a piece's files instead. So can one whose last step
 * is a wrapper that passes its arguments on to `node --test`, when package.json says so:
 * `"maison": { "nodeTestWrapper": "scripts/run-tests.mjs" }` makes `node scripts/run-tests.mjs ARGS` read like
 * `node --test ARGS`.
 */
export function nodeTestSplit(dir: string, root = dir): TplVars {
  const pkg = readPkg(dir, root);
  const script = pkg?.scripts?.test;
  if (typeof script !== "string") return { whyNoList: "no package.json test script" };
  const wrapper = typeof pkg?.maison?.nodeTestWrapper === "string" ? path.posix.normalize(pkg.maison.nodeTestWrapper.replace(/\\/g, "/")).replace(/^\.\//, "") : undefined;
  const parts = script.split("&&").map((x) => x.trim());
  const last = parts.at(-1)!.split(/\s+/);
  const wrapped = !!wrapper && last[0] === "node" && path.posix.normalize((last[1] ?? "").replace(/\\/g, "/")).replace(/^\.\//, "") === wrapper;
  if (last[0] !== "node" || !(wrapped || last.includes("--test")) || /[|;<>`$]/.test(parts.at(-1)!)) {
    return { whyNoList: `the test script isn't node --test FILES${wrapper ? ` or node ${wrapper} FILES` : ' (a wrapper that passes its arguments to node --test can be declared: "maison": { "nodeTestWrapper": "<its path>" } in package.json)'} (it is: ${script.slice(0, 120)})` };
  }
  const head = wrapped ? [last[1]] : [];
  const rest = last.slice(wrapped ? 2 : 1);
  const isFile = (t: string) => !t.startsWith("-") && (/[\/*]/.test(t) || /\.[cm]?[jt]s$/.test(t));
  // (The file after --import is loaded first; it isn't a test.)
  const files = rest.filter((t, i) => isFile(t) && !/^(-r|--(import|require|loader|experimental-loader))$/.test(rest[i - 1] ?? ""));
  if (!files.length) return { whyNoList: `${wrapped ? `node ${wrapper}` : "node --test"} is given no files or globs` };
  // npm test runs these two as well. What comes after all the tests can't come after each piece.
  if (pkg.scripts.posttest) return { whyNoList: "package.json has a posttest script, which runs after all the tests" };
  const before = [...(pkg.scripts.pretest ? [`${nodeInstall(dir, root).pm} run pretest`] : []), ...parts.slice(0, -1)];
  const prefix = before.map((x) => `${x} && `).join("");
  return { nodeTestFiles: files.join(" "), nodeTestPrefix: prefix, nodeTestRun: `${prefix}node ${[...head, ...rest.filter((t) => !files.includes(t))].join(" ")}` };
}

/**
 * Godot: the project (the nearest project.godot), its test framework (GUT or GdUnit4, as addons), and which
 * Godot runs it: a C# project needs the .NET build ({tool.godot.dotnet.path}), any other the preferred install.
 */
function godotProject(dir: string, root: string, vars: TplVars): TplVars {
  const projectDir = findUp(dir, root, ["project.godot"]) ?? dir;
  const has = (f: string) => fs.existsSync(path.join(projectDir, f));
  const csharp = fs.readdirSync(projectDir).some((f) => /\.csproj$/.test(f));
  const exe = csharp ? vars["tool.godot.dotnet.path"] : vars["tool.godot.path"];
  if (!exe) throw new Error(csharp ? "this is a C# Godot project: it needs the .NET build of Godot, which this machine doesn't have" : "no Godot on this machine passed its headless run");
  const gut = has("addons/gut/gut_cmdln.gd");
  const gdunit = has("addons/gdUnit4/bin/GdUnitCmdTool.gd");
  if (vars.action === "test" && !gut && !gdunit) throw new Error(`no test framework in ${projectDir}: add GUT (addons/gut) or GdUnit4 (addons/gdUnit4)`);
  const testDir = has("test") ? "res://test" : has("tests") ? "res://tests" : "res://";
  return { projectDir, godot: String(exe), csharp, gut, gutConfig: has(".gutconfig.json"), gdunit, testDir };
}

/** Variables a project helper adds (adapter "project"), from the project's files (and the tools this worker has). */
const PROJECT: Record<string, (dir: string, root: string, vars: TplVars) => TplVars> = {
  python: pythonProject,
  java: javaProject,
  swift: swiftProject,
  godot: godotProject,
  dotnet: (dir, root, vars) => {
    const mtp = usesMtp(dir, root);
    // (Given twice, the option is refused.)
    const option = mtp && !/--report-(xunit-)?trx\b/.test(String(vars.args)) ? trxOption(root) : undefined;
    return { mtp, ...(option ? { [option]: true } : {}) };
  },
  node: (dir, root) => {
    const { pm, install, installDir, lockfile } = nodeInstall(dir, root);
    const key = installKey(install, installDir, dir, root, lockfile);
    let last = "";
    try {
      last = readInside(root, path.join(installDir, "node_modules", INSTALL_MARKER)).toString("utf8").trim();
    } catch {}
    return {
      pm,
      install,
      installDir,
      installKey: key,
      installScripts: last === key ? installScripts(pm, installDir, root) : "",
      binDir: path.join(dir, "node_modules", ".bin"),
      hasDeps: hasNodeDeps(installDir, root) || hasNodeDeps(dir, root),
      runScript: `${pm} run`,
      testScript: pm === "npm" ? "npm test --" : pm === "bun" && typeof readPkg(dir, root)?.scripts?.test === "string" ? "bun run test" : `${pm} test`, // ("bun test" is Bun's own test runner, not the script)
      ...nodeTestSplit(dir, root),
    };
  },
};

// ---------------- adapters on a tool's installs ----------------

type Install = Pick<ToolInstall, "tool" | "path" | "version" | "preferred" | "caps">;

/** The installs of an adapter's tool that count: its probe for detect.tool.needs passed (preferred first). */
function adapterInstalls(a: AdapterDef, installs: Install[]): Install[] {
  const t = a.detect.tool;
  if (!t) return [];
  return installs.filter((i) => i.tool === t.name && (!t.needs || i.caps[t.needs]?.ok)).sort((x, y) => Number(!!y.preferred) - Number(!!x.preferred));
}

/** Capabilities of the adapters whose toolchain is a tool (detect.tool): one per adapter with an install that counts. */
export function toolAdapterCaps(adapters: Adapters, installs: Install[]): Capability[] {
  return [...adapters.values()].flatMap((a) => {
    const ok = adapterInstalls(a, installs);
    if (!ok.length) return [];
    const actions = Object.entries(a.actions).filter(([, x]) => !x.needs).map(([k]) => k);
    return [{ type: a.name, versions: [...new Set(ok.map((i) => i.version))], actions: [...actions, "run"], tools: {} }];
  });
}

/**
 * The paths a tool adapter's steps run: {tool.NAME.path} (the preferred install that counts) and {tool.NAME.CAP.path}
 * for each capability one of them proved (the first that did), e.g. tool.godot.dotnet.path.
 */
export function toolAdapterVars(a: AdapterDef | undefined, installs: Install[]): TplVars {
  const ok = a ? adapterInstalls(a, installs) : [];
  if (!a?.detect.tool || !ok.length) return {};
  const n = a.detect.tool.name;
  const vars: TplVars = { [`tool.${n}.path`]: ok[0].path };
  for (const i of ok) for (const [cap, r] of Object.entries(i.caps)) if (r.ok && vars[`tool.${n}.${cap}.path`] === undefined) vars[`tool.${n}.${cap}.path`] = i.path;
  return vars;
}

// ---------------- planning ----------------

/** The values {name} stands for; every string also as {name:q}, quoted for the shell. */
function withQuoted(vars: TplVars): TplVars {
  const out: TplVars = { ...vars };
  for (const [k, v] of Object.entries(vars)) if (typeof v === "string") out[`${k}:q`] = q(v);
  return out;
}

const isSet = (v: TplVars[string]) => v !== undefined && v !== false && v !== "" && !(Array.isArray(v) && !v.length);

function applies(s: { if?: string; unless?: string }, vars: TplVars): boolean {
  return (s.if === undefined || isSet(vars[s.if])) && (s.unless === undefined || !isSet(vars[s.unless]));
}

function toStep(s: AdapterStep, vars: TplVars, dir: string, root: string, extra?: string): Step {
  let cmd = expand(s.run, vars).filter((p) => p !== "").join(" ");
  if (extra) cmd = `${cmd} ${extra}`;
  const cwd = s.cwd ? fill(s.cwd, vars) : undefined;
  const step: Step = { name: s.name, cmd, ...(cwd && path.resolve(cwd) !== path.resolve(dir) ? { cwd } : {}), ...(s.okExit ? { okExit: s.okExit } : {}), ...(s.okExitWithTests ? { okExitWithTests: s.okExitWithTests } : {}), ...(s.path ? { path: [...new Set(s.path.map((p) => path.normalize(fill(p, vars))))] } : {}) };
  if (s.skipWhenUnchanged) {
    const marker = { file: path.normalize(fill(s.skipWhenUnchanged.file, vars)), value: fill(s.skipWhenUnchanged.value, vars) };
    let prev: string | undefined;
    try {
      prev = readInside(root, marker.file).toString("utf8").trim();
    } catch {}
    Object.assign(step, { marker }, prev === marker.value ? { skip: s.skipWhenUnchanged.why } : {});
  }
  return step;
}

/**
 * Steps of a job of an adapter's type in `dir` (inside the checkout `root`): its prepare steps, then the action's
 * steps or the job's own command. The job's extra arguments go on the last step.
 */
export function planAdapter(a: AdapterDef, job: Pick<JobSpec, "action" | "args"> & Partial<Pick<JobSpec, "shard" | "only">>, dir: string, root: string, base: TplVars, custom?: string): Step[] {
  const adapterDir = (a as { dir?: string }).dir;
  let timesRe: string | undefined;
  // For a list step: the job's own arguments can bring tests that aren't there without them. Go lists by build tags only.
  const tags = job.args.flatMap((x, i, all) => (/^--?tags=/.test(x) ? [x] : /^--?tags$/.test(x) ? [x, all[i + 1] ?? ""] : []));
  let vars = withQuoted({ ...base, action: job.action, args: job.args.map(q).join(" "), tags: tags.map(q).join(" "), ownNode: process.execPath, ...(adapterDir ? { adapterDir, adapterUrl: pathToFileURL(adapterDir).href } : {}), ...(a.project ? PROJECT[a.project]?.(dir, root, { ...base, action: job.action, args: job.args.join(" ") }) : {}) });
  const s = job.shard;
  if (s && !custom && (s.list || s.tests)) {
    // It would run in every piece, beside the piece's own tests. (After an option it may be that option's value.)
    const chosen = a.shard?.unit === "file" && job.args.find((x, i) => !x.startsWith("-") && !/^-(?!-$)/.test(job.args[i - 1] ?? "") && fs.existsSync(path.join(dir, x.split("::")[0])));
    if (chosen) throw new Error(`can't split this suite: the job's argument ${chosen} already chooses which tests run; run them whole, without --shards`);
    if (!a.shard) throw new Error(`${a.name} can't split its tests (its adapter has no shard section)`);
    if (a.shard.needs && !isSet(vars[`tool.${a.shard.needs}`])) throw new Error(`splitting ${a.name} tests needs ${a.shard.needs}, which this machine doesn't have`);
    if (s.list) {
      // The list job: the prepare steps, then the adapter's list steps (their output names the units).
      if (!a.shard.list) throw new Error(`${a.name} splits its tests by itself (partition); there is nothing to list`);
      const prep = a.prepare.filter((x) => applies(x, vars)).map((x) => toStep(x, vars, dir, root));
      const m = a.shard.list.match;
      const match = typeof m === "string" ? m : m.find((x) => applies(x, vars))?.match;
      if (!match) throw new Error(`${a.name}: no way to read this project's list of tests`);
      const list = a.shard.list.steps.filter((x) => applies(x, vars)).map((x) => ({ ...toStep(x, vars, dir, root), list: match }));
      if (!list.length) throw new Error(`can't list this ${a.name} project's tests to split them (${a.shard.unit}s): ${vars.whyNoList ?? "no list step applies here"}; run them whole`);
      return [...prep, ...list];
    }
    // A piece: its units as {only}, or the runner's own partition as {shard}/{shards}.
    const forms = Array.isArray(a.shard.only) ? a.shard.only : [a.shard.only];
    const form = forms.find((f) => applies(f as { if?: string; unless?: string }, vars));
    if (!a.shard.partition && !form) throw new Error(`${a.name}: no filter form for this project's test runner`);
    const only = a.shard.partition ? "" : (s.items ?? []).map((id) => fill(form!.each, { ...vars, id, "id:q": q(id) })).join(form!.join);
    if (a.shard.times) timesRe = a.shard.times;
    vars = withQuoted({ ...vars, ...(only ? { only } : {}), ...(a.shard.partition ? { shard: String(s.index + 1), shards: String(s.count) } : {}) });
  }
  // Only some test units: as a split's piece, where this project's runner can; otherwise everything.
  const form = !custom && !s && job.only?.length && job.action === "test" && a.shard?.only && (!a.shard.needs || isSet(vars[`tool.${a.shard.needs}`])) && (a.project !== "node" || isSet(vars.nodeTestRun)) ? [a.shard.only].flat().find((f) => applies(f as { if?: string; unless?: string }, vars)) : undefined;
  if (form) vars = withQuoted({ ...vars, only: job.only!.map((id) => fill(form.each, { ...vars, id, "id:q": q(id) })).join(form.join) });
  const extra = job.args.map(q).join(" ");
  const act = custom ? undefined : a.actions[job.action];
  if (!custom && !act) throw new Error(`don't know how to run ${a.name}/${job.action} without a command (${a.name} can ${Object.keys(a.actions).join(", ")}, or run a --command)`);
  const prep = !act || act.prepare ? a.prepare.filter((s) => applies(s, vars)).map((s) => toStep(s, vars, dir, root)) : [];
  if (custom) return [...prep, { name: "command", cmd: extra ? `${custom} ${extra}` : custom }];
  const steps = act!.steps.filter((s) => applies(s, vars));
  if (!steps.length) throw new Error(`${a.name}/${job.action}: nothing to run for this project on this worker (${a.description})`);
  return [...prep, ...steps.map((s, i) => ({ ...toStep(s, vars, dir, root, i === steps.length - 1 ? extra : undefined), ...(timesRe ? { times: timesRe } : {}), ...(timesRe && a.shard?.unit === "class" && i === steps.length - 1 ? { expected: job.shard?.items } : {}) }))];
}

/** An adapter's reportDirs under the job's folder; a "*" segment matches any one folder (e.g. *\/build/test-results). */
export function reportDirs(a: AdapterDef | undefined, cwd: string): string[] {
  const out: string[] = [];
  for (const pattern of a?.reportDirs ?? []) {
    let found = [path.resolve(cwd)];
    for (const seg of pattern.split(/[\\/]/).filter(Boolean)) {
      if (seg !== "*") {
        found = found.map((d) => path.join(d, seg));
        continue;
      }
      found = found.flatMap((d) => {
        try {
          return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => path.join(d, e.name));
        } catch {
          return [];
        }
      });
    }
    out.push(...found.filter((d) => fs.existsSync(d)));
  }
  return [...new Set(out)];
}

/** The cache folder's variables, for steps and env. */
export const cacheVars = (dir: string): TplVars => ({ cache: dir, cacheHasSpace: /\s/.test(dir) });

/** Every adapter's variables for a build job (whatever its type): caches under `cacheDir`, and the job's action. */
export function adapterEnv(adapters: Adapters, cacheDir: string, job: Pick<JobSpec, "action">, vars: TplVars): Record<string, string> {
  const v: TplVars = { ...vars, action: job.action, ...cacheVars(cacheDir) };
  const out: Record<string, string> = {};
  for (const a of adapters.values()) {
    for (const [k, e] of Object.entries(a.env)) {
      const o = typeof e === "string" ? { value: e } : e;
      if (!applies(o, v) || o.notFor?.includes(job.action)) continue;
      // {cache}/a/b is a path: joined with the platform's separators (the rest of the value stays as written,
      // e.g. MAVEN_OPTS "-Dmaven.repo.local={cache}/m2/repository").
      out[k] = fill(o.value.replace(/\{cache\}((?:[\\/][^\s;,"']*)?)/g, (_, rest: string) => path.join(cacheDir, ...rest.split(/[\\/]/).filter(Boolean)).replace(/[{}]/g, (c) => `{${c === "{" ? "lb" : "rb"}}`)), { ...v, lb: "{", rb: "}" });
    }
  }
  return out;
}

// ---------------- detection ----------------

type Sh = (cmd: string, timeoutMs?: number) => Promise<{ code: number; out: string }>;

type Found = { version: string; root?: string };

async function detectOne(d: NonNullable<AdapterDef["detect"]["versions"]>, sh: Sh, run = (isWin && d.windows) || d.run): Promise<Found[]> {
  const r = await sh(run, d.timeoutSec * 1000);
  if (r.code !== 0) return [];
  let re: RegExp;
  try {
    re = new RegExp(d.match, d.all ? "gm" : "m");
  } catch {
    return [];
  }
  const ms = d.all ? [...r.out.matchAll(re)] : [r.out.match(re)].filter((m): m is RegExpMatchArray => !!m);
  return ms.map((m) => ({ version: (m.groups?.version ?? m[1] ?? m[0]).trim(), root: m.groups?.root })).filter((f) => f.version);
}

/** `now` runs a command without a kept answer: an SDK can be added beside another, and the program looks the same. */
export type InstallsConfig = { tools?: Record<string, { path: string }[]>; findTools?: boolean; now?: Sh };

/** Every install of a toolchain, once each: PATH's, worker.json's, then the usual folders', newest first. */
async function findInstalls(a: AdapterDef, onPath: Found[], sh: Sh, o: InstallsConfig): Promise<ToolchainInstall[]> {
  const d = a.detect.installs!;
  const install = (f: Found[]): ToolchainInstall => ({ root: f[0].root ?? "", versions: f.map((x) => x.version) });
  const ask = async (exes: string[]) => (await Promise.all(exes.map((exe) => detectOne(a.detect.versions!, sh, fill(d.run, { exe, "exe:q": q(exe) }))))).filter((f) => f[0]?.root).map(install);
  const own = await ask((o.tools?.[a.name] ?? []).map((t) => t.path).filter((p) => fs.existsSync(p)));
  const usual = o.findTools === false ? [] : await ask(d[isWin ? "windows" : process.platform === "darwin" ? "macos" : "linux"].flatMap((p) => globPaths(p)));
  const newest = (i: ToolchainInstall) => [...i.versions].sort((x, y) => y.localeCompare(x, "en", { numeric: true }))[0];
  usual.sort((x, y) => newest(y).localeCompare(newest(x), "en", { numeric: true }));
  const seen = new Set<string>();
  const all = [...(onPath.length ? [{ ...install(onPath), onPath: true as const }] : []), ...own, ...usual];
  return all.filter((i) => !seen.has(realKey(i.root)) && seen.add(realKey(i.root))).slice(0, 50);
}

/** The worker's capabilities: one per adapter whose toolchain answers, then shell. */
export async function detectAdapters(adapters: Adapters, sh: Sh, o: InstallsConfig = {}): Promise<Capability[]> {
  const caps = await Promise.all(
    [...adapters.values()].map(async (a): Promise<Capability | undefined> => {
      if (!a.detect.versions) return undefined; // a tool's installs (toolAdapterCaps)
      const ask = (a.detect.installs && o.now) || sh;
      const found = await detectOne(a.detect.versions, ask);
      const installs = a.detect.installs && (await findInstalls(a, found, ask, o));
      if (!found.length && !installs?.length) return undefined;
      const versions = found.map((f) => f.version);
      const tools: Record<string, string> = {};
      for (const [k, t] of Object.entries(a.detect.tools)) {
        const v = (await detectOne(t, sh))[0]?.version;
        if (v) tools[k] = v;
      }
      const actions = Object.entries(a.actions).filter(([, x]) => !x.needs || [x.needs].flat().some((n) => tools[n])).map(([k]) => k);
      return { type: a.name, versions: a.detect.versions!.all ? versions : versions.slice(0, 1), ...(installs ? { installs } : {}), actions: [...actions, "run"], tools };
    }),
  );
  return [...caps.filter((c): c is Capability => !!c), { type: "shell", versions: [isWin ? "cmd" : "sh"], actions: ["run"], tools: {} }];
}

/** "5m 46s 014ms", "305ms", "1h 2m": a duration as the test runners print it, in ms. */
export function durationMs(text: string): number {
  let ms = 0;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(ms|h|m|s)\b/g)) ms += Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as Record<string, number>)[m[2]];
  return ms;
}
