// maison report-bundle. One file for a bug report: versions, the doctor's report, the config files and the end
// of each log, with secrets, names, addresses and private paths replaced. It reads; the only file it writes is the
// bundle (and its own temp folder, removed after).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { buildInfo, parseJsonc, REDACTED, releaseRoot, tarStream, type TarFile } from "@maison/shared";
import * as folders from "../../../scripts/folders.mjs";
import { apiTry, coordinatorUrl } from "./core.js";
import { doctorText, machineChecks, poolChecks } from "./doctor.js";
import { defaultData, manifestInfo, type Io } from "./setup.js";

/** Config keys whose values are secrets, or say which machine trusts which (pins, certificates). */
const SECRET_KEY = /token|secret|password|passwd|key|pin|pairing|enrollment|credential|auth|cert|\bca\b|coordinatorCa|cookie|session/i;
const CONFIGS = ["coordinator.json", "worker.json", "folders.json", "helper.json", "settings.json"];

/**
 * Replaces what names a person, a machine or a place in a text: secrets (known values, and anything shaped like a key
 * or certificate), this machine's name, the user, private paths, worker names, addresses and email. Best effort:
 * the bundle's README says to read it before sending it.
 */
export class Scrubber {
  private readonly secrets = new Set<string>();
  private readonly names = new Map<string, string>();
  private readonly paths: [string, string][] = [];

  secret(v: unknown): void {
    if (typeof v === "string" && v.length >= 4) this.secrets.add(v);
  }

  /** `name` becomes `as` wherever it appears as a word (case ignored). */
  name(name: string | undefined, as: string): void {
    if (name && name.length >= 2 && !this.names.has(name.toLowerCase())) this.names.set(name.toLowerCase(), as);
  }

