# Test your code on Windows, macOS and Linux

This guide is for anyone who writes software for more than one system. After it, you can run your tests on all three
from your own computer, before you commit.

## Before you start

You need a pool with a machine for each system you care about, and the tools your project uses on each of them, such as
Node or .NET. Two systems work as well as three. Your project has to be a git repository.

## Run the tests everywhere

In the project's folder:

<!-- prose-ok-start: a real run's output, which can't be wrapped -->
```console
$ maison run --all-os
failed: photo-site node/test fails on windows; passes on linux, macos
  linux    passed on linux-box in 0.2 s (3 tests passed)  j-17f9af7ca4
  macos    passed on mac-mini, case-sensitive file system, in 0.1 s (3 tests passed)  j-5febf9b8b8
  windows  failed on office-pc in 0.4 s (1 of 3 tests failed)  j-5f256c6990
fails on windows only:
  - a photo's page is under its album (test/links.test.js:5): AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | + actual - expected | + '\\albums\\beach\\sunset' | - '/albums/beach/sunset'
group g-daaa0d4d46; one OS's full log: maison logs <job id>
```
<!-- prose-ok-end -->

The first line is the answer. Below it are the machines, then the failures, sorted by the systems they happen on. The
code that ran is the code in your folder at that moment, with the changes you haven't committed.

The dashboard shows the same result:

![The page of a test run: the failed test and its line at the top, then Linux and macOS in green and Windows in
red](../images/systems.png)

## Fix it and run it again

This project builds web addresses with Node's `path`, which uses backslashes on Windows. The fix is one word:

```js
import path from "node:path/posix";
```

Save, and run the same command. There's nothing to commit first:

<!-- prose-ok-start: a real run's output, which can't be wrapped -->
```console
$ maison run --all-os
passed: photo-site node/test on linux, macos, windows
  linux    passed on linux-box in 0.2 s (3 tests passed)  j-93cd6d74ae
  macos    passed on mac-mini, case-sensitive file system, in 0.2 s (3 tests passed)  j-e9e8e7c928
  windows  passed on office-pc in 0.6 s (3 tests passed)  j-203e8bf9ce
group g-c3e4a60c71; one OS's full log: maison logs <job id>
```
<!-- prose-ok-end -->

## Run something else

Maison works out how to test .NET, Node, Go, Rust, Python, Java, CMake, Swift and Godot projects. These commands do
more than that:

```bash
maison run                            # your tests, on the best machine for them
maison run --os windows               # only on Windows
maison run --action build --all-os    # build instead of test
maison run --command "make check"     # your own command
maison run --shards 4                 # a slow test suite, split over the machines
```

## Do it every night

A schedule runs the tests by itself, on the code you last sent to the pool:

```bash
maison schedule add nightly --cron @nightly --repo photo-site \
  --command "npm ci && npm test" --all-os
```

It can also follow a branch and run on each new commit: see [schedules](../schedules.md).

## If something goes wrong

These are the usual cases:

- A system is missing from the result: no machine with it is on. Look at the dashboard.
- "Not found" for a tool: install it on that machine, open the machine's page on the dashboard and choose "Check for
  new tools".
- You need the whole output: run `maison logs` with the job's id, the code that starts with `j-`.

[Running jobs](../jobs.md) has all the options.
