// `maison setup` in the browser: a small server that runs only while setup does. The page is packages/cli/static;
// what it shows and what its buttons do is setup-flow.ts, which the terminal (setup-text.ts) uses too.
//
// Only this computer's user gets in: the server listens on 127.0.0.1, and every call needs a key that the page gets
// by handing over the secret in its address's fragment. The address that is opened works once, and other users of the
// computer don't see it (setup-browser.ts). The address
// printed in the terminal has a secret of its own, which keeps working (a page closed by mistake).
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shippedFile } from "@maison/shared";
import type { Io } from "./setup.js";
import { machineWord } from "./setup-disks.js";
import { Refusal, setupFlow, type FlowOptions, type SetupResult, type SetupSteps } from "./setup-flow.js";

const STATIC = () => shippedFile("share/setup", () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static"));
const DASHBOARD_STATIC = () => shippedFile("share/static", () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../coordinator/static"));

/** Whether this install has the setup pages (the single-file CLI doesn't). */
export const hasPages = () => fs.existsSync(path.join(STATIC(), "setup.html")) && fs.existsSync(path.join(DASHBOARD_STATIC(), "entry.js"));

/** The files the page may load, and where each comes from: nothing else is served. */
const FILES: Record<string, { type: string; file: () => string }> = {
  "/": { type: "text/html; charset=utf-8", file: () => path.join(STATIC(), "setup.html") },
  "/setup.js": { type: "text/javascript; charset=utf-8", file: () => path.join(STATIC(), "setup.js") },
  "/tokens.css": { type: "text/css; charset=utf-8", file: () => path.join(DASHBOARD_STATIC(), "tokens.css") },
  "/entry.css": { type: "text/css; charset=utf-8", file: () => path.join(DASHBOARD_STATIC(), "entry.css") },
  "/entry.js": { type: "text/javascript; charset=utf-8", file: () => path.join(DASHBOARD_STATIC(), "entry.js") },
  "/model.js": { type: "text/javascript; charset=utf-8", file: () => path.join(DASHBOARD_STATIC(), "model.js") },
  "/maison.svg": { type: "image/svg+xml", file: () => path.join(DASHBOARD_STATIC(), "maison.svg") },
  "/mark.svg": { type: "image/svg+xml", file: () => path.join(DASHBOARD_STATIC(), "mark.svg") },
  "/icon-small.svg": { type: "image/svg+xml", file: () => path.join(DASHBOARD_STATIC(), "icon-small.svg") },
  "/fonts/instrument-sans.woff2": { type: "font/woff2", file: () => path.join(DASHBOARD_STATIC(), "fonts", "instrument-sans.woff2") },
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const secret = () => crypto.randomBytes(24).toString("base64url");
const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export interface WebOptions extends FlowOptions {
  pollMs?: number;
  /** How long the page may be closed, once the pool runs, before setup ends. */
  idleMs?: number;
  /**
   * Started without a terminal, by an installer or from the Start menu or Applications: a file that keeps this setup's
   * address while it runs. Starting it again then opens the same page, and a page left closed ends setup.
   */
  resume?: string;
}

/** Opens the page of a setup that already runs, if the one that `file` names still does. */
async function reopened(io: Io, file: string): Promise<boolean> {
  try {
    const { origin, secret } = JSON.parse(fs.readFileSync(file, "utf8")) as { origin: string; secret: string };
    const r = await fetch(`${origin}/api/again`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ secret }), signal: AbortSignal.timeout(3000) });
    if (!r.ok) return false;
    await io.browser?.(`${origin}/#${((await r.json()) as { secret: string }).secret}`);
    return true;
  } catch {
    return false; // none was running, or it ended without tidying up
  }
}

/**
 * Setup in the browser, from opening the page to the dashboard. Resolves when the browser no longer needs it, or with
 * nothing when the page of a setup that was running already is what opened.
 */
