// A coordinator found by mDNS without an IPv4 address must not replace the last known address (it is the .local
// name that just failed), and must never be written to the address cache. Seen on pc-2 after the Mac's
// coordinator restarted: the worker connected by name, then every bundle download failed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDir, rmQuiet } from "../helpers.mjs";

test("a .local answer from mDNS loses to the cached address and is not cached", async () => {
  const home = tmpDir("bm-disc-");
  process.env.MAISON_HOME = home;
  const { resolveCoordinatorUrl } = await import("../../packages/shared/dist/index.js");
  const cache = path.join(home, "config", "resolved-hosts.json");
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify({ "coord.local": "10.1.2.3" }));
  const fail = async () => {
    throw new Error("ENOTFOUND");
  };
  const url = await resolveCoordinatorUrl("http://coord.local:7878", undefined, { lookup: fail, discover: async () => "http://coord.local:7878" });
  assert.equal(url, "http://10.1.2.3:7878");
  assert.deepEqual(JSON.parse(fs.readFileSync(cache, "utf8")), { "coord.local": "10.1.2.3" });

  // An answer with an address is used and remembered.
  const url2 = await resolveCoordinatorUrl("http://coord.local:7878", undefined, { lookup: fail, discover: async () => "http://10.9.9.9:7878" });
  assert.equal(url2, "http://10.9.9.9:7878");
  assert.equal(JSON.parse(fs.readFileSync(cache, "utf8"))["coord.local"], "10.9.9.9");
  // An address given with https stays https: anyone on the network can answer, and a join code may be sent there.
  assert.equal(await resolveCoordinatorUrl("https://coord.local:7878", undefined, { lookup: fail, discover: async () => "http://10.9.9.9:7878" }), "https://10.9.9.9:7878");

  // Without a key to check it by, only the machine that was named will do: another pool on the network would get the
  // code or the key. With one, a pool under a new name is found too, and one with another key is refused later.
  const asked = [];
  const discover = async (_ms, name) => void asked.push(name);
  await resolveCoordinatorUrl("https://coord.local:7878", undefined, { lookup: fail, discover });
  await resolveCoordinatorUrl("https://coord.local:7878", undefined, { lookup: fail, discover, pin: "sha256:x" });
  assert.deepEqual(asked, ["coord.local", undefined]);
  rmQuiet(home);
});
