// Plugins were called recipes. What a pool stored under the old names keeps working: its settings, secrets, past jobs
// and schedules. coordinator.json isn't rewritten, so an update that fails can go back to the version before.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Db } from "../../packages/coordinator/dist/sqlite.js";
import { migrateTo, openDb } from "../../packages/coordinator/dist/db.js";
import { Secrets } from "../../packages/coordinator/dist/secrets.js";
import { loadConfigFile } from "../../packages/shared/dist/index.js";
import { rmQuiet, startCoordinator, tmpDir } from "../helpers.mjs";

const hash = "a".repeat(64);

test("coordinator.json with the old names: read by the new ones, and the file is left as it was", () => {
  const dir = tmpDir("bm-names-");
  try {
    const file = path.join(dir, "coordinator.json");
    const text = JSON.stringify({
      schemaVersion: 1, recipeOutputMaxMB: 500, disabledRecipes: ["lora"], approvedRecipes: [{ repo: "film", recipe: "stills", hash }],
      profiles: { ai: { tools: ["run", "run_recipe", "list_recipes"] } },
    });
    fs.writeFileSync(file, text);
    const { data, notes } = loadConfigFile(file, "coordinator");
    assert.equal(data.pluginOutputMaxMB, 500);
    assert.deepEqual(data.disabledPlugins, ["lora"]);
    assert.deepEqual(data.approvedPlugins, [{ repo: "film", plugin: "stills", hash }]);
    assert.deepEqual(data.profiles.ai.tools, ["run", "run_plugin", "list_plugins"]);
    assert.deepEqual(notes, [], "nothing upgraded, no unknown field");
    assert.equal(fs.readFileSync(file, "utf8"), text);
    // Set under both names: the new one counts.
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, disabledRecipes: ["lora"], disabledPlugins: [] }));
    assert.deepEqual(loadConfigFile(file, "coordinator").data.disabledPlugins, []);
  } finally {
    rmQuiet(dir);
  }
});

test("a setting changed on the dashboard replaces its old name in the file, and the others keep their values", async () => {
  const co = await startCoordinator({ configFile: { disabledRecipes: ["lora"], recipeOutputMaxMB: 500 } });
  try {
    const r = await fetch(`${co.url}/api/settings/coordinator`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "disabledPlugins", value: [] }) });
    assert.equal(r.status, 200, await r.text());
    const now = JSON.parse(fs.readFileSync(path.join(co.home, "coordinator.json"), "utf8"));
    assert.deepEqual(now.disabledPlugins, []);
    assert.equal(now.pluginOutputMaxMB, 500);
    assert.ok(!("disabledRecipes" in now) && !("recipeOutputMaxMB" in now));
    const old = await fetch(`${co.url}/api/recipes`);
    assert.equal(old.status, 410, "a terminal from before is told what to do");
    assert.match((await old.json()).error, /Update Maison on this computer/);
  } finally {
    await co.close();
  }
});

test("a secret bound to a recipe is bound to the plugin", () => {
  const dir = tmpDir("bm-names-");
  try {
    const file = path.join(dir, "secrets.json");
    fs.writeFileSync(file, JSON.stringify({ secrets: { SIGN: { value: "x", recipes: ["film/stills"], updatedAt: 1, by: "owner" } } }));
    assert.deepEqual(new Secrets(file).list()[0].plugins, ["film/stills"]);
  } finally {
    rmQuiet(dir);
  }
});

test("the database: past jobs, their history, settings changes and schedules carry the new names", () => {
  const dir = tmpDir("bm-names-");
  try {
    const old = new Db(path.join(dir, "maison.db"));
    migrateTo(old, 26);
    old.prepare(
      `INSERT INTO jobs (id, repo_name, source_json, type, action, args_json, env_json, requirements_json, timeout_sec, status, created_at, recipe_json)
       VALUES ('j-1', 'r', '{}', 'recipe', 'blender-render', '[]', '{}', '{}', 60, 'passed', 1, '{"name":"blender-render"}')`,
    ).run();
    old.prepare("INSERT INTO history (repo_name, type, action, worker_id, duration_ms, status, finished_at) VALUES ('r', 'recipe', 'blender-render', 'w', 1, 'passed', 1)").run();
    old.prepare("INSERT INTO settings_history (at, target, key, old_json, new_json, by, status) VALUES (1, 'coordinator', 'approvedRecipes', NULL, ?, 'owner', 'applied')")
      .run(JSON.stringify([{ repo: "film", recipe: "stills", hash }]));
    // A parameter and a command that say recipe are the job's own: they stay.
    const defs = {
      render: { name: "render", cron: "@nightly", job: { recipe: "stills", recipeFrom: { repo: "film", manifest: hash }, params: { recipe: "soup" } } },
      test: { name: "test", cron: "@nightly", job: { type: "shell", action: "run", command: 'echo {"recipe":1}' } },
    };
    for (const [n, d] of Object.entries(defs)) old.prepare("INSERT INTO schedules (name, def_json, created_at, created_by) VALUES (?, ?, 1, 'owner')").run(n, JSON.stringify(d));
    old.close();

    const db = openDb(dir);
    const job = db.prepare("SELECT type, plugin_json FROM jobs").get();
    assert.deepEqual({ ...job }, { type: "plugin", plugin_json: '{"name":"blender-render"}' });
    assert.equal(db.prepare("SELECT type FROM history").get().type, "plugin");
    const change = db.prepare("SELECT key, new_json FROM settings_history").get();
    assert.equal(change.key, "approvedPlugins");
    assert.deepEqual(JSON.parse(change.new_json), [{ repo: "film", plugin: "stills", hash }]);
    const def = (n) => JSON.parse(db.prepare("SELECT def_json FROM schedules WHERE name = ?").get(n).def_json);
    assert.deepEqual(def("render").job, { params: { recipe: "soup" }, plugin: "stills", pluginFrom: { repo: "film", manifest: hash } });
    assert.deepEqual(def("test"), defs.test);
    db.close();
  } finally {
    rmQuiet(dir);
  }
});
