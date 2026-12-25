// Jobs the pool turned away lately. They never got a row in the jobs table, so without this the only sign of one is an
// error in the terminal or in the AI app that sent it. Kept in memory: a restart clears them.
export type Refusal = { at: number; project: string; what: string; error: string; untrusted?: string; from: string };

const KEEP_MS = 24 * 3_600_000;
const MAX = 20;

export class Refusals {
  private all: Refusal[] = [];

  /** The newest first; the same job refused again for the same reason moves up instead of filling the list. */
  add(r: Omit<Refusal, "at">, now = Date.now()) {
    this.all = [{ ...r, at: now, error: r.error.slice(0, 600) }, ...this.all.filter((x) => !(x.project === r.project && x.what === r.what && x.error === r.error))].slice(0, MAX);
  }

  /** The job was taken after all (the project is trusted now, a machine came back): it needs nobody's attention. */
  taken(project: string, what: string) {
    this.all = this.all.filter((x) => !(x.project === project && (x.what === what || x.untrusted)));
  }

  list(now = Date.now()): Refusal[] {
    return this.all.filter((x) => now - x.at < KEEP_MS);
  }
}
