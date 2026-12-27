// "Extras" in setup: what Maison may do as the signed-in user, each off until they turn it on. The per-user helper does
// the work (docs/helper.md). This writes its helper.json, gets it its own key for the pool, and starts it at sign-in, so
// nobody has to edit that file. Hand-written settings in it are kept.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askToPair, HELPER_SCHEMA_VERSION, loadHelperConfig, pollPairing, poolRequest, writeSecretJson, type HelperConfigFile, type HelperService } from "@maison/shared";
import { Refusal } from "./setup-admin.js";
import { askerOf, workerFile, type FoundPool } from "./setup-join.js";

export interface HelperIo {
  /** helper.json */
  file: string;
  platform: NodeJS.Platform;
  home: string;
  which: (name: string) => string | undefined;
  /** Runs `maison helper ARGS`. */
  run: (args: string[]) => Promise<{ status: number | null; stdout: string; stderr: string }>;
  /** The disks to look for ComfyUI on, besides the home folder. */
  disks?: string[];
}

/** The page's names for the helper's features. */
const FEATURE = { pause: "workerMode", see: "agentSessions", start: "agentStart", shots: "screenshots", apps: "apps" } as const;
type Switch = keyof typeof FEATURE;
const WITH_FOLDERS = ["see", "start", "shots", "apps"] as const;
type WithFolders = (typeof WITH_FOLDERS)[number];
const COMFY = "comfyui";
type Change = (c: HelperConfigFile) => void;
type Features = NonNullable<HelperConfigFile["features"]>;

/** How long the helper gets to connect after a change before its absence is a problem. */
const CONNECT_MS = 30_000;
const LOOK_MS = 3000;

const isFile = (f: string) => fs.statSync(f, { throwIfNoEntry: false })?.isFile() ?? false;
const isFolder = (f: string) => fs.statSync(f, { throwIfNoEntry: false })?.isDirectory() ?? false;
const read = (h: HelperIo): HelperConfigFile => loadHelperConfig(h.file).data ?? {};
const anyOn = (f: Features | undefined) => !!f && Object.values(f).some((x) => x?.enabled);
function write(h: HelperIo, c: HelperConfigFile): void {
  fs.mkdirSync(path.dirname(h.file), { recursive: true });
  writeSecretJson(h.file, { ...c, schemaVersion: HELPER_SCHEMA_VERSION });
}
const allOff = (c: HelperConfigFile) => {
  for (const f of Object.values(c.features ?? {})) if (f) f.enabled = false;
};

/** Whether helper.json is for the pool and the machine that `data` is set up for. */
function belongs(c: HelperConfigFile, data: string): boolean {
  const w = workerFile(data);
  if (w.coordinatorPin && c.coordinatorPin) return c.coordinatorPin === w.coordinatorPin;
  return !!c.machine && c.machine === w.workerId && c.coordinatorUrl === w.coordinatorUrl;
}

async function state(h: HelperIo): Promise<{ installed: boolean; running?: boolean }> {
  const r = await h.run(["status", "--json"]);
  if (r.status !== 0) throw new Error(`maison helper status: ${(r.stderr || r.stdout).trim()}`);
  return JSON.parse(r.stdout);
}
async function must(h: HelperIo, ...args: string[]): Promise<void> {
  const r = await h.run(args);
  if (r.status !== 0) throw new Error(`maison helper ${args.join(" ")}: ${(r.stdout + r.stderr).trim().split("\n").slice(-4).join(" ")}`);
}

/** Stops the helper of the pool that `data` is in. `forget`: its key and what was turned on go too. True when it did something. */
export async function dropHelper(h: HelperIo, data: string, forget: boolean): Promise<boolean> {
  if (!fs.existsSync(h.file)) return false;
  const c = read(h);
  if (!belongs(c, data)) return false;
  const { installed } = await state(h);
  if (installed) await must(h, "uninstall");
  if (forget) {
    for (const k of ["key", "pairingSecret", "pairingNonce", "coordinatorUrl", "coordinatorPin", "coordinatorCa", "machine", "helperId"] as const) delete c[k];
    allOff(c);
    write(h, c);
  }
  return installed;
}

// ------------------------------------------------------------------------------------------------- what is here

