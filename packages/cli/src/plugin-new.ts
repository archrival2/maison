// maison plugin new and maison plugin check: a first plugin that works, and what is wrong with one before it is sent.
// It is read with the loader that the pool uses. Nothing here talks to the pool.
import fs from "node:fs";
import path from "node:path";
import { builtinDefinitionsDir, loadDefinitions, parseDefinition, PLACEHOLDERS, RESERVED_COMMANDS, skippedPath, type Definitions, type PluginDef, type Tpl } from "@maison/shared";
import { MaisonError } from "./core.js";

const MAX_MB = 20;
const MB = 1024 * 1024;
const LANGUAGES: Record<string, string> = { "python-script": "Python", "node-script": "Node", "shell-script": "a shell script" };

/** Maison's own programs and plugins. */
function builtin(): Definitions {
  const dir = builtinDefinitionsDir();
  if (!fs.existsSync(dir)) throw new MaisonError("this copy of Maison is the command alone, without the programs it knows. Run this on a computer that Maison is installed on.");
  return loadDefinitions([dir]);
}

const taken = (name: string, own: Definitions) => own.plugins.has(name) || [...own.plugins.values()].some((r) => r.expose?.command === name);

const RUN_PY = `# What the plugin does with one file. It runs on a machine of the pool, once for each file sent.
# plugin.jsonc says what it is started with: a file, the folder for the results, and the parameters.
import argparse
import hashlib
import os

args = argparse.ArgumentParser()
args.add_argument("file")
args.add_argument("out")
args.add_argument("--hash", default="sha256")
args = args.parse_args()

name = os.path.basename(args.file)
digest = hashlib.new(args.hash)
with open(args.file, "rb") as f:
    for part in iter(lambda: f.read(1 << 20), b""):
        digest.update(part)

# Every file written to the output folder comes back to you.
with open(os.path.join(args.out, name + ".txt"), "w", encoding="utf-8") as f:
    f.write(f"{os.path.getsize(args.file)} bytes, {args.hash} {digest.hexdigest()}\\n")
`;

const pluginText = (name: string) => `// A plugin: a kind of job that Maison can run on any machine of the pool.
// Every field is described in Maison's docs/file-format.md.
{
  "schemaVersion": 1,
  "kind": "plugin",
  "name": "${name}",
  // What it does, for people and for AI apps.
  "description": "Write the size and the checksum of each file.",
  // The command: maison ${name} --files photos/
  "expose": { "command": "${name}", "summary": "The size and checksum of each file" },
  // The program: python-script, node-script or shell-script for a script of your own, or one that
  // Maison knows, such as ffmpeg or blender.
  "tool": "python-script",
  // What a person can choose. This one is --hash on the command line, and {hash} below.
  "params": {
    "hash": {
      "type": "enum",
      "values": ["sha256", "sha1", "md5"],
      "default": "sha256",
      "description": "The kind of checksum"
    }
  },
  // One run for each file, spread across the machines. Any version of Python will do.
  "split": {
    "by": ["files"], "unit": "file", "units": "files",
    "each": true, "inputs": "piece", "sameBuild": false
  },
  // What follows the program: {def} is this folder, {input} the file, {out} the results' folder.
  "command": ["{def}/run.py", "{input}", "{out}", "--hash", "{hash}"],
  // The files that come back.
  "outputs": { "globs": ["**"] }
}
`;

/** Writes a plugin that works into `cwd`/`name`, and returns its folder. */
export function newPlugin(name: string, cwd: string): string {
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(name)) throw new MaisonError(`${name} can't be a plugin's name: use 2 to 32 lower-case letters, digits and "-", starting with a letter`);
  if (RESERVED_COMMANDS.includes(name)) throw new MaisonError(`${name} is a maison command. Choose another name.`);
  if (taken(name, builtin())) throw new MaisonError(`${name} is taken by a plugin that comes with Maison. Choose another name.`);
  const dir = path.join(cwd, name);
  try {
    fs.mkdirSync(dir);
  } catch (e: any) {
    throw new MaisonError(e.code === "EEXIST" ? `${name} exists already. Choose another name, or delete it first.` : `can't create ${dir}: ${e.message}`);
  }
  fs.writeFileSync(path.join(dir, "plugin.jsonc"), pluginText(name));
  fs.writeFileSync(path.join(dir, "run.py"), RUN_PY);
  return dir;
}

/** The names a command uses in braces and in its conditions, and its strings. */
function used(tpl: Tpl[]): { names: Set<string>; strings: string[] } {
  const names = new Set<string>();
  const strings: string[] = [];
  const walk = (list: Tpl[] = []) => {
    for (const t of list) {
      if (typeof t === "string") {
        strings.push(t);
        for (const m of t.matchAll(/\{(\w+)(?::[^}]*)?\}/g)) names.add(m[1]!);
      } else if ("if" in t) names.add(t.if), walk(t.then), walk(t.else);
      else if ("each" in t) names.add(t.each), walk(t.then);
      else for (const part of Object.values(t.split)) walk(part);
    }
  };
  walk(tpl);
  return { names, strings };
}

