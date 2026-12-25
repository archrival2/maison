// The secret store. A secret is a named value (an npm token, a signing key's password) that the owner binds to
// the repositories and plugins that may use it, and optionally to the machines that may receive it. A job gets one
// only when it names it and the binding covers it; the value goes to the machine with the job, as an environment
// variable, and is replaced in everything the job sends back. Values are write-only: no API returns them. They live
// in secrets.json beside coordinator.json (owner-only, like the tokens there), not in the database or its backups.
import fs from "node:fs";
import { writeSecretJson, globRe } from "@maison/shared";

export interface SecretBinding {
  /** Repository names (or patterns with *) whose jobs may use it. */
  repos?: string[];
  /** Plugins (installed or from a repository) whose jobs may use it. */
  plugins?: string[];
  /** Machines that may receive it (default: any). */
  workers?: string[];
  /** The ids of the keys whose jobs may use it, beside the owner's: a job's repository and plugin are names its sender picks. */
  keys?: string[];
}
interface Stored extends SecretBinding {
  value: string;
  updatedAt: number;
  by: string;
  /** Someone other than the owner said where it may be used: the owner says it again before giving it a value. */
  boundByOther?: true;
}

export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Names a job can't take over: they steer the job's tools or Maison itself.
const RESERVED = /^(PATH|HOME|USERPROFILE|TEMP|TMP|TMPDIR|SHELL|NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|MAISON_.*|BUILDMESH_.*)$/i;
const any = (patterns: string[] | undefined, v: string | undefined) => !!v && !!patterns?.some((p) => globRe(p).test(v));

const BINDINGS = ["repos", "plugins", "workers", "keys"] as const;

/** Who sends a job: a key, or "pool" for a job the coordinator makes from one that was allowed already (a piece, a copy, a next step). */
export type Sender = { id: string; owner: boolean; name?: string } | "pool";

export class SecretError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export class Secrets {
  private data: Record<string, Stored> = {};

  constructor(private file: string) {
    try {
      this.data = JSON.parse(fs.readFileSync(file, "utf8")).secrets ?? {};
      // Plugins were called recipes.
      for (const s of Object.values(this.data) as (Stored & { recipes?: string[] })[]) {
        if (s.recipes) s.plugins ??= s.recipes;
        delete s.recipes;
      }
    } catch (e: any) {
      if (e.code !== "ENOENT") throw new Error(`can't read ${file}: ${e.message}`);
    }
  }

  /** Names and bindings, never values. */
  list() {
    return Object.entries(this.data)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, s]) => ({ name, repos: s.repos ?? [], plugins: s.plugins ?? [], workers: s.workers ?? [], keys: s.keys ?? [], updatedAt: s.updatedAt, by: s.by, length: s.value.length }));
  }

  /** `owner`: whether the owner asks. Nobody else moves a stored secret to another repository, plugin or machine, where a job could read it. */
  set(name: string, o: SecretBinding & { value?: string }, by: string, owner: boolean) {
    if (!SECRET_NAME.test(name)) throw new SecretError(400, `a secret's name is an environment variable name (letters, digits, _), not "${name}"`);
    if (RESERVED.test(name)) throw new SecretError(400, `${name} would change how the job runs, not give it a secret: pick another name`);
    const cur = this.data[name];
    if (!cur && typeof o.value !== "string") throw new SecretError(400, `a new secret needs a value`);
    if (typeof o.value === "string" && o.value.length < 4) throw new SecretError(400, "a value shorter than 4 characters can't be told apart in logs");
    if (typeof o.value === "string" && o.value.length > 64 * 1024) throw new SecretError(400, "a secret can be up to 64 KB");
    for (const k of BINDINGS)
      if (o[k] !== undefined && (!Array.isArray(o[k]) || o[k]!.some((x) => typeof x !== "string" || !x))) throw new SecretError(400, `${k} is a list of names`);
    const binds = BINDINGS.some((k) => o[k] !== undefined);
    if (cur && !owner && BINDINGS.some((k) => o[k] !== undefined && [...o[k]!].sort().join("\n") !== [...(cur[k] ?? [])].sort().join("\n")))
      throw new SecretError(403, `only the owner changes where ${name} may be used: use an owner's key`);
    if (cur?.boundByOther && owner && !binds)
      throw new SecretError(409, `${cur.by} said where ${name} may be used (${BINDINGS.map((k) => `${k}: ${cur[k]?.join(", ") || "-"}`).join("; ")}): say it yourself with this change, for example --repos REPO`);
    this.data[name] = {
      value: o.value ?? cur!.value,
      repos: o.repos ?? cur?.repos ?? [],
      plugins: o.plugins ?? cur?.plugins ?? [],
      workers: o.workers ?? cur?.workers ?? [],
      // Keys someone else let use it don't get the owner's value along with it.
      keys: o.keys ?? (cur?.boundByOther && owner ? [] : (cur?.keys ?? [])),
      updatedAt: Date.now(),
      by,
      ...((cur ? cur.boundByOther && !owner : !owner) ? { boundByOther: true as const } : {}),
    };
    this.save();
  }

  remove(name: string): boolean {
    if (!this.data[name]) return false;
    delete this.data[name];
    this.save();
    return true;
  }

  private save() {
    writeSecretJson(this.file, { secrets: this.data });
  }

  /**
   * Why a job may not have these secrets (unknown, not bound to its repository or plugin, or sent with a key that may
   * not use them); undefined if it may. A repository's own plugin is "repository/plugin".
   */
  refuse(names: string[] | undefined, job: { repo: string; plugin?: string; by?: Sender }): string | undefined {
    for (const n of names ?? []) {
      const s = this.data[n];
      if (!s) return `no secret named ${n} (the owner adds it on the dashboard's Settings page, under Jobs, or with maison secrets set)`;
      if (!any(s.repos, job.repo) && !any(s.plugins, job.plugin)) return `secret ${n} isn't bound to repository ${job.repo}${job.plugin ? ` or plugin ${job.plugin}` : ""}: the owner binds it on the dashboard or with maison secrets set ${n} --repos ${job.repo}`;
      if (job.by !== "pool" && !job.by?.owner && !(job.by && s.keys?.includes(job.by.id)))
        return `this key may not use secret ${n}: the owner lets it with maison secrets set ${n} --keys ${job.by?.name ?? "NAME"}`;
    }
    return undefined;
  }

  /** Whether a machine may receive all these secrets. */
  allowedOn(names: string[] | undefined, workerId: string): boolean {
    return (names ?? []).every((n) => {
      const w = this.data[n]?.workers;
      return !!this.data[n] && (!w?.length || any(w, workerId));
    });
  }

  /** The values, for the job message only. */
  values(names: string[] | undefined): Record<string, string> {
    return Object.fromEntries((names ?? []).filter((n) => this.data[n]).map((n) => [n, this.data[n].value]));
  }
}