/** How to start the ComfyUI in `folder`: the portable build for Windows, or a clone with its own Python environment. */
export function comfyIn(folder: string, platform: NodeJS.Platform): HelperService | undefined {
  const rest = { url: "http://127.0.0.1:8188", healthPath: "/system_stats", startTimeoutSec: 300 };
  // Only this machine may reach it: ComfyUI asks no one for a key.
  const listen = ["--listen", "127.0.0.1", "--port", "8188"];
  for (const root of [folder, path.dirname(folder)]) {
    const python = path.join(root, "python_embeded", "python.exe");
    if (isFile(python) && isFile(path.join(root, "ComfyUI", "main.py"))) return { command: [python, "-s", path.join("ComfyUI", "main.py"), ...listen], cwd: root, ...rest };
  }
  if (!isFile(path.join(folder, "main.py")) || !isFolder(path.join(folder, "comfy"))) return undefined;
  const python = [".venv", "venv"].map((v) => path.join(folder, v, ...(platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]))).find(isFile);
  return python ? { command: [python, "main.py", ...listen], cwd: folder, ...rest } : undefined;
}

const PROJECTS = ["source/repos", "source", "src", "Projects", "projects", "repos", "code", "Code", "dev", "Developer", "git", "Documents/GitHub"];
const projectsFolder = (home: string) => PROJECTS.map((p) => path.join(home, p)).find(isFolder);

function findComfy(h: HelperIo): HelperService | undefined {
  const bases = [h.home, ...["Documents", "Downloads", "Desktop", "AI", ...PROJECTS].map((p) => path.join(h.home, p)), ...(h.disks ?? []).flatMap((d) => [d, path.join(d, "AI")])];
  for (const b of bases)
    for (const n of ["ComfyUI", "comfyui", "ComfyUI_windows_portable", path.join("ComfyUI_windows_portable_nvidia", "ComfyUI_windows_portable")]) {
      const found = comfyIn(path.join(b, n), h.platform);
      if (found) return found;
    }
  return undefined;
}

// ------------------------------------------------------------------------------------------------- what was typed

