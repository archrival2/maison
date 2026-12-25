// What each feature promises, as cheap checks: every OS at once, artifacts, needs and pins, plugins (mutation testing,
// Native AOT, screenshots, Godot, macOS apps) and the dashboard. Each is skipped, saying why, when the pool has no
// machine that can run it. Nothing heavy: tiny generated projects.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ROOT, groupIdIn, hasCap, jobIdIn, sha256, takesUnpinned, walk, wid } from "../lib.mjs";
import { dotnetTfm } from "./30-agent-cli.mjs";

/** A plugin command followed to its end, its outputs downloaded into `out` (when given). */
function plugin(ctx, cwd, cmd, args, out) {
  let r = ctx.cli(cwd, cmd, ...args, "--wait", "50", ...(out ? ["--out", out] : []));
  const id = groupIdIn(r.out) ?? jobIdIn(r.out);
  const first = r.out;
  while (r.code === 3 && id) r = ctx.cli(cwd, "job", id, "--wait", "50");
  if (out && id && !walk(out).length) ctx.cli(cwd, "artifacts", id, "-o", out, "--wait", "50");
  return { code: r.code, out: r.out, first, id };
}
const outDir = (ctx, name) => fs.mkdtempSync(path.join(ctx.work, `${name}-`));
/** The machines whose probes proved a tool's capability (cap omitted: any). */
const withCap = (ctx, tool, cap) => ctx.online((w) => hasCap(w, tool, cap));
const nodeTestRepo = (ctx, name) =>
  ctx.makeRepo(name, {
    "package.json": JSON.stringify({ name, private: true, scripts: { test: "node --test" } }),
    "a.test.js": 'require("node:test")("ok", () => console.log("platform", process.platform));\n',
  });

/** What an executable is: "pe x64", "elf arm64", "macho arm64" ... (headers only, no `file` needed). */
export function binaryKind(file) {
  const b = fs.readFileSync(file);
  if (b[0] === 0x4d && b[1] === 0x5a) {
    const pe = b.readUInt32LE(0x3c);
    const m = b.readUInt16LE(pe + 4);
    return `pe ${{ 0x8664: "x64", 0xaa64: "arm64", 0x14c: "x86" }[m] ?? m.toString(16)}`;
  }
  if (b.readUInt32BE(0) === 0x7f454c46) {
    const m = b.readUInt16LE(18);
    return `elf ${{ 0x3e: "x64", 0xb7: "arm64" }[m] ?? m.toString(16)}`;
  }
  if (b.readUInt32LE(0) === 0xfeedfacf) {
    const c = b.readUInt32LE(4);
    return `macho ${{ 0x01000007: "x64", 0x0100000c: "arm64" }[c] ?? c.toString(16)}`;
  }
  if (b.readUInt32BE(0) === 0xcafebabe) return "macho universal";
  return "unknown";
}
const RID_KIND = { win: "pe", linux: "elf", osx: "macho" };
const hostRid = () => `${{ win32: "win", darwin: "osx", linux: "linux" }[process.platform]}-${process.arch}`;

