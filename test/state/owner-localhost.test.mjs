// With auth off, or in the switch-over's grace window, a request without a key counts as the owner. Making keys
// and join codes and approving machines then works only from the coordinator's own machine: someone else on the
// network can't take the owner's key first. With the owner's key it works from anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { startCoordinator, tmpDir, rmQuiet, ROOT, runCli } from "../helpers.mjs";
import { isLoopback } from "../../packages/coordinator/dist/server.js";

/** The CLI with no key (async: a synchronous spawn would block the coordinator in this process). */
const cliNoKey = (url, args) => runCli(args, { url, merge: true, env: { MAISON_TOKEN: "" } });

const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;

test("isLoopback: this machine only", () => {
  for (const a of ["127.0.0.1", "127.8.9.1", "::1", "::ffff:127.0.0.1"]) assert.equal(isLoopback(a), true, a);
  for (const a of ["192.0.2.7", "::ffff:192.0.2.7", "fe80::1", "", undefined, "127.0.0.1.evil"]) assert.equal(isLoopback(a), false, String(a));
});

for (const mode of ["auth off", "grace window"]) {
  test(`${mode}: keys, join codes and approvals without a key only from localhost; the owner's key from anywhere`, { skip: !lan && "no network address besides loopback" }, async (t) => {
    const cfg = mode === "auth off" ? { host: "0.0.0.0" } : { host: "0.0.0.0", requireAuth: true, enrollmentToken: "enroll-secret", graceUntil: new Date(Date.now() + 3600_000).toISOString() };
    const co = await startCoordinator({ cfg });
    t.after(() => co.close());
    const port = new URL(co.url).port;
    const at = (host, method, p, body, key) =>
      fetch(`http://${host}:${port}${p}`, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
    // From the network, without a key: refused, and why.
    for (const [method, p, body] of [["POST", "/api/keys", { name: "taken", scopes: "owner" }], ["GET", "/api/keys"], ["POST", "/api/join-codes", {}], ["POST", "/api/pairing/pr-0000000000/approve", {}], ["GET", "/api/pairing"]]) {
      const r = await at(lan, method, p, body);
      assert.equal(r.status, 403, `${method} ${p} from ${lan}: ${JSON.stringify(r.body)}`);
      assert.match(r.body.error, /need the owner's key from another machine; use them on the coordinator's own machine \(localhost\), or sign in with the setup link/);
    }
    assert.equal(co.c.auth.listKeys().length, 0, "no key was made");
    // The CLI says so without blaming a key it didn't send.
    const viaCli = await cliNoKey(`http://${lan}:${port}`, ["keys"]);
    assert.notEqual(viaCli.code, 0, viaCli.out);
    assert.match(viaCli.out, /refused: .*need the owner's key from another machine/);
    assert.doesNotMatch(viaCli.out, /this key lacks the scope/);
    // Everything else an open pool does still works from the network.
    assert.equal((await at(lan, "GET", "/api/workers")).status, 200);
    // From this machine: works.
    const made = await at("127.0.0.1", "POST", "/api/keys", { name: "owner-1", scopes: "owner" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    // With the owner's key: from anywhere.
    assert.equal((await at(lan, "POST", "/api/join-codes", {}, made.body.key)).status, 201);
  });
}
