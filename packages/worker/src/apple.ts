// Maison's Apple app builder: ships with the worker and runs with its runtime (a tool's find.maison). On a Mac
// with the Command Line Tools it builds a Swift package's executable as a macOS .app (arm64, x86_64 or universal),
// signs it (ad-hoc, or with a Developer ID from the login keychain), checks the signature, and puts it in a .dmg
// that is mounted read-only and checked. Full Xcode is not needed (no xcodebuild).
//   apple --version                 Swift's version, once swift, codesign and lipo are there (macOS only)
//   apple --self-test DIR CAP       CAP: arm64 | x86_64 | universal (build, bundle, sign and check a tiny app),
//                                   dmg (put one in a disk image and check it), developer-id (an identity to sign with)
//   apple build --arch A --package DIR [--product P] [--name N] [--bundle-id ID] [--version V]
//               [--sign adhoc|developer-id] [--identity NAME] [--dmg] --out DIR
// The tools: swift, codesign, lipo, diskutil image (hdiutil where it is missing), security from PATH; $MAISON_APPLE_TOOLS names a folder of stand-ins
// (NAME.mjs, run with this runtime) for tests on any OS.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const say = (s: string) => process.stdout.write(s + "\n");
const fake = () => process.env.MAISON_APPLE_TOOLS;
type Out = { code: number; out: string };

function cmd(name: string, args: string[]): [string, string[]] {
  const f = fake();
  return f ? [process.execPath, [path.join(f, `${name}.mjs`), ...args]] : [name, args];
}

/** A tool, its output kept (stdout and stderr together). */
function tool(name: string, args: string[], cwd?: string): Out {
  const [c, a] = cmd(name, args);
  const r = spawnSync(c, a, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });
  if (r.error) return { code: 127, out: (r.error as NodeJS.ErrnoException).code === "ENOENT" ? `${name} not found` : r.error.message };
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

