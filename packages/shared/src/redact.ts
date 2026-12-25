// Secrets never leave a job in its output: every occurrence of a secret's value is replaced before a log line,
// a result or an artifact is sent. Output arrives in pieces, so a value split across two pieces must be caught too:
// the end of each piece that could be the start of a secret is held back until the next piece (or the end).

export const REDACTED = "[secret]";
/** Values shorter than this aren't secrets worth the name and would redact ordinary text. */
export const MIN_SECRET = 4;

export class Redactor {
  private values: string[];
  private held = "";

  constructor(values: Iterable<string>) {
    this.values = [...new Set([...values].filter((v) => v.length >= MIN_SECRET))].sort((a, b) => b.length - a.length);
  }

  get active() {
    return this.values.length > 0;
  }

  /** Replace every whole value in one complete text. */
  redact(s: string): string {
    for (const v of this.values) if (s.includes(v)) s = s.split(v).join(REDACTED);
    return s;
  }

  /** The next piece of a stream: what is safe to send now. */
  push(piece: string): string {
    if (!this.active) return piece;
    const s = this.held + piece;
    // Hold back the longest end of s that some value starts with, also when a shorter value is in it already.
    let keep = 0;
    for (const v of this.values)
      for (let n = Math.min(v.length - 1, s.length); n > keep; n--)
        if (s.endsWith(v.slice(0, n))) {
          keep = n;
          break;
        }
    // Not from the middle of another value: that one is held back whole.
    let cut = s.length - keep;
    for (let i = 0; i < this.values.length; i++) {
      const v = this.values[i]!;
      const at = s.indexOf(v, Math.max(0, cut - v.length + 1));
      if (at >= 0 && at < cut) (cut = at), (i = -1);
    }
    this.held = s.slice(cut);
    return this.redact(s.slice(0, cut));
  }

  /** The end of the stream: whatever was held back. */
  end(): string {
    const s = this.redact(this.held);
    this.held = "";
    return s;
  }

  /** Every string inside a value (a job's result). */
  deep<T>(v: T): T {
    if (!this.active) return v;
    if (typeof v === "string") return this.redact(v) as T;
    if (Array.isArray(v)) return v.map((x) => this.deep(x)) as T;
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, this.deep(x)])) as T;
    return v;
  }
}
