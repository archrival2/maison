// Streamed inputs: a big input file a plugin marks "stream" isn't copied to the worker before the job; the
// program reads it where it is, a part at a time:
//   - on the coordinator's own machine (the worker shares its folders: assetsHere), straight from its store once
//     the file is all there;
//   - elsewhere, through this local proxy (127.0.0.1, one random path per job, ended with the job), which asks the
//     coordinator for just the byte ranges the program reads, with the worker's key (never in the program's
//     arguments). A broken connection goes on from the byte it stopped at. A file still being sent comes as it
//     arrives (the coordinator holds the last byte until the whole matched its hash).
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { Fetch } from "./assets.js";

type Grant = { shas: Set<string>; bytes: number; signal: AbortSignal };

export class StreamProxy {
  private server?: http.Server;
  private port?: number;
  private grants = new Map<string, Grant>();
  /** The coordinator's store, when this worker is on the same machine and can read it (see assetsHere). */
  localStore?: string;

  constructor(private fetchApi: Fetch) {}

  private async start(): Promise<number> {
    if (this.port) return this.port;
    this.server = http.createServer((req, res) => void this.serve(req, res));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", () => r()));
    this.server.unref();
    this.port = (this.server.address() as AddressInfo).port;
    return this.port;
  }

  /** Where a program reads `sha` (named `name`, `size` bytes) for this job: a path on this machine or a local URL. */
  async where(token: string, sha: string, size: number, name: string): Promise<string> {
    const local = this.localStore && path.join(this.localStore, "blobs", sha);
    try {
      if (local && fs.statSync(local).size === size) return local;
    } catch {}
    const g = this.grants.get(token);
    if (!g) throw new Error("no streaming grant for this job");
    g.shas.add(sha);
    // The file's name at the end, so a program that guesses the format from it (.ts, .y4m) sees it.
    return `http://127.0.0.1:${await this.start()}/${token}/${sha}/${encodeURIComponent(path.basename(name))}`;
  }

  /** A job's grant: its files are readable at its own path until `end`. */
  open(signal: AbortSignal): { token: string; bytes: () => number; end: () => void } {
    const token = crypto.randomBytes(18).toString("base64url");
    const g: Grant = { shas: new Set(), bytes: 0, signal };
    this.grants.set(token, g);
    return { token, bytes: () => g.bytes, end: () => this.grants.delete(token) };
  }

  /** How much of a file the coordinator has (it may still be being sent), or undefined when it has none of it. */
  private async sent(sha: string, signal: AbortSignal): Promise<{ written: number; total: number } | undefined> {
    // Its first byte: the headers say the whole size and how much has arrived (the byte itself isn't read).
    const r = await this.fetchApi(`/api/assets/blobs/${sha}`, signal, { range: "bytes=0-0" }).catch(() => undefined);
    await r?.body?.cancel().catch(() => {});
    if (!r?.ok) return undefined;
    const total = Number(r.headers.get("content-range")?.match(/\/(\d+)$/)?.[1] ?? 0);
    return { written: Number(r.headers.get("x-maison-written") ?? total), total };
  }

  /**
   * Wait until the coordinator has the byte at `pos`: a program that reads ahead of a send (FFmpeg reads a NUT or
   * MP4 file's index at its end first) waits for it here, asking every 2 s, rather than in one request held open
   * past HTTP's timeouts.
   */
  private async ready(sha: string, pos: number | ((total: number) => number), signal: AbortSignal): Promise<void> {
    for (;;) {
      const s = await this.sent(sha, signal);
      if (!s || s.written >= s.total || s.written > (typeof pos === "number" ? pos : pos(s.total))) return;
      await new Promise<void>((r) => {
        const done = () => (clearTimeout(t), signal.removeEventListener("abort", done), r());
        const t = setTimeout(done, 2000);
        signal.addEventListener("abort", done);
      });
      if (signal.aborted) return;
    }
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse) {
    const m = (req.url ?? "").match(/^\/([\w-]+)\/([0-9a-f]{64})(?:\/[^/]*)?$/);
    const g = m && this.grants.get(m[1]);
    if (!m || !g || !g.shas.has(m[2]) || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(404).end();
      return;
    }
    const sha = m[2];
    // The program closing its connection (it does to seek) ends the request upstream too.
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const signal = AbortSignal.any([g.signal, gone.signal]);
    const range = typeof req.headers.range === "string" ? req.headers.range : undefined;
    let tries = 0;
    let first = true;
    // Bytes from `from` on, of the range asked for: one request, then (after a break) the rest from where it got.
    let from = -1;
    let last = -1;
    const asked = range?.match(/^bytes=(\d*)-(\d*)$/);
    while (true) {
      let up: Response;
      const before = from;
      try {
        // Bytes the coordinator doesn't have yet are waited for first.
        if (req.method !== "HEAD") await this.ready(sha, from >= 0 ? from : asked?.[1] ? Number(asked[1]) : asked?.[2] ? (total) => total - Number(asked[2]) : 0, signal);
        if (signal.aborted) return void res.destroy();
        const h: Record<string, string> = {};
        if (from >= 0) h.range = `bytes=${from}-${last >= 0 ? last : ""}`;
        else if (range) h.range = range;
        up = await this.fetchApi(`/api/assets/blobs/${sha}`, signal, h);
      } catch (e: any) {
        if (signal.aborted) return void res.destroy();
        if (first || ++tries > 5) return void (first ? res.writeHead(502).end(String(e.message)) : res.destroy());
        await new Promise((r) => setTimeout(r, 1000 * tries));
        continue;
      }
      if (first) {
        const head: Record<string, string> = { "accept-ranges": "bytes", "content-type": "application/octet-stream" };
        for (const k of ["content-length", "content-range"]) {
          const v = up.headers.get(k);
          if (v) head[k] = v;
        }
        res.writeHead(up.status, head);
        if (req.method === "HEAD" || !up.ok || !up.body) {
          await up.body?.cancel().catch(() => {});
          return void res.end();
        }
        // Where this response's bytes start and end in the file, to go on after a break.
        const cr = up.headers.get("content-range")?.match(/bytes (\d+)-(\d+)\//);
        from = cr ? Number(cr[1]) : 0;
        last = cr ? Number(cr[2]) : Number(up.headers.get("content-length") ?? 0) - 1;
        first = false;
      } else if (up.status !== 206 || !up.body) {
        return void res.destroy();
      }
      try {
        for await (const chunk of Readable.fromWeb(up.body as any) as AsyncIterable<Buffer>) {
          if (res.destroyed) return;
          if (!res.write(chunk)) await drained(res);
          from += chunk.length;
          g.bytes += chunk.length;
          if (res.destroyed) return;
        }
        if (from <= last) throw new Error("ended early");
        return void res.end();
      } catch {
        // The program stopped reading (it seeks by closing and asking again): that is no error.
        if (res.destroyed || signal.aborted) return void res.destroy();
        // A break after progress starts the count again: only 5 breaks in a row without a byte give up.
        if (from > before) tries = 0;
        if (++tries > 5) return void res.destroy();
        await new Promise((r) => setTimeout(r, 1000 * tries));
      }
    }
  }
}

/**
 * Until the program has taken what was written, or has gone. Both listeners come off again: a 64 GB read fills the
 * socket millions of times, and listeners left behind made the end of the response quadratic (the worker hung).
 */
function drained(res: http.ServerResponse): Promise<void> {
  return new Promise<void>((r) => {
    const done = () => (res.off("drain", done), res.off("close", done), r());
    res.on("drain", done);
    res.on("close", done);
  });
}
