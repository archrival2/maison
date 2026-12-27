# Tell coding agents to use the pool

This page is for anyone whose coding agent has Maison's tools but still builds on the laptop. After reading it, your
project tells every agent to build and test on the pool.

If the agent doesn't have the tools yet, [connect it first](how-to/let-an-agent-check-its-work.md).

## Add the instructions

Run this in the project:

```bash
maison agent init-docs
```

It adds a marked section to `AGENTS.md`, `CLAUDE.md` and `.github/copilot-instructions.md`, the files that agents read
before they start. The rest of each file stays as it is. `--dry-run` says which files it would change. Commit the files,
and the agents of everyone on the project know.

You can also do it without a terminal: open Maison, choose "Change" beside "Projects for coding agents", and add the
project's folder.

Run the command again after an update of Maison. It replaces the section with the new one.

## What it adds

This is the section, word for word:

<!-- maison:begin (added by `maison agent init-docs`; it replaces what is between these lines) -->
## Builds and tests

Build and test this project on the Maison build pool, not on this machine:

- With the `maison` MCP server: call `run` (optionally with `path`, `type`, `action` or `os`). The first line of the
  result is the verdict: passed, failed (with the failing tests and file:line, or the compiler errors) or error.
- In a shell: `maison run [PATH] --wait 50`. Exit code 0 passed, 1 failed, 2 error, 3 still running.
- If the job is still running, call `job` with its jobId (in a shell: `maison job ID --wait 50`) until it finishes.
  No call waits more than 50 seconds.
- Fix what `run` reports, then `run` again until it passes.
- When a failed test comes with "new" and "find the commit", and the cause isn't plain from your changes, call `bisect`
  with that job (in a shell: `maison bisect ID --wait 50`). It names the commit that broke the test.
- After a change to a desktop app's screen, look at it: call `use_app` with `program`, and `from` (a run that kept the
  built app) or `inputs` (its folder), and close it when you're done (in a shell: `maison app open PROGRAM --from ID`).
- To run a command over many values (a parameter sweep, seeds, a list of inputs), make one `run` call with `command`,
  `over` and `out`, e.g. `over: "n=1..200"`, `command: "python sweep.py --n {n}"`, `out: "results"` (in a shell:
  `maison run --over n=1..200 --command "python sweep.py --n {n}" --out results`). The pool splits it across its
  machines, runs the command once per value (`{n}`), and names the values that failed; each piece's output lands in
  `results/logs/piece-N.log`, the files it keeps (`artifacts`) in `results/`. Don't name a worker or loop over the
  values yourself.
- A long test suite (minutes) runs faster split across machines: `run` with `shards: 4` and no command (in a shell:
  `maison run --shards 4`). The tests are listed, split by class, file or package, and the result is one verdict,
  as if they had run whole.
<!-- maison:end -->

## Check that it works

Start a new conversation in the project, because an agent reads these files only at the start. Ask it to run the tests.
The job appears on the dashboard within a few seconds.

## If something goes wrong

These are the usual cases:

- The agent still builds on your computer: check that the section is in the file your agent reads. Some agents read only
  one of the three.
- The agent says it has no such tool: it can use the `maison` command instead, and the section says how. To give it the
  tools, [connect the app](mcp.md#set-up-maison-mcp).
- You don't want the section any more: delete it, with its first and last line. In setup, choose "Remove" beside the
  project.

[MCP tools](mcp.md) lists every tool an agent gets, and what the tools send back.
