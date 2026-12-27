# Find the commit that broke a test

This guide is for anyone whose test worked last week and fails today. After it, you can have the pool find the commit
that broke it, while you do something else.

## Before you start

You need a pool, and a project that is a git repository. Its tests are .NET, Java, Swift, Python, Go, Rust or
Node tests. For anything else, such as a script of your own, you [give a command](#use-your-own-command).

## Start from the failed run

Run your tests as usual. When one fails that passed before, Maison says so:

<!-- prose-ok-start: a real run's output, which can't be wrapped -->
```console
$ maison run
failed: photo-site node/test on linux-box in 0.2 s (1 of 2 tests failed)
✖ a photo's page is under its album  test/links.test.js:5
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | + actual - expected | + '/beach/sunset' | - '/albums/beach/sunset'
  new: the whole run passed on linux at 2c77e76, 11 commits back
  find the commit: maison bisect j-dd9ce5d8b8
```
<!-- prose-ok-end -->

The last line is the command to run next:

```console
$ maison bisect j-dd9ce5d8b8
a photo's page is under its album on linux: 11 commits from 2c77e76 (passed) to 68eeb5a (failed)
broken by e834399 "Shorter addresses for photos" (26 December)
  its parent 3cfc38b passed 3 of 3 runs, e834399 failed 3 of 3, both on linux-box
  tested 5 of 11 commits in 2 rounds
```

Maison first checks both ends: the test has to fail now and pass at the earlier commit. Then it tests commits between
them, one on each machine with that system, until one is left. At the end it runs that commit and the one before it
three more times each, from a clean checkout.

You can close your computer meanwhile. The search goes on in the pool, and its page on the dashboard shows each commit
with its result.

## Name a commit that worked

Maison remembers the results of the last 90 days. If it never saw the test pass, it asks you for a commit, a tag or a
branch where it worked:

```bash
maison bisect j-dd9ce5d8b8 --good v1.2
```

If several tests failed, add `--test` with the name of one. For a single case of a test with arguments, add the
arguments too, in quotes: `--test "Adds(x: 1)"`. If a run failed on more than one system, add `--os`.

## Use your own command

Without a failed job, give a test or a command. This one runs in the current folder, with the changes you haven't
committed:

```bash
maison bisect --good v1.2 --command "python check.py" --os linux
```

A commit counts as broken when the command ends with anything but 0. If the command can't tell, let it end with 125, as
for `git bisect`.

## A test that fails only now and then

The answer is then "unsteady", and no commit is blamed. Run each commit several times:

```bash
maison bisect j-dd9ce5d8b8 --runs 10
```

One failure in ten is then enough to count as broken. The answer has both counts, so you can judge how sure it is.

## If something goes wrong

These are the usual cases:

- "It passes now": the test doesn't fail any more on that code. It may fail only now and then.
- "One of these 3 commits": the others in the list can't be tested, for example because they don't build. Look at those
  commits yourself.
- "It's a merge": the change came in with a branch. The output has the two commands that look inside it.
- "Update office-pc": that machine has an older Maison, which doesn't say which tests passed.
- "The pool doesn't have the commit": only commits that come before your code are there. Pick one of those.

The [job reference](../job-reference.md#how-a-commit-is-found) has the rules and limits.
