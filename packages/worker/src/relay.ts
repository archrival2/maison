// Relay: the coordinator never calls a worker's model server over the network. It sends relay_open on the
// worker's own authenticated connection; the worker forwards the request to the server on 127.0.0.1 (servers that
// listen only locally work, and none has to be opened to the LAN) and streams the answer back.
// Only to a server this worker found, and only on the paths its engine profile allows (never admin APIs such as
// Ollama's /api/pull). Per-stream backpressure: at most `window` bytes ahead of the credit the coordinator gives as
// its client reads; and nothing while the socket's send buffer is large, so heartbeats and job messages never wait
// behind a long answer.
import { patientRequest, type C2W, type EngineCandidate, type W2C } from "@maison/shared";

const CHUNK = 32 * 1024;
const WINDOW = 256 * 1024;
const SOCKET_HIGH = 1024 * 1024;

type Open = Extract<C2W, { type: "relay_open" }>;

interface Stream {
  ac: AbortController;
  window: number;
  wake?: () => void;
}

export class RelayServer {
  private streams = new Map<string, Stream>();

  constructor(
    private o: {
      candidate: (id: string) => EngineCandidate | undefined;
      /** Send now on the open connection; false when there is none. */
      send: (m: W2C) => boolean;
      /** Bytes queued on the connection, not yet written to the network. */
      buffered: () => number;
      log: (s: string) => void;
    },
  ) {}

  get open(): number {
    return this.streams.size;
  }

  credit(id: string, bytes: number) {
    const s = this.streams.get(id);
    if (!s) return;
    s.window += bytes;
    s.wake?.();
  }

  cancel(id: string) {
    this.streams.get(id)?.ac.abort(new Error("cancelled"));
  }

  /** The connection dropped: nobody is reading any more. */
  closeAll() {
    for (const s of this.streams.values()) s.ac.abort(new Error("disconnected"));
  }

  async handle(m: Open) {
    const fail = (status: number, message: string) => {
      this.o.send({ type: "relay_head", id: m.id, status, contentType: "application/json" });
      this.o.send({ type: "relay_data", id: m.id, data: Buffer.from(JSON.stringify({ error: { message, type: "invalid_request_error", code: "relay_refused", param: null } })).toString("base64") });
      this.o.send({ type: "relay_end", id: m.id });
    };
    const c = this.o.candidate(m.server);
    if (!c) return fail(404, `this worker has no model server named ${m.server}`);
    if (!c.engine.relay.includes(m.path as any)) return fail(403, `${m.path} is not relayed to ${c.engine.name} (allowed: ${c.engine.relay.join(", ")})`);
    if (this.streams.has(m.id)) return;
    const s: Stream = { ac: new AbortController(), window: m.window ?? WINDOW };
    this.streams.set(m.id, s);
    let error: string | undefined;
    try {
      const r = await patientRequest(`${c.url}${m.path}`, {
        headers: { ...(m.body !== undefined ? { "content-type": "application/json" } : {}), accept: "application/json, text/event-stream", ...(c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}) },
        body: m.body,
        signal: s.ac.signal,
      });
      if (!this.o.send({ type: "relay_head", id: m.id, status: r.statusCode!, contentType: r.headers["content-type"] })) throw new Error("disconnected");
      for await (const value of r as AsyncIterable<Buffer>) {
        for (let off = 0; off < value.length; off += CHUNK) {
          const piece = value.subarray(off, off + CHUNK);
          await this.room(s, piece.length);
          if (!this.o.send({ type: "relay_data", id: m.id, data: piece.toString("base64") })) throw new Error("disconnected");
          s.window -= piece.length;
        }
      }
    } catch (e: any) {
      error = s.ac.signal.aborted ? String(s.ac.signal.reason?.message ?? "cancelled") : `the model server failed: ${e?.code ?? e?.message ?? e}`;
    } finally {
      this.streams.delete(m.id);
    }
    if (error !== "disconnected") this.o.send({ type: "relay_end", id: m.id, ...(error ? { error } : {}) });
  }

  /** Wait for credit and for the connection's send buffer to drain below its mark. */
  private async room(s: Stream, n: number) {
    while ((s.window < n && s.window < CHUNK) || this.o.buffered() > SOCKET_HIGH) {
      if (s.ac.signal.aborted) throw s.ac.signal.reason ?? new Error("cancelled");
      await new Promise<void>((r) => {
        const t = setTimeout(r, 10);
        s.wake = () => (clearTimeout(t), r());
      });
      s.wake = undefined;
    }
  }
}
