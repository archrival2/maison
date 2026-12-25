// A headless browser for dashboard tests (and screenshots), driven over the DevTools protocol with Node's
// own WebSocket: Chrome, Edge or Chromium, whichever the machine has, with a throwaway profile (never the user's).
// findBrowser() is undefined where there is none (a Linux worker or container): the test says so and skips.
import { running } from "./helpers.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function findBrowser() {
  const env = process.env.MAISON_TEST_BROWSER;
  if (env) return fs.existsSync(env) ? env : undefined;
  const pf = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
  const candidates =
    process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
      : process.platform === "win32"
        ? pf.flatMap((d) => [path.join(d, "Microsoft", "Edge", "Application", "msedge.exe"), path.join(d, "Google", "Chrome", "Application", "chrome.exe")])
        : (process.env.PATH ?? "").split(path.delimiter).flatMap((d) => ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"].map((n) => path.join(d, n)));
  return candidates.find((c) => fs.existsSync(c));
}

/** spkiPin: trust exactly that key (base64 sha256 of the public key, as Maison pins it) for a coordinator's own CA. */
export async function launchBrowser({ width = 1024, height = 768, exe = findBrowser(), spkiPin, hostMap = {} } = {}) {
  const rules = Object.entries(hostMap).filter(([, ip]) => ip).map(([h, ip]) => `MAP ${h} ${ip.includes(":") ? `[${ip}]` : ip}`);
  if (!exe) throw new Error("no Chrome, Edge or Chromium on this machine");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bm-browser-"));
  const p = spawn(exe, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, `--window-size=${width},${height}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-gpu", ...(spkiPin ? [`--ignore-certificate-errors-spki-list=${spkiPin}`] : []), ...(rules.length ? [`--host-resolver-rules=${rules.join(",")}`] : []), "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const wsUrl = await new Promise((res, rej) => {
    let err = "";
    const t = setTimeout(() => rej(new Error(`the browser didn't start: ${err.slice(-500)}`)), 20_000);
    p.stderr.on("data", (d) => {
      err += d;
      const m = err.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) (clearTimeout(t), res(m[1]));
    });
    p.on("exit", (c) => rej(new Error(`the browser exited (${c}): ${err.slice(-500)}`)));
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    } else if (msg.method) events.push(msg);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const i = ++id;
      pending.set(i, { res, rej });
      setTimeout(() => pending.delete(i) && rej(new Error(`the browser didn't answer ${method} within 30 s`)), 30_000).unref();
      ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  await s("Page.enable");
  await s("Runtime.enable");
  await s("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  const waitLoad = async (from) => {
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      if (events.slice(from).some((e) => e.method === "Page.loadEventFired")) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the page didn't load");
  };
  const b = {
    /** Open a page and wait for its load event. */
    async open(url) {
      const from = events.length;
      await s("Page.navigate", { url });
      await waitLoad(from);
    },
    async reload() {
      const from = events.length;
      await s("Page.reload", {});
      await waitLoad(from);
    },
    /** The value of an expression in the page (awaited). */
    async eval(expr) {
      const r = await s("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(`in the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value;
    },
    /** The real mouse: move it there, and press it `clicks` times (2: a double click). */
    async mouse(x, y, clicks = 0, gapMs = 120) {
      await s("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, pointerType: "mouse" });
      for (let clickCount = 1; clickCount <= clicks; clickCount++) {
        if (clickCount > 1) await new Promise((r) => setTimeout(r, gapMs));
        for (const type of ["mousePressed", "mouseReleased"]) await s("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount, pointerType: "mouse" });
      }
    },
    async size(w, h, mobile = false) {
      await s("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile });
    },
    /** What the page is told the person prefers: "light" or "dark". */
    async colors(value) {
      await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
    },
    /** A PNG of the viewport (full: the whole page). */
    async screenshot(file, { full = false } = {}) {
      const r = await s("Page.captureScreenshot", { format: "png", captureBeyondViewport: full });
      fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    },
    async close() {
      try {
        await send("Browser.close");
      } catch {}
      ws.close();
      await Promise.race([new Promise((r) => (!running(p) ? r() : p.once("exit", r))), new Promise((r) => setTimeout(r, 10_000))]);
      if (running(p)) p.kill();
      // Windows: the browser's helper processes can hold the profile for a few seconds after it exits.
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
      } catch {}
    },
  };
  return b;
}
