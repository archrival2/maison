# Let your coding agent check its own work

This guide is for anyone who writes code with Claude, Codex, GitHub Copilot or another AI app. After it, the agent runs
your tests on Windows, macOS and Linux by itself, and fixes what fails before it tells you it's done.

## Connect the app

Open Maison on the computer where you use the app, or run `maison setup`. Choose "Connect" beside "AI apps", then
"Connect" for each app:

![Setup's page for AI apps, with a Connect button beside Claude, Codex and GitHub Copilot](../images/ai-apps.png)

Close the app and open it again. That's all it needs: the app now has Maison's tools. In a terminal, `maison setup
claude` does the same for one app.

## Tell the agent to use the pool

An agent with the tools may still build on your laptop out of habit. Add a short note to the project, once:

```bash
maison agent init-docs
```

This puts a marked section in the project's `AGENTS.md`, `CLAUDE.md` and `.github/copilot-instructions.md`, the files
that agents read before they start. Commit them, and everyone's agents know.

## Ask for work as you always do

For example: "Add a page for each photo, and make sure the tests pass on Windows, macOS and Linux." The agent changes
the code and calls Maison's `run` tool. What the tool sends back is made for it to act on:

<!-- prose-ok-start: a real run's output, which can't be wrapped -->
```console
failed: photo-site node/test fails on windows; passes on linux, macos
  linux    passed on linux-box in 0.2 s (3 tests passed)  j-e937cf3169
  macos    passed on mac-mini, case-sensitive file system, in 0.2 s (3 tests passed)  j-1c506b7c4f
  windows  failed on office-pc in 0.4 s (1 of 3 tests failed)  j-69bf4275c8
fails on windows only:
  - a photo's page is under its album (test/links.test.js:5): AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | + actual - expected | + '\\albums\\beach\\sunset' | - '/albums/beach/sunset'
```
<!-- prose-ok-end -->

It has the system, the test, the file and the line, so the agent can go straight to the mistake. It changes the code and
runs the tests again. The first line then says `passed`, and that's when you hear from it.

You can watch on the dashboard: an agent's jobs are listed there like your own.

## What else it can do

The agent gets a tool for most things you can do yourself. It can render a scene, encode a video, take a screenshot of a
page on each system, and run the plugins you made. It can also [open your desktop app](look-at-your-app.md) and look at
its window. Ask for it in plain words, such as "render frames 1 to 48 of
`planets.blend` on the pool".

## If something goes wrong

These are the usual cases:

- The agent says it has no Maison tools: close the app completely and open it again. If they're still missing, open
  Maison and look at "AI apps".
- Codex cancels the call: it needs two lines in its settings, which are in [MCP tools](../mcp.md#set-up-maison-mcp).
- The agent builds on your laptop anyway: run `maison agent init-docs` in the project, and start a new conversation.

[MCP tools](../mcp.md) lists every tool.
