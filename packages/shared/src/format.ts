// One file format for everything Maison reads from disk that people write: tool and plugin definitions,
// coordinator.json and worker.json (later also model-engine profiles, language adapters and settings).
//
// - JSON with comments (JSONC): // and /* */ comments and trailing commas are allowed.
// - Every file has a "schemaVersion" (an integer per kind of file). A file without one is version 0.
// - Each kind has a JSON Schema (schemas/*.schema.json, generated from the zod schemas in code) that editors use
//   through "$schema", and that Maison checks the file against when it reads it.
// - Older versions are brought up to date by numbered migrations, one per version step. Definitions are upgraded
//   in memory (they are often in a read-only checkout); config files are upgraded in place, after keeping a copy
//   (<file>.v<old>.bak). A file newer than this Maison understands is refused with a message saying so.
import fs from "node:fs";
import path from "node:path";

/** Remove comments and trailing commas from JSONC, keeping line numbers (so JSON.parse errors point at the right line). */
export function stripJsonc(text: string, keep: { commas?: boolean } = {}): string {
  let out = "";
  let i = 0;
  const n = text.length;
  if (text.charCodeAt(0) === 0xfeff) i = 1; // BOM (Windows editors)
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === ",") {
      // A comma followed only by whitespace/comments and then } or ] is dropped.
      let j = i + 1;
      for (;;) {
        while (j < n && /\s/.test(text[j])) j++;
        if (text[j] === "/" && text[j + 1] === "/") {
          while (j < n && text[j] !== "\n") j++;
        } else if (text[j] === "/" && text[j + 1] === "*") {
          const end = text.indexOf("*/", j + 2);
          j = end < 0 ? n : end + 2;
        } else break;
      }
      out += !keep.commas && (text[j] === "}" || text[j] === "]") ? " " : ",";
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text));
}

export type FormatKind = "tool" | "plugin" | "engine" | "adapter" | "coordinator-config" | "worker-config" | "helper-config";

type Migration = { to: number; what: string; up: (o: Record<string, unknown>) => Record<string, unknown> };

/**
 * Migrations per kind, in order; each brings a file from version `to - 1` to `to`. Never change a released one: add
 * a new one. Version 1 is the first versioned format; files written before it (no schemaVersion) only gain the field.
 */
const MIGRATIONS: Record<FormatKind, Migration[]> = {
  tool: [{ to: 1, what: "add schemaVersion", up: (o) => o }],
  plugin: [{ to: 1, what: "add schemaVersion", up: (o) => o }],
  engine: [{ to: 1, what: "add schemaVersion", up: (o) => o }],
  adapter: [{ to: 1, what: "add schemaVersion", up: (o) => o }],
  "coordinator-config": [{ to: 1, what: "add schemaVersion", up: (o) => o }],
  "worker-config": [{ to: 1, what: "add schemaVersion", up: (o) => o }],
  "helper-config": [{ to: 1, what: "add schemaVersion", up: (o) => o }],
};

/** The current schemaVersion of each kind of file. */
export const FORMAT_VERSION: Record<FormatKind, number> = Object.fromEntries(
  Object.entries(MIGRATIONS).map(([k, m]) => [k, m.at(-1)?.to ?? 0]),
) as Record<FormatKind, number>;

export class FormatError extends Error {}

/** Bring a parsed file up to the current version of its kind. */
export function upgrade(kind: FormatKind, raw: unknown, where: string = kind): { data: Record<string, unknown>; from: number; steps: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new FormatError(`${where}: expected a JSON object`);
  let o = { ...(raw as Record<string, unknown>) };
  const v = o.schemaVersion ?? 0;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new FormatError(`${where}: schemaVersion must be a whole number, not ${JSON.stringify(v)}`);
  const current = FORMAT_VERSION[kind];
  if (v > current) throw new FormatError(`${where}: schemaVersion ${v} is newer than this Maison understands (up to ${current} for a ${kind} file); update Maison`);
  const steps: string[] = [];
  for (const m of MIGRATIONS[kind]) {
    if (m.to <= v) continue;
    o = { ...m.up(o), schemaVersion: m.to };
    steps.push(`${m.to - 1}->${m.to}: ${m.what}`);
  }
  // Keep $schema and schemaVersion first, as people write them.
  const { $schema, schemaVersion, ...rest } = o;
  return { data: { ...($schema !== undefined ? { $schema } : {}), schemaVersion, ...rest }, from: v, steps };
}

