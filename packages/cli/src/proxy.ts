// maison proxy: OpenAI-compatible apps reach the coordinator's /v1 gateway through a small server on
// 127.0.0.1, which forwards over the pinned connection with this machine's own key. The apps never see the key or
// need to trust the coordinator's certificate.
import http from "node:http";
import { patientRequest } from "@maison/shared";
import { clientConfig, coordinatorUrl } from "./core.js";

export async function startProxy(o: { port: number; host?: string; say?: (m: string) => void }): Promise<http.Server> {
  const upstream = await coordinatorUrl(); // checks the pin once
  const server = http.createServer(async (req, res) => {
    const fail = (status: number, message: string) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message, type: "maison_proxy" } }));
    };
    // Only local apps, and only by a local name (a web page can't reach it through DNS rebinding).
    const host = (req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    if (!["127.0.0.1", "localhost", "::1"].includes(host)) return fail(403, "use http://127.0.0.1 to reach maison proxy");
    if (req.headers.origin) return fail(403, "maison proxy does not accept browser requests");
    // Checked as it will be asked for: "/v1/../api/jobs" is /api/jobs, and "@elsewhere/v1/" another server.
    const to = URL.parse(upstream + (req.url ?? ""));
    if (to?.origin !== new URL(upstream).origin || !to.pathname.startsWith("/v1/")) return fail(404, "maison proxy forwards /v1/... only");
    const { token } = clientConfig();
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    try {
      const up = await patientRequest(to, {
        method: req.method,
        headers: { ...(req.headers["content-type"] ? { "content-type": req.headers["content-type"] } : {}), accept: req.headers.accept ?? "*/*", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: req.method === "GET" || req.method === "HEAD" ? undefined : req,
        signal: ac.signal,
      });
      const { "transfer-encoding": _t, connection: _c, "keep-alive": _k, ...headers } = up.headers;
      res.writeHead(up.statusCode!, headers);
      for await (const chunk of up) res.write(chunk);
      res.end();
    } catch (e: any) {
      if (!res.headersSent) fail(502, `the coordinator did not answer: ${e.message || e.code}`);
      else res.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host ?? "127.0.0.1", () => resolve());
  });
  const a = server.address() as { port: number };
  o.say?.(`maison proxy: OpenAI-compatible base URL http://127.0.0.1:${a.port}/v1 (forwards to ${upstream}/v1 with this machine's key; any API key works in the app)`);
  return server;
}
