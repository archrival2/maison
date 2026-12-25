// Tool descriptions match what the key can call, and every description a user reads passes the prose lint. A
// description names another tool only in backticks, and every backticked tool is one registered for that key: checked
// on the coordinator's /mcp with a key of each scope set (owner, read, submit+read, models+read, settings+read), and
// for `maison mcp`, which registers the same catalogue for the same scopes. (submit alone is not a set a key is meant
// to have.) The server instructions too, and a profile's narrower tool list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import fs from "node:fs";
import path from "node:path";
import { MCP_TOOLS, MCP_OUTPUTS, allows, instructionsFor, profileToolProblems, toolsNamedBy } from "@maison/shared";
import { validate } from "../../packages/coordinator/dist/settings.js";
import { startCoordinator, ROOT } from "../helpers.mjs";
import { lintText } from "../../scripts/lint-prose.mjs";

const NAMES = MCP_TOOLS.map((t) => t.name);
const SETS = { owner: ["owner"], read: ["read"], "submit+read": ["submit", "read"], "models+read": ["models", "read"], "settings+read": ["settings", "read"] };

/** Every description in a tool: its own and each field's, in and out. */
function texts(tool) {
  const out = [["", tool.description ?? ""]];
  const walk = (s, p) => {
    if (!s || typeof s !== "object") return;
    if (typeof s.description === "string" && p) out.push([p, s.description]);
    for (const [k, v] of Object.entries(s.properties ?? {})) walk(v, `${p}.${k}`);
    if (s.items) walk(s.items, `${p}[]`);
  };
  walk(tool.inputSchema, "in");
  walk(tool.outputSchema, "out");
  return out;
}