/** Read and upgrade a JSONC file of `kind` (definitions: in memory only). Throws FormatError with the file name. */
export function readFormatFile(file: string, kind: FormatKind): { data: Record<string, unknown>; from: number; steps: string[]; text: string } {
  const text = fs.readFileSync(file, "utf8");
  let raw: unknown;
  try {
    raw = parseJsonc(text);
  } catch (e: any) {
    throw new FormatError(`${file}: not valid JSON (comments allowed): ${e.message}`);
  }
  return { ...upgrade(kind, raw, file), text };
}

/**
 * Read a config file, upgrading it in place when it is older than this Maison: a copy is kept first
 * (<file>.v<old>.bak, same permissions), and when the only change is the new schemaVersion the field is inserted
 * into the text so comments stay; otherwise the file is rewritten (the copy keeps the comments).
 * Returns undefined when the file does not exist.
 */
export function readConfigFile(file: string, kind: "coordinator-config" | "worker-config" | "helper-config"): { data: Record<string, unknown>; upgraded?: string } | undefined {
  if (!fs.existsSync(file)) return undefined;
  const r = readFormatFile(file, kind);
  if (!r.steps.length) return { data: r.data };
  const bak = `${file}.v${r.from}.bak`;
  fs.copyFileSync(file, bak);
  try {
    fs.chmodSync(bak, fs.statSync(file).mode & 0o777);
  } catch {}
  let next = JSON.stringify(r.data, null, 2) + "\n";
  const m = /^\uFEFF?\s*\{/.exec(r.text);
  if (r.from === 0 && r.steps.length === 1 && m) {
    // Only the new field: insert it after the opening brace, keeping comments and layout (JSONC allows the
    // trailing comma this leaves in an empty object).
    const indent = /\n([ \t]+)\S/.exec(r.text)?.[1] ?? "  ";
    const text = `${m[0]}\n${indent}"schemaVersion": ${FORMAT_VERSION[kind]},${r.text.slice(m[0].length)}`;
    try {
      if (JSON.stringify(upgrade(kind, parseJsonc(text)).data) === JSON.stringify(r.data)) next = text;
    } catch {}
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next, { mode: fs.statSync(file).mode & 0o777, flush: true });
  fs.renameSync(tmp, file);
  return { data: r.data, upgraded: `${path.basename(file)} upgraded from schemaVersion ${r.from} to ${FORMAT_VERSION[kind]} (${r.steps.join("; ")}); the old file is kept as ${path.basename(bak)}` };
}

// ---------------- keys: the same text from `maison keys` and `maison coordinator key` ----------------
type KeyRow = { id: string; name: string; scopes: string[]; bound?: string; revokedAt?: number | null; lastUsedAt?: number | null };
/** One line per key: id, name, scopes, the machine it serves, and when it was last used or revoked. */
export function keysListText(keys: readonly KeyRow[]): string {
  if (!keys.length) return "no keys";
  return keys
    .map((k) => `${k.id}  ${k.name.padEnd(20)} ${k.scopes.join(",").padEnd(24)} ${k.bound ? `for ${k.bound}  ` : ""}${k.revokedAt ? `revoked ${new Date(k.revokedAt).toISOString()}` : k.lastUsedAt ? `last used ${new Date(k.lastUsedAt).toISOString()}` : "never used"}`)
    .join("\n");
}
/** On stderr when a key is made; the key alone goes to stdout. */
export const keyCreatedText = (k: KeyRow) => `created key ${k.id} (${k.name}): ${k.scopes.join(", ")}; it is shown once, below`;
export const keyRevokedText = (k: KeyRow) => `revoked ${k.id} (${k.name}): it stops working everywhere within seconds`;