export async function webSetup(io: Io, steps: SetupSteps, o: WebOptions): Promise<SetupResult | undefined> {
  if (o.resume && (await reopened(io, o.resume))) return undefined;
  const flow = setupFlow(io, steps, o);
  const { actions, note, view } = flow;
  let finish!: () => void;
  const finished = new Promise<void>((r) => (finish = r));
  let lastContact = Date.now();
  let answering = 0;

  // ------------------------------------------------------------------------------------------ the server

  /** Secrets that open the page once: each address given to a browser has its own. */
  const once = new Set<string>();
  const forBrowser = () => {
    const s = secret();
    once.add(s);
    return s;
  };
  const printed = secret();
  const keys = new Set<string>();
  let origin = "";

  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify(body ?? {}));
  };
  const readJson = async (req: http.IncomingMessage) => {
    let s = "";
    for await (const c of req) if ((s += c).length > 16_384) throw new Refusal("That's too long.");
    const b = JSON.parse(s || "{}");
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  };
  const server = http.createServer(async (req, res) => {
    try {
      // The address we opened and nothing else: a web page can't reach this server under a name of its own.
      if (req.headers.host !== origin.slice("http://".length)) return send(res, 403, { error: "wrong address" });
      const p = (req.url ?? "/").split("?")[0]!;
      const f = Object.hasOwn(FILES, p) ? FILES[p] : undefined;
      if (f && req.method === "GET") {
        const body = await fs.promises.readFile(f.file());
        res.writeHead(200, { "content-type": f.type, "content-length": body.length, "content-security-policy": CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" });
        return void res.end(body);
      }
      if (req.method === "POST" && req.headers.origin !== origin) return send(res, 403, { error: "wrong address" });
      if (p === "/api/enter" && req.method === "POST") {
        const given = String((await readJson(req)).secret ?? "");
        const first = [...once].find((s) => same(given, s));
        if (!first && !same(given, printed)) return send(res, 403, { error: "used" });
        if (first) once.delete(first);
        const key = secret();
        keys.add(key);
        return send(res, 200, { key });
      }
      if (p === "/api/again" && req.method === "POST") {
        if (!same(String((await readJson(req)).secret ?? ""), printed)) return send(res, 403, { error: "used" });
        return send(res, 200, { secret: forBrowser() });
      }
      const key = String(req.headers["x-setup-key"] ?? "");
      if (![...keys].some((k) => same(k, key))) return send(res, 403, { error: "used" });
      lastContact = Date.now();
      answering++;
      res.on("close", () => (answering--, (lastContact = Date.now())));
      if (p === "/api/state" && req.method === "GET") {
        return send(res, 200, view());
      }
      if (req.method === "POST" && Object.hasOwn(actions, p)) return send(res, 200, await actions[p]!(await readJson(req)));
      send(res, 404, { error: "not found" });
    } catch (e) {
      if (!(e instanceof Refusal)) note((e as Error).stack ?? String(e));
      if (!res.headersSent) send(res, e instanceof Refusal ? 400 : 500, { error: e instanceof Refusal ? e.message : `Something went wrong in setup.${io.ask ? " The terminal window may say more." : ""}` });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

  if (o.resume) {
    fs.mkdirSync(path.dirname(o.resume), { recursive: true });
    fs.rmSync(o.resume, { force: true }); // so that the mode below is the file's
    fs.writeFileSync(o.resume, JSON.stringify({ origin, secret: printed }), { mode: 0o600 });
  }
  const looking = flow.look();
  io.release?.();
  void io.browser?.(`${origin}/#${forBrowser()}`);
  io.say(`Setup is open in your browser. If it isn't, open this address on this ${machineWord(io.probe.platform)}:\n  ${origin}/#${printed}\nPress Ctrl+C to stop setup.`);
  void looking;

  // Finished once the dashboard has the browser, or when the page has been closed for a while after the pool started.
  const idleMs = o.idleMs ?? 180_000;
  const pollMs = o.pollMs ?? 2000;
  let looked = Date.now();
  let said = false;
  const timer = setInterval(async () => {
    const { phase, word } = view();
    if (phase === "ready" && !said) (said = true), io.say(`Maison is running on this ${word}. Continue in your browser.`);
    // This computer slept, or was too busy to answer: the page couldn't reach us either.
    if (Date.now() - looked > pollMs + 500) lastContact = Date.now();
    looked = Date.now();
    if (flow.busy() || answering) return;
    const quiet = Date.now() - lastContact;
    const since = flow.leavingSince();
    if (since && Date.now() - since > 3000 && (await flow.arrived())) return finish();
    if ((phase === "ready" || phase === "already" || phase === "removed") && quiet > (since ? 2 : 1) * idleMs) finish();
    // Nobody can stop it with Ctrl+C: it ends when its page has been closed for a while. A pool keeps a request a day.
    if (o.resume && phase !== "working" && quiet > (phase === "waiting" || phase === "approved" ? 480 : 10) * idleMs) finish();
  }, pollMs);
  try {
    await finished;
    return flow.result();
  } finally {
    clearInterval(timer);
    if (o.resume) fs.rmSync(o.resume, { force: true });
    server.close();
    await new Promise((r) => setTimeout(r, 50));
    server.closeAllConnections();
  }
}