/** What is wrong in one tool's descriptions, given the tools registered beside it. */
function problems(tool, have, list = texts(tool)) {
  const out = [];
  for (const [where, tx] of list) {
    for (const m of tx.matchAll(/`([a-z][a-z_]*)`/g)) if (NAMES.includes(m[1]) && !have.has(m[1])) out.push(`${tool.name}${where}: names \`${m[1]}\`, which this key doesn't have`);
    // A tool name with an underscore, outside backticks, is a reference that wasn't marked.
    const bare = tx.replace(/`[^`]*`/g, "");
    for (const n of NAMES) if (n.includes("_") && new RegExp(`(?<![\\w-])${n}(?![\\w-])`).test(bare)) out.push(`${tool.name}${where}: names ${n} without backticks`);
  }
  return out;
}

test("the description checker finds an unmarked name and a tool the key lacks", () => {
  const t = { name: "x", description: "then call get_answer, or `cancel`", inputSchema: { properties: { a: { description: "see `job`" } } } };
  assert.deepEqual(problems(t, new Set(["job"])), ["x: names `cancel`, which this key doesn't have", "x: names get_answer without backticks"]);
});

test("tool descriptions name only tools the same key has, on /mcp and in maison mcp", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true, enrollmentToken: "e", clientToken: "c" } });
  const found = [];
  try {
    for (const [set, scopes] of Object.entries(SETS)) {
      const { key } = co.c.auth.createKey(`d-${set.replace("+", "-")}`, scopes);
      const c = new Client({ name: "desc-test", version: "0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${co.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
      const tools = (await c.listTools()).tools;
      const instructions = c.getInstructions() ?? "";
      await c.close();
      assert.ok(tools.length, `${set}: some tools`);
      const have = new Set(tools.map((t) => t.name));
      for (const t of tools) for (const p of problems(t, have)) found.push(`/mcp ${set}: ${p}`);
      for (const p of problems({ name: "instructions" }, have, [["", instructions]])) found.push(`/mcp ${set}: ${p}`);
      for (const e of lintText(instructions).errors) found.push(`/mcp ${set} instructions: ${e}`);
      // maison mcp: the whole catalogue for these scopes (local tools too), schemas as JSON the way the SDK lists them.
      const z = await import("zod");
      const local = MCP_TOOLS.filter((t) => allows(scopes, t.scope)).map((t) => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.input), outputSchema: MCP_OUTPUTS[t.name] && z.toJSONSchema(MCP_OUTPUTS[t.name]) }));
      const lhave = new Set(local.map((t) => t.name));
      for (const t of local) for (const p of problems(t, lhave)) found.push(`maison mcp ${set}: ${p}`);
      const li = instructionsFor(lhave, "stdio");
      for (const p of problems({ name: "instructions" }, lhave, [["", li]])) found.push(`maison mcp ${set}: ${p}`);
      for (const e of lintText(li).errors) found.push(`maison mcp ${set} instructions: ${e}`);
    }
  } finally {
    await co.close();
  }
  assert.deepEqual([...new Set(found)], []);
});

test("every tool title and description passes the prose lint: no step labels like (6b), no parentheses inside parentheses", async () => {
  const z = await import("zod");
  const found = [];
  for (const t of MCP_TOOLS) {
    const tool = { name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.input), outputSchema: MCP_OUTPUTS[t.name] && z.toJSONSchema(MCP_OUTPUTS[t.name]) };
    for (const [where, tx] of [[".title", t.title ?? ""], ...texts(tool)]) for (const e of lintText(tx).errors) found.push(`${t.name}${where}: ${e}`);
  }
  assert.deepEqual(found, []);
});

test("every description in the published schemas (coordinator, worker, helper, definitions) passes the prose lint", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { ROOT } = await import("../helpers.mjs");
  const dir = path.join(ROOT, "schemas");
  const found = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    const walk = (s, p) => {
      if (!s || typeof s !== "object") return;
      if (typeof s.description === "string") for (const e of lintText(s.description).errors) found.push(`${f}${p}: ${e}`);
      for (const [k, v] of Object.entries(s)) if (v && typeof v === "object") walk(v, `${p}.${k}`);
    };
    walk(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")), "");
  }
  assert.deepEqual([...new Set(found)], []);
});

/** The smallest tool list with these tools that passes the profile check: each tool and those its text names. */
function closure(names) {
  const out = new Set(names);
  for (let grew = true; grew; ) {
    grew = false;
    for (const n of [...out]) for (const m of toolsNamedBy(n)) if (!out.has(m)) (out.add(m), (grew = true));
  }
  return [...out];
}

test("a profile's tool list: the check names what's missing, and a list that passes gives text naming only its tools", async () => {
  assert.deepEqual(profileToolProblems(["job"]), []);
  assert.deepEqual(profileToolProblems(["run", "job", "nope"]), ['"nope" is not an MCP tool', "run tells the client to call list_artifacts and fetch_artifacts: add them, or leave out run"]);
  const z = await import("zod");
  const found = [];
  // Each tool's smallest list, on both surfaces: descriptions and instructions name only tools in it.
  for (const t of MCP_TOOLS) {
    const list = closure([t.name]);
    for (const p of profileToolProblems(list)) found.push(`[${list}]: ${p}`);
    const have = new Set(list);
    for (const n of list) {
      const x = MCP_TOOLS.find((y) => y.name === n);
      for (const p of problems({ name: n, description: x.description, inputSchema: z.toJSONSchema(x.input), outputSchema: MCP_OUTPUTS[n] && z.toJSONSchema(MCP_OUTPUTS[n]) }, have)) found.push(`[${list}]: ${p}`);
    }
    for (const surface of ["coordinator", "stdio"]) for (const p of problems({ name: `instructions (${surface})` }, have, [["", instructionsFor(have, surface)]])) found.push(`[${list}]: ${p}`);
  }
  assert.deepEqual(found, []);

  // The example in docs/settings.md passes.
  const doc = fs.readFileSync(path.join(ROOT, "docs/settings.md"), "utf8");
  const example = JSON.parse(`{${doc.match(/```json\n("profiles": \{[\s\S]*?\n\}),?\n/)[1]}}`);
  for (const [n, p] of Object.entries(example.profiles)) if (p.tools) assert.deepEqual(profileToolProblems(p.tools), [], `docs/settings.md profile ${n}`);

  // The settings API refuses a list that fails, and says what to add.
  assert.throws(() => validate("coordinator", "profiles", { small: { tools: ["run", "job"] } }), /profile small: run tells the client to call list_artifacts and fetch_artifacts/);
  assert.deepEqual(validate("coordinator", "profiles", { small: { tools: closure(["run"]) } }), { small: { tools: closure(["run"]) } });

  // On /mcp through a profile: the tools, their text and the instructions agree.
  const co = await startCoordinator({ configFile: { profiles: { narrow: { tools: closure(["submit_job", "get_logs"]) }, models: { tools: closure(["get_answer"]) } } } });
  try {
    for (const name of ["narrow", "models"]) {
      const c = new Client({ name: "desc-test", version: "0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${co.url}/mcp/p/${name}`)));
      const tools = (await c.listTools()).tools;
      const instructions = c.getInstructions() ?? "";
      await c.close();
      const have = new Set(tools.map((t) => t.name));
      assert.ok(have.size > 1, name);
      for (const t of tools) for (const p of problems(t, have)) found.push(`/mcp/p/${name}: ${p}`);
      for (const p of problems({ name: "instructions" }, have, [["", instructions]])) found.push(`/mcp/p/${name}: ${p}`);
      if (name === "models") assert.doesNotMatch(instructions, /submit_job|`job`/, "a models profile reads nothing about jobs");
    }
  } finally {
    await co.close();
  }
  assert.deepEqual(found, []);
});
