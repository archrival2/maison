// `maison agent init-docs [PATH]`: tell coding agents to build and test with maison, in the files they read.
// The block is also in docs/agent-instructions.md (a test keeps the two the same).
import fs from "node:fs";
import path from "node:path";

export const AGENT_BLOCK = `<!-- maison:begin (added by \`maison agent init-docs\`; it replaces what is between these lines) -->
## Builds and tests

Build and test this project on the Maison build pool, not on this machine:

- With the \`maison\` MCP server: call \`run\` (optionally with \`path\`, \`type\`, \`action\` or \`os\`). The first line of the
  result is the verdict: passed, failed (with the failing tests and file:line, or the compiler errors) or error.
- In a shell: \`maison run [PATH] --wait 50\`. Exit code 0 passed, 1 failed, 2 error, 3 still running.
- If the job is still running, call \`job\` with its jobId (in a shell: \`maison job ID --wait 50\`) until it finishes.
  No call waits more than 50 seconds.
- Fix what \`run\` reports, then \`run\` again until it passes.
- When a failed test comes with "new" and "find the commit", and the cause isn't plain from your changes, call \`bisect\`
  with that job (in a shell: \`maison bisect ID --wait 50\`). It names the commit that broke the test.
- After a change to a desktop app's screen, look at it: call \`use_app\` with \`program\`, and \`from\` (a run that kept the
  built app) or \`inputs\` (its folder), and close it when you're done (in a shell: \`maison app open PROGRAM --from ID\`).
- To run a command over many values (a parameter sweep, seeds, a list of inputs), make one \`run\` call with \`command\`,
  \`over\` and \`out\`, e.g. \`over: "n=1..200"\`, \`command: "python sweep.py --n {n}"\`, \`out: "results"\` (in a shell:
  \`maison run --over n=1..200 --command "python sweep.py --n {n}" --out results\`). The pool splits it across its
  machines, runs the command once per value (\`{n}\`), and names the values that failed; each piece's output lands in
  \`results/logs/piece-N.log\`, the files it keeps (\`artifacts\`) in \`results/\`. Don't name a worker or loop over the
  values yourself.
- A long test suite (minutes) runs faster split across machines: \`run\` with \`shards: 4\` and no command (in a shell:
  \`maison run --shards 4\`). The tests are listed, split by class, file or package, and the result is one verdict,
  as if they had run whole.
<!-- maison:end -->`;

export const AGENT_FILES = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"];

const BLOCK_RE = /<!-- maison:begin[^\n]*-->[\s\S]*?<!-- maison:end -->/;

/** Add or update the block in each file under `dir`; what happened to each. */
export function initAgentDocs(dir: string, { dryRun = false } = {}): string[] {
  // --dry-run: the same report, said as what would happen, and no file written.
  const write = dryRun ? () => {} : (f: string, t: string) => fs.writeFileSync(f, t);
  const did = (w: string) => (dryRun ? `would be ${w}` : w);
  const out: string[] = [];
  for (const f of AGENT_FILES) {
    const file = path.join(dir, f);
    if (!fs.existsSync(file)) {
      if (!dryRun) fs.mkdirSync(path.dirname(file), { recursive: true });
      write(file, AGENT_BLOCK + "\n");
      out.push(`${f}: ${did("created")}`);
      continue;
    }
    const text = fs.readFileSync(file, "utf8");
    const m = text.match(BLOCK_RE);
    if (m && m[0] === AGENT_BLOCK) out.push(`${f}: up to date`);
    else if (m) {
      write(file, text.replace(BLOCK_RE, () => AGENT_BLOCK));
      out.push(`${f}: ${did("updated")}`);
    } else {
      write(file, text + (text.endsWith("\n") ? "" : "\n") + (text.trim() ? "\n" : "") + AGENT_BLOCK + "\n");
      out.push(`${f}: ${did("added")}`);
    }
  }
  return out;
}

/** Whether any of a project's files has Maison's part. */
export const hasAgentDocs = (dir: string): boolean => AGENT_FILES.some((f) => BLOCK_RE.test(read(path.join(dir, f))));
const read = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** Takes the block out of each file under `dir` again. A file with nothing else in it goes. Returns the changed ones. */
export function removeAgentDocs(dir: string): string[] {
  const changed = AGENT_FILES.filter((f) => {
    const file = path.join(dir, f);
    const text = read(file);
    if (!BLOCK_RE.test(text)) return false;
    const left = text.replace(new RegExp(`(\\r?\\n)?${BLOCK_RE.source}(\\r?\\n)?`), "");
    // A link stays: what it leads to may be the project's own file.
    if (left.trim() || fs.lstatSync(file).isSymbolicLink()) fs.writeFileSync(file, left);
    else fs.rmSync(file);
    return true;
  });
  const github = path.join(dir, ".github");
  if (changed.includes(".github/copilot-instructions.md") && !fs.readdirSync(github).length) fs.rmdirSync(github);
  return changed;
}
