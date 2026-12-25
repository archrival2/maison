import fs from "node:fs";
import path from "node:path";
import { argv, opt, host, log, die } from "./common.mjs";
log("swift");
if (argv[0] === "--version") console.log("swift-driver version: 1.0 Apple Swift version 6.4 (fake)");
else if (argv[0] === "package" && argv[1] === "describe") {
  const src = fs.readFileSync(path.join(process.cwd(), "Package.swift"), "utf8");
  const products = [...src.matchAll(/\.executable\(name:\s*"([^"]+)"/g)].map((m) => ({ name: m[1], type: { executable: null } }));
  console.log(JSON.stringify({ name: "pkg", products }));
} else if (argv[0] === "build") {
  const arch = opt("--arch");
  const product = opt("--product");
  const pkg = opt("--package-path");
  const bin = path.join(opt("--scratch-path"), `${arch}-apple-macosx`, "release");
  if (argv.includes("--show-bin-path")) {
    console.log(bin);
    process.exit(0);
  }
  console.log(`Building for production...\n[1/3] Compiling ${product} main.swift`);
  if (!host.archs.includes(arch)) {
    console.log(`ld: warning: ignoring file '/CLT/usr/lib/swift/macosx/libswiftCompatibility56.a': fat file missing arch '${arch}', file has 'arm64,arm64e'`);
    console.log(`Undefined symbols for architecture ${arch}:\nld: symbol(s) not found for architecture ${arch}\nclang: error: linker command failed with exit code 1 (use -v to see invocation)`);
    die("error: Build failed");
  }
  const main = path.join(pkg, "Sources", product, "main.swift");
  const src = fs.readFileSync(main, "utf8");
  const bad = src.split("\n").findIndex((l) => l.includes("undefinedThing"));
  if (bad >= 0) die(`${main}:${bad + 1}:1: error: cannot find 'undefinedThing' in scope\nerror: Build failed`);
  // What it prints: print("...") lines, the #if arch ones only for this architecture.
  // A line under #if arch(...) is this slice's own: "[arch] text"; run prints the native slice's.
  const says = [...src.matchAll(/print\("([^"]*)"\)/g)].map((m) => m[1]).flatMap((s) => (/^maison-apple-probe /.test(s) ? (s.endsWith(` ${arch}`) ? [`[${arch}] ${s}`] : []) : [s]));
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, product), `FAKE-MACHO arch=${arch}\n${says.join("\n")}\n`);
  const res = path.join(pkg, "Sources", product, "Resources");
  if (fs.existsSync(res)) fs.cpSync(res, path.join(bin, `pkg_${product}.bundle`), { recursive: true });
  console.log("Build complete!");
} else die(`fake swift: ${argv.join(" ")}?`, 2);