export default [
  {
    id: "all-os",
    title: "maison run --all-os on a tiny project: one verdict per OS the pool has",
    needs: async (ctx) => {
      const oses = new Set((await ctx.online(takesUnpinned)).map((w) => w.facts?.os ?? w.os?.split(" ")[0]));
      return oses.size >= 2 ? undefined : `the pool has ${oses.size} OS (needs 2 or more)`;
    },
    async run(ctx) {
      const oses = [...new Set((await ctx.online(takesUnpinned)).map((w) => w.facts?.os ?? w.os?.split(" ")[0]))].sort();
      const r = await ctx.runToVerdict(nodeTestRepo(ctx, "accept-all-os"), ["--all-os", "--wait", "50"]);
      ctx.check("passed", r.last.code === 0, r.last.out.split("\n")[0]);
      const lines = r.last.out.split("\n").filter((l) => /^\s+\S+\s+(passed|failed)\b/.test(l));
      const got = lines.map((l) => l.trim().split(/\s+/)[0]).sort();
      ctx.check("one line per OS", JSON.stringify(got) === JSON.stringify(oses), `${got.join(", ")} (pool: ${oses.join(", ")})`);
      ctx.check("each names its machine and job", lines.every((l) => / on \S+/.test(l) && jobIdIn(l)));
    },
  },
  {
    id: "artifacts",
    title: "a job's artifacts download with the size and sha256 the job itself reported",
    async run(ctx) {
      const dir = ctx.makeRepo("accept-artifacts", {
        "make.js":
          'const fs = require("fs"), c = require("crypto");\nfs.mkdirSync("out/deep", { recursive: true });\n' +
          'const buf = c.randomBytes(3 * 1024 * 1024 + 17);\nfs.writeFileSync("out/deep/blob.bin", buf);\nfs.writeFileSync("out/note.txt", "acceptance\\n");\n' +
          'for (const f of ["out/deep/blob.bin", "out/note.txt"]) { const d = fs.readFileSync(f); console.log("ARTIFACT", f, d.length, c.createHash("sha256").update(d).digest("hex")); }\n',
      });
      const r = ctx.cli(dir, "run", ".", "--type", "shell", "--action", "run", "--command", "node make.js", "--artifacts", "out/**", "--wait", "50");
      const id = jobIdIn(r.out);
      if (!ctx.check("the job passed", r.code === 0 && id, r.out.split("\n")[0])) return;
      const told = [...ctx.logs(id).matchAll(/ARTIFACT (\S+) (\d+) ([0-9a-f]{64})/g)].map(([, f, n, h]) => ({ f, n: +n, h }));
      const out = outDir(ctx, "artifacts");
      const d = ctx.cli(dir, "artifacts", id, "-o", out, "--wait", "50");
      ctx.check("maison artifacts downloads them", d.code === 0, d.out.split("\n")[0]);
      const rec = await ctx.get(`/api/jobs/${id}/artifacts`);
      for (const t of told) {
        const local = walk(out).find((p) => p.replace(/\\/g, "/").endsWith(t.f.replace(/^out\//, "")));
        const listed = rec.files?.find((x) => x.path.endsWith(t.f.replace(/^out\//, "")));
        ctx.check(`${t.f}: the size the job reported (${t.n})`, local && fs.statSync(local).size === t.n && listed?.size === t.n, `downloaded ${local ? fs.statSync(local).size : "missing"}, listed ${listed?.size}`);
        ctx.check(`${t.f}: the sha256 the job reported`, local && sha256(local) === t.h);
      }
    },
  },
  {
    id: "needs-and-pins",
    title: "an impossible need is refused with the closest machines; an on-request machine runs only pinned work",
    async run(ctx) {
      const dir = nodeTestRepo(ctx, "accept-needs");
      const r = ctx.cli(dir, "run", ".", "--needs", "acceptance-no-such-tool>=99", "--wait", "10");
      ctx.check("an impossible need: exit 2", r.code === 2, `exit ${r.code}`);
      ctx.check("...with a Closest: list", /Closest:/i.test(r.out), r.out.split("\n")[0]);
      ctx.check("...and no job", !jobIdIn(r.out));
      const all = await ctx.online();
      const held = all.filter((w) => w.placement === "on-request");
      if (!held.length) return ctx.skip("an on-request machine is refused unpinned and runs pinned", "no online machine is on request only");
      // A fact only that machine has, so nothing else could take the job.
      const w = held[0];
      const unique = Object.entries(w.facts ?? {}).find(([k, v]) => typeof v === "string" && !/[\s,]/.test(v) && all.every((x) => x === w || x.facts?.[k] !== v) && !/^(cores|memorymb|cpu\.)/.test(k));
      if (!unique) return ctx.skip("an on-request machine is refused unpinned and runs pinned", `${wid(w)} has no fact the other machines lack`);
      const need = `${unique[0]}=${unique[1]}`;
      const a = ctx.cli(dir, "run", ".", "--needs", need, "--wait", "10");
      ctx.check(`unpinned (--needs ${need}): refused, exit 2`, a.code === 2, a.out.split("\n")[0]);
      ctx.check("...saying it takes only pinned jobs", new RegExp(`${wid(w)}.*(on request|pinned|--worker)`, "i").test(a.out), a.out.split("\n").slice(0, 2).join(" | "));
      ctx.cancel(jobIdIn(a.out));
      const b = await ctx.runToVerdict(dir, ["--needs", need, "--worker", wid(w), "--wait", "50"]);
      ctx.check(`pinned (--worker ${wid(w)}): runs and passes`, b.last.code === 0, b.last.out.split("\n")[0]);
    },
  },
  {
    id: "worker-paths",
    title: "worker:PATH outside the worker's shared folders, or with '..', is refused",
    needs: async (ctx) => ((await withCap(ctx, "ffmpeg")).length ? undefined : "no machine has FFmpeg (the check uses maison ffmpeg)"),
    async run(ctx) {
      const w = (await withCap(ctx, "ffmpeg"))[0];
      const dir = nodeTestRepo(ctx, "accept-worker-paths");
      const shared = (w.sharedFolders ?? [])[0];
      const outside = isWinWorker(w) ? "C:/Windows/win.ini" : "/etc/hosts";
      const a = ctx.cli(dir, "ffmpeg", "--worker", wid(w), "--wait", "10", "-i", `worker:${outside}`, "-f", "null", "-");
      ctx.check(`worker:${outside}: refused, exit 2`, a.code === 2 && !jobIdIn(a.out), a.out.split("\n")[0]);
      ctx.check("...naming the shared folders", /shares|sharedFolders/i.test(a.out), a.out.split("\n")[0]);
      const dotdot = `${shared ?? (isWinWorker(w) ? "C:/maison-shared" : "/srv/maison-shared")}/../outside.mkv`;
      const b = ctx.cli(dir, "ffmpeg", "--worker", wid(w), "--wait", "10", "-i", `worker:${dotdot}`, "-f", "null", "-");
      ctx.check(`worker:${dotdot}: refused, exit 2`, b.code === 2 && !jobIdIn(b.out), b.out.split("\n")[0]);
    },
  },
  {
    id: "mutation",
    title: "mutation testing split per file gives the same score as one piece",
    needs: async (ctx) => ((await withCap(ctx, "stryker-net", "runs")).length && (await dotnetTfm(ctx)) ? undefined : "no machine runs Stryker.NET"),
    async run(ctx) {
      const tfm = await dotnetTfm(ctx);
      const dir = ctx.makeRepo("accept-mutation", {
        "src/Lib/Lib.csproj": `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${tfm}</TargetFramework></PropertyGroup></Project>\n`,
        "src/Lib/Price.cs": "namespace Lib;\npublic static class Price { public static int Total(int unit, int n) => n > 10 ? unit * n - 5 : unit * n; }\n",
        "src/Lib/Grade.cs": 'namespace Lib;\npublic static class Grade { public static string Of(int s) => s >= 90 ? "A" : s >= 50 ? "B" : "C"; }\n',
        "src/Lib/Clamp.cs": "namespace Lib;\npublic static class Clamp { public static int To(int v, int lo, int hi) => v < lo ? lo : v > hi ? hi : v; }\n",
        "tests/Lib.Tests/Lib.Tests.csproj": `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${tfm}</TargetFramework><IsPackable>false</IsPackable></PropertyGroup>
<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" /><PackageReference Include="xunit" Version="2.9.2" /><PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" /></ItemGroup>
<ItemGroup><ProjectReference Include="../../src/Lib/Lib.csproj" /></ItemGroup></Project>\n`,
        "tests/Lib.Tests/LibTests.cs":
          "using Xunit;\nusing Lib;\npublic class LibTests {\n" +
          "  [Fact] public void Small_order() => Assert.Equal(30, Price.Total(10, 3));\n" +
          '  [Fact] public void Grade_a() => Assert.Equal("A", Grade.Of(95));\n' +
          '  [Fact] public void Grade_c() => Assert.Equal("C", Grade.Of(10));\n' +
          "  [Fact] public void Clamp_low() => Assert.Equal(0, Clamp.To(-5, 0, 9));\n" +
          "  [Fact] public void Clamp_mid() => Assert.Equal(4, Clamp.To(4, 0, 9));\n}\n",
      });
      const score = (r) => r.out.match(/mutation score: ([\d.]+) %/)?.[1];
      const split = plugin(ctx, path.join(dir, "tests/Lib.Tests"), "mutate", ["--source", "src/Lib", "--chunk", "1"]);
      const one = plugin(ctx, path.join(dir, "tests/Lib.Tests"), "mutate", ["--source", "src/Lib", "--chunk", "100"]);
      ctx.check("per file: a score", !!score(split), split.out.split("\n").slice(0, 2).join(" | "));
      ctx.check("one piece: a score", !!score(one), one.out.split("\n").slice(0, 2).join(" | "));
      ctx.check("the same score both ways", score(split) && score(split) === score(one), `${score(split)} % and ${score(one)} %`);
    },
  },
  {
    id: "release-aot",
    title: "Native AOT for every target the pool can build: the right format and CPU each; this machine's own runs",
    needs: async (ctx) => ((await withCap(ctx, "dotnet-aot")).length ? undefined : "no machine builds .NET Native AOT"),
    async run(ctx) {
      const ws = await withCap(ctx, "dotnet-aot");
      const targets = [...new Set(ws.flatMap((w) => (w.tools ?? []).filter((t) => t.tool === "dotnet-aot").flatMap((t) => Object.entries(t.caps ?? {}).filter(([, c]) => c.ok).map(([k]) => k))))].sort();
      const tfm = await dotnetTfm(ctx);
      const dir = ctx.makeRepo("accept-aot", {
        "AotHello.csproj": `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>${tfm}</TargetFramework><PublishAot>true</PublishAot><InvariantGlobalization>true</InvariantGlobalization><AssemblyName>AotHello</AssemblyName></PropertyGroup></Project>\n`,
        "Program.cs": 'System.Console.WriteLine("maison-aot-ok " + System.Runtime.InteropServices.RuntimeInformation.OSArchitecture);\n',
      });
      const out = outDir(ctx, "release");
      const r = plugin(ctx, dir, "release", ["--targets", targets.join(",")], out);
      ctx.check(`${targets.length} targets built`, r.code === 0, r.out.split("\n")[0]);
      for (const t of targets) {
        const f = walk(path.join(out, t)).find((p) => /AotHello(\.exe)?$/.test(p));
        const [os_, arch] = t.split("-");
        const kind = f ? binaryKind(f) : "missing";
        ctx.check(`${t}: ${RID_KIND[os_]} ${arch}`, kind === `${RID_KIND[os_]} ${arch}`, kind);
        // A release runs on any Mac: it links only the OS's own libraries (not a package manager's), read with otool.
        if (f && os_ === "osx" && process.platform === "darwin") {
          const libs = spawnSync("otool", ["-L", f], { encoding: "utf8" }).stdout?.split("\n").slice(1).map((l) => l.trim().split(" ")[0]).filter(Boolean) ?? [];
          const foreign = libs.filter((l) => !/^(\/usr\/lib\/|\/System\/)/.test(l));
          ctx.check(`${t}: links only the OS's libraries`, libs.length > 0 && !foreign.length, foreign.join(", ") || `${libs.length} system libraries`);
        }
      }
      const mine = walk(path.join(out, hostRid())).find((p) => /AotHello(\.exe)?$/.test(p));
      if (!mine) return ctx.skip("this machine's own binary runs", `no ${hostRid()} target in the pool`);
      if (process.platform !== "win32") fs.chmodSync(mine, 0o755);
      const run = spawnSync(mine, { encoding: "utf8", timeout: 30_000 });
      ctx.check(`this machine's own binary (${hostRid()}) runs`, /maison-aot-ok/.test(run.stdout), (run.stdout || run.stderr || String(run.error)).trim());
    },
  },
  {
    id: "screenshots",
    title: "screenshots: a shapes page matches everywhere; a box painted only on macOS differs by exactly 4.50 %, drawn red there only",
    needs: async (ctx) => ((await withCap(ctx, "browser", "screenshot")).filter(takesUnpinned).length >= 2 ? undefined : "fewer than 2 machines can take screenshots"),
    async run(ctx) {
      const ws = (await withCap(ctx, "browser", "screenshot")).filter(takesUnpinned);
      const mac = ws.filter((w) => (w.facts?.os ?? w.os).startsWith("mac"));
      const other = ws.filter((w) => !(w.facts?.os ?? w.os).startsWith("mac"));
      const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff}div{position:absolute}</style></head><body>${body}</body></html>\n`;
      const shapes = '<div style="left:40px;top:40px;width:200px;height:120px;background:#1f6feb"></div><div style="left:300px;top:100px;width:160px;height:160px;background:#2da44e;border-radius:0"></div><div style="left:520px;top:60px;width:220px;height:60px;background:#111"></div>';
      const dir = ctx.makeRepo("accept-shots", {
        "same/page.html": page(shapes),
        "mac/page.html": page(shapes + '<div id="b" style="left:600px;top:240px;width:120px;height:120px;background:#fff"></div><script>if (/Mac/.test(navigator.platform)) document.getElementById("b").style.background = "#f00";</script>'),
      });
      const machines = ws.map(wid).join(",");
      const a = plugin(ctx, path.join(dir, "same"), "screenshot", ["page.html", "--machines", machines, "--width", "800", "--height", "400"], outDir(ctx, "same"));
      ctx.check(`the shapes page matches on ${ws.length} machines`, a.code === 0 && !/[1-9][\d.]*% differ/.test(a.out), a.out.split("\n")[0]);
      if (!mac.length || !other.length) return ctx.skip("the macOS-only box differs by 4.50 %", "needs a Mac and a machine that isn't one, both with a browser");
      const o2 = outDir(ctx, "mac");
      const b = plugin(ctx, path.join(dir, "mac"), "screenshot", ["page.html", "--machines", `${wid(other[0])},${wid(mac[0])}`, "--baseline", wid(other[0]), "--width", "800", "--height", "400"], o2);
      ctx.check("it fails", b.code === 1, b.out.split("\n")[0]);
      ctx.check(`${wid(mac[0])} differs by exactly 4.50 % (120 x 120 of 800 x 400)`, new RegExp(`page\\.png on ${wid(mac[0])} \\(4\\.50% differ\\)`).test(b.out), (b.out.match(/page\.png on \S+ \([\d.]+% differ\)/) ?? [""])[0]);
      const diff = walk(path.join(o2, "diff")).find((p) => p.endsWith("page.png"));
      if (!ctx.check("the picture of the difference came back", !!diff)) return;
      const { decodePng } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/imgdiff.js")).href);
      const img = decodePng(fs.readFileSync(diff));
      const px = img.rgba;
      let inside = 0, outsideRed = 0;
      for (let y = 0; y < img.height; y++)
        for (let x = 0; x < img.width; x++) {
          const i = (y * img.width + x) * 4;
          const red = px[i] > 200 && px[i + 1] < 60 && px[i + 2] < 60;
          const inBox = x >= 600 && x < 720 && y >= 240 && y < 360;
          if (red && inBox) inside++;
          else if (red) outsideRed++;
        }
      ctx.check("red inside the box", inside > 0, `${inside} red pixels inside`);
      ctx.check("nothing red outside it", outsideRed === 0, `${outsideRed} red pixels outside (${img.width} x ${img.height})`);
    },
  },
  {
    id: "godot",
    title: "Godot: a tiny project exports to every target; this machine's own export runs headless and prints its line",
    needs: async (ctx) => ((await withCap(ctx, "godot")).length ? undefined : "no machine has Godot"),
    async run(ctx) {
      const { makeGodotSample } = await import(pathToFileURL(path.join(ROOT, "test/fixtures/godot-sample/make-sample.mjs")).href);
      const dir = path.join(ctx.work, "accept-godot");
      makeGodotSample(dir);
      for (const g of ["test", "addons"]) fs.rmSync(path.join(dir, g), { recursive: true, force: true });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
      execFileSync("git", ["-c", "user.name=acceptance", "-c", "user.email=acceptance@example.invalid", "add", "-A"], { cwd: dir });
      execFileSync("git", ["-c", "user.name=acceptance", "-c", "user.email=acceptance@example.invalid", "commit", "-qm", "init"], { cwd: dir });
      const out = outDir(ctx, "godot");
      const r = plugin(ctx, dir, "godot-export", [], out);
      const line = r.out.split("\n").find((l) => /exported for/.test(l)) ?? r.out.split("\n")[0];
      ctx.check("exported for every target", r.code === 0 && /exported for (\d+) of \1 targets/.test(line), line);
      const exe = { win32: "windows/maison-sample.exe", linux: "linux/maison-sample.x86_64" }[process.platform];
      if (!exe || process.arch !== "x64" || !fs.existsSync(path.join(out, exe))) return ctx.skip("this machine's own export runs", `no x86_64 ${process.platform} export to run here`);
      if (process.platform !== "win32") fs.chmodSync(path.join(out, exe), 0o755);
      const run = spawnSync(path.join(out, exe), ["--headless"], { encoding: "utf8", timeout: 60_000 });
      ctx.check("it runs headless and prints its line", /maison-sample: 2 \+ 3 = 5/.test(run.stdout), (run.stdout || run.stderr || String(run.error)).trim().slice(-160));
    },
  },
  {
    id: "apple-app",
    title: "macOS app: a Swift package becomes a .dmg that verifies, mounts read-only, passes codesign and runs",
    needs: async (ctx) => ((await withCap(ctx, "apple", "dmg")).length ? undefined : "no Mac builds disk images"),
    async run(ctx) {
      const dir = ctx.makeRepo("accept-swift", {
        "Package.swift": '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "AcceptHello", targets: [.executableTarget(name: "AcceptHello")])\n',
        "Sources/AcceptHello/main.swift": 'print("maison-swift-ok")\n',
      });
      const out = outDir(ctx, "apple");
      const r = plugin(ctx, dir, "apple-app", [], out);
      ctx.check("built", r.code === 0, r.out.split("\n")[0]);
      const dmg = walk(out).find((p) => p.endsWith(".dmg"));
      if (!ctx.check("a .dmg came back", !!dmg)) return;
      // The checks run on a Mac: this one, or one in the pool (the image goes back in a repository of its own).
      const script = `set -e\nhdiutil verify "$1" >/dev/null && echo VERIFY-OK\nm=$(mktemp -d)\nhdiutil attach -readonly -nobrowse -mountpoint "$m" "$1" >/dev/null\nls "$m"\napp=$(ls -d "$m"/*.app)\ncodesign --verify --deep --strict "$app" && echo CODESIGN-OK\n"$app"/Contents/MacOS/* || true\nhdiutil detach "$m" >/dev/null\n`;
      let text;
      if (process.platform === "darwin") {
        fs.writeFileSync(path.join(ctx.work, "check-dmg.sh"), script);
        text = spawnSync("bash", [path.join(ctx.work, "check-dmg.sh"), dmg], { encoding: "utf8" }).stdout;
      } else {
        const back = ctx.makeRepo("accept-dmg-back", { "check-dmg.sh": script, "app.dmg": fs.readFileSync(dmg) });
        const j = ctx.cli(back, "run", ".", "--type", "shell", "--action", "run", "--command", "bash check-dmg.sh app.dmg", "--os", "macos", "--wait", "50");
        text = j.out + ctx.logs(jobIdIn(j.out));
      }
      ctx.check("hdiutil verify", /VERIFY-OK/.test(text));
      ctx.check("the image holds the app and Applications", /\.app\b/.test(text) && /Applications/.test(text));
      ctx.check("codesign --verify --deep --strict", /CODESIGN-OK/.test(text));
      ctx.check("the app runs and prints its line", /maison-swift-ok/.test(text), text.trim().split("\n").slice(-2).join(" | "));
    },
  },
  {
    id: "dashboard-state",
    title: "dashboard: an open panel, focus and a selection survive three polls; the panel is open again after a reload",
    needs: async () => {
      const { findBrowser } = await import(pathToFileURL(path.join(ROOT, "test/browser.mjs")).href);
      return findBrowser() ? undefined : "no Chrome, Edge or Chromium on this machine";
    },
    async run(ctx) {
      const { findBrowser, launchBrowser } = await import(pathToFileURL(path.join(ROOT, "test/browser.mjs")).href);
      const w = (await ctx.online((x) => x.hardware))[0];
      if (!w) return ctx.skip("the dashboard keeps what you opened", "no online worker reports its hardware");
      const id = wid(w);
      // With keys, sign the browser in as this CLI's key (a one-time link).
      const link = ctx.token ? ctx.cli(undefined, "dashboard-link").stdout.split("\n")[0].trim() : undefined;
      // Headless Chrome may not resolve a .local (mDNS) name this machine resolves: it gets the address Node finds.
      const host = new URL(link ?? ctx.url).hostname;
      const hostMap = {};
      if (!/^[\d.]+$|:/.test(host)) hostMap[host] = (await import("node:dns")).promises.lookup(host).then((a) => a.address);
      for (const k of Object.keys(hostMap)) hostMap[k] = await hostMap[k].catch(() => undefined);
      const b = await launchBrowser({ exe: findBrowser(), spkiPin: ctx.pin, hostMap });
      ctx.cleanups.push(() => b.close());
      await b.open(link ?? `${ctx.url}/`);
      // At most 30 s for the worker's row (a certificate the browser refuses, or a sign-in that failed, shows no row).
      const shown = await b.eval(`new Promise((r) => { const end = Date.now() + 30000; const t = setInterval(() => { const ok = !!document.querySelector('[data-key=${JSON.stringify(id)}] details.hw'); if (ok || Date.now() > end) { clearInterval(t); r(ok ? "" : location.href + " | " + document.title + " | " + (document.body?.innerText ?? "").slice(0, 150)); } }, 100); })`);
      if (!ctx.check(`the dashboard shows ${id}'s hardware panel`, !shown, shown)) return;
      await new Promise((r) => setTimeout(r, 4500));
      const selected = await b.eval(`(() => {
        document.querySelector('details.wrow[data-key=${JSON.stringify(id)}] > summary').click();
        const d = document.querySelector('[data-key=${JSON.stringify(id)}] details.hw');
        d.querySelector("summary").click();
        d.querySelector("summary").focus();
        window.__panel = d;
        const dd = document.querySelector("#coord dd");
        const r = document.createRange();
        r.selectNodeContents(dd);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        return (window.__selected = getSelection().toString());
      })()`);
      // Each poll rewrites the "Updated" line (the same words when nothing changed): count the rewrites.
      await b.eval(`(() => { window.__redraws = 0; new MutationObserver(() => window.__redraws++).observe(document.querySelector("#updated"), { childList: true, characterData: true, subtree: true }); })()`);
      await new Promise((r) => setTimeout(r, 6500));
      const after = await b.eval(`({ redraws: window.__redraws, open: document.querySelector('[data-key=${JSON.stringify(id)}] details.hw').open, same: document.querySelector('[data-key=${JSON.stringify(id)}] details.hw') === window.__panel, focus: document.activeElement === window.__panel.querySelector("summary"), sel: getSelection().toString() })`);
      ctx.check("the page redrew meanwhile", after.redraws >= 2, `${after.redraws} redraw(s) in 6.5 s`);
      ctx.check("the panel is still open, the same element", after.open && after.same);
      ctx.check("keyboard focus kept", after.focus);
      ctx.check("the selection kept", selected.length > 0 && after.sel === selected);
      // A reload of the same page (the same origin: what it remembers is kept per origin).
      await b.eval("location.reload()").catch(() => {});
      await new Promise((r) => setTimeout(r, 3000));
      ctx.check("after a reload the panel is open again", await b.eval(`!!document.querySelector('[data-key=${JSON.stringify(id)}] details.hw')?.open`));
    },
  },
];
const isWinWorker = (w) => (w.facts?.os ?? w.os ?? "").startsWith("windows");
void os;
