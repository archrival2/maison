// The dashboard page and its assets.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, startCoordinator } from "../helpers.mjs";

const STATIC = path.join(ROOT, "packages/coordinator/static");

test("the coordinator serves the dashboard at / with its own fonts and scripts, nothing from elsewhere", async () => {
  const co = await startCoordinator();
  try {
    const r = await fetch(`${co.url}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /text\/html/);
    const csp = r.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /font-src 'self'/);
    assert.match(csp, /connect-src 'self'/);
    const html = await r.text();
    assert.match(html, /<title>Maison<\/title>/);
    assert.doesNotMatch(html, /Preview data/);
    // Every asset the page references is served by the coordinator.
    const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
    assert.ok(refs.length >= 2, `assets referenced: ${refs}`);
    const css = [];
    for (const ref of refs) {
      const a = await fetch(co.url + ref);
      assert.equal(a.status, 200, ref);
      if (ref.endsWith(".css")) css.push(await a.text());
      else await a.arrayBuffer();
    }
    const fontRefs = css.join("\n").match(/url\(["']?fonts\/[^)"']+\.woff2/g) ?? [];
    assert.equal(fontRefs.length, 1, "Instrument Sans");
    for (const f of fontRefs) {
      const fr = await fetch(`${co.url}/assets/${f.replace(/^url\(["']?/, "")}`);
      assert.equal(fr.status, 200);
      assert.equal(fr.headers.get("content-type"), "font/woff2");
    }
    // No third-party hosts anywhere in the shipped files.
    for (const name of fs.readdirSync(STATIC).filter((n) => /\.(html|css|js)$/.test(n))) {
      const text = fs.readFileSync(path.join(STATIC, name), "utf8").replaceAll("http://www.w3.org/2000/svg", "");
      assert.doesNotMatch(text, /https?:\/\//, `${name} references another host`);
    }
    for (const bad of ["/assets/../src/server.ts", "/assets/%2e%2e/package.json", "/assets/nope.js"]) assert.equal((await fetch(co.url + bad)).status, 404, bad);
    // Every page of it is the same file; the script shows what the address asks for.
    for (const p of ["/jobs", "/jobs/j-123", "/groups/g-123", "/machines/a%20b"]) assert.equal(await (await fetch(co.url + p)).text(), html, p);
  } finally {
    await co.close();
  }
});

test("data from users only reaches the page as text", () => {
  for (const name of fs.readdirSync(STATIC).filter((n) => n.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(STATIC, name), "utf8");
    for (const line of src.split("\n").filter((l) => /innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(l))) {
      assert.match(line, /ICONS?\[|\.icon\b/, `${name}: markup from something other than the static icon table: ${line.trim()}`);
    }
  }
});
