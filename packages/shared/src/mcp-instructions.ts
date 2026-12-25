// The server instructions, written for the tools one client has, and the check on a profile's tool list.
// A description names another tool only in backticks (test/state/mcp-descriptions.test.mjs), so what each tool names
// can be read from the catalogue. A client never reads a name it can't call: the instructions leave out what it
// lacks, and a profile that offers a tool must offer the tools that tool's text names.
import { z } from "zod";
import { MCP_TOOLS } from "./mcp-tools.js";
import { MCP_OUTPUTS } from "./mcp-results.js";
import { MAX_WAIT_SEC } from "./report.js";

let named: Map<string, string[]> | undefined;

/** The other tools each tool's description and fields name, in backticks. */
export function toolsNamedBy(name: string): string[] {
  if (!named) {
    const names = new Set(MCP_TOOLS.map((t) => t.name));
    named = new Map(
      MCP_TOOLS.map((t) => {
        const all = JSON.stringify([t.description, z.toJSONSchema(t.input), MCP_OUTPUTS[t.name] ? z.toJSONSchema(MCP_OUTPUTS[t.name]) : null]);
        return [t.name, [...new Set([...all.matchAll(/`([a-z][a-z_]*)`/g)].map((m) => m[1]).filter((n) => names.has(n) && n !== t.name))]];
      }),
    );
  }
  return named.get(name) ?? [];
}

/** What is wrong with a profile's tool list: a name that is no tool, or a tool whose text names one the list leaves out. */
export function profileToolProblems(tools: string[]): string[] {
  const names = new Set(MCP_TOOLS.map((t) => t.name));
  const have = new Set(tools);
  const out: string[] = [];
  for (const t of tools) if (!names.has(t)) out.push(`"${t}" is not an MCP tool`);
  for (const t of tools) {
    const missing = toolsNamedBy(t).filter((n) => !have.has(n));
    const list = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0];
    if (missing.length) out.push(`${t} tells the client to call ${list}: add ${missing.length === 1 ? "it" : "them"}, or leave out ${t}`);
  }
  return out;
}

/**
 * The server instructions for a client that has these tools. "coordinator" is the coordinator's /mcp, "stdio" is
 * `maison mcp`, which also has the tools that need the client's own files.
 */
export function instructionsFor(tools: Iterable<string>, surface: "coordinator" | "stdio"): string {
  const has = new Set(tools);
  const out: string[] = [];
  if (surface === "stdio") {
    out.push("Maison builds and tests code on a pool of the user's machines, macOS, Linux and Windows, instead of this one.");
    if (has.has("run")) {
      out.push(
        "To build or test the project you are working on, call `run`. It sends the current files, uncommitted changes included, and returns the verdict: passed, failed with the failing tests and file:line, or error." +
          (has.has("job") ? ` If it says the job is still running, call \`job\` with that jobId until it finishes. No call waits more than ${MAX_WAIT_SEC} seconds.` : ""),
      );
      out.push("To run a long test suite faster, call `run` with shards, such as 4, and no command. The pool splits the tests across machines and returns one merged result.");
      out.push(
        "To run a command over many values, such as seeds or a list of inputs, call `run` once with command, over (such as n=1..200) and out. The pool splits it across its machines and gathers the outputs into one folder, so don't pick a worker or loop over the values yourself.",
      );
    }
  } else {
    out.push("Maison runs builds and tests on a pool of the user's machines: macOS, Linux and Windows.");
    if (has.has("submit_job")) {
      out.push(
        `Quickest, from a shell in the repository: \`maison run\` pushes a snapshot, submits the job and waits for the verdict, which it prints first. Its exit code is 0 when the job passed, 1 when it failed, 2 when it couldn't run and 3 when it's still running. It waits at most ${MAX_WAIT_SEC} seconds, then prints the command that keeps waiting.`,
      );
      out.push(
        "Step by step: run `maison push` in the repository. It snapshots the latest commit and your uncommitted changes without touching the branch or index, and prints a bundleId. Then call `submit_job` with that bundleId and a type and action, such as node and test. With allOs it runs once on each OS, as a group whose id starts with g-.",
      );
    }
    if (has.has("job"))
      out.push(
        `Call \`job\` with wait, up to ${MAX_WAIT_SEC} seconds, for the verdict, and again while the job is still running. It gives the test counts, the first failures with file:line, and the errors.` +
          (has.has("get_logs") ? " Call `get_logs` only when that isn't enough: offset -200 returns the last 200 lines." : ""),
      );
    if (has.has("workers")) out.push("Call `workers` to see the machines and their toolchains.");
    out.push("`maison mcp`, the stdio server that `maison setup` installs for coding agents, offers these tools and the ones that need the client's own files.");
  }
  if (has.has("list_models") && has.has("ask_local_model"))
    out.push("For bulk text work such as summarizing or classifying, the pool may have local language models: `list_models` shows them and `ask_local_model` uses one. With none loaded, carry on without.");
  return out.join("\n");
}
