// The rust adapter's tests with cargo-nextest: nextest, then the documentation tests, which nextest never runs.
// Usage: node nextest.mjs [--partition count:K/N] [the job's own arguments]
import { spawn, spawnSync } from "node:child_process";

const args = process.argv.slice(2);
/** Runs cargo with its output passed on; its exit code and what it wrote to stderr. */
const cargo = (...a) =>
  new Promise((resolve) => {
    const p = spawn("cargo", a, { stdio: ["ignore", "inherit", "pipe"], windowsHide: true });
    let err = "";
    p.stderr.on("data", (d) => {
      process.stderr.write(d);
      err = (err + d).slice(-20_000);
    });
    p.on("error", (e) => (console.error(`cargo: ${e.message}`), resolve({ code: 127, err: "" })));
    p.on("close", (code) => resolve({ code: code ?? 1, err }));
  });

let { code } = await cargo("nextest", "run", "--no-fail-fast", ...args);

// One piece of a split runs the documentation tests.
const part = args[0] === "--partition" ? args[1] : undefined;
const own = part ? args.slice(2) : args;
// What cargo test takes too: which packages and features. Anything else chooses tests, and these weren't chosen.
const BOTH = /^(--(workspace|all|all-features|no-default-features|release|locked|offline|frozen)|--(package|features|exclude|target|manifest-path|target-dir)(=.*)?|-[pF].*)$/;
const VALUE = /^(--(package|features|exclude|target|manifest-path|target-dir)|-[pF])$/;
const known = own.every((a, i) => BOTH.test(a) || (i > 0 && VALUE.test(own[i - 1])));
// No tests to run: the documentation tests may be all there are, and a piece can be empty.
if (code === 4 && (part || known)) code = 0;
if (!known) console.log("documentation tests not run: the arguments choose which tests run");
else if (!part || /^count:1\//.test(part)) {
  const packages = documented();
  const doc = packages ? await cargo("test", "--doc", "--no-fail-fast", ...packages) : { code: 0 };
  // A project without a library has none; a feature can be one of a library that was left out.
  const none = /^error: no library targets found in package/m.test(doc.err) || (packages !== own && /contains? this feature/.test(doc.err));
  if (doc.code && !none) code ||= doc.code;
}
process.exitCode = code;

/** The arguments for cargo test --doc, which runs them for a library with "doctest = false" too: without those. Undefined: none are left. */
function documented() {
  const at = own.findIndex((a) => /^--manifest-path/.test(a));
  const manifest = at < 0 ? [] : own[at].includes("=") ? [own[at]] : own.slice(at, at + 2);
  let meta;
  try {
    meta = JSON.parse(spawnSync("cargo", ["metadata", "--no-deps", "--format-version", "1", ...manifest], { encoding: "utf8", maxBuffer: 256e6, windowsHide: true }).stdout);
  } catch {
    return own;
  }
  const without = (p) => p.targets.some((t) => t.doctest === false && t.kind.some((k) => /lib|proc-macro/.test(k)));
  const off = new Set(meta.packages.filter(without).map((p) => p.name));
  if (!off.size) return own;
  const left = own.flatMap((a, i) => (a === "--exclude" ? [own[i + 1]] : a.startsWith("--exclude=") ? [a.slice(10)] : []));
  if (own.some((a) => /^--(workspace|all)$/.test(a))) return meta.packages.every((p) => off.has(p.name) || left.includes(p.name)) ? undefined : [...own, ...[...off].flatMap((n) => ["--exclude", n])];
  const chosen = own.flatMap((a, i) => (/^(-p|--package)$/.test(a) ? [own[i + 1]] : /^(-p.|--package=)/.test(a) ? [a.replace(/^(-p=?|--package=)/, "")] : []));
  const rest = own.filter((a, i) => !/^(-p|--package(=|$))/.test(a) && !/^(-p|--package)$/.test(own[i - 1] ?? ""));
  const defaults = meta.workspace_default_members ?? meta.workspace_members;
  const names = (chosen.length ? chosen : meta.packages.filter((p) => defaults.includes(p.id)).map((p) => p.name)).filter((n) => !off.has(n));
  return names.length ? [...rest, ...names.flatMap((n) => ["-p", n])] : undefined;
}