/** A tool with its output passed on as it comes (a build), the last of it kept for a failure's reason. */
function live(name: string, args: string[], cwd?: string): Promise<Out> {
  const [c, a] = cmd(name, args);
  return new Promise((resolve) => {
    let tail = "";
    const p = spawn(c, a, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const add = (d: Buffer, to: NodeJS.WriteStream) => {
      to.write(d);
      tail = (tail + d.toString()).slice(-6000);
    };
    p.stdout.on("data", (d) => add(d, process.stdout));
    p.stderr.on("data", (d) => add(d, process.stderr));
    p.on("error", (e) => resolve({ code: 127, out: e.message }));
    p.on("close", (code) => resolve({ code: code ?? 1, out: tail.trim() }));
  });
}

/** A failure's reason: the first compiler error with its file:line, else the last error line, else the last line. */
export function reason(out: string): string {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // Swift's summary lines ("error: Build failed", "... failed with a nonzero exit code") say nothing: the compiler's or
  // the linker's own error does.
  const vague = /Build failed|nonzero exit code|Command line:|linker command failed/i;
  const pick =
    lines.find((l) => /^\S+:\d+:\d+: error: /.test(l)) ??
    lines.find((l) => /symbol\(s\) not found/.test(l)) ??
    lines.find((l) => /(^|: )ld: (?!warning)/.test(l)) ??
    [...lines].reverse().find((l) => /error|failed|not found|invalid|could not/i.test(l) && !vague.test(l)) ??
    [...lines].reverse().find((l) => /error|failed/i.test(l)) ??
    lines[lines.length - 1] ??
    "no output";
  // The Command Line Tools for a recent macOS may have no x86_64 slice of Swift's libraries.
  const slice = /libswift\w*\.a': fat file missing arch '(\w+)'/.exec(out);
  return (pick.replace(/^.*?: (ld: |clang: )/, "$1") + (slice ? ` (these Command Line Tools have no ${slice[1]} Swift libraries)` : "")).slice(0, 300);
}

/**
 * Disk images: diskutil image where the OS has it (macOS 27 deprecates hdiutil create, attach and detach), hdiutil
 * where it doesn't, so the checks keep working when Apple removes either.
 */
let hasDiskutilImage: boolean | undefined;
function diskutilImage(): boolean {
  if (hasDiskutilImage === undefined) {
    const r = tool("diskutil", ["image", "--help"]);
    hasDiskutilImage = r.code === 0 && /SUBCOMMANDS/.test(r.out) && /\battach\b/.test(r.out);
  }
  return hasDiskutilImage;
}
const dmgCreate = (vol: string, src: string, dmg: string): [string, Out] =>
  diskutilImage()
    ? ["diskutil image create", tool("diskutil", ["image", "create", "from", "--format", "UDZO", "--volumeName", vol, src, dmg])]
    : ["hdiutil create", tool("hdiutil", ["create", "-volname", vol, "-srcfolder", src, "-ov", "-format", "UDZO", dmg])];
const dmgAttach = (dmg: string, mnt: string): [string, Out] =>
  diskutilImage()
    ? ["diskutil image attach", tool("diskutil", ["image", "attach", "--readOnly", "--nobrowse", "--mountPoint", mnt, dmg])]
    : ["hdiutil attach", tool("hdiutil", ["attach", dmg, "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mnt])];
const dmgDetach = (mnt: string): Out => (diskutilImage() ? tool("diskutil", ["eject", mnt]) : tool("hdiutil", ["detach", mnt, "-force"]));

const fail = (what: string, r: Out) => new Error(`${what} failed${r.code === 127 ? "" : ` (exit ${r.code})`}: ${reason(r.out)}`);

export const ARCHS: Record<string, string[]> = { arm64: ["arm64"], x86_64: ["x86_64"], universal: ["arm64", "x86_64"] };

type Built = { app: string; archs: string[]; signature: string; dmg?: string; dmgBytes?: number };

function plist(o: Record<string, string | boolean>): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = Object.entries(o)
    .map(([k, v]) => `\t<key>${esc(k)}</key>\n\t${typeof v === "boolean" ? (v ? "<true/>" : "<false/>") : `<string>${esc(v)}</string>`}`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`;
}

/** The package's executable products (swift package describe). */
function products(pkg: string): string[] {
  const r = tool("swift", ["package", "describe", "--type", "json"], pkg);
  if (r.code) throw fail("swift package describe", r);
  const j = JSON.parse(r.out.slice(r.out.indexOf("{")));
  return (j.products ?? []).filter((p: any) => p.type && "executable" in p.type).map((p: any) => p.name);
}

/** The Developer ID Application identities in the keychain, by name. */
export function developerIds(): string[] {
  const r = tool("security", ["find-identity", "-v", "-p", "codesigning"]);
  return [...r.out.matchAll(/^\s*\d+\)\s+[0-9A-F]{40}\s+"(Developer ID Application: [^"]+)"/gm)].map((m) => m[1]);
}

export async function build(o: { arch: string; pkg: string; product?: string; name?: string; bundleId?: string; version?: string; sign?: string; identity?: string; dmg?: boolean; out: string; tmp: string; quiet?: boolean }): Promise<Built> {
  const archs = ARCHS[o.arch];
  if (!archs) throw new Error(`unknown architecture ${o.arch} (arm64, x86_64 or universal)`);
  const pkg = path.resolve(o.pkg);
  if (!fs.existsSync(path.join(pkg, "Package.swift"))) throw new Error(`no Package.swift in ${o.pkg} (a Swift package is needed: full Xcode projects are not built here)`);
  const all = products(pkg);
  const product = o.product ?? (all.length === 1 ? all[0] : undefined);
  if (!product) throw new Error(all.length ? `the package has several executables (${all.join(", ")}): name one with product` : "the package has no executable product");
  if (!all.includes(product)) throw new Error(`no executable product ${product} in the package (${all.join(", ") || "none"})`);
  const name = o.name ?? product;
  // Each architecture built on its own, then joined (lipo): the Command Line Tools have no XCBuild for one universal build.
  const bins: string[] = [];
  let binDir = "";
  for (const a of archs) {
    const args = ["build", "-c", "release", "--arch", a, "--product", product, "--package-path", pkg, "--scratch-path", path.join(o.tmp, `build-${a}`)];
    const b = o.quiet ? tool("swift", args) : await live("swift", args);
    if (b.code) throw fail(`swift build for ${a}`, b);
    const p = tool("swift", [...args, "--show-bin-path"]);
    if (p.code) throw fail("swift build --show-bin-path", p);
    binDir = p.out.split(/\r?\n/).filter(Boolean).pop()!.trim();
    bins.push(path.join(binDir, product));
  }
  const app = path.join(o.out, `${name}.app`);
  fs.rmSync(app, { recursive: true, force: true });
  fs.mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
  fs.mkdirSync(path.join(app, "Contents", "Resources"), { recursive: true });
  const exe = path.join(app, "Contents", "MacOS", name);
  if (bins.length > 1) {
    const l = tool("lipo", ["-create", ...bins, "-output", exe]);
    if (l.code) throw fail("lipo -create", l);
  } else fs.copyFileSync(bins[0], exe);
  fs.chmodSync(exe, 0o755);
  // The package's resource bundles (SwiftPM's NAME_TARGET.bundle) go in Resources.
  for (const e of fs.readdirSync(binDir, { withFileTypes: true })) if (e.isDirectory() && e.name.endsWith(".bundle")) fs.cpSync(path.join(binDir, e.name), path.join(app, "Contents", "Resources", e.name), { recursive: true });
  fs.writeFileSync(
    path.join(app, "Contents", "Info.plist"),
    plist({
      CFBundleExecutable: name,
      CFBundleIdentifier: o.bundleId ?? `local.maison.${name.replace(/[^A-Za-z0-9.-]/g, "-")}`,
      CFBundleName: name,
      CFBundlePackageType: "APPL",
      CFBundleShortVersionString: o.version ?? "1.0",
      CFBundleVersion: o.version ?? "1.0",
      CFBundleInfoDictionaryVersion: "6.0",
      NSHighResolutionCapable: true,
    }),
  );
  const got = tool("lipo", ["-archs", exe]);
  if (got.code) throw fail("lipo -archs", got);
  const have = got.out.trim().split(/\s+/).sort();
  if (have.join(" ") !== [...archs].sort().join(" ")) throw new Error(`the executable has ${have.join(", ")}, not ${archs.join(", ")}`);

  // Signed: ad-hoc, or with a Developer ID (hardened runtime, as notarization wants).
  let id = "-";
  if (o.sign === "developer-id") {
    const ids = developerIds();
    id = o.identity ? (ids.find((x) => x === o.identity || x.includes(o.identity!)) ?? "") : (ids[0] ?? "");
    if (!id) throw new Error(o.identity ? `no Developer ID Application identity matching ${o.identity} in the keychain` : "no Developer ID Application identity in the keychain");
  }
  const s = tool("codesign", ["--force", "--sign", id, ...(id === "-" ? [] : ["--options", "runtime", "--timestamp"]), app]);
  if (s.code) throw fail("codesign", s);
  const v = tool("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
  if (v.code) throw fail("codesign --verify", v);
  const d = tool("codesign", ["-dv", app]);
  const signature = /Signature=adhoc/.test(d.out) ? "ad-hoc" : (/Authority=(Developer ID Application: [^\n]+)/.exec(d.out)?.[1]?.trim() ?? "signed");
  const built: Built = { app, archs: have, signature };

  if (o.dmg) {
    const stage = path.join(o.tmp, "dmg");
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    fs.cpSync(app, path.join(stage, `${name}.app`), { recursive: true, verbatimSymlinks: true });
    try {
      fs.symlinkSync("/Applications", path.join(stage, "Applications"));
    } catch (e) {
      // Only stand-ins on Windows (no symlinks without privileges) go without the link.
      if (!fake()) throw e;
    }
    const dmg = path.join(o.out, `${name}-${o.version ?? "1.0"}-${o.arch}.dmg`);
    fs.rmSync(dmg, { force: true });
    const [cw, c] = dmgCreate(name, stage, dmg);
    if (c.code) throw fail(cw, c);
    if (id !== "-") {
      const ds = tool("codesign", ["--force", "--sign", id, "--timestamp", dmg]);
      if (ds.code) throw fail("codesign (the disk image)", ds);
    }
    // Checked: the image verifies, and mounted read-only it holds the same signed app.
    // Its checksums (hdiutil verify; where hdiutil is gone, diskutil image info reads the image instead).
    let hv = tool("hdiutil", ["verify", dmg]);
    let vw = "hdiutil verify";
    if (hv.code === 127 && diskutilImage()) [vw, hv] = ["diskutil image info", tool("diskutil", ["image", "info", dmg])];
    if (hv.code) throw fail(vw, hv);
    // Mounted under the system's temporary folder: macOS refuses a mount point on another volume (Permission denied),
    // and the job's own folder may be on one.
    const mnt = fs.mkdtempSync(path.join(os.tmpdir(), "maison-dmg-"));
    const [aw, at] = dmgAttach(dmg, mnt);
    if (at.code) throw fail(aw, at);
    try {
      const inDmg = path.join(mnt, `${name}.app`, "Contents", "MacOS", name);
      if (!fs.existsSync(inDmg)) throw new Error(`the disk image has no ${name}.app`);
      const h = (f: string) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
      if (h(inDmg) !== h(exe)) throw new Error("the app in the disk image differs from the one built");
      const vv = tool("codesign", ["--verify", "--deep", "--strict", path.join(mnt, `${name}.app`)]);
      if (vv.code) throw fail("codesign --verify (in the disk image)", vv);
    } finally {
      dmgDetach(mnt);
      fs.rmSync(mnt, { recursive: true, force: true });
    }
    built.dmg = dmg;
    built.dmgBytes = fs.statSync(dmg).size;
  }
  return built;
}

/** Runs the app's executable (its native slice) and returns what it printed. */
function runApp(exe: string): Out {
  const f = fake();
  const r = f ? spawnSync(process.execPath, [path.join(f, "run.mjs"), exe], { encoding: "utf8" }) : spawnSync(exe, [], { encoding: "utf8", timeout: 30_000 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

const mb = (n: number) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);
const an = (w: string) => (/^[aeiou]/i.test(w) ? `an ${w}` : `a ${w}`);

export async function main(argv: string[]): Promise<number> {
  const arg = (k: string) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
  try {
    if (process.platform !== "darwin" && !fake()) return say("maison-apple: needs macOS"), 1;
    if (argv[0] === "--version") {
      // Without the Command Line Tools, swift and lipo are stand-ins that open a window.
      if (!fake() && spawnSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore" }).status !== 0) return say("maison-apple: swift not found (install the Command Line Tools: xcode-select --install)"), 1;
      for (const t of ["codesign", "lipo"]) {
        const r = tool(t, t === "lipo" ? ["-info", "/dev/null"] : ["--help"]);
        if (r.code === 127) return say(`maison-apple: ${t} not found`), 1;
      }
      const r = tool("swift", ["--version"]);
      const v = /Swift version (\d+\.\d+(?:\.\d+)?)/.exec(r.out)?.[1];
      if (r.code || !v) return say(`maison-apple: ${r.code === 127 ? "swift not found (install the Command Line Tools: xcode-select --install)" : reason(r.out)}`), 1;
      return say(`maison-apple swift ${v}`), 0;
    }
    if (argv[0] === "--self-test") {
      const dir = argv[1] ?? fs.mkdtempSync(path.join(os.tmpdir(), "maison-apple-"));
      const cap = argv[2] ?? "universal";
      if (cap === "developer-id") {
        const ids = developerIds();
        return ids.length ? (say(`apple ok: ${ids.length} Developer ID Application identit${ids.length === 1 ? "y" : "ies"} (${ids[0]})`), 0) : (say("maison-apple: no Developer ID Application identity in the login keychain"), 1);
      }
      fs.rmSync(dir, { recursive: true, force: true });
      const pkg = path.join(dir, "pkg");
      fs.mkdirSync(path.join(pkg, "Sources", "MaisonProbe"), { recursive: true });
      fs.writeFileSync(path.join(pkg, "Package.swift"), '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "MaisonProbe", products: [.executable(name: "MaisonProbe", targets: ["MaisonProbe"])], targets: [.executableTarget(name: "MaisonProbe")])\n');
      fs.writeFileSync(path.join(pkg, "Sources", "MaisonProbe", "main.swift"), '#if arch(arm64)\nprint("maison-apple-probe arm64")\n#elseif arch(x86_64)\nprint("maison-apple-probe x86_64")\n#endif\n');
      // The Mac's own architecture (uname, not this runtime's: node may run under Rosetta).
      const u = tool("uname", ["-m"]);
      const native = /arm64/.test(u.out) ? "arm64" : "x86_64";
      const arch = cap === "dmg" ? native : cap;
      if (!ARCHS[arch]) return say(`maison-apple: unknown capability ${cap}`), 2;
      const b = await build({ arch, pkg, out: path.join(dir, "out"), tmp: path.join(dir, "tmp"), dmg: cap === "dmg", quiet: true });
      // A real run of the slice this machine runs natively.
      let ran = "";
      if (b.archs.includes(native)) {
        const r = runApp(path.join(b.app, "Contents", "MacOS", "MaisonProbe"));
        if (!r.out.includes(`maison-apple-probe ${native}`)) return say(`maison-apple: the app built but did not run here: ${reason(r.out)}`), 1;
        ran = ", ran";
      }
      fs.rmSync(dir, { recursive: true, force: true });
      return say(`apple ok: ${cap === "dmg" ? `a disk image (${mb(b.dmgBytes!)}) with ${an(arch)} app, mounted and checked` : `${an(b.archs.join("+"))} app, signed ${b.signature}${ran}`}`), 0;
    }
    if (argv[0] === "build") {
      const arch = arg("--arch");
      const out = arg("--out");
      if (!arch || !out) return say("usage: apple build --arch A --package DIR [--product P] [--name N] [--bundle-id ID] [--version V] [--sign adhoc|developer-id] [--identity NAME] [--dmg] --out DIR"), 2;
      const dest = path.join(out, arch);
      fs.mkdirSync(dest, { recursive: true });
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "maison-apple-"));
      try {
        const b = await build({ arch, pkg: arg("--package") ?? ".", product: arg("--product"), name: arg("--name"), bundleId: arg("--bundle-id"), version: arg("--version"), sign: arg("--sign"), identity: arg("--identity"), dmg: argv.includes("--dmg"), out: dest, tmp });
        say(`maison-apple: built ${path.basename(b.app)} (${b.archs.join("+")}, signed ${b.signature}${b.dmg ? `; ${path.basename(b.dmg)} ${mb(b.dmgBytes!)}, mounted and checked` : ""})`);
        return 0;
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  } catch (e: any) {
    say(`maison-apple: ${e.message}`);
    return 1;
  }
  say("usage: apple --version | --self-test DIR CAP | build ...");
  return 2;
}

// Run as a program (not when imported by the worker or a test).
if (process.argv[1] && /apple\.(js|mjs|ts)$/.test(process.argv[1])) void main(process.argv.slice(2)).then((c) => (process.exitCode = c));
