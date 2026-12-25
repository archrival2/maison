// How the coordinator reaches a model server: through the worker's own connection (relay) for servers on
// workers, or directly for servers registered by URL (models.endpoints). The gateway, summaries and evals only see
// an Upstream; neither kind ever opens a worker's model server to the LAN.
import crypto from "node:crypto";
import { patientRequest, type C2W, type W2C } from "@maison/shared";

export interface UpResponse {
  status: number;
  contentType?: string;
  /** The answer as it arrives; reading it is what lets more come (backpressure). */
  body: AsyncIterable<Uint8Array>;
  /** The whole answer as text. */
  text(): Promise<string>;
}

export interface Upstream {
  /** GET when body is undefined, else POST JSON. Rejects when the server can't be reached or `signal` aborts. */
  request(path: string, body: string | undefined, signal: AbortSignal): Promise<UpResponse>;
  /** Where it is, for messages ("pc-2 (relay)", "http://nas.local:11434/v1"). */
  describe: string;
}

const collect = async (it: AsyncIterable<Uint8Array>) => {
  const parts: Buffer[] = [];
  for await (const c of it) parts.push(Buffer.from(c));
  return Buffer.concat(parts).toString("utf8");
};

/** A server the coordinator calls itself (registered by URL). */
export function directUpstream(url: string, apiKey?: string): Upstream {
  return {
    describe: url,
    async request(path, body, signal) {
      const r = await patientRequest(`${url}${path}`, {
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), accept: "application/json, text/event-stream", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body,
        signal,
      });
      let used = false;
      const once = () => {
        if (used) throw new Error("body already read");
        used = true;
        return r as AsyncIterable<Uint8Array>;
      };
      return { status: r.statusCode!, contentType: r.headers["content-type"], get body() { return once(); }, text: () => collect(once()) };
    },
  };
}

const WINDOW = 256 * 1024;
const CREDIT_BATCH = 64 * 1024;

interface RelayStream {
  workerId: string;
  head?: { resolve: (h: { status: number; contentType?: string }) => void; reject: (e: Error) => void };
  queue: Buffer[];
  ended: boolean;
  error?: Error;
  wake?: () => void;
  owed: number;
  send: (m: C2W) => boolean;
}

/** The coordinator's end of every relay: requests out on a worker's connection, answers back from it. */
export class RelayHub {
  private streams = new Map<string, RelayStream>();

  /** Streams open now (per worker, for the dashboard and tests). */
  open(workerId?: string): number {
    let n = 0;
    for (const s of this.streams.values()) if (!workerId || s.workerId === workerId) n++;
    return n;
  }

  upstream(workerId: string, server: string, send: (m: C2W) => boolean): Upstream {
    return {
      describe: `${workerId} (relay to its ${server})`,
      request: (path, body, signal) => this.request(workerId, server, path, body, signal, send),
    };
  }

  private request(workerId: string, server: string, path: string, body: string | undefined, signal: AbortSignal, send: (m: C2W) => boolean): Promise<UpResponse> {
    const id = "r-" + crypto.randomBytes(6).toString("hex");
    const s: RelayStream = { workerId, queue: [], ended: false, owed: 0, send };
    this.streams.set(id, s);
    const finish = (e?: Error) => {
      if (s.ended) return;
      s.ended = true;
      if (e) s.error = e;
      s.head?.reject(e ?? new Error("the model server sent no answer"));
      s.head = undefined;
      s.wake?.();
    };
    const onAbort = () => {
      if (!s.ended) send({ type: "relay_cancel", id });
      finish(signal.reason instanceof Error ? signal.reason : new Error("cancelled"));
      this.streams.delete(id);
    };
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error("cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    const headP = new Promise<{ status: number; contentType?: string }>((resolve, reject) => (s.head = { resolve, reject }));
    if (!send({ type: "relay_open", id, server, path, ...(body !== undefined ? { body } : {}), window: WINDOW })) {
      this.streams.delete(id);
      signal.removeEventListener("abort", onAbort);
      return Promise.reject(Object.assign(new Error(`${workerId} is not connected`), { code: "ENOTCONN" }));
    }
    const hub = this;
    async function* chunks(): AsyncIterable<Uint8Array> {
      try {
        for (;;) {
          const c = s.queue.shift();
          if (c) {
            s.owed += c.length;
            // Credit for what the client has taken, in batches (or at once when nothing else is waiting).
            if (s.owed >= CREDIT_BATCH || !s.queue.length) {
              send({ type: "relay_credit", id, bytes: s.owed });
              s.owed = 0;
            }
            yield c;
            continue;
          }
          if (s.ended) {
            if (s.error) throw s.error;
            return;
          }
          await new Promise<void>((r) => (s.wake = r));
          s.wake = undefined;
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
        if (!s.ended) send({ type: "relay_cancel", id });
        hub.streams.delete(id);
      }
    }
    return headP.then((h) => {
      const it = chunks();
      return { ...h, body: it, text: () => collect(it) };
    });
  }

  /** A relay message from a worker (only for streams it was asked for). */
  onMessage(workerId: string, m: Extract<W2C, { type: "relay_head" | "relay_data" | "relay_end" }>) {
    const s = this.streams.get(m.id);
    if (!s || s.workerId !== workerId) return;
    if (m.type === "relay_head") {
      s.head?.resolve({ status: m.status, contentType: m.contentType });
      s.head = undefined;
    } else if (m.type === "relay_data") {
      s.queue.push(Buffer.from(m.data, "base64"));
      s.wake?.();
    } else {
      s.ended = true;
      if (m.error) s.error = new Error(m.error);
      s.head?.reject(s.error ?? new Error("the model server sent no answer"));
      s.head = undefined;
      s.wake?.();
    }
  }

  /** A worker's connection closed: everything it was relaying fails now (not after a timeout). */
  workerGone(workerId: string) {
    for (const s of this.streams.values()) {
      if (s.workerId !== workerId || s.ended) continue;
      s.ended = true;
      s.error = new Error(`${workerId} disconnected`);
      s.head?.reject(s.error);
      s.head = undefined;
      s.wake?.();
    }
  }
}
