// An update from the dashboard, on this machine: the coordinator says which release, this fetches it, and `maison
// update` does the rest as a program of its own (updater.ts), because this worker is restarted on the way. How it went
// is in a file, which whichever version runs afterwards reports.
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { clearUpdateResult, readUpdateResult, sha256Of, startUpdater, updateArchive, type W2C } from "@maison/shared";

export interface UpdateIo {
  data: string;
  fetch: (p: string) => Promise<Response>;
  /** False when there is no connection to the coordinator now. */
  send: (m: W2C) => boolean;
  log: (m: string) => void;
}

export class Updates {
  /** Until when one counts as under way: it can't take longer, and its program may have been ended. */
  private until = 0;
  constructor(private io: UpdateIo) {
    setInterval(() => this.report(), 2000).unref();
  }

  async start(m: { id: string; archive?: { file: string; sha256: string } }): Promise<void> {
    if (Date.now() < this.until) return this.io.log(`update to ${m.id}: one is under way already`);
    // A result that is still here is an older one's.
    clearUpdateResult(this.io.data);
    this.until = Date.now() + 10 * 60_000;
    try {
      let file: string | undefined;
      if (m.archive) {
        file = updateArchive(this.io.data, m.id);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const r = await this.io.fetch(`/api/releases/${encodeURIComponent(m.id)}/${encodeURIComponent(m.archive.file)}`);
        if (!r.ok || !r.body) throw new Error(`the pool answered ${r.status} when this machine asked for the new version`);
        await pipeline(Readable.fromWeb(r.body as any), fs.createWriteStream(file));
        if (sha256Of(file) !== m.archive.sha256) throw new Error("the new version didn't arrive whole");
      }
      this.io.log(m.archive ? `updating to ${m.id}` : "going back to the version before");
      startUpdater(this.io.data, { id: m.id, ...(file ? { archive: file } : {}) });
    } catch (e: any) {
      this.until = 0;
      this.io.log(`update to ${m.id} failed: ${e.message}`);
      this.io.send({ type: "update_result", id: m.id, ok: false, reason: `Nothing was changed: ${e.message}.` });
    }
  }

  /** Says how the last update went, once. It may have ended before this version started. */
  report(): void {
    const r = readUpdateResult(this.io.data);
    if (!r) return;
    this.until = 0;
    if (this.io.send({ type: "update_result", id: r.id, ok: r.ok, ...(r.reason ? { reason: r.reason.slice(0, 2000) } : {}), ...(r.line ? { line: r.line.slice(0, 400) } : {}) })) clearUpdateResult(this.io.data);
  }
}
