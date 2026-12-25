// A stand-in for a .NET SDK that publishes Native AOT (5h tests). The machine it pretends to be is in host.json next
// to it: { "rid": "osx-arm64", "can": ["osx-arm64", "osx-x64"] } (the targets its toolchain builds). It answers
// --version, --info (the RID line), the dotnet-aot probe's `msbuild .../publish.proj -p:Rid= -p:Out=` (or the older
// `publish .../Probe.csproj -r RID -o OUT`), and
// release-aot's `msbuild release.proj -p:Rid= -p:Out= [-p:Project=] [-p:Tests=]` as release.proj does it: the
// program into Out, and the tests run only where the machine is the target's kind. Every run is counted in runs.log.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const host = JSON.parse(fs.readFileSync(path.join(here, "host.json"), "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(path.join(here, "runs.log"), a.join(" ") + "\n");
const opt = (k) => a.find((x) => x.startsWith(`-p:${k}=`))?.slice(k.length + 4);
if (a[0] === "--version") {
  console.log(host.version ?? "10.0.100");
} else if (a[0] === "--info") {
  console.log(`.NET SDK:\n Version:     ${host.version ?? "10.0.100"}\n\nRuntime Environment:\n OS Name:     fake\n RID:         ${host.rid}\n`);
} else if (a[0] === "publish" || (a[0] === "msbuild" && /publish\.proj$/.test(a[1] ?? ""))) {
  const rid = a[0] === "publish" ? a[a.indexOf("-r") + 1] : opt("Rid");
  const out = a[0] === "publish" ? a[a.indexOf("-o") + 1] : opt("Out");
  if (!host.can.includes(rid)) {
    console.log(`error : Platform linker not found for ${rid}: no cross toolchain`);
    process.exit(1);
  }
  fs.mkdirSync(out, { recursive: true });
  console.log(`  Probe -> ${out}${path.sep}`);
} else if (a[0] === "msbuild") {
  const [rid, out, project, tests] = [opt("Rid"), opt("Out"), opt("Project"), opt("Tests")];
  if (!process.env.DOTNET_ROOT || !fs.existsSync(process.env.DOTNET_ROOT)) {
    console.log("error: DOTNET_ROOT is not the SDK's folder");
    process.exit(1);
  }
  console.log(`maison-release: building ${rid} on a ${host.rid} machine`);
  if (project && !fs.existsSync(project)) {
    console.log(`error MSB1009: Project file does not exist: ${project}`);
    process.exit(1);
  }
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, rid.startsWith("win") ? "Hello.exe" : "Hello"), `program for ${rid}\n`);
  if (tests && rid === host.rid) {
    if (!fs.existsSync(tests)) process.exit(1);
    console.log(`maison-release: ${rid} tests run here\nPassed!  - Failed:     0, Passed:     3`);
  } else if (tests) console.log(`maison-release: ${rid} tests not run (this machine is ${host.rid})`);
} else process.exit(2);
