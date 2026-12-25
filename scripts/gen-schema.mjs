// Writes the JSON Schemas of Maison's file format (docs/file-format.md) into schemas/, from the zod types in
// packages/shared/src: definition.schema.json (tools, plugins, engines and adapters), coordinator.schema.json, worker.schema.json.
// Editors use them through "$schema"; the settings UI renders from them.
// Run after `npm run build`; a test fails when a checked-in file is out of date.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { definitionJsonSchema, configJsonSchema, helperJsonSchema } from "../packages/shared/dist/index.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const text = (title, schema) => JSON.stringify({ title, ...schema }, null, 2) + "\n";
export const schemaFiles = () => ({
  "definition.schema.json": text("Maison definition (tool, plugin, engine or adapter)", definitionJsonSchema()),
  "coordinator.schema.json": text("Maison coordinator.json", configJsonSchema("coordinator")),
  "worker.schema.json": text("Maison worker.json", configJsonSchema("worker")),
  "helper.schema.json": text("Maison helper.json (the per-user helper)", helperJsonSchema()),
});
export const schemaDir = path.join(root, "schemas");
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [name, t] of Object.entries(schemaFiles())) fs.writeFileSync(path.join(schemaDir, name), t);
  console.log(`wrote ${Object.keys(schemaFiles()).map((n) => `schemas/${n}`).join(", ")}`);
}
