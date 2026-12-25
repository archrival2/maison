// A stand-in for `dotnet` with Stryker.NET installed (5g-3 tests): `tool list -g` lists dotnet-stryker, `stryker
// --help` answers, and `stryker -m **/FILE ... -O DIR` writes DIR/reports/mutation-report.json the way Stryker does:
// every line of a mutated file holding "MUT:K" is a killed mutant, "MUT:S" a survived one, "MUT:N" not covered.
import fs from "node:fs";
import path from "node:path";
const a = process.argv.slice(2);
if (a[0] === "tool" && a[1] === "list") {
  console.log("Package Id          Version      Commands\n---------------------------------------\ndotnet-stryker      5.2.0        dotnet-stryker");
  process.exit(0);
}
if (a[0] !== "stryker") process.exit(2);
if (process.env.DOTNET_ROLL_FORWARD !== "Major") {
  console.error("You must install .NET to run this application (DOTNET_ROLL_FORWARD not set by the tool definition)");
  process.exit(1);
}
if (a.includes("--help")) {
  console.log("Stryker: Stryker mutator for .Net");
  process.exit(0);
}
const files = [];
let out;
for (let i = 1; i < a.length; i++) {
  if (a[i] === "-m") files.push(a[++i].replace(/^\*\*\//, ""));
  else if (a[i] === "-O") out = a[++i];
}
if (!out) process.exit(3);
// The repository top: up from the test project's folder to where the files are.
let top = process.cwd();
while (files.length && !fs.existsSync(path.join(top, files[0])) && path.dirname(top) !== top) top = path.dirname(top);
const report = { schemaVersion: "1", thresholds: { high: 80, low: 60 }, files: {} };
const STATUS = { K: "Killed", S: "Survived", N: "NoCoverage" };
for (const f of files) {
  const text = fs.readFileSync(path.join(top, f), "utf8");
  const mutants = [...text.matchAll(/MUT:([KSN])/g)].map((m, i) => ({ id: `${f}#${i}`, mutatorName: "fake", status: STATUS[m[1]] }));
  report.files[path.join(top, f)] = { language: "cs", source: text, mutants: [...mutants, { id: `${f}#ignored`, mutatorName: "fake", status: "Ignored" }] };
}
fs.mkdirSync(path.join(out, "reports"), { recursive: true });
fs.writeFileSync(path.join(out, "reports", "mutation-report.json"), JSON.stringify(report));
console.log(`fake stryker: ${files.length} file(s) mutated`);