/** What a plugin's folder does, in a sentence, and what has to be fixed before it can run. */
export function checkPlugin(dir: string): { name?: string; says: string; problems: string[] } {
  const own = builtin();
  const problems: string[] = [];
  const none = () => ({ says: "", problems });
  const file = ["plugin.jsonc", "plugin.json"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  if (!file) return problems.push(`There is no plugin.jsonc in ${dir}.`), none();

  let bytes = 0;
  const walk = (at: string) => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const abs = path.join(at, e.name);
      const rel = path.relative(dir, abs).split(path.sep).join("/");
      if (skippedPath(e.isDirectory() ? `${rel}/x` : rel)) continue;
      if (e.isSymbolicLink()) problems.push(`${rel} is a link, and links aren't sent. Put the file itself there.`);
      else if (e.isDirectory()) walk(abs);
      else if (e.isFile()) {
        bytes += fs.statSync(abs).size;
        if (/\.(sh|bash)$/i.test(rel) && fs.readFileSync(abs).includes("\r\n")) problems.push(`${rel} has Windows line endings. Save it with LF line endings, or it fails on macOS and Linux.`);
        if (abs === file || !/\.jsonc?$/i.test(rel)) continue;
        const kind = parseKind(abs);
        if (kind === "tool") problems.push(`${rel}: A plugin can't bring the description of a program yet.`);
        else if (kind) problems.push(`${rel}: A plugin can't bring ${kind === "plugin" ? "another plugin" : `an ${kind}`}.`);
      }
    }
  };
  walk(dir);
  if (bytes > MAX_MB * MB) problems.push(`The folder has more than ${MAX_MB} MB, the most a plugin can have.`);

  const r = parseDefinition(fs.readFileSync(file, "utf8"), path.basename(file));
  if (r.def?.kind !== "plugin") return problems.unshift(r.problem ?? `${path.basename(file)} doesn't describe a plugin: its "kind" must be "plugin".`), none();
  const d: PluginDef = r.def;
  for (const n of new Set([d.name, d.expose?.command])) if (n && taken(n, own)) problems.push(`The name ${n} is taken by a plugin that comes with Maison.`);
  for (const t of [d.tool, d.split?.length?.tool, d.join?.tool]) if (t && !own.tools.has(t)) problems.push(`The plugin uses tool ${t}, which no definition describes. Maison knows ${[...own.tools.keys()].sort().join(", ")}.`);
  const service = own.tools.get(d.tool)?.service;
  if (own.tools.has(d.tool) && !service && !d.command.length) problems.push("The plugin needs a command.");
  if (service && !d.request) problems.push(`${d.tool} is a service, so the plugin needs a request file, not a command.`);

  const { names, strings } = used([...d.command, ...(d.join?.command ?? [])]);
  for (const n of names) if (!d.params[n] && !PLACEHOLDERS.includes(n)) problems.push(`the command uses {${n}}, which is no parameter and no placeholder.`);
  for (const s of strings) {
    const f = /^\{def\}[\\/]([^{}]+)$/.exec(s)?.[1];
    if (f && !fs.existsSync(path.join(dir, f))) problems.push(`the command runs ${f}, which isn't in the folder.`);
  }
  const how = !d.split ? "" : d.split.each ? `, once for each ${d.split.unit}` : ", in parts on several machines";
  return { name: d.name, says: `${d.name} is ready. It runs ${LANGUAGES[d.tool] ?? d.tool}${how}.`, problems };
}

/** What a JSON file beside the plugin describes for Maison, if anything. */
function parseKind(file: string): string | undefined {
  try {
    const r = parseDefinition(fs.readFileSync(file, "utf8"), file);
    // A description with a mistake in it is one too: its problem names no kind, so read that alone.
    return r.def?.kind ?? (r.problem ? /"kind"\s*:\s*"(tool|plugin|engine|adapter)"/.exec(fs.readFileSync(file, "utf8"))?.[1] : undefined);
  } catch {
    return undefined;
  }
}

const GIVEN = { files: "--files FILES", range: "--frames 1-10", list: "--items a,b", time: "--files FILE" } as const;

/** What to do with a plugin that is ready. */
export function nextStep(dir: string): string {
  const parent = path.dirname(path.resolve(dir));
  if (path.basename(parent) !== "plugins" || path.basename(path.dirname(parent)) !== ".maison") return "To use it in a project, move the folder to the project's .maison/plugins folder.";
  const r = parseDefinition(fs.readFileSync(path.join(dir, fs.existsSync(path.join(dir, "plugin.jsonc")) ? "plugin.jsonc" : "plugin.json"), "utf8"), "plugin.jsonc").def as PluginDef;
  return `Run it: maison ${r.expose?.command ?? `plugin run ${r.name}`}${r.split ? ` ${GIVEN[r.split.by[0]!]}` : ""}\nThe pool's owner approves it the first time, on the dashboard.`;
}
