import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";

/**
 * An HTTP request that waits as long as `signal` lets it. fetch gives up after 5 minutes without a byte, and a model
 * may need longer than that before the first word of its answer.
 */
export function patientRequest(url: string | URL, o: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string | Readable; signal: AbortSignal }): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const mod = String(url).startsWith("https:") ? https : http;
    const req = mod.request(url, { method: o.method ?? (o.body === undefined ? "GET" : "POST"), headers: o.headers, signal: o.signal, agent: false }, resolve);
    // (A machine that sleeps answers nothing at all: that is known soon.)
    const connect = setTimeout(() => req.destroy(Object.assign(new Error("no connection within 10 s"), { code: "ETIMEDOUT" })), 10_000);
    const connected = () => clearTimeout(connect);
    req.on("socket", (s) => (s.connecting ? s.once("connect", connected) : connected()));
    req.on("close", connected);
    req.on("error", (e) => reject(o.signal.aborted ? o.signal.reason : e));
    if (o.body === undefined || typeof o.body === "string") req.end(o.body);
    else o.body.pipe(req);
  });
}