  path(p: string | undefined, as: string): void {
    if (!p || p.length < 4) return;
    for (const v of new Set([p, p.replace(/\\/g, "/"), p.replace(/\//g, "\\")])) this.paths.push([v, as]);
  }

  /** Every secret-looking value in a config, collected and replaced. */
  config(data: unknown): unknown {
    const walk = (v: unknown, key = ""): unknown => {
      if (Array.isArray(v)) return v.map((x) => walk(x, key));
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
      if (SECRET_KEY.test(key) && v !== null && typeof v !== "boolean" && typeof v !== "number") {
        this.secret(v);
        return REDACTED;
      }
      return v;
    };
    return walk(data);
  }

  text(s: string): string {
    let t = s;
    // Known secrets, longest first, then anything shaped like one.
    for (const v of [...this.secrets].sort((a, b) => b.length - a.length)) t = t.split(v).join(REDACTED);
    t = t.replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, REDACTED);
    t = t.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${REDACTED}`);
    // Maison's keys (mk_...), and words shaped like its other secrets (32 random bytes, base64url): upper and lower
    // case and digits, few separators. A model's file name has words between its dashes, a commit is hex.
    t = t.replace(/\bmk_[A-Za-z0-9_-]{20,}/g, REDACTED);
    t = t.replace(/(?<![\w-])[A-Za-z0-9_-]{40,}(?![\w-])/g, (w) => (/[A-Z]/.test(w) && /[a-z]/.test(w) && /\d/.test(w) && (w.match(/[-_]/g) ?? []).length <= 3 ? REDACTED : w));
    for (const [p, as] of [...this.paths].sort((a, b) => b[0].length - a[0].length)) t = t.split(p).join(as);
    // Private paths of other machines: home folders, mounted disks, drive folders.
    t = t.replace(/\/(Users|home)\/[^/\s"'`:]+/g, "~");
    t = t.replace(/[A-Za-z]:\\{1,2}Users\\{1,2}[^\\\s"'`]+/g, "~");
    t = t.replace(/\/Volumes\/[^/\s"'`:]+/g, "<volume>");
    t = t.replace(/\/mnt\/[^/\s"'`:]+/g, "<mount>");
    t = t.replace(/\b([A-Za-z]):\\{1,2}(?!Windows\b|Program Files)[^\\\s"'`]+/g, "$1:\\<folder>");
    for (const [n, as] of [...this.names].sort((a, b) => b[0].length - a[0].length)) t = t.replace(new RegExp(`(?<![\\w.-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "gi"), as);
    // Other programs on a machine (a busy worker names them), and model servers, which their owners name.
    t = t.replace(/[\w.+-]+ \(pid (\d+)/g, "<program> (pid $1");
    t = t.replace(/\b(worker-\d+|this-machine)\/[\w.-]+/g, "$1/<server>");
    t = t.replace(/\b[\w.+-]+@[\w-]+(\.[\w-]+)+\b/g, "<email>");
    t = t.replace(/\b(?!127\.)(\d{1,3}\.){3}\d{1,3}\b/g, "<address>");
    t = t.replace(/\b([0-9a-f]{2}:){5}[0-9a-f]{2}\b/gi, "<hardware address>");
    return t;
  }
}

/** The last `n` lines of a file, as text. */
function tail(file: string, n: number): string {
  const size = fs.statSync(file).size;
  const want = Math.min(size, n * 400);
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(want);
    fs.readSync(fd, buf, 0, want, size - want);
    const lines = buf.toString("utf8").split("\n");
    if (want < size) lines.shift(); // a partial first line
    return lines.slice(-n).join("\n");
  } finally {
    fs.closeSync(fd);
  }
}

export type BundleOptions = { data?: string; out?: string; lines?: number; pool?: boolean };

export async function reportBundle(io: Io, o: BundleOptions = {}): Promise<{ file: string; bytes: number; files: string[] }> {
  const data = o.data ?? defaultData(io);
  const lines = o.lines ?? 2000;
  const sc = new Scrubber();
  const work = fs.existsSync(data) ? (folders.recordedWork(data) ?? data) : data;
  sc.path(data, "<data>");
  if (work !== data) sc.path(work, "<work>");
  // The install: a release's folder, or the checkout this CLI runs from (packages/cli/dist/...).
  sc.path(releaseRoot() ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".."), "<install>");
  sc.path(os.homedir(), "~");
  sc.path(os.tmpdir(), "<temp>");
  const host = os.hostname();
  sc.name(host, "this-machine");
  sc.name(host.split(".")[0], "this-machine");
  sc.name(os.userInfo().username, "<user>");

  // Config files: secrets out first, so the logs lose them too.
  const configs: Record<string, unknown> = {};
  let workers = 0;
  for (const f of CONFIGS) {
    const file = path.join(data, "config", f);
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = parseJsonc(fs.readFileSync(file, "utf8")) as any;
      configs[f] = sc.config(parsed);
      if (typeof parsed?.workerId === "string") sc.name(parsed.workerId, `worker-${++workers}`);
      for (const u of [parsed?.coordinatorUrl, parsed?.publicUrl]) if (typeof u === "string") sc.name(safeHost(u), "<coordinator>");
    } catch (e: any) {
      configs[f] = `(not readable: ${e.message})`;
    }
  }
  // The pool's worker names, as the coordinator knows them (when it answers).
  let coordinator: string | undefined;
  if (o.pool !== false) {
    try {
      const url = await coordinatorUrl();
      sc.name(safeHost(url), "<coordinator>");
      const ws = await apiTry<any>("GET", "/api/workers?all=1");
      if (ws.ok) for (const w of Array.isArray(ws.data) ? ws.data : (ws.data.workers ?? [])) (sc.name(w.workerId, `worker-${++workers}`), sc.name(w.hostname, `worker-${workers}`));
      const h = await apiTry<any>("GET", "/healthz");
      if (h.ok) coordinator = `${h.data.version ?? "?"} (${h.data.commit ?? "?"})`;
    } catch {}
  }

  const files: Record<string, string> = {};
  const tree = manifestInfo();
  const b = buildInfo();
  files["versions.txt"] = [
    `maison ${tree.version ?? b.version} (${tree.commit ?? b.commit}${tree.tag ? `, ${tree.tag}` : ""}), ${tree.target === "checkout" ? "from a git checkout" : `installed release for ${tree.target}`}`,
    `node ${process.versions.node}`,
    `os ${process.platform} ${os.release()} ${process.arch}, ${os.cpus().length} cores, ${Math.round(os.totalmem() / 1024 ** 3)} GB memory`,
    `coordinator ${coordinator ?? "not asked or not reachable"}`,
    `made ${new Date().toISOString()}`,
  ].join("\n");
  const checks = [...(await machineChecks(io, data)), ...(o.pool === false ? [] : await poolChecks())];
  files["doctor.txt"] = doctorText(checks);
  for (const [f, v] of Object.entries(configs)) files[`config/${f}`] = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  const logs = path.join(data, "logs");
  for (const f of fs.existsSync(logs) ? fs.readdirSync(logs).sort() : []) {
    if (!/\.log$/.test(f)) continue;
    try {
      files[`logs/${f}`] = tail(path.join(logs, f), lines);
    } catch {}
  }
  files["README.txt"] = [
    "A Maison report bundle, for a bug report.",
    "",
    "It has versions.txt (what runs where), doctor.txt (maison doctor's checks), config/ (the config files, with",
    `secrets as ${REDACTED}), and logs/ (the last ${lines} lines of each log).`,
    "",
    "Before it was written, Maison replaced secrets and keys, this machine's name (this-machine), the user (<user>),",
    "worker names (worker-1, worker-2, ...), the coordinator's address (<coordinator>), private paths (~, <data>,",
    "<work>, <volume>), IP addresses (<address>) and email addresses (<email>). That is done as well as it can be:",
    "read the files before you send them, and remove anything you would rather not share.",
  ].join("\n");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "maison-report-"));
  try {
    const list: TarFile[] = [];
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(tmp, ...rel.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, sc.text(text) + "\n");
      const st = fs.statSync(abs);
      list.push({ abs, rel: `maison-report/${rel}`, size: st.size, mode: 0o644, mtimeMs: st.mtimeMs });
    }
    const out = path.resolve(o.out ?? `maison-report-${new Date().toISOString().slice(0, 10)}.tar.gz`);
    await pipeline(Readable.from(tarStream(list)), zlib.createGzip(), fs.createWriteStream(out, { mode: 0o600 }));
    return { file: out, bytes: fs.statSync(out).size, files: Object.keys(files) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function safeHost(u: string): string | undefined {
  try {
    const h = new URL(u).hostname;
    return /^(localhost|127\.0\.0\.1|::1|\[::1\])$/.test(h) ? undefined : h;
  } catch {
    return undefined;
  }
}