const bare = (v: unknown) => (typeof v === "string" ? v.trim().replace(/^(["'])(.*)\1$/, "$2") : "");

function typedFolder(v: unknown, home: string): string {
  const t = bare(v).replace(/^~(?=$|[\\/])/, home);
  if (!t) throw new Refusal("Enter the folder's full path.");
  if (!path.isAbsolute(t)) throw new Refusal(`Enter the full path, such as ${path.join(home, "Projects")}.`);
  const f = path.resolve(t);
  if (f === path.parse(f).root) throw new Refusal("Choose a folder, not a whole disk.");
  if (!isFolder(f)) throw new Refusal(`Folder not found: ${f}`);
  return f;
}

/** A command line as its words. Quotes keep a word with spaces together; a backslash is only a backslash. */
export const wordsOf = (line: string): string[] => [...line.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)].map((m) => m[0].replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));

function typedProgram(b: Record<string, unknown>, h: HelperIo): [name: string, service: HelperService] {
  const label = bare(b.name);
  const name = label.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+|-+$/g, "").slice(0, 64);
  if (!name) throw new Refusal("Enter a name.");
  const cwd = bare(b.folder) ? typedFolder(b.folder, h.home) : undefined;
  const [typed, ...args] = wordsOf(typeof b.command === "string" ? b.command : "");
  if (!typed) throw new Refusal("Enter a start command.");
  const program = path.isAbsolute(typed) ? typed : (cwd && [path.join(cwd, typed)].find(isFile)) || h.which(typed);
  if (!program || !isFile(program)) throw new Refusal(`Program not found: ${typed}. Enter its full path.`);
  const address = bare(b.address);
  let at: Pick<HelperService, "url" | "healthPath"> = {};
  if (address) {
    const u = URL.parse(/^[a-z]+:\/\//i.test(address) ? address : `http://${address}`);
    if (!u || !/^https?:$/.test(u.protocol)) throw new Refusal("Enter an address such as http://127.0.0.1:9000, or leave it empty.");
    at = { url: u.origin, ...(u.pathname !== "/" ? { healthPath: u.pathname + u.search } : {}) };
  }
  return [name, { command: [program, ...args], cwd: cwd ?? path.dirname(program), ...at, ...(label !== name ? { description: label } : {}) }];
}

// ------------------------------------------------------------------------------------------------- the page's part

export interface ExtrasOptions {
  helper: HelperIo;
  word: string;
  note: (s: string) => void;
  data: () => string;
  /** The pool this machine is in, checked against the certificate it joined with. */
  pool: () => Promise<FoundPool>;
  poolName: () => string;
  /** Where its dashboard is, from the address that the pool gives for approving. */
  dashboardAt: (approveAt: string, pool: FoundPool) => string;
  /** On the pool's own machine: approves a request as its administrator. */
  approve: () => ((id: string) => Promise<unknown>) | undefined;
  /** Asks the pool as this user; undefined without a key of theirs. */
  call: () => ((method: "GET", p: string) => Promise<any>) | undefined;
  askMs?: number;
}

export function setupExtras(o: ExtrasOptions) {
  const h = o.helper;
  const logged = () => `Details: ${path.join(o.data(), "logs", "setup.log")}`;
  let asking: { code: string; at: string; silent: boolean } | undefined;
  let problem: string | undefined;
  let running: boolean | undefined;
  let comfy: HelperService | undefined;
  let changedAt = 0;
  /** What the pool says about the helper here. */
  let report: { connected: boolean; start?: string; shots?: string; apps?: string } | undefined;
  let lookedAt = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let finishing: Promise<unknown> = Promise.resolve();

  const mine = (): HelperConfigFile => {
    const c = read(h);
    return belongs(c, o.data()) ? c : {};
  };

  /** Writes the change. Settings from another pool don't come along: what was turned on there starts off here. */
  const save = (apply: Change, key?: string, pool?: FoundPool) => {
    const c = read(h);
    const w = workerFile(o.data());
    if (!belongs(c, o.data())) allOff(c), delete c.key, delete c.helperId;
    if (key) c.key = key;
    delete c.pairingSecret;
    delete c.pairingNonce;
    c.coordinatorUrl = w.coordinatorUrl;
    c.machine = w.workerId;
    c.helperId ??= helperId();
    if (pool?.pin) (c.coordinatorPin = pool.pin), (c.coordinatorCa = pool.ca);
    c.features ??= {};
    const was = structuredClone(c);
    apply(c);
    // How to start a program may be written by hand, so it is kept when it goes.
    const names = (x: HelperConfigFile) => Object.keys(x.features?.services?.allow ?? {});
    if (names(was).some((n) => !names(c).includes(n))) writeSecretJson(`${h.file}.bak`, was);
    write(h, c);
    changedAt = Date.now();
    lookedAt = 0;
    report = undefined;
  };

  /** Runs the helper while something is on, and not otherwise. It notices changes to its file by itself. */
  const settle = async () => {
    const on = anyOn(mine().features);
    const now = await state(h);
    if (on && now.running) return void (running = true);
    if (now.installed) await must(h, "uninstall");
    running = false;
    if (!on) return;
    await must(h, "install");
    running = true;
  };
  const settleOr = async (text: string) => {
    try {
      await settle();
    } catch (e) {
      o.note((e as Error).message);
      throw new Refusal(`${text} ${logged()}`);
    }
  };
  const FAILED = "Your choice was saved, but it couldn't be started.";

  const helperId = () => `${workerFile(o.data()).workerId}-${os.userInfo().username}`.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64);

  /** Whether the helper has a key that this pool takes. A pool that asks no one for a key takes none. */
  const letIn = async (pool: FoundPool) => (await poolRequest(pool, "GET", "/api/whoami", { key: mine().key, timeoutMs: 5000 })).status !== 401;

  /** Asks the pool for a key, once per machine and user. The owner approves it, or this machine does when it runs the pool. */
  const ask = async (pool: FoundPool, apply: Change) => {
    // One that waits for approval by itself would ask beside this.
    if ((await state(h)).installed) await must(h, "uninstall");
    const id = belongs(read(h), o.data()) ? (read(h).helperId ?? helperId()) : helperId();
    const r = await askToPair(pool, { ...askerOf(id), kind: "helper", machine: workerFile(o.data()).workerId });
    if (!r.ok) {
      o.note(`asking for a key for the helper: ${r.status} ${r.error}`);
      throw new Refusal(r.status === 429 || r.status === 503 ? "The pool has too many requests waiting. Approve or deny them on the dashboard, then try again." : `The pool refused the request${r.error ? `: ${r.error}` : ""}.`);
    }
    const poll = (peek?: boolean) => pollPairing(pool, r.id, r.secret, peek);
    // The first poll shows the pool this machine's secret, and so gives the dashboard its code.
    await poll(true);
    const finish = async (key: string) => {
      save(apply, key, pool);
      await settleOr(FAILED);
    };
    const approve = o.approve();
    if (approve) {
      await approve(r.id);
      const a = await poll();
      if (!a.key) throw new Error(`the pool gave no key: ${a.state}`);
      return finish(a.key);
    }
    const me: NonNullable<typeof asking> = { code: r.code, at: o.dashboardAt(r.approveAt, pool), silent: false };
    asking = me;
    const still = () => asking === me;
    void (async () => {
      while (still()) {
        await new Promise((x) => setTimeout(x, o.askMs ?? 3000));
        if (!still()) return;
        const a = await poll().catch(() => undefined);
        me.silent = !a;
        if (!a || a.state === "waiting" || a.state === "busy") continue;
        // Approved just as the person cancelled: the key is kept, so that they aren't asked again, and nothing turns on.
        const wanted = still();
        if (wanted) asking = undefined;
        if (a.state === "approved" && a.key) {
          if (!wanted) return save(() => {}, a.key, pool);
          const done = finish(a.key);
          finishing = done.catch(() => {});
          return await done;
        }
        if (!wanted) return;
        return void (problem = a.state === "denied" ? "The request was denied on the dashboard." : "The request expired. Turn the extra on again to get a new code.");
      }
    })().catch((e) => {
      asking = undefined;
      if (!(e instanceof Refusal)) o.note(String(e));
      problem = e instanceof Refusal ? e.message : `The change couldn't be made. ${logged()}`;
    });
  };

  /** One change at a time. Turning something off needs no pool. */
  const change = (apply: Change, needsPool = true): Promise<void> => {
    const work = queue.then(async () => {
      problem = undefined;
      asking = undefined;
      if (!needsPool) return save(apply), settleOr("Your choice was saved, but what was running couldn't be stopped.");
      let pool: FoundPool;
      let known: boolean;
      try {
        pool = await o.pool();
        known = await letIn(pool);
      } catch (e) {
        o.note((e as Error).message);
        throw e instanceof Refusal ? e : new Refusal(`${o.poolName()} isn't responding. Check that it's on, then try again.`);
      }
      if (!known) return ask(pool, apply);
      save(apply, undefined, pool);
      await settleOr(FAILED);
    });
    queue = work.catch(() => {});
    return work;
  };

  const feature = (c: HelperConfigFile, k: Switch) => (c.features![FEATURE[k]] ??= { enabled: false }) as { enabled: boolean; folders?: string[] };
  /** Lets the helper start `s`; without one, not any more. */
  const allow = (name: string, s: HelperService | undefined): Change => (c) => {
    const f = (c.features!.services ??= { enabled: false, allow: {} });
    if (s) {
      f.allow[name] = s;
      if (s.cwd && f.folders && !f.folders.includes(s.cwd)) f.folders.push(s.cwd);
    } else delete f.allow[name];
    f.enabled = Object.keys(f.allow).length > 0;
  };
  /** The programs it may start. Ones that are listed while the feature is off don't count. */
  const allowed = (c: HelperConfigFile) => (c.features?.services?.enabled ? c.features.services.allow : {});
  /** Turned on here for the first time, so only this one: the list may have others from when the feature was off. */
  const only = (name: string, s: HelperService | undefined): Change => (c) => {
    const f = c.features!.services;
    if (f && !f.enabled) f.allow = {};
    allow(name, s)(c);
  };

  const folderKey = (v: unknown): WithFolders => {
    if (!(WITH_FOLDERS as readonly unknown[]).includes(v)) throw new Refusal("This extra doesn't use folders.");
    return v as WithFolders;
  };

  const actions: Record<string, (b: Record<string, unknown>) => Promise<unknown>> = {
    "/api/extras": async (b) => {
      const on = b.on === true;
      if (b.feature === "comfy") {
        const s = b.folder === undefined ? comfy : comfyIn(typedFolder(b.folder, h.home), h.platform);
        if (on && !s) throw new Refusal(b.folder === undefined ? "ComfyUI wasn't found. Choose its folder." : "ComfyUI can't start from that folder. Choose the portable build for Windows, or a folder with main.py and a Python environment named venv or .venv.");
        return change(only(COMFY, on ? s : undefined), on);
      }
      if (typeof b.feature !== "string" || !Object.hasOwn(FEATURE, b.feature)) throw new Refusal("Unknown extra.");
      const k = b.feature as Switch;
      return change((c) => void (feature(c, k).enabled = on), on);
    },
    "/api/extras/folder": async (b) => {
      const k = folderKey(b.feature);
      if (b.remove === true) return change((c) => void (feature(c, k).folders = (feature(c, k).folders ?? []).filter((f) => f !== b.folder)), false);
      const folder = typedFolder(b.folder, h.home);
      return change((c) => void (feature(c, k).folders = [...new Set([...(feature(c, k).folders ?? []), folder])]));
    },
    /** Whether agents may also open programs that a job sends or kept, from no folder of this machine. */
    "/api/extras/sent": async (b) => {
      const on = b.on === true;
      return change((c) => void ((c.features!.apps ??= { enabled: false }).sent = on), on);
    },
    "/api/extras/program": async (b) => {
      if (b.remove === true) return change(allow(String(b.name), undefined), false);
      return change(only(...typedProgram(b, h)));
    },
    "/api/extras/cancel": async () => void (asking = undefined),
    /** Once the change that waited for the owner is done. */
    "/api/extras/settled": async () => void (await finishing),
  };

  /** What only the pool knows: whether the helper is there, and what it can't do. */
  const look = async () => {
    const c = mine();
    const call = o.call();
    if (!call || !anyOn(c.features)) return void (report = undefined);
    const there = ((await call("GET", "/api/helpers")).helpers as { helperId: string; features: { name: string; probe?: { ok: boolean; detail: string } }[] }[]).find((x) => x.helperId === c.helperId);
    const next: NonNullable<typeof report> = { connected: !!there };
    for (const k of ["shots", "apps"] as const) {
      const probe = there?.features.find((f) => f.name === FEATURE[k])?.probe;
      if (probe && !probe.ok) next[k] = probe.detail;
    }
    if (there && c.features?.agentStart?.enabled) {
      const { options } = (await call("GET", "/api/msessions/options")) as { options: { agent: string; machines: { machine: string }[]; notes: { machine: string; why: string }[] }[] };
      const names: Record<string, string> = { claude: "Claude Code", codex: "Codex", copilot: "Copilot CLI" };
      if (!options.some((x) => x.machines.some((m) => m.machine === c.machine)))
        next.start = options.flatMap((x) => x.notes.filter((n) => n.machine === c.machine && !/still checking/.test(n.why)).map((n) => `${names[x.agent] ?? x.agent}: ${n.why}.`)).join(" ") || undefined;
    }
    report = next;
  };

  const view = () => {
    let c: HelperConfigFile;
    try {
      c = mine();
    } catch (e) {
      return { broken: (e as Error).message };
    }
    const on = anyOn(c.features);
    if (on && Date.now() - lookedAt > LOOK_MS) {
      lookedAt = Date.now();
      void look().catch((e) => o.note(`asking the pool about the helper: ${(e as Error).message}`));
    }
    const late = Date.now() - changedAt > CONNECT_MS;
    const of = (k: Switch) => ({ on: !!c.features?.[FEATURE[k]]?.enabled, folders: c.features?.[FEATURE[k]]?.folders ?? [] });
    const services = allowed(c);
    return {
      broken: null,
      asking: asking ? { ...asking } : null,
      problem: problem ?? (on && running === false ? "Extras are turned on, but not running. To start them, choose Repair in Health." : on && report && !report.connected && late ? `Extras aren't connected to the pool. Details: ${path.join(path.dirname(h.file), "logs", "helper.log")}` : null),
      /** Something was just changed, and the pool hasn't said yet how it went. */
      waiting: on && !late && !report?.connected && !!o.call(),
      pause: of("pause").on,
      see: { ...of("see"), problem: null as string | null },
      start: { ...of("start"), problem: report?.start ?? null },
      shots: { ...of("shots"), problem: report?.shots ?? null },
      /** Null where Maison can't do it yet (Linux), unless it was turned on by hand. */
      apps: h.platform === "linux" && !of("apps").on ? null : { ...of("apps"), sent: !!c.features?.apps?.sent, problem: report?.apps ?? null },
      comfy: { on: !!services[COMFY], folder: (services[COMFY] ?? comfy)?.cwd ?? null },
      programs: Object.entries(services).filter(([n]) => n !== COMFY).map(([name, s]) => ({ name, label: s.description ?? name })),
      suggest: [...WITH_FOLDERS.flatMap((k) => of(k).folders), projectsFolder(h.home) ?? ""][0]!,
    };
  };

  return {
    actions,
    view,
    /** What is on this machine, looked up beside the page. */
    find: async () => {
      comfy = findComfy(h);
      if (anyOn(mine().features)) running = !!(await state(h)).running;
    },
    /** After setup or a repair: starts it again when something is turned on. */
    start: async () => {
      if (anyOn(mine().features)) await settle();
    },
    forget: () => {
      asking = problem = report = running = undefined;
    },
  };
}
export type ExtrasView = ReturnType<ReturnType<typeof setupExtras>["view"]>;
