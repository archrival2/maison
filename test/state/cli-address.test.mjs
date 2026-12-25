// The CLI sends its key and a job's code to the address it was given, never to one that answers on the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { rmQuiet, runCli, startCoordinator, tmpDir } from "../helpers.mjs";

test("without an address the CLI says how to set one, and doesn't use what an older one found", async (t) => {
  const co = await startCoordinator();
  const home = tmpDir("bm-home-");
  t.after(async () => (await co.close(), rmQuiet(home)));
  fs.mkdirSync(path.join(home, "config"), { recursive: true });
  fs.writeFileSync(path.join(home, "config", "found-coordinator.json"), JSON.stringify({ url: co.url }));
  const env = { MAISON_HOME: home, HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home, MAISON_TOKEN: "my-key" };
  const none = await runCli(["workers"], { env: { ...env, MAISON_URL: "" } });
  assert.notEqual(none.code, 0);
  assert.match(none.err, /no coordinator address is set: run maison login/);
  const given = await runCli(["workers"], { env: { ...env, MAISON_URL: co.url } });
  assert.equal(given.code, 0, given.err);
});
